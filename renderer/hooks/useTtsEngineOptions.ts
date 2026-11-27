/**
 * TTS engine candidates (unified shape for local models and cloud provider instances):
 * Shared loading logic for the dubbing workbench and new task wizard (extracted from useDubbing).
 */
import { useState, useCallback, useEffect } from 'react';
import {
  getTtsProviderType,
  isTtsProviderConfigured,
  resolveTtsVoiceLabel,
  parseTtsVoices,
} from '../../types/ttsProvider';
import {
  normalizeTtsVoiceMetadata,
  parseTtsVoiceMetadata,
  type TtsVoiceMetadata,
} from '../../types/ttsVoice';
import type { DubbingEngineSelection } from '../../types/dubbing';

export interface DubbingEngineOption {
  key: string; // local:<modelId> | cloud:<providerId>
  kind: 'local' | 'cloud';
  label: string;
  /** Local = installed; Cloud = configured (isTtsProviderConfigured, all required fields ready). */
  ready: boolean;
  /** Label for unstable channels such as Edge. */
  unstable?: boolean;
  /** Cloud provider type id (billing basis hints vary by provider type). */
  providerType?: string;
  /** Voice-cloning engine (zipvoice): voice pool = My Voices; shows onboarding prompt when empty. */
  cloneOnly?: boolean;
  voices: Array<{ id: string; label: string } & TtsVoiceMetadata>;
  defaultVoiceId?: string;
}

export function parseEngineKey(key: string): DubbingEngineSelection | null {
  if (key.startsWith('local:')) {
    return { kind: 'local', modelId: key.slice('local:'.length) };
  }
  if (key.startsWith('cloud:')) {
    return { kind: 'cloud', providerId: key.slice('cloud:'.length) };
  }
  return null;
}

export async function loadTtsEngineOptions(): Promise<DubbingEngineOption[]> {
  const opts: DubbingEngineOption[] = [];
  // Cloned voice list: zipvoice voice pool + cloud cloned voices (Volcengine/ElevenLabs) injected into matching instances.
  let clonedVoices: Array<{
    id: string;
    name: string;
    engine: string;
    language?: 'zh' | 'en';
    speakerId?: string;
    providerId?: string;
    trainStatus?: string;
  }> = [];
  try {
    const r = await window.ipc.invoke('voiceClone:list');
    if (r?.success) clonedVoices = r.data ?? [];
  } catch {
    /* ignore */
  }
  try {
    const status = await window.ipc.invoke('getTtsModelStatus');
    for (const m of status?.models ?? []) {
      const voices = m.cloneOnly
        ? clonedVoices
            .filter((v) => v.engine === 'zipvoice')
            .map((v) => ({ id: v.id, label: v.name, lang: v.language }))
        : (m.voices ?? []).map((v: any) => ({
            id: v.id,
            label: v.label,
            ...normalizeTtsVoiceMetadata(v),
          }));
      opts.push({
        key: `local:${m.id}`,
        kind: 'local',
        label: m.displayName ?? m.id,
        ready: status.engineInstalled === true && m.installed === true,
        cloneOnly: !!m.cloneOnly,
        voices,
        defaultVoiceId: m.cloneOnly ? voices[0]?.id : m.defaultVoiceId,
      });
    }
  } catch (e) {
    console.error('load tts models failed:', e);
  }
  try {
    const providers = (await window.ipc.invoke('getTtsProviders')) ?? [];
    for (const p of providers) {
      const metadata = parseTtsVoiceMetadata(p.voiceMetadata);
      const voices: DubbingEngineOption['voices'] = parseTtsVoices(p).map(
        (v: string) => ({
          id: v,
          // Map unreadable voice_id providers (ElevenLabs) to display names.
          label: resolveTtsVoiceLabel(p, v),
          ...normalizeTtsVoiceMetadata({
            ...metadata[v],
            lang:
              metadata[v]?.lang ??
              (p.type === 'edge' || p.type === 'azureSpeech'
                ? /^([a-z]{2,3}-[A-Za-z]{2,4})-/.exec(v)?.[1]
                : undefined),
          }),
        }),
      );
      // Append ready cloud cloned voices bound to this instance (Volcengine S_ slot / EL voice_id) into the voice pool.
      for (const cv of clonedVoices) {
        if (
          cv.engine !== 'zipvoice' &&
          cv.providerId === p.id &&
          cv.trainStatus === 'ready' &&
          cv.speakerId
        ) {
          const existing = voices.findIndex(
            (voice) => voice.id === cv.speakerId,
          );
          const entry = {
            id: cv.speakerId,
            label: cv.name,
            lang: cv.language,
          };
          if (existing >= 0)
            voices[existing] = { ...voices[existing], ...entry };
          else voices.push(entry);
        }
      }
      opts.push({
        key: `cloud:${p.id}`,
        kind: 'cloud',
        label: p.name,
        // Only selectable when all required fields are ready (partially configured branded instances must not appear in dropdown).
        ready: isTtsProviderConfigured(p),
        unstable: getTtsProviderType(p.type)?.unstable,
        providerType: p.type,
        voices,
        defaultVoiceId: voices[0]?.id,
      });
    }
  } catch (e) {
    console.error('load tts providers failed:', e);
  }
  return opts;
}

export function useTtsEngineOptions() {
  const [engineOptions, setEngineOptions] = useState<DubbingEngineOption[]>([]);
  const refreshEngines = useCallback(async () => {
    setEngineOptions(await loadTtsEngineOptions());
  }, []);
  useEffect(() => {
    refreshEngines();
  }, [refreshEngines]);
  return { engineOptions, refreshEngines };
}
