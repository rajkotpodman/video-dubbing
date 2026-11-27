import { randomUUID } from 'crypto';
import {
  ASR_ALIYUN,
  ASR_DEEPGRAM,
  ASR_ELEVENLABS,
  ASR_GLADIA,
  ASR_TENCENT,
  ASR_VOLCENGINE,
  ASR_XFYUN,
  ASR_XIAOMI_MIMO,
  DEFAULT_ELEVENLABS_ASR_MODEL,
  parseAsrModels,
  type AsrProvider,
} from '../../../types/asrProvider';
import { normalizeBaseURL } from './openaiCompatUtils';
import { normalizeElevenLabsBaseURL } from './elevenlabsUtils';
import { normalizeDeepgramBaseURL } from './deepgramUtils';
import {
  VOLC_FLASH_PATH,
  buildSilentWavBase64,
  buildVolcHeaders,
  buildVolcRequestBody,
  classifyVolcStatus,
  normalizeVolcBaseURL,
} from './volcengineUtils';
import {
  TENCENT_ASR_HOST,
  TENCENT_FLASH_PATH,
  buildTencentParams,
  buildTencentQuery,
  resolveTencentEngineType,
  signTencentRequest,
} from './tencentUtils';
import {
  ALIYUN_FLASH_PATH,
  ALIYUN_NLS_GATEWAY_HOST,
  buildFlashQuery,
} from './aliyunUtils';
import { getAliyunToken } from './aliyun';
import {
  XFYUN_API_HOST,
  XFYUN_GET_RESULT_PATH,
  buildXfyunDateTime,
  buildXfyunQuery,
  buildXfyunRandom,
  signXfyunRequest,
} from './xfyunUtils';
import {
  GLADIA_PRERECORDED_PATH,
  GLADIA_PROBE_JOB_ID,
  normalizeGladiaBaseURL,
} from './gladiaUtils';
import {
  buildXiaomiMimoHeaders,
  readXiaomiMimoError,
  xiaomiMimoChatURL,
} from '../xiaomiMimoUtils';
import { buildXiaomiMimoAsrBody } from './xiaomiMimoUtils';

export interface AsrTestResult {
  ok: boolean;
  /** HTTP status code (when the request reached the server but auth/params failed). */
  status?: number;
  /** Missing required credentials (key / base url), used by frontend to prompt configuring first. */
  needsConfig?: boolean;
  /** Failure reason returned by the server (e.g., "missing speech_to_text permission"), helping users pinpoint the issue. */
  detail?: string;
}

const TEST_TIMEOUT_MS = 15000;

function timeoutSignal(): AbortSignal {
  return AbortSignal.timeout(TEST_TIMEOUT_MS);
}

/** Extract a human-readable reason from provider error response bodies as best as possible. */
async function readError(res: Response): Promise<string | undefined> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    return undefined;
  }
  if (!text) return undefined;
  try {
    const j = JSON.parse(text) as {
      detail?: unknown;
      error?: { message?: unknown };
      err_msg?: unknown;
      message?: unknown;
    };
    const detail = j?.detail as { message?: unknown } | string | undefined;
    if (typeof detail === 'string' && detail.trim()) return detail.trim();
    if (detail && typeof detail === 'object' && detail.message) {
      return String(detail.message);
    }
    if (j?.error?.message) return String(j.error.message);
    if (j?.err_msg) return String(j.err_msg);
    if (j?.message) return String(j.message);
  } catch {
    /* Non-JSON: fall back to truncated text */
  }
  return text.slice(0, 200);
}

/**
 * Cloud ASR connectivity/auth self-test (runs in main process to avoid renderer CORS, aligned with testTranslation).
 *
 * Authentication runs before parameter validation on the server—use a minimal probe on the operational endpoint
 * to verify whether the key can perform the operation, rather than resource endpoints like /models that might be
 * rejected by endpoint-scoped permissions:
 * - OpenAI-compatible: GET /models;
 * - ElevenLabs: POST /speech-to-text with model_id only and no file -> authorized keys get 400/422 (missing file),
 *   invalid keys or keys lacking speech_to_text permission get 401 (ElevenLabs also returns 401 for scope errors, with reason in detail);
 * - Deepgram: POST /listen with empty body -> valid keys get 400 (no audio), invalid keys get 401.
 * - Volcengine Doubao: POST recognize/flash with 1s silent WAV (param validation precedes auth, so empty-body probes "pass" even for fake keys) ->
 *   valid API Key gets 20000000/20000003 (empty silent result), invalid gets HTTP 401/403, detail from X-Api-Message.
 * - Tencent Flash: POST flash/v1 with 1s silent WAV and full signature probe (applying Doubao lesson: minimal real audio) ->
 *   valid credentials get code 0 (empty silent text), 4002 auth failure, 4003/4004/4005 actionable hints for activation/quota/arrears.
 * - Aliyun Flash: two-stage probe—CreateToken verifies AccessKey (failure means key/signature issue), then 1s silent WAV
 *   POST FlashRecognizer verifies appkey and activation status (both 20000000/40270002 pass; 40000010 commercial not activated,
 *   40020105/40020106 appkey issues, all provide actionable hints).
 * - Gladia: GET results endpoint for a fixed non-existent job id (zero cost—no upload, no job created, no billing) ->
 *   valid keys pass auth and get 404 (job not found), invalid keys get 401 ("gladia user not found").
 * Returns server detail on failure for direct frontend display (e.g., "missing speech_to_text permission").
 */
export async function testAsrConnection(
  provider: AsrProvider,
): Promise<AsrTestResult> {
  // Tencent/Aliyun/iFlytek use multi-field credentials and their own guards, bypassing the generic apiKey guard below.
  if (provider?.type === ASR_TENCENT) {
    return testTencentConnection(provider);
  }
  if (provider?.type === ASR_ALIYUN) {
    return testAliyunConnection(provider);
  }
  if (provider?.type === ASR_XFYUN) {
    return testXfyunConnection(provider);
  }

  const apiKey = String(provider?.apiKey ?? '').trim();
  if (!apiKey) return { ok: false, needsConfig: true };

  try {
    if (provider?.type === ASR_XIAOMI_MIMO) {
      const res = await fetch(xiaomiMimoChatURL(provider.apiUrl), {
        method: 'POST',
        headers: buildXiaomiMimoHeaders(apiKey),
        body: JSON.stringify(
          buildXiaomiMimoAsrBody({
            data: buildSilentWavBase64(),
            format: 'wav',
            language: 'auto',
          }),
        ),
        signal: timeoutSignal(),
      });
      if (res.ok) return { ok: true };
      return {
        ok: false,
        status: res.status,
        detail: await readXiaomiMimoError(res),
      };
    }

    if (provider?.type === ASR_VOLCENGINE) {
      const base = normalizeVolcBaseURL(provider.apiUrl);
      const res = await fetch(`${base}${VOLC_FLASH_PATH}`, {
        method: 'POST',
        headers: buildVolcHeaders(apiKey, randomUUID()),
        body: JSON.stringify(
          buildVolcRequestBody(
            buildSilentWavBase64(),
            parseAsrModels(provider)[0] || 'bigmodel',
          ),
        ),
        signal: timeoutSignal(),
      });
      const code = res.headers.get('X-Api-Status-Code');
      const cls = classifyVolcStatus(res.status, code);
      // 1s silence -> success or silent empty result both prove credentials are valid.
      if (cls === 'success' || cls === 'empty') return { ok: true };
      const message = res.headers.get('X-Api-Message');
      return {
        ok: false,
        status: res.status,
        detail: message || (await readError(res)),
      };
    }

    if (provider?.type === ASR_ELEVENLABS) {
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
      // Valid key with permission -> 400/422 (missing file); invalid/lacking speech_to_text permission -> 401/403.
      if (res.ok || res.status === 400 || res.status === 422)
        return { ok: true };
      return { ok: false, status: res.status, detail: await readError(res) };
    }

    if (provider?.type === ASR_DEEPGRAM) {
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
      // Valid key -> 400 (no audio body); invalid key -> 401.
      if (res.ok || res.status === 400) return { ok: true };
      return { ok: false, status: res.status, detail: await readError(res) };
    }

    if (provider?.type === ASR_GLADIA) {
      const base = normalizeGladiaBaseURL(provider.apiUrl);
      const res = await fetch(
        `${base}${GLADIA_PRERECORDED_PATH}/${GLADIA_PROBE_JOB_ID}`,
        {
          headers: { 'x-gladia-key': apiKey },
          signal: timeoutSignal(),
        },
      );
      // Valid key -> 404 (probe job not found, auth succeeded); invalid key -> 401.
      if (res.ok || res.status === 404) return { ok: true };
      return { ok: false, status: res.status, detail: await readError(res) };
    }

    // OpenAI-compatible
    const apiUrl = String(provider?.apiUrl ?? '').trim();
    if (!apiUrl) return { ok: false, needsConfig: true };
    const base = normalizeBaseURL(apiUrl);
    const res = await fetch(`${base}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: timeoutSignal(),
    });
    if (res.ok) return { ok: true };
    return { ok: false, status: res.status, detail: await readError(res) };
  } catch (error) {
    // Invalid Base URL (thrown by openai normalization) -> treat as config issue; others (network/timeout) -> generic failure.
    if (error instanceof Error && /base URL/i.test(error.message)) {
      return { ok: false, needsConfig: true };
    }
    return { ok: false };
  }
}

/**
 * Actionable hints for config-related error codes (design D6: new users most likely hit 4003 not activated first,
 * clear wording saves a troubleshooting round); raw server message is appended after for comparison.
 */
const TENCENT_CODE_HINTS: Record<number, string> = {
  4002: 'Authentication failed: please check if SecretID / SecretKey are correct (system clock skew over 3 minutes also causes signature failure)',
  4003: 'Service not activated: please activate "Flash Audio File Recognition" in the Tencent Cloud ASR console first',
  4004: 'Free quota exhausted: please purchase a resource pack or enable pay-as-you-go in the console',
  4005: 'Account overdue: please top up and retry',
};

/** Tencent Flash: real probe with 1s silent WAV raw bytes + full signature, judged by response code semantics. */
async function testTencentConnection(
  provider: AsrProvider,
): Promise<AsrTestResult> {
  const appid = String(provider?.appid ?? '').trim();
  const secretId = String(provider?.secretId ?? '').trim();
  const secretKey = String(provider?.secretKey ?? '').trim();
  if (!appid || !secretId || !secretKey) {
    return { ok: false, needsConfig: true };
  }

  try {
    // Map the first enabled tier using Chinese to get a real engine_type for probing (large tier also verifies large model availability).
    const engineType =
      resolveTencentEngineType(parseAsrModels(provider)[0], 'zh') || '16k_zh';
    const query = buildTencentQuery(
      buildTencentParams({
        secretId,
        engineType,
        voiceFormat: 'wav',
        timestamp: Math.floor(Date.now() / 1000),
      }),
    );
    const res = await fetch(
      `https://${TENCENT_ASR_HOST}${TENCENT_FLASH_PATH}${appid}?${query}`,
      {
        method: 'POST',
        headers: {
          Authorization: signTencentRequest(secretKey, appid, query),
          'Content-Type': 'application/octet-stream',
        },
        body: Buffer.from(buildSilentWavBase64(), 'base64'),
        signal: timeoutSignal(),
      },
    );
    let data: { code?: unknown; message?: unknown } | undefined;
    try {
      data = JSON.parse(await res.text());
    } catch {
      data = undefined;
    }
    const code = Number(data?.code);
    // 1s silence -> code 0 empty text proves credentials work (activation + auth + quota all passed).
    if (Number.isFinite(code) && code === 0) return { ok: true };
    const message = String(data?.message ?? '').trim();
    const hint = TENCENT_CODE_HINTS[code];
    const detail = hint
      ? `${hint}${message ? ` (${message})` : ''}`
      : message || undefined;
    return {
      ok: false,
      status: res.ok ? undefined : res.status,
      detail: detail
        ? `${detail}${Number.isFinite(code) ? ` (code ${code})` : ''}`
        : undefined,
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Actionable hints for config-related statuses (design D6, all observed in 2026-07):
 * 40000010 is observed before appkey validation (cannot determine appkey validity when not activated),
 * listed separately because Flash has no free trial and new users hit it most easily; 40020105/40020106 only appear after commercial activation.
 */
const ALIYUN_STATUS_HINTS: Record<number, string> = {
  40000010:
    'Service not activated or overdue: Flash Audio File Recognition is commercial-only (no free trial); please activate the commercial edition in the Aliyun Intelligent Speech Interaction console first',
  40020105:
    'Appkey does not exist: please create a project under "All Projects" in the Intelligent Speech Interaction console and copy its Appkey',
  40020106:
    'Appkey does not match account: please use an Appkey from a project created under the account owning the current AccessKey',
};

/**
 * Aliyun Flash: two-stage probe (design D6) —
 * 1) CreateToken verifies AccessKey (POP signature, cached): failure means key/signature issue, surfacing Code/Message;
 * 2) POST FlashRecognizer with 1s silent WAV raw bytes verifies appkey and activation status:
 *    both 20000000 (success) / 40270002 (vad silent, expected rejection for silence) pass.
 */
async function testAliyunConnection(
  provider: AsrProvider,
): Promise<AsrTestResult> {
  const accessKeyId = String(provider?.accessKeyId ?? '').trim();
  const accessKeySecret = String(provider?.accessKeySecret ?? '').trim();
  const appkey = String(provider?.appkey ?? '').trim();
  if (!accessKeyId || !accessKeySecret || !appkey) {
    return { ok: false, needsConfig: true };
  }

  let token: string;
  try {
    token = await getAliyunToken(accessKeyId, accessKeySecret);
  } catch (error) {
    // CreateToken failed = AccessKey/signature issue (error message already includes server Code/Message).
    return {
      ok: false,
      detail:
        error instanceof Error
          ? error.message.replace(
              /^Aliyun ASR CreateToken failed:\s*/,
              'AccessKey verification failed: ',
            )
          : undefined,
    };
  }

  try {
    const query = buildFlashQuery({ appkey, token, format: 'wav' });
    const res = await fetch(
      `https://${ALIYUN_NLS_GATEWAY_HOST}${ALIYUN_FLASH_PATH}?${query}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: Buffer.from(buildSilentWavBase64(), 'base64'),
        signal: timeoutSignal(),
      },
    );
    let data: { status?: unknown; message?: unknown } | undefined;
    try {
      data = JSON.parse(await res.text());
    } catch {
      data = undefined;
    }
    const status = Number(data?.status);
    // 20000000 success; 40270002 vad silent—expected rejection of silent probe, proving pipeline/credentials/activation.
    if (status === 20000000 || status === 40270002) return { ok: true };
    const message = String(data?.message ?? '').trim();
    const hint = ALIYUN_STATUS_HINTS[status];
    const detail = hint
      ? `${hint}${message ? ` (${message})` : ''}`
      : message || undefined;
    return {
      ok: false,
      status: res.ok ? undefined : res.status,
      detail: detail
        ? `${detail}${Number.isFinite(status) ? ` (status ${status})` : ''}`
        : undefined,
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Actionable hints for config-related error codes (design D9, all observed in 2026-07).
 * The probe cannot verify service activation/remaining quota—those issues (100007, etc.) are handled by upload error messages on first real transcription.
 */
const XFYUN_CODE_HINTS: Record<string, string> = {
  '000002':
    'APIKey does not exist or is disabled: please check the APIKey in "Service Interface Authentication Info" in the console',
  '100009': 'Signature verification failed: please check if APISecret is correct',
  '100008': 'Request timestamp expired: please check if system clock is accurate (large skew invalidates signatures)',
  '100007': 'Permission error: please confirm "Audio File Transcription Large Model" service is activated on the iFlytek Open Platform',
};

/**
 * iFlytek Large Model Transcription: probe getResult with fake orderId + full signature (design D9, zero cost—
 * no audio uploaded, no order created, no transcription duration consumed). If signature passes, business validation returns
 * `100037` (orderId is illegal) -> credentials valid; otherwise provide actionable hints based on auth error code.
 */
async function testXfyunConnection(
  provider: AsrProvider,
): Promise<AsrTestResult> {
  const appid = String(provider?.appid ?? '').trim();
  const apiKey = String(provider?.apiKey ?? '').trim();
  const apiSecret = String(provider?.apiSecret ?? '').trim();
  if (!appid || !apiKey || !apiSecret) {
    return { ok: false, needsConfig: true };
  }

  try {
    const query = buildXfyunQuery({
      appId: appid,
      accessKeyId: apiKey,
      dateTime: buildXfyunDateTime(),
      signatureRandom: buildXfyunRandom(),
      orderId: `VIDEO_DUBBING_PROBE_${Date.now()}`,
      resultType: 'transfer',
    });
    const res = await fetch(
      `https://${XFYUN_API_HOST}${XFYUN_GET_RESULT_PATH}?${query}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          signature: signXfyunRequest(apiSecret, query),
        },
        body: '{}',
        signal: timeoutSignal(),
      },
    );
    let data: { code?: unknown; descInfo?: unknown } | undefined;
    try {
      data = JSON.parse(await res.text());
    } catch {
      data = undefined;
    }
    const code = String(data?.code ?? '').trim();
    // Signature passed -> business layer reports "order does not exist/illegal" (100037/100001/100039) -> credentials valid.
    if (code === '100037' || code === '100001' || code === '100039') {
      return { ok: true };
    }
    const message = String(data?.descInfo ?? '').trim();
    const hint = XFYUN_CODE_HINTS[code];
    const detail = hint
      ? `${hint}${message ? ` (${message})` : ''}`
      : message || undefined;
    return {
      ok: false,
      status: res.ok ? undefined : res.status,
      detail: detail ? `${detail}${code ? ` (code ${code})` : ''}` : undefined,
    };
  } catch {
    return { ok: false };
  }
}
