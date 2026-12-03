import {
  ASR_DEEPGRAM,
  ASR_ELEVENLABS,
  ASR_GLADIA,
  ASR_OPENAI_COMPATIBLE,
  DEFAULT_ELEVENLABS_ASR_MODEL,
  parseAsrModels,
  type AsrProvider,
} from '../../../types/asrProvider';
import { normalizeBaseURL } from './openaiCompatUtils';
import { normalizeElevenLabsBaseURL } from './elevenlabsUtils';
import { normalizeDeepgramBaseURL } from './deepgramUtils';
import {
  GLADIA_PRERECORDED_PATH,
  GLADIA_PROBE_JOB_ID,
  normalizeGladiaBaseURL,
} from './gladiaUtils';

export interface AsrTestResult {
  ok: boolean;
  status?: number;
  needsConfig?: boolean;
  detail?: string;
}

const TEST_TIMEOUT_MS = 15000;

function timeoutSignal(): AbortSignal {
  return AbortSignal.timeout(TEST_TIMEOUT_MS);
}

async function readError(res: Response): Promise<string | undefined> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    return undefined;
  }
  if (!text) return undefined;
  try {
    const body = JSON.parse(text) as {
      detail?: unknown;
      error?: { message?: unknown };
      message?: unknown;
    };
    const detail = body.detail as
      | { message?: unknown }
      | string
      | undefined;
    if (typeof detail === 'string' && detail.trim()) return detail.trim();
    if (detail && typeof detail === 'object' && detail.message) {
      return String(detail.message);
    }
    if (body.error?.message) return String(body.error.message);
    if (body.message) return String(body.message);
  } catch {
    // Non-JSON response: return a short body excerpt.
  }
  return text.slice(0, 200);
}

export async function testAsrConnection(
  provider: AsrProvider,
): Promise<AsrTestResult> {
  const apiKey = String(provider?.apiKey ?? '').trim();
  if (!apiKey) return { ok: false, needsConfig: true };

  try {
    if (provider.type === ASR_ELEVENLABS) {
      const base = normalizeElevenLabsBaseURL(provider.apiUrl);
      const form = new FormData();
      form.append(
        'model_id',
        parseAsrModels(provider)[0] || DEFAULT_ELEVENLABS_ASR_MODEL,
      );
      const res = await fetch(`${base}/speech-to-text`, {
        method: 'POST',
        headers: { 'xi-api-key': apiKey },
        body: form,
        signal: timeoutSignal(),
      });
      if (res.ok || res.status === 400 || res.status === 422) {
        return { ok: true };
      }
      return { ok: false, status: res.status, detail: await readError(res) };
    }

    if (provider.type === ASR_DEEPGRAM) {
      const base = normalizeDeepgramBaseURL(provider.apiUrl);
      const res = await fetch(`${base}/listen`, {
        method: 'POST',
        headers: {
          Authorization: `Token ${apiKey}`,
          'Content-Type': 'audio/wav',
        },
        body: new Uint8Array(0),
        signal: timeoutSignal(),
      });
      if (res.ok || res.status === 400) return { ok: true };
      return { ok: false, status: res.status, detail: await readError(res) };
    }

    if (provider.type === ASR_GLADIA) {
      const base = normalizeGladiaBaseURL(provider.apiUrl);
      const res = await fetch(
        `${base}${GLADIA_PRERECORDED_PATH}/${GLADIA_PROBE_JOB_ID}`,
        {
          headers: { 'x-gladia-key': apiKey },
          signal: timeoutSignal(),
        },
      );
      if (res.ok || res.status === 404) return { ok: true };
      return { ok: false, status: res.status, detail: await readError(res) };
    }

    if (provider.type !== ASR_OPENAI_COMPATIBLE) {
      return {
        ok: false,
        detail: `Unsupported cloud ASR provider: ${provider.type}`,
      };
    }

    const apiUrl = String(provider.apiUrl ?? '').trim();
    if (!apiUrl) return { ok: false, needsConfig: true };
    const base = normalizeBaseURL(apiUrl);
    const res = await fetch(`${base}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: timeoutSignal(),
    });
    if (res.ok) return { ok: true };
    return { ok: false, status: res.status, detail: await readError(res) };
  } catch (error) {
    if (error instanceof Error && /base URL/i.test(error.message)) {
      return { ok: false, needsConfig: true };
    }
    return { ok: false };
  }
}
