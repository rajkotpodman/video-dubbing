/**
 * Pure utilities (no network / fs / electron) for Volcengine "Voice Clone 2.0" (ICL)
 * training/status endpoints, covered by test:voice-clone unit tests.
 *
 * Independent from synthesis-side volcengineTtsUtils: the training endpoint uses legacy dual credentials
 * (X-Api-App-Key + X-Api-Access-Key), coexisting with single X-Api-Key for synthesis;
 * the request body field name differs between the official docs parameter table (`audio`) and example (`audios`) —
 * verified on a live device (2026-07-09): `audios` returns an unmapped key error from the server
 * ("add unmapped key audios to params store"), so follow the parameter table `audio`.
 */

export const VOLC_CLONE_TRAIN_URL =
  'https://openspeech.bytedance.com/api/v3/tts/voice_clone';
/**
 * V3 status query endpoint (finalized on live device 2026-07-09): `POST /api/v3/tts/get_voice` —
 * `/api/v3/tts/voice_clone/status` in the main docs returns 404 in practice ("Endpoint does
 * not exist"). Response: top-level `status` (0-4) + `speaker_status[]` list +
 * `demo_audio` + `available_training_times`.
 */
export const VOLC_CLONE_STATUS_URL =
  'https://openspeech.bytedance.com/api/v3/tts/get_voice';
/**
 * V1 status query (community-verified working form): `Bearer;<token>` +
 * `Resource-Id: volc.megatts.voiceclone`, body `{appid, speaker_id}`.
 * Used as a fallback channel for V3.
 */
export const VOLC_CLONE_STATUS_URL_V1 =
  'https://openspeech.bytedance.com/api/v1/mega_tts/status';

/** Maximum training audio size (official limit: 10MB). */
export const VOLC_CLONE_MAX_AUDIO_BYTES = 10 * 1024 * 1024;

/** Cloned voice (S_ slot) check: shared by synthesis resource routing and workbench injection. */
export function isVolcCloneSpeaker(voice: unknown): boolean {
  return typeof voice === 'string' && voice.startsWith('S_');
}

/**
 * Synthesis resource version routing: S_ cloned voice -> seed-icl-2.0 (ICL 2.0 character edition);
 * other voices keep the instance configuration. Empty/invalid configured falls back to default in the caller.
 */
export function volcResourceIdForVoice(
  voice: unknown,
  configured: string,
): string {
  return isVolcCloneSpeaker(voice) ? 'seed-icl-2.0' : configured;
}

/** Authentication headers for training/status endpoints (dual credentials). */
export function buildVolcCloneHeaders(
  appId: unknown,
  accessToken: unknown,
  requestId: string,
): Record<string, string> {
  return {
    'X-Api-App-Key': String(appId ?? '').trim(),
    'X-Api-Access-Key': String(accessToken ?? '').trim(),
    'X-Api-Request-Id': requestId,
    'Content-Type': 'application/json',
  };
}

/** Authentication headers for V1 status endpoint (Bearer semicolon format is an official convention, not a typo). */
export function buildVolcCloneV1Headers(
  accessToken: unknown,
): Record<string, string> {
  return {
    Authorization: `Bearer;${String(accessToken ?? '').trim()}`,
    'Resource-Id': 'volc.megatts.voiceclone',
    'Content-Type': 'application/json',
  };
}

export interface VolcCloneTrainOptions {
  /** Server-side denoising (off by default; reduces similarity, recommended for noisy warning-flagged audio). */
  denoise?: boolean;
  /** Source separation to remove background audio (off by default). */
  mss?: boolean;
}

/**
 * Training request body: `model_types: [4]` = ICL 2.0; language cn=0 / en=1;
 * extra_params only includes fields when their toggles are enabled (omitted to use server defaults).
 */
export function buildVolcCloneTrainBody(
  speakerId: string,
  audioBase64: string,
  format: string,
  language: 'zh' | 'en',
  opts?: VolcCloneTrainOptions,
): Record<string, unknown> {
  const extra: Record<string, unknown> = {};
  if (opts?.denoise) extra.enable_audio_denoise = true;
  if (opts?.mss) extra.voice_clone_enable_mss = true;
  return {
    speaker_id: speakerId,
    audio: { data: audioBase64, format },
    language: language === 'en' ? 1 : 0,
    model_types: [4],
    ...(Object.keys(extra).length > 0 ? { extra_params: extra } : {}),
  };
}

export type VolcCloneTrainState = 'training' | 'ready' | 'failed';

/** String status enum -> number (some endpoints/versions return string statuses). */
function statusNumberFrom(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const n = Number(value);
    if (value.trim() !== '' && Number.isFinite(n)) return n;
    const map: Record<string, number> = {
      notfound: 0,
      unknown: 0,
      training: 1,
      success: 2,
      failed: 3,
      fail: 3,
      active: 4,
    };
    const hit = map[value.trim().toLowerCase()];
    if (hit !== undefined) return hit;
  }
  return null;
}

/**
 * Extract the numeric training status from the response (multi-shape compatible): top-level `status`, `data.status`,
 * or `speaker_status[0].status/state` (list shape). Returns null if not found
 * (so the caller uses the fallback channel instead of falsely reporting training).
 */
export function extractVolcCloneStatusValue(payload: unknown): number | null {
  const p = payload as {
    status?: unknown;
    state?: unknown;
    data?: { status?: unknown; state?: unknown };
    speaker_status?: Array<{ status?: unknown; state?: unknown }>;
  } | null;
  if (!p || typeof p !== 'object') return null;
  const candidates: unknown[] = [
    p.status,
    p.state,
    p.data?.status,
    p.data?.state,
    ...(Array.isArray(p.speaker_status)
      ? p.speaker_status.flatMap((s) => [s?.status, s?.state])
      : []),
  ];
  for (const c of candidates) {
    const n = statusNumberFrom(c);
    if (n !== null) return n;
  }
  return null;
}

/** Extract remaining training count (`available_training_times` from get_voice response; null if absent). */
export function extractVolcTrainingTimesLeft(payload: unknown): number | null {
  const n = Number(
    (payload as { available_training_times?: unknown })
      ?.available_training_times,
  );
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Status response parser: official status enum — 0 NotFound / 1 Training / 2 Success /
 * 3 Failed / 4 Active (both 2 and 4 can start synthesis). `found=false` means the status field
 * is missing from the response (caller uses fallback channel); unknown values are treated as training
 * (prefer extra polling over false failure). Remaining training times are extracted alongside.
 */
export function parseVolcCloneStatus(payload: unknown): {
  state: VolcCloneTrainState;
  raw?: number;
  found: boolean;
  trainingTimesLeft: number | null;
} {
  const status = extractVolcCloneStatusValue(payload);
  const trainingTimesLeft = extractVolcTrainingTimesLeft(payload);
  if (status === null)
    return { state: 'training', found: false, trainingTimesLeft };
  if (status === 2 || status === 4)
    return { state: 'ready', raw: status, found: true, trainingTimesLeft };
  if (status === 3 || status === 0)
    return { state: 'failed', raw: status, found: true, trainingTimesLeft };
  return { state: 'training', raw: status, found: true, trainingTimesLeft };
}

/**
 * Targeted error messages for training/status endpoints: credentials / slot / quota limit / audio quality.
 * `code` comes from BaseResp/StatusCode in the response or the HTTP layer.
 */
export function volcCloneErrorHint(
  httpStatus: number,
  code: number | null,
  message: string,
): string {
  const raw = ` (HTTP ${httpStatus}${code !== null ? `, code ${code}` : ''}: ${message || 'unknown'})`;
  if (httpStatus === 401 || httpStatus === 403) {
    return `Doubao Voice Clone: Invalid training credentials${raw}. Please check your APP ID and Access Token (legacy console "Speech Technology" app credentials), and confirm the voice cloning service is enabled`;
  }
  const text = `${message || ''}`.toLowerCase();
  if (
    code === 1109 ||
    text.includes('not found') ||
    text.includes('not exist') ||
    text.includes('deleted')
  ) {
    return `Doubao Voice Clone: Voice slot does not exist${raw}. Please verify speaker_id is correct (starts with S_, visible after purchase on the console "Voice Cloning" page) and has not been deleted`;
  }
  if (
    text.includes('limit') ||
    text.includes('exceed') ||
    text.includes('quota')
  ) {
    return `Doubao Voice Clone: Training limit reached for this slot${raw}. Please switch to a speaker_id with remaining training attempts`;
  }
  if (
    text.includes('wer') ||
    text.includes('snr') ||
    text.includes('quality') ||
    text.includes('denoise')
  ) {
    // Note: do not match bare 'audio' — parameter error messages also contain that word
    // (real-device pitfall: "add unmapped key audios ...").
    return `Doubao Voice Clone: Reference audio failed server quality check${raw}. Please use a clearer sample or enable server-side denoising when creating`;
  }
  return `Doubao Voice Clone: Request failed${raw}`;
}
