import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import type { TtsProvider } from '../../../types/ttsProvider';
import { logMessage } from '../../helpers/storeManager';
import {
  VOLC_CLONE_MAX_AUDIO_BYTES,
  VOLC_CLONE_STATUS_URL,
  VOLC_CLONE_STATUS_URL_V1,
  VOLC_CLONE_TRAIN_URL,
  buildVolcCloneHeaders,
  buildVolcCloneTrainBody,
  buildVolcCloneV1Headers,
  parseVolcCloneStatus,
  volcCloneErrorHint,
  type VolcCloneTrainOptions,
  type VolcCloneTrainState,
} from './volcengineVoiceCloneUtils';

/**
 * Volcengine Voice Cloning 2.0 training/status calls (ICL: upload 10-30s reference audio to an S_ slot,
 * ready within minutes). Credentials are the optional appId/accessToken pair on the Doubao provider instance.
 */

function cloneCredentials(provider: TtsProvider): {
  appId: string;
  accessToken: string;
} {
  const appId = String(provider.appId ?? '').trim();
  const accessToken = String(provider.accessToken ?? '').trim();
  if (!appId || !accessToken) {
    throw new Error(
      'Doubao Voice Cloning: Missing training credentials. Please fill in APP ID and Access Token in the Doubao instance on the Dubbing Services page',
    );
  }
  return { appId, accessToken };
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ httpStatus: number; payload: any; rawText: string }> {
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (signal) signals.push(signal);
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.any(signals),
  });
  const rawText = await res.text();
  let payload: any = null;
  try {
    payload = rawText ? JSON.parse(rawText) : null;
  } catch {
    /* Keep rawText for error messages */
  }
  return { httpStatus: res.status, payload, rawText };
}

function extractErrorCode(payload: any): number | null {
  const candidates = [
    payload?.BaseResp?.StatusCode,
    payload?.code,
    payload?.header?.code,
  ];
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isFinite(n) && n !== 0) return n;
  }
  return null;
}

function extractErrorMessage(payload: any, rawText: string): string {
  return (
    payload?.BaseResp?.StatusMessage ??
    payload?.message ??
    payload?.header?.message ??
    rawText.slice(0, 200)
  );
}

/** Upload reference audio for training (single call; readiness polling is orchestrated by the caller). */
export async function trainVolcCloneVoice(
  provider: TtsProvider,
  req: {
    speakerId: string;
    refWavPath: string;
    language: 'zh' | 'en';
    options?: VolcCloneTrainOptions;
    signal?: AbortSignal;
  },
): Promise<void> {
  const { appId, accessToken } = cloneCredentials(provider);
  const stat = fs.statSync(req.refWavPath);
  if (stat.size > VOLC_CLONE_MAX_AUDIO_BYTES) {
    throw new Error(
      `Doubao Voice Cloning: Reference audio exceeds the 10MB limit (${Math.round(stat.size / 1024 / 1024)}MB), please shorten the selection`,
    );
  }
  const audioBase64 = fs.readFileSync(req.refWavPath).toString('base64');
  const { httpStatus, payload, rawText } = await postJson(
    VOLC_CLONE_TRAIN_URL,
    buildVolcCloneHeaders(appId, accessToken, uuidv4()),
    buildVolcCloneTrainBody(
      req.speakerId,
      audioBase64,
      'wav',
      req.language,
      req.options,
    ),
    120_000,
    req.signal,
  );
  const code = extractErrorCode(payload);
  if (httpStatus >= 400 || code !== null) {
    throw new Error(
      volcCloneErrorHint(
        httpStatus,
        code,
        extractErrorMessage(payload, rawText),
      ),
    );
  }
}

/**
 * Query training status (ready / training / failed):
 * Primary channel V3 `POST /api/v3/tts/get_voice` (finalized on live device 2026-07-09: `/voice_clone/status`
 * in the main docs returned 404 in live testing; this endpoint returns top-level `status` 0-4);
 * Falls back to V1 `mega_tts/status` (`Bearer;token` + `Resource-Id: volc.megatts.voiceclone`) on error
 * or missing status field. Only throws if both levels fail (with raw response snippets for diagnostics).
 */
export async function queryVolcCloneStatus(
  provider: TtsProvider,
  speakerId: string,
  signal?: AbortSignal,
): Promise<{
  state: VolcCloneTrainState;
  raw?: number;
  trainingTimesLeft?: number | null;
}> {
  const { appId, accessToken } = cloneCredentials(provider);

  let v3Snippet = '';
  try {
    const { httpStatus, payload, rawText } = await postJson(
      VOLC_CLONE_STATUS_URL,
      buildVolcCloneHeaders(appId, accessToken, uuidv4()),
      { speaker_id: speakerId },
      30_000,
      signal,
    );
    v3Snippet = rawText.slice(0, 300);
    if (httpStatus < 400) {
      const parsed = parseVolcCloneStatus(payload);
      if (parsed.found) return parsed;
      logMessage(
        `volc clone status v3 no status field: ${v3Snippet}`,
        'warning',
      );
    } else {
      logMessage(
        `volc clone status v3 HTTP ${httpStatus}: ${v3Snippet}`,
        'warning',
      );
    }
  } catch (e) {
    logMessage(`volc clone status v3 failed: ${e}`, 'warning');
  }

  // V1 fallback (verified working format).
  const v1 = await postJson(
    VOLC_CLONE_STATUS_URL_V1,
    buildVolcCloneV1Headers(accessToken),
    { appid: appId, speaker_id: speakerId },
    30_000,
    signal,
  );
  if (v1.httpStatus >= 400) {
    throw new Error(
      volcCloneErrorHint(
        v1.httpStatus,
        extractErrorCode(v1.payload),
        extractErrorMessage(v1.payload, v1.rawText),
      ),
    );
  }
  const parsed = parseVolcCloneStatus(v1.payload);
  if (parsed.found) return parsed;
  throw new Error(
    `Doubao Voice Cloning: Unrecognized status response (V3: ${v3Snippet || 'n/a'} / V1: ${v1.rawText.slice(0, 300)})`,
  );
}
