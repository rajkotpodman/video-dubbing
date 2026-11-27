/**
 * Pure utilities (no network / fs / electron) for Azure Speech TTS, covered by `test:dubbing` unit tests.
 *
 * `speedControl='ssml'`: `speed` is converted to SSML `<prosody rate>`. This file handles
 * SSML construction and XML escaping; billing includes SSML markup characters, so `prosody` is omitted when `speed ≈ 1` to save characters.
 */

/** Supported range for Azure `prosody rate` (official docs: 0.5–2x). */
import {
  normalizeTtsVoiceMetadata,
  type TtsVoiceEntry,
} from '../../../types/ttsVoice';

export const AZURE_RATE_MIN = 0.5;
export const AZURE_RATE_MAX = 2.0;

/** Escape XML text/attributes (& < > " '). */
export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Derive `xml:lang` from a Neural voice name (`zh-CN-XiaoxiaoNeural` -> `zh-CN`);
 * non-standard names fall back to `en-US` (`lang` is only a hint; `voice name` determines the actual speaker).
 */
export function azureLangFromVoice(voice: string): string {
  const m = /^([a-z]{2,3}-[A-Za-z]{2,4})-/.exec(voice.trim());
  return m ? m[1] : 'en-US';
}

/**
 * Convert `speed` (1 = normal speed) to a `prosody rate` percentage string (`'+30%'` / `'-10%'`).
 * Clamped to the Azure-supported range; returns `null` when ≈ 1 (0% after rounding) so callers omit the `prosody` element.
 */
export function speedToAzureProsodyRate(
  speed: number | undefined,
): string | null {
  const s = Number(speed);
  if (!Number.isFinite(s) || s <= 0) return null;
  const clamped = Math.min(AZURE_RATE_MAX, Math.max(AZURE_RATE_MIN, s));
  const pct = Math.round((clamped - 1) * 100);
  if (pct === 0) return null;
  return `${pct > 0 ? '+' : ''}${pct}%`;
}

/** Build single-segment synthesis SSML (text is escaped; `prosody` element is omitted when `speed ≈ 1`). */
export function buildAzureSsml(
  text: string,
  voice: string,
  speed?: number,
): string {
  const lang = azureLangFromVoice(voice);
  const rate = speedToAzureProsodyRate(speed);
  const body = rate
    ? `<prosody rate="${rate}">${escapeXml(text)}</prosody>`
    : escapeXml(text);
  return (
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}">` +
    `<voice name="${escapeXml(voice.trim())}">${body}</voice>` +
    `</speak>`
  );
}

/**
 * The Azure portal "Endpoint" displays the generic Cognitive Services domain (`{region}.api.cognitive.*`),
 * not the TTS synthesis endpoint (`{region}.tts.speech.*`) — copying the portal URL directly results in 404.
 * Rewrite to the TTS domain based on the region prefix (one rule each for Global Azure and 21Vianet China sovereign cloud).
 */
export function normalizeAzureHost(host: string): string {
  const intl = /^([a-z0-9-]+)\.api\.cognitive\.microsoft\.com$/i.exec(host);
  if (intl) return `${intl[1]}.tts.speech.microsoft.com`;
  const cn = /^([a-z0-9-]+)\.api\.cognitive\.azure\.cn$/i.exec(host);
  if (cn) return `${cn[1]}.tts.speech.azure.cn`;
  return host;
}

/**
 * Resolve synthesis endpoint: use explicit `endpoint` if provided (for 21Vianet sovereign cloud, etc.), otherwise build from `region`;
 * portal "Endpoint" domains are automatically rewritten to TTS domains, and the path is normalized to end with `/cognitiveservices/v1`
 * (users may paste either a bare domain or a full path).
 */
export function buildAzureEndpoint(
  region: string | undefined,
  endpoint?: string,
): string {
  const explicit = endpoint?.trim();
  if (explicit) {
    let parsed: URL;
    try {
      parsed = new URL(explicit);
    } catch {
      throw new Error(
        'Azure TTS: endpoint must start with http:// or https://',
      );
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error(
        'Azure TTS: endpoint must start with http:// or https://',
      );
    }
    parsed.hostname = normalizeAzureHost(parsed.hostname);
    let path = parsed.pathname.replace(/\/+$/, '');
    if (!/\/cognitiveservices\/v1$/i.test(path)) {
      path = `${path}/cognitiveservices/v1`;
    }
    parsed.pathname = path;
    parsed.hash = '';
    parsed.search = '';
    return parsed.toString();
  }
  const r = region?.trim();
  if (!r) throw new Error('Azure TTS: region is required');
  return `https://${r}.tts.speech.microsoft.com/cognitiveservices/v1`;
}

/** Voice list endpoint: same origin as synthesis endpoint, with path replaced by `/cognitiveservices/voices/list`. */
export function buildAzureVoicesListURL(
  region: string | undefined,
  endpoint?: string,
): string {
  return buildAzureEndpoint(region, endpoint).replace(
    /\/cognitiveservices\/v1$/i,
    '/cognitiveservices/voices/list',
  );
}

/**
 * Map `voices/list` response -> `[{id, name}]`: `id` uses `ShortName` (voice name for synthesis),
 * `name` uses localized name + locale (e.g. `Xiaoxiao (zh-CN)`); skip malformed entries.
 */
export function mapAzureVoices(raw: unknown): TtsVoiceEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: TtsVoiceEntry[] = [];
  for (const v of raw) {
    const id = String((v as { ShortName?: unknown })?.ShortName ?? '').trim();
    if (!id) continue;
    const local = String(
      (v as { LocalName?: unknown })?.LocalName ??
        (v as { DisplayName?: unknown })?.DisplayName ??
        '',
    ).trim();
    const locale = String((v as { Locale?: unknown })?.Locale ?? '').trim();
    const name = local ? (locale ? `${local} (${locale})` : local) : id;
    out.push({
      id,
      name,
      ...normalizeTtsVoiceMetadata({
        lang: locale,
        gender: v?.Gender,
        styles: v?.StyleList,
      }),
    });
  }
  return out;
}
