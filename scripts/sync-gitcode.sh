#!/usr/bin/env bash
# Run manually on a domestic machine: pull the latest artifacts from GitHub, then push to GitCode.
# Unified entry point to sync smartsub dependency artifacts, selected via --target:
#   --target engine       → smartsub-py-engine runtime     (buxuku/smartsub-py-engine   → buxuku1/smartsub-py-engine)
#   --target addon        → whisper.cpp addon/CUDA artifacts (buxuku/whisper.cpp          → buxuku1/whisper.node)
#   --target downloaders  → yt-dlp/lux downloader artifacts (buxuku/smartsub-downloaders → buxuku1/smartsub-downloaders)
#
# Design goals (to address slow overseas GitHub → domestic GitCode uploads and GitCode PUT failing to overwrite attachments with the same name):
#   - Move the entire "download + upload" flow to a domestic machine → upload to GitCode over the domestic network for speed and stability;
#   - Optionally accelerate the GitHub download step via a ghproxy mirror (USE_GHPROXY=1);
#   - Compare GitHub and GitCode version identifiers first: skip if artifacts match and are complete, avoiding redundant transfers;
#   - Delete the GitCode tag before uploading (cascading to clear the old release) and recreate an empty release to ensure true overwriting;
#   - Delete local temporary files only after a successful upload.
# See scripts/lib/gitcode-sync.sh for the shared upload engine.
#
# Usage:
#   export GITCODE_TOKEN=<your GitCode personal token>
#   bash scripts/sync-gitcode.sh --target engine            # sync py-engine
#   bash scripts/sync-gitcode.sh --target addon             # sync whisper addon (downloads via ghproxy by default)
#   TARGET=addon bash scripts/sync-gitcode.sh               # equivalent usage
#   FORCE=1 bash scripts/sync-gitcode.sh --target engine    # skip freshness check and force sync
#   SKIP_VERIFY=1 ...                                       # skip sha256 verification
#   USE_GHPROXY=1 ... / USE_GHPROXY=0 ...                   # override this target's ghproxy default
#   GITCODE_DRY_RUN=1 ...                                   # dry run: print GitCode changes only, do not execute
#
# Dependencies: curl, jq; addon additionally requires python3.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

usage() {
  cat >&2 <<'EOF'
Usage: bash scripts/sync-gitcode.sh --target <addon|engine|downloaders>
  --target addon        sync whisper.cpp addon/CUDA artifacts → GitCode buxuku1/whisper.node
  --target engine       sync smartsub-py-engine runtime       → GitCode buxuku1/smartsub-py-engine
  --target downloaders  sync yt-dlp/lux downloader artifacts  → GitCode buxuku1/smartsub-downloaders
You can also set TARGET=addon|engine|downloaders instead of --target.
Commonly used switches: FORCE=1 SKIP_VERIFY=1 USE_GHPROXY=0|1 GITCODE_DRY_RUN=1 GITCODE_TOKEN=<token>
EOF
}

TARGET="${TARGET:-}"
while [ $# -gt 0 ]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 ;;
    --target=*) TARGET="${1#*=}"; shift ;;
    -h | --help) usage; exit 0 ;;
    *) echo "unknown parameters: $1" >&2; usage; exit 1 ;;
  esac
done

if [ -z "$TARGET" ]; then
  echo "Must specify --target addon|engine (or the TARGET environment variable)" >&2
  usage
  exit 1
fi

# shellcheck source=scripts/lib/gitcode-sync.sh
. "$SCRIPT_DIR/lib/gitcode-sync.sh"

# --- addon-specific hook implementations (sourced only when --target addon) ---------------------

# Verification: verify downloaded CUDA/Vulkan artifacts against sha256 in addon-versions.json
# (macOS / CPU .node builds have no upstream checksum and are skipped). The checksum file is written outside DL_DIR so it is not uploaded with the artifacts.
addon_verify() {
  local checks="$WORKDIR/_addon_checksums.sha256"
  [ -f "$DL_DIR/addon-versions.json" ] || { echo "Missing addon-versions.json, unable to verify" >&2; exit 1; }
  (
    cd "$DL_DIR"
    python3 - <<'PY'
import json, os
with open("addon-versions.json") as f:
    data = json.load(f)

lines = []
def add(sha, name):
    if sha and os.path.isfile(name):
        lines.append(f"{sha}  {name}")

for cuda_ver, prefix in [("11.8.0","1180"),("12.2.0","1220"),("12.4.0","1240"),("13.0.2","1302")]:
    cs = (data.get(cuda_ver) or {}).get("checksum", {})
    add(cs.get("windows-tar"),  f"windows-cuda-{prefix}-optimized.tar.gz")
    add(cs.get("windows-node"), f"addon-windows-cuda-{prefix}-optimized.node.gz")
    add(cs.get("linux-tar"),    f"linux-cuda-{prefix}-optimized.tar.gz")
    add(cs.get("linux-node"),   f"addon-linux-cuda-{prefix}-optimized.node.gz")

vk = (data.get("vulkan") or {}).get("checksum", {})
add(vk.get("windows-node"), "addon-windows-vulkan.node.gz")
add(vk.get("linux-node"),   "addon-linux-vulkan.node.gz")

print("\n".join(lines))
PY
  ) > "$checks"

  if [ ! -s "$checks" ]; then
    log "  No verifiable checksums in addon-versions.json, skipping verification."
    rm -f "$checks"
    return 0
  fi
  log "  Checksum file:"
  sed 's/^/    /' "$checks"
  (
    cd "$DL_DIR"
    if command -v sha256sum >/dev/null 2>&1; then sha256sum -c "$checks"; else shasum -a 256 -c "$checks"; fi
  )
  rm -f "$checks"
}

addon_update_body() {
  local build_date file_list body
  build_date=$(date -u +'%Y-%m-%d %H:%M:%S UTC')
  file_list=$(ls -1 "$DL_DIR" | sed 's/^/- `/; s/$/`/' | head -20)
  body="Latest whisper.cpp addon builds mirrored from GitHub CI.

Last synced: ${build_date}

**Build artifacts in this sync:**
${file_list}

Legacy CUDA 11.8/12.2 packages are re-uploaded on each sync."
  patch_release_body "$body"
}

# --- per-target configurations (variables + hooks) -------------------------------
case "$TARGET" in
  engine)
    GH_REPO="${GH_REPO:-buxuku/smartsub-py-engine}"
    GITCODE_OWNER="${GITCODE_OWNER:-buxuku1}"
    GITCODE_REPO="${GITCODE_REPO:-smartsub-py-engine}"
    USE_GHPROXY="${USE_GHPROXY:-0}"
    REQUIRED_CMDS=(curl jq)
    # FILES must cover all entries in upstream checksums.sha256, otherwise sha256sum -c in do_verify will report
    # "No such file". When a new upstream platform/variant artifact is added, add it here as well.
    # *-cuda are full GPU (CUDA 12) runtimes (windows-x64 / linux-x64 only, ~1.5GB each): the app
    # also requests them from the GitCode source (main/helpers/pythonRuntime/paths.ts getEngineArtifactName);
    # if not mirrored, domestic GPU users would have to fall back to ghproxy/GitHub downloads.
    FILES=(
      "smartsub-faster-whisper-runtime-windows-x64.tar.gz"
      "smartsub-faster-whisper-runtime-windows-x64-cuda.tar.gz"
      "smartsub-faster-whisper-runtime-macos-arm64.tar.gz"
      "smartsub-faster-whisper-runtime-macos-x64.tar.gz"
      "smartsub-faster-whisper-runtime-linux-x64.tar.gz"
      "smartsub-faster-whisper-runtime-linux-x64-cuda.tar.gz"
      "manifest.json"
      "checksums.sha256"
    )
    LEGACY_FILES=()
    FRESHNESS_FILE="manifest.json"
    FRESHNESS_JQ='.gitSha // empty'
    UPLOAD_FIRST=""
    TAG_MESSAGE="Latest smartsub-engine builds"
    RELEASE_NAME="latest"
    RELEASE_BODY="Auto-synced from smartsub-py-engine CI"
    do_verify() { verify_checksums_file "checksums.sha256"; }
    ;;

  addon)
    GH_REPO="${GH_REPO:-buxuku/whisper.cpp}"
    GITCODE_OWNER="${GITCODE_OWNER:-buxuku1}"
    GITCODE_REPO="${GITCODE_REPO:-whisper.node}"
    USE_GHPROXY="${USE_GHPROXY:-1}"
    REQUIRED_CMDS=(curl jq python3)
    FILES=(
      "addon-macos-x64.node"
      "addon-macos-arm64.node"
      "addon-macos-arm64-coreml.node"
      "addon-windows-x64.node"
      "addon-linux-x64.node"
      "addon-windows-cuda-1240-optimized.node.gz"
      "windows-cuda-1240-optimized.tar.gz"
      "addon-windows-cuda-1302-optimized.node.gz"
      "windows-cuda-1302-optimized.tar.gz"
      "addon-linux-cuda-1240-optimized.node.gz"
      "linux-cuda-1240-optimized.tar.gz"
      "addon-linux-cuda-1302-optimized.node.gz"
      "linux-cuda-1302-optimized.tar.gz"
      "addon-windows-vulkan.node.gz"
      "addon-linux-vulkan.node.gz"
      "addon-versions.json"
    )
    # Legacy CUDA 11.8/12.2: always re-fetch from GitHub on reset (compressed packages only; uncompressed .node is too large).
    LEGACY_FILES=(
      "addon-windows-cuda-1180-optimized.node.gz"
      "windows-cuda-1180-optimized.tar.gz"
      "addon-windows-cuda-1220-optimized.node.gz"
      "windows-cuda-1220-optimized.tar.gz"
    )
    FRESHNESS_FILE="addon-versions.json"
    FRESHNESS_JQ='.'
    UPLOAD_FIRST="addon-versions.json"
    TAG_MESSAGE="Latest whisper.cpp addon builds"
    RELEASE_NAME="Latest whisper.cpp builds"
    RELEASE_BODY="Auto-synced from whisper.cpp builder CI"
    # addon-versions.json mirrors the original GitHub upload directly (downloads have already been verified against its sha256);
    # do not recompute it locally -- otherwise version dates would be rewritten, making it inconsistent with GitHub and always treated as "needs sync".
    do_verify() { addon_verify; }
    update_body() { addon_update_body; }
    ;;

  downloaders)
    GH_REPO="${GH_REPO:-buxuku/smartsub-downloaders}"
    GITCODE_OWNER="${GITCODE_OWNER:-buxuku1}"
    GITCODE_REPO="${GITCODE_REPO:-smartsub-downloaders}"
    USE_GHPROXY="${USE_GHPROXY:-1}"
    REQUIRED_CMDS=(curl jq)
    FILES=(
      "yt-dlp-win32-x64.exe"
      "yt-dlp-win32-arm64.exe"
      "yt-dlp-macos"
      "yt-dlp-linux-x64"
      "yt-dlp-linux-arm64"
      "lux-win32-x64.exe"
      "lux-win32-arm64.exe"
      "lux-darwin-x64"
      "lux-darwin-arm64"
      "lux-linux-x64"
      "lux-linux-arm64"
      "downloader-versions.json"
      "checksums.sha256"
    )
    LEGACY_FILES=()
    FRESHNESS_FILE="downloader-versions.json"
    FRESHNESS_JQ='.generatedAt // empty'
    UPLOAD_FIRST="downloader-versions.json"
    TAG_MESSAGE="Latest downloader builds"
    RELEASE_NAME="latest"
    RELEASE_BODY="Auto-synced from smartsub-downloaders CI (yt-dlp official + lux from master)"
    do_verify() { verify_checksums_file "checksums.sha256"; }
    ;;

  *)
    echo "Unknown target: ${TARGET} (must be addon, engine, or downloaders)" >&2
    usage
    exit 1
    ;;
esac

WORKDIR="${WORKDIR:-$REPO_ROOT/.gitcode-sync-tmp-$TARGET}"

run_sync
