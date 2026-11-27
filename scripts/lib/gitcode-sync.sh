#!/usr/bin/env bash
# Shared GitCode sync engine (sourced by scripts/sync-gitcode.sh, not executed directly).
#
# Responsibilities: interact with the GitCode Release API (create/reset release, list attachments, delete/upload files, retry),
#                   and provide the generic run_sync skeleton: "download GitHub artifacts -> verify -> reset release -> upload".
# Product-agnostic: which files to sync, how to verify, and whether to generate versions.json / backfill legacy files
#                   are all injected by the entry script via variables + hook functions (do_verify / prepare_extra / update_body).
#
# Critical fix (consistent with smartsub / whisper.cpp historical issues):
#   GitCode's PUT upload for an "attachment with the same name" does not overwrite old content, and deleting
#   individual attachments by id is also unreliable (the release / attach numeric id is occasionally unavailable,
#   causing pre-deletion to be skipped and upload_url to hit "Already exists" as a false success while the remote
#   keeps the old content). The only reliable way to refresh: delete tag (GitCode cascades deletion of the release
#   and all attachments) -> recreate empty release -> upload all files fresh.

# --- Common infrastructure defaults (product-specific variables set by entry profile) -------------------
GITCODE_API_URL="${GITCODE_API_URL:-https://api.gitcode.com/api/v5}"
GITCODE_TAG="${GITCODE_TAG:-latest}"
GH_TAG="${GH_TAG:-latest}"
MAX_RETRIES="${MAX_RETRIES:-3}"
GITCODE_DRY_RUN="${GITCODE_DRY_RUN:-0}"
GHPROXY_BASE="${GHPROXY_BASE:-https://gh-proxy.com}"
# Number of download retries (higher than upload MAX_RETRIES: each retry resumes from .part at low cost,
# and when ghproxy throttles per-connection, disconnecting and reconnecting restores full speed, so more retries are expected).
DOWNLOAD_RETRIES="${DOWNLOAD_RETRIES:-5}"
FORCE="${FORCE:-0}"
SKIP_VERIFY="${SKIP_VERIFY:-0}"
# Per-file PUT timeout (seconds). With -T streaming + healthy GitCode (~10MB/s), 1.4GB finishes in ~150s;
# 1800s leaves plenty of margin while capping hung "degraded GitCode" attempts so they don't stall for hours.
UPLOAD_PUT_TIMEOUT="${UPLOAD_PUT_TIMEOUT:-1800}"
LEGACY_PUT_TIMEOUT="${LEGACY_PUT_TIMEOUT:-1800}"

FAILED_FILES=()
UPLOADED_COUNT=0
SKIPPED_COUNT=0

log() { echo "[sync] $*"; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || { echo "Missing command: $1" >&2; exit 1; }
}

require_env() {
  [ -n "${GITCODE_TOKEN:-}" ] || {
    echo "GITCODE_TOKEN is not set (requires a GitCode personal token)" >&2
    exit 1
  }
}

# --- URL builders -----------------------------------------------------------------
# GitHub download base URL (prepends ghproxy mirror acceleration when USE_GHPROXY=1)
gh_base() {
  local base="https://github.com/${GH_REPO}/releases/download/${GH_TAG}"
  if [ "${USE_GHPROXY:-0}" = "1" ]; then echo "${GHPROXY_BASE}/${base}"; else echo "$base"; fi
}
gh_url() { echo "$(gh_base)/$1"; }
gitcode_url() { echo "https://gitcode.com/${GITCODE_OWNER}/${GITCODE_REPO}/releases/download/${GITCODE_TAG}/$1"; }

# Fetch remote file contents (returns empty if unavailable, without failing).
# Freshness checks rely on this: a transient failure must not be treated as "missing on remote / mismatch"
# which would trigger unnecessary multi-GB re-transfers, so retry on transient errors
# (--retry-all-errors retries connection resets, empty responses, etc.).
remote_fetch() {
  curl -fsSL --retry 3 --retry-delay 2 --retry-all-errors \
    --connect-timeout 20 --max-time 120 "$1" 2>/dev/null || true
}

# Check if all FILES exist on GitCode (returns non-zero if any is missing).
# Note: GitCode always returns 401 for HEAD requests on release assets, so curl -I cannot be used to detect presence
# (it would misreport files as missing and cause freshness checks to always think sync is needed); instead use GET
# for the first byte (-r 0-0, returning 206 / 200 on hit), confirming existence while downloading almost nothing.
# Check includes retries: a transient failure on any file (503 / connection reset, etc.) would otherwise be treated
# as "missing", causing unattended daily jobs to wastefully re-transfer GBs and reset the GitCode release;
# genuinely missing files (404) still return 1 after retries.
gitcode_has_all_files() {
  local name
  for name in "${FILES[@]}"; do
    curl -fsL --retry 3 --retry-delay 2 --retry-all-errors \
      -r 0-0 --connect-timeout 20 --max-time 60 -o /dev/null "$(gitcode_url "$name")" >/dev/null 2>&1 || return 1
  done
  return 0
}

# --- GitCode API --------------------------------------------------------------
api_request() {
  local method="$1" url="$2"
  shift 2
  if [ "$GITCODE_DRY_RUN" = "1" ]; then
    echo "[dry-run] $method $url"
    return 0
  fi
  curl -sS -w "\n%{http_code}" -X "$method" \
    -H "Authorization: Bearer ${GITCODE_TOKEN}" "$@" "$url"
}

asset_already_exists() {
  local http_code="$1" body="$2"
  if [ "$http_code" = "409" ] || [ "$http_code" = "422" ]; then return 0; fi
  echo "$body" | grep -qiE 'already exist|Already exists|duplicate' && return 0
  return 1
}

fetch_release_json() {
  local response http_code body
  response=$(api_request GET \
    "${GITCODE_API_URL}/repos/${GITCODE_OWNER}/${GITCODE_REPO}/releases/tags/${GITCODE_TAG}" \
    2>/dev/null || true)
  http_code=$(echo "$response" | tail -n1)
  body=$(echo "$response" | sed '$d')
  [ "$http_code" = "200" ] && { echo "$body"; return 0; }
  return 1
}

# get-by-tag details sometimes omit .id; fall back to matching by tag in the get-all list.
get_release_id() {
  local rid
  rid=$(fetch_release_json 2>/dev/null | jq -r '.id // empty')
  if [ -n "$rid" ]; then echo "$rid"; return 0; fi
  local response http_code body
  response=$(api_request GET \
    "${GITCODE_API_URL}/repos/${GITCODE_OWNER}/${GITCODE_REPO}/releases" \
    2>/dev/null || true)
  http_code=$(echo "$response" | tail -n1)
  body=$(echo "$response" | sed '$d')
  [ "$http_code" = "200" ] && echo "$body" | jq -r --arg tag "$GITCODE_TAG" \
    '(if type=="array" then . else (.data // .list // []) end)[]
      | select(.tag_name == $tag) | (.id // empty)' | head -n1
}

# Release detail assets lack attachment ids; fetch ids via the dedicated attach_files list endpoint.
fetch_attach_files() {
  local release_id="$1"
  [ -z "$release_id" ] && { echo '[]'; return 0; }
  local response http_code body
  response=$(api_request GET \
    "${GITCODE_API_URL}/repos/${GITCODE_OWNER}/${GITCODE_REPO}/releases/${release_id}/attach_files" \
    2>/dev/null || true)
  http_code=$(echo "$response" | tail -n1)
  body=$(echo "$response" | sed '$d')
  if [ "$http_code" = "200" ]; then
    echo "$body" | jq -c 'if type=="array" then . elif .data then .data elif .list then .list else (.attach_files // []) end' 2>/dev/null || echo '[]'
  else
    echo '[]'
  fi
}

attach_id_from_list() {
  echo "$1" | jq -r --arg name "$2" \
    '.[] | select(.name == $name) | (.id // .attach_id // .attach_file_id // empty) | tostring' | head -n1
}

# Check attachment existence by name from release details (detail assets have name but no id, only usable for existence checks).
attachment_exists_by_name() {
  echo "$1" | jq -r --arg name "$2" '
    (.assets // .attach_files // [])[]
    | select(.name == $name and (.type // "attach") != "source")
    | .name' | head -n1
}

file_size_bytes() { stat -c%s "$1" 2>/dev/null || stat -f%z "$1"; }

human_size() {
  local bytes="$1"
  if [ "$bytes" -lt 1048576 ]; then echo "$((bytes / 1024))KB"; else echo "$((bytes / 1048576))MB"; fi
}

delete_attachment() {
  local release_id="$1" attach_id="$2" filename="$3"
  { [ -z "$attach_id" ] || [ "$attach_id" = "null" ]; } && return 0
  log "  Deleting existing attachment: ${filename} (id=${attach_id})"
  [ "$GITCODE_DRY_RUN" = "1" ] && return 0
  local response http_code
  response=$(curl -sS -w "\n%{http_code}" -X DELETE \
    -H "Authorization: Bearer ${GITCODE_TOKEN}" \
    "${GITCODE_API_URL}/repos/${GITCODE_OWNER}/${GITCODE_REPO}/releases/${release_id}/attach_files/${attach_id}")
  http_code=$(echo "$response" | tail -n1)
  case "$http_code" in
    200 | 204 | 404) return 0 ;;
    *) log "  Warning: delete ${filename} returned HTTP ${http_code}"; return 1 ;;
  esac
}

# A newly created GitCode mirror repo is empty (no branches), so tag/release creation fails with "main is not exist".
# When empty, commit a README via the contents API to initialize the default branch; no-op for non-empty repos.
ensure_repo_initialized() {
  local count
  count=$(curl -sS --connect-timeout 20 --max-time 60 \
    -H "Authorization: Bearer ${GITCODE_TOKEN}" \
    "${GITCODE_API_URL}/repos/${GITCODE_OWNER}/${GITCODE_REPO}/branches" 2>/dev/null \
    | jq -r 'if type=="array" then length else 0 end' 2>/dev/null || echo 0)
  [ "${count:-0}" -eq 0 ] || return 0

  log "GitCode repository is empty (no branches), committing README to initialize default branch..."
  local readme_b64 response http_code
  readme_b64=$(printf '# %s\n\nGitCode mirror of GitHub %s release artifacts. Auto-synced by scripts/sync-gitcode.sh (buxuku/SmartSub).\n' \
    "$GITCODE_REPO" "$GH_REPO" | base64 | tr -d '\n')
  response=$(curl -sS -w "\n%{http_code}" -X POST \
    -H "Authorization: Bearer ${GITCODE_TOKEN}" -H "Content-Type: application/json" \
    -d "$(jq -n --arg c "$readme_b64" '{content:$c,message:"Init: create default branch for release mirror",branch:"main"}')" \
    "${GITCODE_API_URL}/repos/${GITCODE_OWNER}/${GITCODE_REPO}/contents/README.md")
  http_code=$(echo "$response" | tail -n1)
  if [ "$http_code" != "200" ] && [ "$http_code" != "201" ]; then
    echo "Failed to initialize empty GitCode repository (HTTP ${http_code}): $(echo "$response" | sed '$d')" >&2
    exit 1
  fi
  log "Initialized default branch main on ${GITCODE_OWNER}/${GITCODE_REPO}"
}

# Create tag + release (assumes tag does not exist; reset_release deletes the old tag first before calling this).
create_release() {
  log "Creating GitCode tag and release '${GITCODE_TAG}'..."
  [ "$GITCODE_DRY_RUN" = "1" ] && { log "[dry-run] would create tag and release"; return 0; }
  ensure_repo_initialized

  local tag_response tag_code
  tag_response=$(curl -sS -w "\n%{http_code}" -X POST \
    -H "Authorization: Bearer ${GITCODE_TOKEN}" -H "Content-Type: application/json" \
    -d "{\"tag_name\":\"${GITCODE_TAG}\",\"refs\":\"main\",\"tag_message\":\"${TAG_MESSAGE}\"}" \
    "${GITCODE_API_URL}/repos/${GITCODE_OWNER}/${GITCODE_REPO}/tags" || true)
  tag_code=$(echo "$tag_response" | tail -n1)
  if [ "$tag_code" != "201" ] && [ "$tag_code" != "200" ]; then
    log "Tag create returned HTTP ${tag_code} (may already exist, continuing)"
  fi

  local create_response create_code
  create_response=$(curl -sS -w "\n%{http_code}" -X POST \
    -H "Authorization: Bearer ${GITCODE_TOKEN}" -H "Content-Type: application/json" \
    -d "{\"tag_name\":\"${GITCODE_TAG}\",\"name\":\"${RELEASE_NAME}\",\"body\":\"${RELEASE_BODY}\",\"target_commitish\":\"main\"}" \
    "${GITCODE_API_URL}/repos/${GITCODE_OWNER}/${GITCODE_REPO}/releases")
  create_code=$(echo "$create_response" | tail -n1)
  if [ "$create_code" != "201" ] && [ "$create_code" != "200" ]; then
    echo "Failed to create GitCode release (HTTP ${create_code})" >&2
    echo "$create_response" | sed '$d' >&2
    exit 1
  fi
  log "Created GitCode release '${GITCODE_TAG}'"
}

# Delete tag (cascades deletion of release + all attachments) -> wait for backend propagation -> recreate empty release.
reset_release() {
  log "Resetting GitCode release '${GITCODE_TAG}' (delete tag -> recreate, the only reliable way to overwrite assets) ..."
  if [ "$GITCODE_DRY_RUN" = "1" ]; then
    log "[dry-run] would delete tag '${GITCODE_TAG}' and recreate release"
    create_release
    return 0
  fi
  curl -sS -o /dev/null -w "  delete tag ${GITCODE_TAG} -> %{http_code}\n" \
    -X DELETE -H "Authorization: Bearer ${GITCODE_TOKEN}" \
    "${GITCODE_API_URL}/repos/${GITCODE_OWNER}/${GITCODE_REPO}/tags/${GITCODE_TAG}" || true
  # Wait for deletion to propagate in the GitCode backend to avoid recreate/upload hitting stale indices (non-200 GET means deleted)
  local i
  for i in 1 2 3 4 5 6; do
    sleep 2
    fetch_release_json >/dev/null 2>&1 || break
  done
  create_release
}

# Upload a single file. replace=true: current build artifact, needs overwrite (normally conflict-free after reset, still treated as overwrite);
#                      replace=false: legacy "backfill only if missing", valid to skip if already present.
upload_file() {
  local file_path="$1" replace="${2:-false}" put_timeout="${3:-$UPLOAD_PUT_TIMEOUT}"
  local filename release_json release_id attach_list attach_id file_size
  filename=$(basename "$file_path")
  [ -f "$file_path" ] || { log "  Skip missing file: ${filename}"; return 0; }
  file_size=$(file_size_bytes "$file_path")

  release_json=$(fetch_release_json || echo '{}')
  release_id=$(get_release_id)
  attach_list=$(fetch_attach_files "$release_id")

  if [ "$replace" = "false" ]; then
    if [ -n "$(attach_id_from_list "$attach_list" "$filename")" ] || \
       [ -n "$(attachment_exists_by_name "$release_json" "$filename")" ]; then
      log "  Skip (already exists): ${filename}"
      SKIPPED_COUNT=$((SKIPPED_COUNT + 1))
      return 0
    fi
  else
    attach_id=$(attach_id_from_list "$attach_list" "$filename")
    if [ -n "$attach_id" ] && [ -n "$release_id" ]; then
      delete_attachment "$release_id" "$attach_id" "$filename" || true
    fi
  fi

  local encoded retry curl_status http_code upload_response upload_info upload_url put_response response_body headers_file
  encoded=$(printf '%s' "$filename" | jq -sRr @uri)

  for ((retry = 0; retry < MAX_RETRIES; retry++)); do
    log "  Uploading: ${filename} ($(human_size "$file_size"), attempt $((retry + 1))/${MAX_RETRIES})"
    if [ "$GITCODE_DRY_RUN" = "1" ]; then
      UPLOADED_COUNT=$((UPLOADED_COUNT + 1))
      return 0
    fi

    curl_status=0
    upload_response=$(curl -sS -w "\n%{http_code}" --connect-timeout 30 --max-time 120 \
      -H "Authorization: Bearer ${GITCODE_TOKEN}" \
      "${GITCODE_API_URL}/repos/${GITCODE_OWNER}/${GITCODE_REPO}/releases/${GITCODE_TAG}/upload_url?file_name=${encoded}") || curl_status=$?
    if [ "$curl_status" -ne 0 ]; then
      log "  Failed to get upload URL (curl exit ${curl_status})"
      sleep $((10 * (retry + 1)))
      continue
    fi

    http_code=$(echo "$upload_response" | tail -n1)
    upload_info=$(echo "$upload_response" | sed '$d')
    upload_url=$(echo "$upload_info" | jq -r '.url // empty')

    if [ -z "$upload_url" ]; then
      if asset_already_exists "$http_code" "$upload_info"; then
        # "Already exists" when replace=true means pre-deletion hasn't taken effect (the old attachment with the same name
        # is still there). Never treat this as success, otherwise the file isn't uploaded and GitCode keeps the old content
        # ("false success"). Re-fetch id, force-delete, and retry; if retries are exhausted and it still cannot be deleted,
        # it falls into FAILED_FILES as a real error. When replace=false, "Already exists" is valid to skip.
        if [ "$replace" = "true" ]; then
          log "  Asset still exists (pre-delete missed); re-deleting & retrying: ${filename}"
          release_id=$(get_release_id)
          attach_list=$(fetch_attach_files "$release_id")
          attach_id=$(attach_id_from_list "$attach_list" "$filename")
          delete_attachment "$release_id" "$attach_id" "$filename" || true
          sleep $((5 * (retry + 1)))
          continue
        fi
        log "  Already exists: ${filename}"
        SKIPPED_COUNT=$((SKIPPED_COUNT + 1))
        return 0
      fi
      log "  Failed to get upload URL (HTTP ${http_code}): ${upload_info}"
      sleep $((10 * (retry + 1)))
      continue
    fi

    headers_file=$(mktemp)
    echo "$upload_info" | jq -r '.headers | to_entries[] | "header = \"" + .key + ": " + .value + "\""' > "$headers_file"

    curl_status=0
    # Avoid --retry-all-errors (a failed PUT would re-upload a multi-GB file from scratch). Use -T streaming upload
    # (avoids --data-binary @file reading the whole file into memory / OOM). --speed-time/--speed-limit aborts within
    # ~2min when the connection nearly stalls (degraded GitCode), switching to a retry instead of hanging until max-time.
    put_response=$(curl -sS -w "\n%{http_code}" \
      --connect-timeout 30 --max-time "$put_timeout" \
      --speed-time 120 --speed-limit 10240 \
      -K "$headers_file" -T "${file_path}" "$upload_url") || curl_status=$?
    rm -f "$headers_file"

    if [ "$curl_status" -ne 0 ]; then
      if [ "$curl_status" -eq 28 ]; then
        log "  Upload timed out after ${put_timeout}s: ${filename}"
      else
        log "  Upload request failed (curl exit ${curl_status})"
      fi
      sleep $((15 * (retry + 1)))
      continue
    fi

    http_code=$(echo "$put_response" | tail -n1)
    response_body=$(echo "$put_response" | sed '$d')

    if [ "$http_code" -ge 200 ] && [ "$http_code" -lt 300 ]; then
      log "  Uploaded: ${filename}"
      UPLOADED_COUNT=$((UPLOADED_COUNT + 1))
      return 0
    fi

    if asset_already_exists "$http_code" "$response_body"; then
      if [ "$replace" = "true" ]; then
        log "  Asset exists but replace requested; retry after delete (HTTP ${http_code})"
        release_id=$(get_release_id)
        attach_list=$(fetch_attach_files "$release_id")
        attach_id=$(attach_id_from_list "$attach_list" "$filename")
        delete_attachment "$release_id" "$attach_id" "$filename" || true
      else
        log "  Already exists: ${filename}"
        SKIPPED_COUNT=$((SKIPPED_COUNT + 1))
        return 0
      fi
    else
      log "  Failed (HTTP ${http_code}), response: ${response_body}"
    fi
    sleep $((15 * (retry + 1)))
  done

  log "  ERROR: gave up uploading ${filename}"
  FAILED_FILES+=("$filename")
  return 1
}

# Sort by size ascending (small files upload first so progress is visible early).
sort_files_by_size() {
  local -a paths=("$@") sorted=()
  local path size line
  while IFS= read -r line; do sorted+=("$line"); done < <(
    for path in "${paths[@]}"; do
      size=$(file_size_bytes "$path")
      printf '%s\t%s\n' "$size" "$path"
    done | sort -n | cut -f2-
  )
  printf '%s\n' "${sorted[@]}"
}

# PATCH release description (called by update_body hook).
# The description is supplementary info only; log all failures and always exit 0 after sync completes
# (exiting 1 under set -e would cause the outer wrapper to treat the whole sync as failed, resetting and re-uploading multi-GB artifacts):
#   - Dry-run mode: api_request only prints without making requests, so get_release_id will find nothing; skip directly;
#   - Unable to get release id: current GitCode release details and list omit id, or the API is temporarily failing;
#   - The PATCH request itself failed.
patch_release_body() {
  local body="$1" release_id
  if [ "$GITCODE_DRY_RUN" = "1" ]; then log "[dry-run] would update release body"; return 0; fi
  release_id=$(get_release_id) || release_id=""
  if [ -z "$release_id" ]; then
    log "Skip updating release description (release id unavailable)"
    return 0
  fi
  if curl -sS -X PATCH \
    -H "Authorization: Bearer ${GITCODE_TOKEN}" -H "Content-Type: application/json" \
    -d "$(jq -n --arg tag "$GITCODE_TAG" --arg name "${RELEASE_NAME}" --arg body "$body" \
      '{tag_name:$tag,name:$name,body:$body}')" \
    "${GITCODE_API_URL}/repos/${GITCODE_OWNER}/${GITCODE_REPO}/releases/${release_id}" >/dev/null; then
    log "Updated GitCode release description"
  else
    log "Warning: failed to update release description (non-fatal)"
  fi
}

# --- Common steps -----------------------------------------------------------------
# Download a single GitHub artifact (.part resume + retry on any error).
# Typical ghproxy failure: starts fast, then throttles per-connection down to a few hundred B/s, and finally the proxy
# drops the stream with HTTP/2 INTERNAL_ERROR (curl exit 92). curl's built-in --retry only recognizes "transient" errors
# (timeout/429/5xx); it neither covers 92 nor resumes, causing a single drop to exit the entire script under set -e.
# Mitigation: --http1.1 avoids h2 stream errors; --speed-* auto-disconnects after 2 minutes when throttled to a zombie state;
# the bash loop retries on any non-zero exit and uses -C - to resume from .part (reconnecting usually restores full speed).
# Keep .part on failure (WORKDIR is only cleaned on success), so re-running the script as a whole can also resume.
download_asset() {
  local name="$1" dest="$2"
  local url part rc attempt
  url="$(gh_url "$name")"
  part="${dest}.part"
  for ((attempt = 1; attempt <= DOWNLOAD_RETRIES; attempt++)); do
    rc=0
    curl -fL --http1.1 -C - \
      --connect-timeout 30 --max-time 3600 \
      --speed-time 120 --speed-limit 10240 \
      -o "$part" "$url" || rc=$?
    if [ "$rc" -eq 0 ]; then
      mv "$part" "$dest"
      return 0
    fi
    # 22/33 often occur when a completed .part hits 416 or the server ignores Range: discard partial file and restart.
    if [ "$rc" -eq 22 ] || [ "$rc" -eq 33 ]; then rm -f "$part"; fi
    log "  Download interrupted (curl exit ${rc}), retrying ${attempt}/${DOWNLOAD_RETRIES}: ${name}"
    sleep $((5 * attempt))
  done
  rm -f "$part"
  return 1
}

download_files() {
  log "Sync needed -> downloading ${GH_REPO} ${GH_TAG} artifacts to $DL_DIR"
  mkdir -p "$DL_DIR"
  local name
  for name in "${FILES[@]}"; do
    log "  Download: $name"
    if ! download_asset "$name" "$DL_DIR/$name"; then
      echo "Download failed (retried ${DOWNLOAD_RETRIES} times): ${name} -- you can switch GHPROXY_BASE mirror or adjust USE_GHPROXY and re-run; partial downloads will resume" >&2
      exit 1
    fi
  done
}

# Shared helper: verify against a checksums file (supports both sha256sum / shasum).
verify_checksums_file() {
  (
    cd "$DL_DIR"
    local f="${1:-checksums.sha256}"
    [ -f "$f" ] || { echo "Missing ${f}, unable to verify" >&2; exit 1; }
    if command -v sha256sum >/dev/null 2>&1; then sha256sum -c "$f"; else shasum -a 256 -c "$f"; fi
  )
}

# Upload current build artifacts after resetting the release clean (UPLOAD_FIRST prioritized, remaining sorted by size ascending).
upload_build_files() {
  log "=== Uploading current build artifacts to GitCode (fresh upload after reset, smallest first) ==="
  shopt -s nullglob
  local files=("$DL_DIR"/*)
  shopt -u nullglob
  [ "${#files[@]}" -gt 0 ] || { echo "No files in working directory: $DL_DIR" >&2; exit 1; }

  local -a ordered=() rest=()
  local first_path="" fp
  if [ -n "${UPLOAD_FIRST:-}" ] && [ -f "$DL_DIR/$UPLOAD_FIRST" ]; then
    first_path="$DL_DIR/$UPLOAD_FIRST"
    ordered+=("$first_path")
  fi
  for fp in "${files[@]}"; do
    [ -n "$first_path" ] && [ "$fp" = "$first_path" ] && continue
    rest+=("$fp")
  done
  if [ "${#rest[@]}" -gt 0 ]; then
    while IFS= read -r fp; do [ -n "$fp" ] && ordered+=("$fp"); done < <(sort_files_by_size "${rest[@]}")
  fi

  for fp in "${ordered[@]}"; do
    upload_file "$fp" true || true
    sleep 1
  done
}

# legacy "backfill only if missing" (after reset the release is empty, so it is re-uploaded every time). Skipped if LEGACY_FILES is empty.
sync_legacy_files() {
  [ "${#LEGACY_FILES[@]}" -gt 0 ] || return 0
  local legacy_dir="${WORKDIR}/legacy_files"
  mkdir -p "$legacy_dir"
  log "=== legacy assets (re-uploaded from GitHub after reset) ==="
  local filename release_json dest
  for filename in "${LEGACY_FILES[@]}"; do
    release_json=$(fetch_release_json || echo '{}')
    if [ -n "$(attachment_exists_by_name "$release_json" "$filename")" ]; then
      log "  Skip (already on GitCode): ${filename}"
      SKIPPED_COUNT=$((SKIPPED_COUNT + 1))
      continue
    fi
    dest="${legacy_dir}/${filename}"
    log "  Downloading legacy from GitHub: ${filename}"
    if ! download_asset "$filename" "$dest"; then
      log "  Warning: legacy file download failed (file may not exist on GitHub), skipping: ${filename}"
      continue
    fi
    upload_file "$dest" false "$LEGACY_PUT_TIMEOUT" || true
  done
}

cleanup_local() { rm -rf "$WORKDIR"; }

# freshness: key extracted from GitHub / GitCode FRESHNESS_FILE via jq -S matches, and all FILES exist on GitCode.
freshness_is_uptodate() {
  local gh_key gc_key
  gh_key="$(remote_fetch "$(gh_url "$FRESHNESS_FILE")" | jq -S "$FRESHNESS_JQ" 2>/dev/null || true)"
  gc_key="$(remote_fetch "$(gitcode_url "$FRESHNESS_FILE")" | jq -S "$FRESHNESS_JQ" 2>/dev/null || true)"
  if [ -n "$gh_key" ] && [ "$gh_key" = "$gc_key" ] && gitcode_has_all_files; then
    return 0
  fi
  [ -n "$gh_key" ] || log "  Failed to read GitHub ${FRESHNESS_FILE} (you can adjust USE_GHPROXY and retry), continuing sync."
  return 1
}

# --- Product-specific hooks (overridden as needed by entry profile) ------------------------------------
do_verify() { :; }       # Verify download integrity
prepare_extra() { :; }   # Extra preparation before upload (optional hook; not needed for current addon/engine)
update_body() { :; }     # Update release description after upload

# --- Generic skeleton -----------------------------------------------------------------
run_sync() {
  : "${GH_REPO:?GH_REPO not set (should be provided by profile)}"
  : "${GITCODE_OWNER:?GITCODE_OWNER not set}"
  : "${GITCODE_REPO:?GITCODE_REPO not set}"
  : "${FRESHNESS_FILE:?FRESHNESS_FILE not set}"
  : "${WORKDIR:?WORKDIR not set}"
  DL_DIR="$WORKDIR/artifacts"

  local c
  for c in "${REQUIRED_CMDS[@]}"; do require_cmd "$c"; done
  require_env

  if [ "$FORCE" != "1" ]; then
    log "Comparing GitHub / GitCode ${FRESHNESS_FILE} ..."
    if freshness_is_uptodate; then
      log "GitCode is already up to date (${FRESHNESS_FILE} matches and all artifacts present), no sync needed."
      exit 0
    fi
  else
    log "FORCE=1: skipping freshness check."
  fi

  download_files

  if [ "$SKIP_VERIFY" != "1" ]; then
    log "Verify download integrity (sha256) ..."
    do_verify
  else
    log "SKIP_VERIFY=1: skipping sha256 verification."
  fi

  prepare_extra

  log "Pushing to GitCode (resetting release before fresh upload; upload segment runs locally)..."
  reset_release
  upload_build_files
  sync_legacy_files
  update_body

  if [ "${#FAILED_FILES[@]}" -gt 0 ]; then
    echo "GitCode sync failed (keeping temp directory $WORKDIR for troubleshooting): ${FAILED_FILES[*]}" >&2
    exit 1
  fi

  log "Upload succeeded -> cleaning local temp files ..."
  cleanup_local
  log "Done: synced ${GITCODE_OWNER}/${GITCODE_REPO} ${GITCODE_TAG} artifacts to GitCode (Uploaded=${UPLOADED_COUNT} Skipped=${SKIPPED_COUNT})."
}
