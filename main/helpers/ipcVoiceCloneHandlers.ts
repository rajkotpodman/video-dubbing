import { dialogWindow } from '../automation/events';
import { ipcMain } from '../automation/handlers';
/**
 * Voice clone IPC (voiceClone: namespace): invoke uniformly returns `{success, data?, error?}`
 * (mirroring ipcDubbingHandlers). Analysis sessions (frame-level data) stay in main memory;
 * only session IDs and lightweight views cross IPC, and disposeAnalysis frees them when the
 * wizard closes or the source changes.
 */
import { BrowserWindow, dialog, systemPreferences } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { logMessage } from './storeManager';
import { ensureTempDir } from './fileUtils';
import { TaskCancelledError } from './taskContext';
import { parseSubtitleCues, detectSubtitleFormat } from './subtitleFormats';
import {
  analyzeCloneSource,
  analysisView,
  denoiseRangePreview,
  getCloneAnalysisSession,
  disposeCloneAnalysisSession,
  inspectCloneRange,
  prepareCloneReference,
} from './voiceClone/cloneAudioPipeline';
import { transcribeReferenceRange } from './voiceClone/referenceTranscriber';
import {
  getClonedVoices,
  getClonedVoiceById,
  getClonedVoiceDir,
  newClonedVoiceId,
  removeClonedVoice,
  renameClonedVoice,
  saveClonedVoice,
} from './voiceClone/voiceCloneManager';
import { previewVoice } from './dubbing/dubbingProcessor';
import { getTtsProviderById, getTtsProviders } from './ttsProviderManager';
import {
  trainVolcCloneVoice,
  queryVolcCloneStatus,
} from '../service/tts/volcengineVoiceClone';
import {
  addElevenVoice,
  deleteElevenVoice,
  listElevenClonedVoices,
} from '../service/tts/elevenlabsVoiceClone';
import {
  CLONE_TARGET_RANGES,
  SVOICE_EXT,
  buildSvoicePackage,
  dominantTextLanguage,
  parseSvoicePackage,
  type ClonedVoice,
  type VoiceCloneEngine,
} from '../../types/voiceClone';
import {
  TTS_ELEVENLABS,
  TTS_VOLCENGINE,
  isTtsProviderConfigured,
} from '../../types/ttsProvider';

interface VoiceCloneResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  cancelled?: boolean;
}

function fail(error: unknown): VoiceCloneResponse {
  if (error instanceof TaskCancelledError) {
    return { success: true, cancelled: true };
  }
  return {
    success: false,
    error: error instanceof Error ? error.message : String(error),
  };
}

/** Local model ID for cloned voices (zipvoice bilingual cloning). */
const ZIPVOICE_MODEL_ID = 'zipvoice-distill-zh-en';

/** Volcengine training polling: 3s x 30 ~= 90s; times out non-blocking with status "training". */
const VOLC_POLL_INTERVAL_MS = 3000;
const VOLC_POLL_MAX_TRIES = 30;

/** Fixed preview sample text by voice language. */
function sampleText(language: 'zh' | 'en'): string {
  return language === 'en'
    ? 'Hello, this is my cloned voice. Nice to meet you.'
    : '\u4f60\u597d\uff0c\u8fd9\u662f\u6211\u7684\u514b\u9686\u97f3\u8272\uff0c\u5f88\u9ad8\u5174\u8ba4\u8bc6\u4f60\u3002';
}

/** Create or regenerate a preview sample: synthesize via previewVoice to a temp wav, then archive in the voice directory. */
async function synthesizeSampleFor(voice: ClonedVoice): Promise<string> {
  // Cloud clones (Volcengine/ElevenLabs) use the corresponding provider channel + cloud voice ID; zipvoice runs locally.
  const r =
    voice.engine !== 'zipvoice'
      ? await previewVoice(
          { kind: 'cloud', providerId: voice.providerId! },
          voice.speakerId!,
          sampleText(voice.language),
          { language: voice.language },
        )
      : await previewVoice(
          { kind: 'local', modelId: ZIPVOICE_MODEL_ID },
          voice.id,
          sampleText(voice.language),
          { language: voice.language },
        );
  const dest = path.join(getClonedVoiceDir(voice.id), 'sample.wav');
  fs.copyFileSync(r.wavPath, dest);
  try {
    fs.unlinkSync(r.wavPath);
  } catch {
    /* ignore */
  }
  return dest;
}

/** Pre-check ElevenLabs clone provider (synthesis API key is also the clone key). */
function requireElevenCloneProvider(providerId: string | undefined) {
  const provider = getTtsProviderById(providerId);
  if (!provider || provider.type !== TTS_ELEVENLABS) {
    throw new Error('Please configure an ElevenLabs provider on the Dubbing Services page first');
  }
  if (!isTtsProviderConfigured(provider)) {
    throw new Error('ElevenLabs provider is incomplete; please provide the API Key first');
  }
  return provider;
}

/** Pre-check Volcengine clone provider: requires both synthesis key and training credentials. */
function requireVolcCloneProvider(providerId: string | undefined) {
  const provider = getTtsProviderById(providerId);
  if (!provider || provider.type !== TTS_VOLCENGINE) {
    throw new Error('Please configure a Volcengine Doubao provider on the Dubbing Services page first');
  }
  if (!String(provider.apiKey ?? '').trim()) {
    throw new Error('Doubao provider is missing the synthesis API Key; please complete configuration first');
  }
  if (
    !String(provider.appId ?? '').trim() ||
    !String(provider.accessToken ?? '').trim()
  ) {
    throw new Error(
      'Doubao Voice Cloning: Missing training credentials. Please enter APP ID and Access Token in the Doubao provider on the Dubbing Services page',
    );
  }
  return provider;
}

/** Poll training status until ready, failed, or timed out (remaining training count is returned with the last response). */
async function pollVolcTraining(
  provider: ReturnType<typeof requireVolcCloneProvider>,
  speakerId: string,
): Promise<{
  state: 'ready' | 'training' | 'failed';
  trainingTimesLeft: number | null;
}> {
  let trainingTimesLeft: number | null = null;
  for (let i = 0; i < VOLC_POLL_MAX_TRIES; i += 1) {
    await new Promise((r) => setTimeout(r, VOLC_POLL_INTERVAL_MS));
    try {
      const r = await queryVolcCloneStatus(provider, speakerId);
      if (r.trainingTimesLeft != null) trainingTimesLeft = r.trainingTimesLeft;
      if (r.state !== 'training') return { state: r.state, trainingTimesLeft };
    } catch (e) {
      logMessage(`volc clone status poll failed: ${e}`, 'warning');
    }
  }
  return { state: 'training', trainingTimesLeft };
}

export function setupVoiceCloneHandlers(mainWindow: BrowserWindow) {
  // Pick source media for voice cloning (audio or video file).
  ipcMain.handle('voiceClone:pickSource', async () => {
    const result = await dialog.showOpenDialog(dialogWindow(mainWindow), {
      properties: ['openFile'],
      filters: [
        {
          name: 'Audio/Video',
          extensions: [
            'mp3',
            'wav',
            'm4a',
            'flac',
            'aac',
            'ogg',
            'opus',
            'mp4',
            'mkv',
            'avi',
            'mov',
            'webm',
            'flv',
            'ts',
          ],
        },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, cancelled: true };
    }
    return { success: true, data: result.filePaths[0] };
  });

  // Pre-request microphone permission (darwin TCC prompt; other platforms pass through directly).
  ipcMain.handle('voiceClone:requestMicAccess', async () => {
    if (process.platform !== 'darwin') return { success: true, data: true };
    try {
      const status = systemPreferences.getMediaAccessStatus('microphone');
      if (status === 'granted') return { success: true, data: true };
      const granted = await systemPreferences.askForMediaAccess('microphone');
      return { success: true, data: granted };
    } catch (error) {
      logMessage(`voiceClone mic access failed: ${error}`, 'warning');
      return { success: true, data: false };
    }
  });

  // Save wizard recording to disk: webm/opus bytes -> temp dir, returning path as analysis sourcePath.
  ipcMain.handle(
    'voiceClone:saveRecording',
    async (
      _event,
      { buffer }: { buffer: ArrayBuffer | Uint8Array },
    ): Promise<VoiceCloneResponse> => {
      try {
        if (!buffer || buffer.byteLength === 0) {
          return { success: false, error: 'Recording data is empty, please try again' };
        }
        // Main-process hard cap: max recording duration (5 min) is enforced by a renderer timer;
        // derive a byte cap from the webm/opus bitrate ceiling (~64kbps x 300s ~= 2.4MB,
        // relaxed to 50MB for high-bitrate implementations) to prevent oversized disk writes.
        const MAX_RECORDING_BYTES = 50 * 1024 * 1024;
        if (buffer.byteLength > MAX_RECORDING_BYTES) {
          return {
            success: false,
            error: 'Recording data exceeds the size limit; please shorten the recording and try again',
          };
        }
        const dir = path.join(ensureTempDir(), 'voice-clone');
        fs.mkdirSync(dir, { recursive: true });
        const dest = path.join(dir, `rec-${Date.now()}.webm`);
        fs.writeFileSync(
          dest,
          buffer instanceof Uint8Array ? buffer : Buffer.from(buffer),
        );
        return { success: true, data: dest };
      } catch (error) {
        logMessage(`voiceClone saveRecording failed: ${error}`, 'error');
        return fail(error);
      }
    },
  );

  // Analyze source media: 16k copy + VAD speech segments + frame analysis + recommended range (session stays in main).
  ipcMain.handle(
    'voiceClone:analyze',
    async (
      _event,
      { sourcePath, engine }: { sourcePath: string; engine: VoiceCloneEngine },
    ): Promise<VoiceCloneResponse> => {
      try {
        if (!sourcePath || !fs.existsSync(sourcePath)) {
          return { success: false, error: 'Source media file does not exist' };
        }
        const session = await analyzeCloneSource(sourcePath, engine, {
          tempDir: path.join(ensureTempDir(), 'voice-clone'),
        });
        return {
          success: true,
          data: { analysisId: session.id, ...analysisView(session) },
        };
      } catch (error) {
        logMessage(`voiceClone analyze failed: ${error}`, 'error');
        return fail(error);
      }
    },
  );

  // Selection quality check (in-memory only, debounced while dragging the selection).
  ipcMain.handle(
    'voiceClone:inspectRange',
    async (
      _event,
      {
        analysisId,
        startMs,
        endMs,
        engine,
      }: {
        analysisId: string;
        startMs: number;
        endMs: number;
        engine: VoiceCloneEngine;
      },
    ): Promise<VoiceCloneResponse> => {
      const session = getCloneAnalysisSession(analysisId);
      if (!session) {
        return { success: false, error: 'Analysis session has expired, please select the source media again' };
      }
      try {
        const report = inspectCloneRange(
          session,
          startMs,
          endMs,
          CLONE_TARGET_RANGES[engine],
        );
        return { success: true, data: { report } };
      } catch (error) {
        return fail(error);
      }
    },
  );

  // Selection denoise preview (Step 2 instant feedback: slice selection -> gtcrn -> temp wav for media:// playback).
  ipcMain.handle(
    'voiceClone:denoisePreview',
    async (
      _event,
      {
        analysisId,
        startMs,
        endMs,
      }: { analysisId: string; startMs: number; endMs: number },
    ): Promise<VoiceCloneResponse> => {
      const session = getCloneAnalysisSession(analysisId);
      if (!session) {
        return { success: false, error: 'Analysis session has expired, please select the source media again' };
      }
      try {
        const r = await denoiseRangePreview(session, startMs, endMs);
        return { success: true, data: r };
      } catch (error) {
        logMessage(`voiceClone denoise preview failed: ${error}`, 'warning');
        return fail(error);
      }
    },
  );

  // In-flight selection transcription AbortControllers (keyed by analysisId); aborted on dispose or re-transcribe.
  const rangeTranscribeAborts = new Map<string, AbortController>();

  // Auto-transcribe selection reference text (local cascade -> cloud ASR -> fallback to manual if unavailable).
  ipcMain.handle(
    'voiceClone:transcribeRange',
    async (
      _event,
      {
        analysisId,
        startMs,
        endMs,
        language,
      }: {
        analysisId: string;
        startMs: number;
        endMs: number;
        language: 'zh' | 'en';
      },
    ): Promise<VoiceCloneResponse> => {
      const session = getCloneAnalysisSession(analysisId);
      if (!session) {
        return { success: false, error: 'Analysis session has expired, please select the source media again' };
      }
      // Re-transcribing within the same session: abort the previous round first to avoid stale requests.
      rangeTranscribeAborts.get(analysisId)?.abort();
      const ac = new AbortController();
      rangeTranscribeAborts.set(analysisId, ac);
      try {
        const r = await transcribeReferenceRange(
          session.analysisWavPath,
          startMs,
          endMs,
          language,
          ac.signal,
        );
        return { success: true, data: r };
      } catch (error) {
        if (error instanceof TaskCancelledError || ac.signal.aborted) {
          return { success: false, error: 'cancelled' };
        }
        logMessage(`voiceClone transcribe failed: ${error}`, 'warning');
        return fail(error);
      } finally {
        if (rangeTranscribeAborts.get(analysisId) === ac) {
          rangeTranscribeAborts.delete(analysisId);
        }
      }
    },
  );

  // Subtitle cue list (for line-based selection from Recent Tasks).
  ipcMain.handle(
    'voiceClone:subtitleCues',
    async (
      _event,
      { subtitlePath }: { subtitlePath: string },
    ): Promise<VoiceCloneResponse> => {
      try {
        if (!subtitlePath || !fs.existsSync(subtitlePath)) {
          return { success: false, error: 'Subtitle file does not exist' };
        }
        const content = fs.readFileSync(subtitlePath, 'utf-8');
        const cues = parseSubtitleCues(
          content,
          detectSubtitleFormat(subtitlePath),
        ).map((c) => ({
          startMs: c.startMs,
          endMs: c.endMs,
          text: c.text.replace(/\n+/g, ' ').trim(),
        }));
        return { success: true, data: cues };
      } catch (error) {
        return fail(error);
      }
    },
  );

  // Extract subtitle text within the selection time window (to pre-fill reference text from Recent Tasks).
  ipcMain.handle(
    'voiceClone:subtitleTextForRange',
    async (
      _event,
      {
        subtitlePath,
        startMs,
        endMs,
      }: { subtitlePath: string; startMs: number; endMs: number },
    ): Promise<VoiceCloneResponse> => {
      try {
        if (!subtitlePath || !fs.existsSync(subtitlePath)) {
          return { success: false, error: 'Subtitle file does not exist' };
        }
        const content = fs.readFileSync(subtitlePath, 'utf-8');
        const cues = parseSubtitleCues(
          content,
          detectSubtitleFormat(subtitlePath),
        );
        const text = cues
          .filter((c) => c.endMs > startMs && c.startMs < endMs)
          .map((c) => c.text.replace(/\n+/g, ' ').trim())
          .filter(Boolean)
          .join(' ');
        return { success: true, data: text };
      } catch (error) {
        return fail(error);
      }
    },
  );

  // Create cloned voice: finalize reference audio -> (Volcengine: upload, train & poll) -> persist ->
  // synthesize preview sample (failure does not block creation).
  ipcMain.handle(
    'voiceClone:create',
    async (
      _event,
      {
        analysisId,
        startMs,
        endMs,
        engine,
        language,
        name,
        refText,
        localDenoise,
        volc,
        eleven,
      }: {
        analysisId: string;
        startMs: number;
        endMs: number;
        engine: VoiceCloneEngine;
        language: 'zh' | 'en';
        name: string;
        refText: string;
        /** zipvoice: local denoising (gtcrn; reduces similarity, recommended for noisy warning-grade sources). */
        localDenoise?: boolean;
        /** Volcengine parameters (required when engine='volcengine'). */
        volc?: {
          providerId: string;
          speakerId: string;
          denoise?: boolean;
          mss?: boolean;
        };
        /** ElevenLabs parameters (required when engine='elevenlabs'). */
        eleven?: {
          providerId: string;
          /** Server-side background noise removal (remove_background_noise). */
          removeNoise?: boolean;
        };
      },
    ): Promise<VoiceCloneResponse> => {
      const session = getCloneAnalysisSession(analysisId);
      if (!session) {
        return { success: false, error: 'Analysis session has expired, please select the source media again' };
      }
      if (engine === 'zipvoice' && !refText?.trim()) {
        return { success: false, error: 'Please enter the reference text (matching the recording content)' };
      }
      if (engine === 'volcengine') {
        if (!volc?.speakerId?.trim().startsWith('S_')) {
          return {
            success: false,
            error: 'Please enter a valid voice slot ID (starting with S_, visible after purchasing in the console)',
          };
        }
      }
      let dir: string | null = null;
      try {
        // Pre-validate cloud credentials (no disk writes on failure).
        const volcProvider =
          engine === 'volcengine'
            ? requireVolcCloneProvider(volc!.providerId)
            : null;
        const elevenProvider =
          engine === 'elevenlabs'
            ? requireElevenCloneProvider(eleven?.providerId)
            : null;

        const target = CLONE_TARGET_RANGES[engine];
        const id = newClonedVoiceId();
        dir = getClonedVoiceDir(id);
        const { refWavPath, report } = await prepareCloneReference(
          session,
          startMs,
          endMs,
          target,
          path.join(dir, 'ref.wav'),
          // Local denoising is only used by zipvoice (Volcengine has a server-side denoise toggle).
          { denoise: engine === 'zipvoice' && !!localDenoise },
        );
        if (report.issues.some((i) => i.severity === 'error')) {
          fs.rmSync(dir, { recursive: true, force: true });
          return {
            success: false,
            error: 'Not enough clear speech in the selection, please adjust the selection',
          };
        }

        const voice: ClonedVoice = {
          id,
          name: name?.trim() || `My Voice ${getClonedVoices().length + 1}`,
          engine,
          // zipvoice: refText is the transcript of refAudio, so trust its detected language
          // (cross-language speed compensation relies on this and is more reliable than user dropdown); Volcengine uses explicit selection.
          language:
            engine === 'zipvoice' && refText?.trim()
              ? dominantTextLanguage(refText)
              : language,
          refWavPath,
          refText: refText?.trim() || undefined,
          quality: report,
          sourceFile: session.sourcePath,
          createdAt: Date.now(),
        };

        if (engine === 'volcengine' && volcProvider) {
          // Upload & train: any failure fails the whole operation (no partial record); poll timeout saves with status "training".
          const speakerId = volc!.speakerId.trim();
          voice.speakerId = speakerId;
          voice.providerId = String(volcProvider.id);
          await trainVolcCloneVoice(volcProvider, {
            speakerId,
            refWavPath,
            language,
            options: { denoise: volc?.denoise, mss: volc?.mss },
          });
          const { state, trainingTimesLeft } = await pollVolcTraining(
            volcProvider,
            speakerId,
          );
          voice.trainStatus = state === 'failed' ? 'failed' : state;
          if (trainingTimesLeft != null) {
            voice.volcTrainingTimesLeft = trainingTimesLeft;
          }
          if (state === 'failed') {
            voice.trainError = 'Server-side training failed; please try another source or enable noise reduction';
          }
        }

        if (engine === 'elevenlabs' && elevenProvider) {
          // Instant Voice Cloning (IVC): upload returns voice_id immediately with no training poll.
          voice.speakerId = await addElevenVoice(elevenProvider, {
            name: voice.name,
            refWavPath,
            removeNoise: eleven?.removeNoise,
          });
          voice.providerId = String(elevenProvider.id);
          voice.trainStatus = 'ready';
        }

        saveClonedVoice(voice);

        // Best-effort preview sample: missing model, ongoing training, or synthesis failure does not block creation (retryable in panel).
        if (engine === 'zipvoice' || voice.trainStatus === 'ready') {
          try {
            voice.sampleWavPath = await synthesizeSampleFor(voice);
            saveClonedVoice(voice);
          } catch (e) {
            logMessage(`voiceClone sample synth failed: ${e}`, 'warning');
          }
        }
        return { success: true, data: voice };
      } catch (error) {
        if (dir) {
          try {
            fs.rmSync(dir, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        }
        logMessage(`voiceClone create failed: ${error}`, 'error');
        return fail(error);
      }
    },
  );

  // Manually refresh Volcengine training status (for voices in training; generates preview sample once ready).
  ipcMain.handle(
    'voiceClone:volcRefreshStatus',
    async (_event, { id }: { id: string }): Promise<VoiceCloneResponse> => {
      const voice = getClonedVoiceById(id);
      if (!voice || voice.engine !== 'volcengine' || !voice.speakerId) {
        return { success: false, error: 'Cloned voice does not exist' };
      }
      try {
        const provider = requireVolcCloneProvider(voice.providerId);
        const { state, trainingTimesLeft } = await queryVolcCloneStatus(
          provider,
          voice.speakerId,
        );
        const updated: ClonedVoice = {
          ...voice,
          trainStatus: state,
          ...(trainingTimesLeft != null
            ? { volcTrainingTimesLeft: trainingTimesLeft }
            : {}),
          trainError:
            state === 'failed'
              ? 'Server-side training failed; please try another source or enable noise reduction'
              : undefined,
        };
        if (state === 'ready' && !updated.sampleWavPath) {
          try {
            updated.sampleWavPath = await synthesizeSampleFor(updated);
          } catch (e) {
            logMessage(`voiceClone sample synth failed: ${e}`, 'warning');
          }
        }
        saveClonedVoice(updated);
        return { success: true, data: updated };
      } catch (error) {
        return fail(error);
      }
    },
  );

  // Re-upload after Volcengine training failure (reuses finalized reference audio to retrain the same slot).
  ipcMain.handle(
    'voiceClone:volcRetrain',
    async (
      _event,
      { id, denoise, mss }: { id: string; denoise?: boolean; mss?: boolean },
    ): Promise<VoiceCloneResponse> => {
      const voice = getClonedVoiceById(id);
      if (
        !voice ||
        voice.engine !== 'volcengine' ||
        !voice.speakerId ||
        !voice.refWavPath ||
        !fs.existsSync(voice.refWavPath)
      ) {
        return { success: false, error: 'Cloned voice does not exist or reference audio is missing' };
      }
      try {
        const provider = requireVolcCloneProvider(voice.providerId);
        await trainVolcCloneVoice(provider, {
          speakerId: voice.speakerId,
          refWavPath: voice.refWavPath,
          language: voice.language,
          options: { denoise, mss },
        });
        const { state, trainingTimesLeft } = await pollVolcTraining(
          provider,
          voice.speakerId,
        );
        const updated: ClonedVoice = {
          ...voice,
          trainStatus: state === 'failed' ? 'failed' : state,
          ...(trainingTimesLeft != null
            ? { volcTrainingTimesLeft: trainingTimesLeft }
            : {}),
          trainError:
            state === 'failed'
              ? 'Server-side training failed; please try another source or enable noise reduction'
              : undefined,
        };
        if (state === 'ready' && !updated.sampleWavPath) {
          try {
            updated.sampleWavPath = await synthesizeSampleFor(updated);
          } catch (e) {
            logMessage(`voiceClone sample synth failed: ${e}`, 'warning');
          }
        }
        saveClonedVoice(updated);
        return { success: true, data: updated };
      } catch (error) {
        return fail(error);
      }
    },
  );

  // List cloned voices.
  ipcMain.handle('voiceClone:list', async (): Promise<VoiceCloneResponse> => {
    return { success: true, data: getClonedVoices() };
  });

  // Rename cloned voice.
  ipcMain.handle(
    'voiceClone:rename',
    async (
      _event,
      { id, name }: { id: string; name: string },
    ): Promise<VoiceCloneResponse> => {
      try {
        return { success: true, data: renameClonedVoice(id, name) };
      } catch (error) {
        return fail(error);
      }
    },
  );

  // Delete cloned voice (store record + voice directory).
  ipcMain.handle(
    'voiceClone:remove',
    async (
      _event,
      { id, removeCloud }: { id: string; removeCloud?: boolean },
    ): Promise<VoiceCloneResponse> => {
      try {
        const voice = getClonedVoiceById(id);
        // ElevenLabs cloud voices are account assets: delete locally by default (can be re-linked anytime);
        // only attempt best-effort cloud deletion when explicitly checked (cloud failure does not block local deletion).
        if (removeCloud && voice?.engine === 'elevenlabs' && voice.speakerId) {
          const provider = getTtsProviderById(voice.providerId);
          if (provider?.type === TTS_ELEVENLABS) {
            await deleteElevenVoice(provider, voice.speakerId);
          }
        }
        removeClonedVoice(id);
        return { success: true, data: true };
      } catch (error) {
        return fail(error);
      }
    },
  );

  // List cloud cloned voices (ElevenLabs: category==='cloned'; already-linked local ones are marked linked).
  ipcMain.handle(
    'voiceClone:listCloudVoices',
    async (
      _event,
      { providerId }: { providerId: string },
    ): Promise<VoiceCloneResponse> => {
      try {
        const provider = requireElevenCloneProvider(providerId);
        const cloud = await listElevenClonedVoices(provider);
        const linked = new Set(
          getClonedVoices()
            .filter((v) => v.engine === 'elevenlabs' && v.speakerId)
            .map((v) => v.speakerId as string),
        );
        return {
          success: true,
          data: cloud.map((v) => ({ ...v, linked: linked.has(v.id) })),
        };
      } catch (error) {
        return fail(error);
      }
    },
  );

  // Link a cloud cloned voice: ElevenLabs is ready immediately; Volcengine checks status first (existence + live state).
  ipcMain.handle(
    'voiceClone:linkCloudVoice',
    async (
      _event,
      {
        engine,
        providerId,
        speakerId,
        name,
        language,
      }: {
        engine: 'volcengine' | 'elevenlabs';
        providerId: string;
        speakerId: string;
        name?: string;
        language: 'zh' | 'en';
      },
    ): Promise<VoiceCloneResponse> => {
      try {
        const cloudId = String(speakerId ?? '').trim();
        if (!cloudId) {
          return { success: false, error: 'Please enter a cloud voice ID' };
        }
        const dup = getClonedVoices().find(
          (v) => v.engine === engine && v.speakerId === cloudId,
        );
        if (dup) {
          return {
            success: false,
            error: `This cloud voice is already in the local list (${dup.name})`,
          };
        }

        const voice: ClonedVoice = {
          id: newClonedVoiceId(),
          name: name?.trim() || cloudId,
          engine,
          language,
          speakerId: cloudId,
          createdAt: Date.now(),
        };

        if (engine === 'elevenlabs') {
          const provider = requireElevenCloneProvider(providerId);
          voice.providerId = String(provider.id);
          voice.trainStatus = 'ready';
        } else {
          if (!cloudId.startsWith('S_')) {
            return {
              success: false,
              error: 'Please enter a valid voice slot ID (starting with S_)',
            };
          }
          const provider = requireVolcCloneProvider(providerId);
          voice.providerId = String(provider.id);
          // Status check and existence probe: missing/unauthorized throws a targeted error without creating a local record.
          const status = await queryVolcCloneStatus(provider, cloudId);
          voice.trainStatus =
            status.state === 'failed' ? 'failed' : status.state;
          if (status.trainingTimesLeft != null) {
            voice.volcTrainingTimesLeft = status.trainingTimesLeft;
          }
        }

        saveClonedVoice(voice);

        if (voice.trainStatus === 'ready') {
          try {
            voice.sampleWavPath = await synthesizeSampleFor(voice);
            saveClonedVoice(voice);
          } catch (e) {
            logMessage(`voiceClone link sample synth failed: ${e}`, 'warning');
          }
        }
        return { success: true, data: voice };
      } catch (error) {
        logMessage(`voiceClone linkCloudVoice failed: ${error}`, 'error');
        return fail(error);
      }
    },
  );

  // Regenerate preview sample (panel action; retry entry when creation-time synthesis failed).
  ipcMain.handle(
    'voiceClone:regenerateSample',
    async (_event, { id }: { id: string }): Promise<VoiceCloneResponse> => {
      const voice = getClonedVoiceById(id);
      if (!voice) return { success: false, error: 'Cloned voice does not exist' };
      try {
        const updated = {
          ...voice,
          sampleWavPath: undefined as string | undefined,
        };
        updated.sampleWavPath = await synthesizeSampleFor(voice);
        saveClonedVoice(updated);
        return { success: true, data: updated };
      } catch (error) {
        return fail(error);
      }
    },
  );

  // Dispose analysis session (wizard closed / source changed); also aborts any in-flight selection transcription.
  ipcMain.handle(
    'voiceClone:disposeAnalysis',
    async (
      _event,
      { analysisId }: { analysisId: string },
    ): Promise<VoiceCloneResponse> => {
      rangeTranscribeAborts.get(analysisId)?.abort();
      rangeTranscribeAborts.delete(analysisId);
      disposeCloneAnalysisSession(analysisId);
      return { success: true, data: true };
    },
  );

  // Export voice (.svoice single file: metadata + reference text + wav base64).
  ipcMain.handle(
    'voiceClone:export',
    async (
      _event,
      { id, outputPath }: { id: string; outputPath?: string },
    ): Promise<VoiceCloneResponse> => {
      const voice = getClonedVoiceById(id);
      if (!voice) return { success: false, error: 'Cloned voice does not exist' };
      try {
        const result = outputPath
          ? { canceled: false, filePath: outputPath }
          : await dialog.showSaveDialog(dialogWindow(mainWindow), {
              defaultPath: `${voice.name}.${SVOICE_EXT}`,
              filters: [
                { name: 'Video Dubbing Voice', extensions: [SVOICE_EXT] },
              ],
            });
        if (result.canceled || !result.filePath) {
          return { success: false, cancelled: true };
        }
        const readB64 = (p?: string) =>
          p && fs.existsSync(p)
            ? fs.readFileSync(p).toString('base64')
            : undefined;
        const pkg = buildSvoicePackage(
          voice,
          readB64(voice.refWavPath),
          readB64(voice.sampleWavPath),
        );
        fs.writeFileSync(result.filePath, JSON.stringify(pkg), {
          flag: outputPath ? 'wx' : 'w',
        });
        return { success: true, data: result.filePath };
      } catch (error) {
        logMessage(`voiceClone export failed: ${error}`, 'error');
        return fail(error);
      }
    },
  );

  // Import voice (generates new id without overwriting existing ones; Volcengine voices rebind to the local Doubao provider).
  ipcMain.handle(
    'voiceClone:import',
    async (
      _event,
      input?: { sourcePath?: string },
    ): Promise<VoiceCloneResponse> => {
      const result = input?.sourcePath
        ? { canceled: false, filePaths: [input.sourcePath] }
        : await dialog.showOpenDialog(dialogWindow(mainWindow), {
            properties: ['openFile'],
            filters: [
              { name: 'Video Dubbing Voice', extensions: [SVOICE_EXT] },
            ],
          });
      if (result.canceled || result.filePaths.length === 0) {
        return { success: false, cancelled: true };
      }
      let dir: string | null = null;
      try {
        let payload: unknown;
        try {
          payload = JSON.parse(fs.readFileSync(result.filePaths[0], 'utf-8'));
        } catch {
          return {
            success: false,
            error: 'File is not a valid voice package (JSON parse failed)',
          };
        }
        const parsed = parseSvoicePackage(payload);
        if (!parsed.ok || !parsed.pkg) {
          return {
            success: false,
            error: `Voice package validation failed (${parsed.error ?? 'unknown'})`,
          };
        }
        const pkg = parsed.pkg;
        const id = newClonedVoiceId();
        dir = getClonedVoiceDir(id);
        const voice: ClonedVoice = {
          id,
          name: pkg.voice.name,
          engine: pkg.voice.engine,
          language: pkg.voice.language,
          refText: pkg.voice.refText,
          quality: pkg.voice.quality,
          createdAt: Date.now(),
        };
        if (pkg.refWavBase64) {
          voice.refWavPath = path.join(dir, 'ref.wav');
          fs.writeFileSync(
            voice.refWavPath,
            Buffer.from(pkg.refWavBase64, 'base64'),
          );
        }
        if (pkg.sampleWavBase64) {
          voice.sampleWavPath = path.join(dir, 'sample.wav');
          fs.writeFileSync(
            voice.sampleWavPath,
            Buffer.from(pkg.sampleWavBase64, 'base64'),
          );
        }
        if (pkg.voice.engine !== 'zipvoice') {
          voice.speakerId = pkg.voice.speakerId;
          // Cloud voices belong to the account: rebind to the local configured provider of the same brand
          // (brand singleton), defaulting status to ready (since export requires trained/created), refreshable later.
          const brandType =
            pkg.voice.engine === 'volcengine' ? TTS_VOLCENGINE : TTS_ELEVENLABS;
          const brandProvider = getTtsProviders().find(
            (p) => p.type === brandType,
          );
          voice.providerId = brandProvider
            ? String(brandProvider.id)
            : undefined;
          voice.trainStatus = 'ready';
        }
        saveClonedVoice(voice);
        return { success: true, data: voice };
      } catch (error) {
        if (dir) {
          try {
            fs.rmSync(dir, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        }
        logMessage(`voiceClone import failed: ${error}`, 'error');
        return fail(error);
      }
    },
  );

  logMessage('Voice clone IPC handlers registered', 'info');
}
