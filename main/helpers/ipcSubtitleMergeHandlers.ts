import { dialogWindow, automationEvents } from '../automation/events';
import { ipcMain } from '../automation/handlers';
/**
 * IPC handlers for subtitle merging
 */

import { dialog, BrowserWindow, shell } from 'electron';
import { randomUUID } from 'crypto';
import * as path from 'path';
import * as fs from 'fs';
import { logMessage } from './storeManager';
import {
  getVideoInfo,
  generateOutputPath,
  getSubtitleFormat,
  countSubtitles,
  buildAssForSubtitle,
} from './subtitleMerger';
import {
  enqueueCompose,
  cancelComposeJob,
  getComposeQueueSnapshot,
  setComposeEventListeners,
} from './compose/composeQueue';
import {
  loadFontData,
  embeddedFontContext,
  listSubtitleFonts,
  prepareSubtitleFonts,
  recommendFontsForText,
  type FontFallbackSummary,
} from './fontResolver';
import {
  detectSubtitleFormatFromContent,
  parseSubtitleCues,
} from './subtitleFormats';
import { getHwAccelInfo } from './hwEncoderDetector';
import { store } from './store';
import type { StoreType } from './store/types';
import type { SubtitleStyle } from '../../types/subtitleMerge';
import { assertValidSubtitleStyle } from '../../types/subtitleStyleValidation';
import type {
  ComposeConfig,
  MergeConfig,
  SubtitleMergeResponse,
  VideoInfo,
  SubtitleInfo,
  HwAccelInfo,
  UserStylePreset,
} from '../../types/subtitleMerge';

function readStylePresets(): UserStylePreset[] {
  const list = store.get('mergeStylePresets');
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new Error('Invalid saved style preset list');
  return list;
}

/** MergeConfig (renderer compose panel contract) -> ComposeConfig (unified compose engine matrix) */
function mergeConfigToComposeConfig(
  config: MergeConfig,
  outputPath: string,
): ComposeConfig {
  return {
    videoPath: config.videoPath,
    outputPath,
    subtitle:
      config.outputMode === 'softmux'
        ? { mode: 'soft', subtitlePath: config.subtitlePath }
        : {
            mode: 'hard',
            subtitlePath: config.subtitlePath,
            style: config.style,
            videoQuality: config.videoQuality,
            encoderMode: config.encoderMode,
          },
    audio: config.audioTrack
      ? {
          mode: config.audioTrack.mode,
          trackPath: config.audioTrack.trackPath,
          duckRatio: config.audioTrack.duckRatio,
        }
      : { mode: 'keep' },
  };
}

/**
 * Set up IPC handlers for subtitle merging
 */
export function setupSubtitleMergeHandlers(
  mainWindow: BrowserWindow,
  rendererUrl = mainWindow.webContents.getURL(),
) {
  const ownerUrl = new URL(rendererUrl);
  const ownerSession = mainWindow.webContents.session;
  // Compose queue event outputs: progress reuses the existing subtitleMerge:progress channel
  // (incrementally carrying jobId/source), and queue snapshots use compose:queue (for queue position display)
  setComposeEventListeners({
    onProgress: (progress) => {
      broadcast('subtitleMerge:progress', progress);
    },
    onQueueChange: (snapshot) => {
      broadcast('compose:queue', snapshot);
    },
  });
  function broadcast(channel: string, value: unknown) {
    automationEvents.emit('event', channel, value);
    for (const window of BrowserWindow.getAllWindows()) {
      // Only application windows in the same session receive local job paths.
      try {
        if (window.webContents.session !== ownerSession) continue;
        const target = new URL(window.webContents.getURL());
        if (
          ownerUrl.protocol !== target.protocol ||
          ownerUrl.host !== target.host
        )
          continue;
        window.webContents.send(channel, value);
      } catch {
        /* A closing window must not interrupt the export or other listeners. */
      }
    }
  }

  // Get video info
  ipcMain.handle(
    'subtitleMerge:getVideoInfo',
    async (event, { videoPath }): Promise<SubtitleMergeResponse<VideoInfo>> => {
      try {
        if (!fs.existsSync(videoPath)) {
          return { success: false, error: 'Video file does not exist' };
        }
        const info = await getVideoInfo(videoPath);
        return { success: true, data: info };
      } catch (error) {
        logMessage(`Failed to get video info: ${error}`, 'error');
        return { success: false, error: `Failed to get video info: ${error}` };
      }
    },
  );

  // Get subtitle file info
  ipcMain.handle(
    'subtitleMerge:getSubtitleInfo',
    async (
      event,
      { subtitlePath },
    ): Promise<SubtitleMergeResponse<SubtitleInfo>> => {
      try {
        if (!fs.existsSync(subtitlePath)) {
          return { success: false, error: 'Subtitle file does not exist' };
        }

        const count = await countSubtitles(subtitlePath);
        const format = getSubtitleFormat(subtitlePath);

        return {
          success: true,
          data: {
            path: subtitlePath,
            fileName: path.basename(subtitlePath),
            count,
            format,
          },
        };
      } catch (error) {
        logMessage(`Failed to get subtitle info: ${error}`, 'error');
        return { success: false, error: `Failed to get subtitle info: ${error}` };
      }
    },
  );

  // Start subtitle merge: enqueue into unified compose queue and resolve on terminal job state (IPC contract unchanged)
  ipcMain.handle(
    'subtitleMerge:startMerge',
    async (
      event,
      config: MergeConfig,
    ): Promise<SubtitleMergeResponse<string>> => {
      try {
        if (!fs.existsSync(config.videoPath)) {
          return { success: false, error: 'Video file does not exist' };
        }
        if (!fs.existsSync(config.subtitlePath)) {
          return { success: false, error: 'Subtitle file does not exist' };
        }
        if (config.audioTrack && !fs.existsSync(config.audioTrack.trackPath)) {
          return { success: false, error: 'Dubbed audio track file does not exist' };
        }

        // Auto-generate output path if not specified
        const outputPath =
          config.outputPath || generateOutputPath(config.videoPath);

        // Ensure output directory exists
        const outputDir = path.dirname(outputPath);
        if (!fs.existsSync(outputDir)) {
          await fs.promises.mkdir(outputDir, { recursive: true });
        }

        const { jobId, done } = enqueueCompose(
          mergeConfigToComposeConfig(config, outputPath),
          'subtitleMerge',
          { requestId: config.requestId },
        );
        if (config.requestId && !event.sender.isDestroyed()) {
          try {
            event.sender.send('subtitleMerge:queued', {
              requestId: config.requestId,
              jobId,
            });
          } catch {
            /* Closing the renderer does not cancel its queued export. */
          }
        }
        const result = await done;
        if (result.cancelled) {
          return { success: true, cancelled: true };
        }
        if (result.success && result.outputPath) {
          return { success: true, data: result.outputPath };
        }
        logMessage(`Merge failed: ${result.error}`, 'error');
        return { success: false, error: `Merge failed: ${result.error}` };
      } catch (error) {
        logMessage(`Merge failed: ${error}`, 'error');
        return { success: false, error: `Merge failed: ${error}` };
      }
    },
  );

  // Cancel compose: cancel the specified jobId (dequeue if queued, kill ffmpeg if running);
  // when omitted, cancel the active job originating from the compose panel (legacy no-arg contract)
  ipcMain.handle(
    'subtitleMerge:cancelMerge',
    async (
      event,
      args?: { jobId?: string },
    ): Promise<SubtitleMergeResponse<boolean>> => {
      const cancelled = cancelComposeJob(args?.jobId);
      return { success: true, data: cancelled };
    },
  );

  // Compose queue snapshot (initializes queued state display on mount; incremental updates arrive via compose:queue)
  ipcMain.handle(
    'subtitleMerge:getQueue',
    async (): Promise<
      SubtitleMergeResponse<ReturnType<typeof getComposeQueueSnapshot>>
    > => {
      return { success: true, data: getComposeQueueSnapshot() };
    },
  );

  // Hardware encoder detection results (triggers trial-encode probe on first call, then hits session cache)
  ipcMain.handle(
    'subtitleMerge:getHwAccelInfo',
    async (): Promise<SubtitleMergeResponse<HwAccelInfo>> => {
      try {
        const info = await getHwAccelInfo();
        return { success: true, data: info };
      } catch (error) {
        logMessage(`Failed to get hardware acceleration info: ${error}`, 'error');
        return { success: false, error: `Failed to get hardware acceleration info: ${error}` };
      }
    },
  );

  // Compose output preferences (outputMode/videoQuality/encoderMode persisted across restarts)
  ipcMain.handle(
    'subtitleMerge:getPreferences',
    async (): Promise<SubtitleMergeResponse<StoreType['mergePreferences']>> => {
      return { success: true, data: store.get('mergePreferences') };
    },
  );

  ipcMain.handle(
    'subtitleMerge:setPreferences',
    async (
      event,
      prefs: StoreType['mergePreferences'],
    ): Promise<SubtitleMergeResponse<boolean>> => {
      const prev = store.get('mergePreferences');
      store.set('mergePreferences', { ...prev, ...prefs });
      return { success: true, data: true };
    },
  );

  // ── User style presets ("My Styles"): shared between compose studio save/delete and task wizard style selection ──
  ipcMain.handle(
    'subtitleMerge:listStylePresets',
    async (): Promise<SubtitleMergeResponse<UserStylePreset[]>> => {
      return { success: true, data: readStylePresets() };
    },
  );

  // Idempotent upsert by id (create new when id is omitted); allow duplicate names — name is just a label managed by the user
  ipcMain.handle(
    'subtitleMerge:saveStylePreset',
    async (
      event,
      payload: { id?: string; name: string; style: SubtitleStyle },
    ): Promise<SubtitleMergeResponse<UserStylePreset>> => {
      const name = payload?.name?.trim();
      if (!name || !payload?.style) {
        return { success: false, error: 'Style name and content cannot be empty' };
      }
      if (
        payload.id !== undefined &&
        (typeof payload.id !== 'string' || !payload.id.trim())
      )
        return { success: false, error: 'Invalid style preset id' };
      assertValidSubtitleStyle(payload.style);
      const now = Date.now();
      const list = readStylePresets();
      const index = payload.id
        ? list.findIndex((p) => p.id === payload.id)
        : -1;
      const saved: UserStylePreset = {
        id: payload.id || randomUUID(),
        name,
        style: payload.style,
        createdAt: index >= 0 ? (list[index].createdAt ?? now) : now,
        updatedAt: now,
      };
      if (index >= 0) list[index] = saved;
      else list.push(saved);
      store.set('mergeStylePresets', list);
      return { success: true, data: saved };
    },
  );

  ipcMain.handle(
    'subtitleMerge:deleteStylePreset',
    async (event, id: string): Promise<SubtitleMergeResponse<boolean>> => {
      const list = readStylePresets();
      const next = list.filter((p) => p.id !== id);
      if (next.length === list.length) {
        return { success: true, data: true };
      }
      store.set('mergeStylePresets', next);
      return { success: true, data: true };
    },
  );

  // Select output path
  ipcMain.handle(
    'subtitleMerge:selectOutputPath',
    async (event, { defaultPath }): Promise<SubtitleMergeResponse<string>> => {
      try {
        const result = await dialog.showSaveDialog(dialogWindow(mainWindow), {
          title: 'Select Save Location',
          defaultPath: defaultPath || undefined,
          filters: [
            { name: 'Video Files', extensions: ['mp4', 'mkv', 'avi', 'mov'] },
          ],
        });

        if (result.canceled || !result.filePath) {
          return { success: true, cancelled: true };
        }

        return { success: true, data: result.filePath };
      } catch (error) {
        logMessage(`Failed to select output path: ${error}`, 'error');
        return { success: false, error: `Failed to select output path: ${error}` };
      }
    },
  );

  // Generate default output path
  ipcMain.handle(
    'subtitleMerge:generateOutputPath',
    async (
      event,
      { videoPath, suffix },
    ): Promise<SubtitleMergeResponse<string>> => {
      try {
        const outputPath = generateOutputPath(videoPath, suffix);
        return { success: true, data: outputPath };
      } catch (error) {
        return { success: false, error: `Failed to generate output path: ${error}` };
      }
    },
  );

  // Generate preview ASS content (shares the same generator as burn-in for WYSIWYG parity)
  ipcMain.handle(
    'subtitleMerge:buildPreviewAss',
    async (
      event,
      {
        subtitlePath,
        sampleText,
        style,
      }: {
        subtitlePath?: string | null;
        sampleText?: string;
        style: SubtitleStyle;
      },
    ): Promise<SubtitleMergeResponse<string>> => {
      try {
        let content: string;
        let pathForFormat: string;
        if (subtitlePath) {
          content = await fs.promises.readFile(subtitlePath, 'utf-8');
          pathForFormat = subtitlePath;
        } else {
          // No subtitle file selected: generate a full-duration sample subtitle from sample text (for style tuning)
          const text = (sampleText || 'Subtitle preview').replace(/\r\n?/g, '\n');
          content = `1\n00:00:00,000 --> 99:00:00,000\n${text}\n`;
          pathForFormat = 'sample.srt';
        }
        await prepareSubtitleFonts();
        const {
          assContent,
          effectiveStyle,
          fontNames,
          embeddedFonts,
          fontSubstituted,
          fontReport,
          translateY,
        } = buildAssForSubtitle(content, pathForFormat, style);
        return {
          success: true,
          data: assContent,
          translateY,
          fontName: effectiveStyle.fontName,
          fontNames,
          fontSubstituted,
          fontReport,
          embeddedFonts,
        } as SubtitleMergeResponse<string> & {
          fontName: string;
          fontNames: string[];
          fontSubstituted: boolean;
          fontReport: FontFallbackSummary;
        };
      } catch (error) {
        logMessage(`Failed to generate preview ASS: ${error}`, 'error');
        return { success: false, error: `Failed to generate preview ASS: ${error}` };
      }
    },
  );

  // Read font file data (for JASSUB WASM preview to load real glyphs; WASM cannot access system fonts directly)
  const subtitleFonts = async (subtitlePath?: string | null) =>
    subtitlePath && /\.(ass|ssa)$/i.test(subtitlePath)
      ? embeddedFontContext(await fs.promises.readFile(subtitlePath, 'utf8'))
      : [];
  ipcMain.handle(
    'subtitleMerge:listFonts',
    async (_event, payload?: { subtitlePath?: string }) => ({
      success: true,
      data: await listSubtitleFonts(await subtitleFonts(payload?.subtitlePath)),
    }),
  );
  // Fonts that render the whole subtitle without any fallback (for the "recommended font" prompt).
  ipcMain.handle(
    'subtitleMerge:recommendFonts',
    async (
      _event,
      {
        subtitlePath,
        sampleText,
        fontName,
      }: {
        subtitlePath?: string | null;
        sampleText?: string;
        fontName?: string;
      },
    ) => {
      try {
        let text = sampleText || 'Subtitle preview';
        let context: ReturnType<typeof embeddedFontContext> = [];
        if (subtitlePath) {
          const content = await fs.promises.readFile(subtitlePath, 'utf-8');
          const format = detectSubtitleFormatFromContent(subtitlePath, content);
          if (format === 'ass') context = embeddedFontContext(content);
          text = parseSubtitleCues(content, format)
            .map((cue) => cue.text.replace(/\{[^}]*\}/g, ''))
            .join('\n');
        }
        return {
          success: true,
          data: await recommendFontsForText(text, context, {
            exclude: fontName,
          }),
        };
      } catch (error) {
        logMessage(`Failed to find recommended fonts: ${error}`, 'warning');
        return { success: false, error: String(error) };
      }
    },
  );
  ipcMain.handle(
    'subtitleMerge:getFontData',
    async (
      event,
      { fontName, subtitlePath }: { fontName: string; subtitlePath?: string },
    ): Promise<
      SubtitleMergeResponse<{
        fontName: string;
        fullName: string;
        postscriptName: string;
        data: Uint8Array;
        variants: Uint8Array[];
      }>
    > => {
      try {
        await prepareSubtitleFonts();
        const context = await subtitleFonts(subtitlePath);
        const resolved = loadFontData(fontName, context);
        if (!resolved) {
          return {
            success: false,
            error: `Could not locate font file: ${fontName}`,
          };
        }
        return {
          success: true,
          data: {
            fontName: resolved.fontName,
            fullName: resolved.filePath ? resolved.fullName : '',
            postscriptName: resolved.filePath ? resolved.postscriptName : '',
            variants: resolved.variants.map((data) => new Uint8Array(data)),
            data: new Uint8Array(resolved.data),
          },
        };
      } catch (error) {
        logMessage(`Failed to read font data: ${error}`, 'error');
        return { success: false, error: `Failed to read font data: ${error}` };
      }
    },
  );

  // Open directory containing the output file
  ipcMain.handle(
    'subtitleMerge:openOutputFolder',
    async (event, { filePath }): Promise<SubtitleMergeResponse<boolean>> => {
      try {
        shell.showItemInFolder(filePath);
        return { success: true, data: true };
      } catch (error) {
        return { success: false, error: `Failed to open folder: ${error}` };
      }
    },
  );

  logMessage('Subtitle merge IPC handlers registered', 'info');
}
