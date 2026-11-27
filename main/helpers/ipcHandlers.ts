import { dialogWindow } from '../automation/events';
import { ipcMain } from '../automation/handlers';
import { app, BrowserWindow, dialog, shell } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { createMessageSender } from './messageHandler';
import { logMessage } from './storeManager';
import { wrapFileObject, ensureTempDir, getMd5 } from './fileUtils';
import { CONTENT_TEMPLATES } from '../translate/constants';
import { renderTemplate, getExtraResourcesPath } from './utils';
import {
  assertTaskRunEditable,
  taskRunService,
  beginTaskResultWrite,
} from './taskRuns/access';
import { digestValue } from './taskRuns/service';
import { removeChineseSubtitlePunctuation } from './chineseConvert';
import {
  detectSubtitleFormat,
  detectSubtitleFormatFromContent,
  parseSubtitleEntries,
  parseStartEndTime,
  getSubtitleFileHeader,
  serializeCue,
  convertSubtitleContent,
} from './subtitleFormats';
import {
  proofreadDataToSubtitleRows,
  readProofreadDataFile,
  updateProofreadDataFromSubtitles,
} from './proofreadData';
import {
  prefixTextWithSpeakerNames,
  type SpeakerInfo,
  type ProofreadDataMeta,
} from '../../types/proofreadData';
import { subtitleOutputFilesToSave } from '../../types/subtitleOutput';
import { atomicReplaceTextFile } from './atomicFile';
import {
  layoutSubtitleColumns,
  type SubtitleLayoutOptions,
} from './subtitleLayout';
import { getWorkItems, saveWorkItem } from './workItemStore';
import { isPipelineWorkItem } from '../../types/workItem';
import {
  MANUSCRIPT_EXTENSIONS,
  ManuscriptFileError,
  isSupportedManuscriptPath,
  readManuscriptFile,
  toManuscriptSelectionPayload,
} from './manuscriptMatching';

// Define supported file extension constants
export const MEDIA_EXTENSIONS = [
  // Video formats
  '.mp4',
  '.avi',
  '.mov',
  '.mkv',
  '.flv',
  '.wmv',
  '.webm',
  // Audio formats
  '.mp3',
  '.wav',
  '.ogg',
  '.aac',
  '.wma',
  '.flac',
  '.m4a',
  '.aiff',
  '.ape',
  '.opus',
  '.ac3',
  '.amr',
  '.au',
  '.mid',
  // Other common video formats
  '.3gp',
  '.asf',
  '.rm',
  '.rmvb',
  '.vob',
  '.ts',
  '.mts',
  '.m2ts',
];

export const SUBTITLE_EXTENSIONS = [
  // Subtitle formats
  '.srt',
  '.vtt',
  '.ass',
  '.ssa',
  '.lrc',
];

const IMPORTABLE_SUBTITLE_EXTENSIONS = [...SUBTITLE_EXTENSIONS, '.txt'];
const SUBTITLE_CONTENT_PROBE_BYTES = 50 * 1024;

// Check whether a file is a media file
export function isMediaFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return MEDIA_EXTENSIONS.includes(ext);
}

// Check whether a file is a subtitle file
export function isSubtitleFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return SUBTITLE_EXTENSIONS.includes(ext);
}

async function readSubtitleProbeContent(filePath: string): Promise<string> {
  const fileHandle = await fs.promises.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(SUBTITLE_CONTENT_PROBE_BYTES);
    const { bytesRead } = await fileHandle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString('utf-8');
  } finally {
    await fileHandle.close();
  }
}

async function isImportableSubtitleFile(filePath: string): Promise<boolean> {
  const ext = path.extname(filePath).toLowerCase();
  if (!IMPORTABLE_SUBTITLE_EXTENSIONS.includes(ext)) return false;
  if (ext !== '.txt') return true;

  try {
    const content = await readSubtitleProbeContent(filePath);
    return detectSubtitleFormatFromContent(filePath, content) !== 'txt';
  } catch {
    return false;
  }
}

/** Check whether a file can be imported for the task type (translate=subtitles, manuscript=manuscripts, media-and-manuscript=media/manuscripts, any=media/subtitles/manuscripts, others=media) */
async function isAcceptableTaskFile(
  filePath: string,
  taskType: string,
): Promise<boolean> {
  if (taskType === 'manuscript') {
    return isSupportedManuscriptPath(filePath);
  }
  const acceptSubtitle = taskType === 'translate' || taskType === 'any';
  const acceptMedia = taskType !== 'translate' && taskType !== 'manuscript';
  const acceptManuscript =
    taskType === 'any' || taskType === 'media-and-manuscript';
  if (acceptMedia && isMediaFile(filePath)) return true;
  if (acceptSubtitle && (await isImportableSubtitleFile(filePath))) {
    return true;
  }
  if (acceptManuscript && isSupportedManuscriptPath(filePath)) {
    return true;
  }
  return false;
}

// Recursively collect files in a directory matching the task type
async function getMediaFilesFromDirectory(
  directoryPath: string,
  taskType: string,
): Promise<string[]> {
  const files: string[] = [];

  try {
    const entries = await fs.promises.readdir(directoryPath, {
      withFileTypes: true,
    });

    for (const entry of entries) {
      const fullPath = path.join(directoryPath, entry.name);

      if (entry.isDirectory()) {
        // Recursively process subdirectories
        const subDirFiles = await getMediaFilesFromDirectory(
          fullPath,
          taskType,
        );
        files.push(...subDirFiles);
      } else if (entry.isFile()) {
        if (await isAcceptableTaskFile(fullPath, taskType)) {
          files.push(fullPath);
        }
      }
    }
  } catch (error) {
    console.error(`Error reading directory ${directoryPath}:`, error);
  }

  return files;
}

type DeliveryLayout = SubtitleLayoutOptions &
  Pick<
    ProofreadDataMeta,
    'removeSourceChinesePunctuation' | 'removeTargetChinesePunctuation'
  >;
function buildSubtitleFileContent(
  filePath: string,
  subtitles: any[],
  contentType = 'source',
  speakerOptions?: {
    speakers?: SpeakerInfo[];
    embedSpeakerNames?: boolean;
    layout?: DeliveryLayout;
  },
): string {
  const format = detectSubtitleFormat(filePath);
  const withSpeakerPrefix = (subtitle: any, text: string): string => {
    if (!speakerOptions?.embedSpeakerNames) return text;
    return prefixTextWithSpeakerNames(
      text,
      subtitle,
      speakerOptions.speakers || [],
    );
  };
  const buildText = (subtitle): string => {
    const sourceContent = speakerOptions?.layout?.removeSourceChinesePunctuation
      ? removeChineseSubtitlePunctuation(subtitle.sourceContent ?? '')
      : (subtitle.sourceContent ?? '');
    const targetContent = speakerOptions?.layout?.removeTargetChinesePunctuation
      ? removeChineseSubtitlePunctuation(subtitle.targetContent ?? '')
      : (subtitle.targetContent ?? '');
    let text: string;
    if (speakerOptions?.layout?.subtitleLayout === 'two-line') {
      const prefix = withSpeakerPrefix(subtitle, '');
      return layoutSubtitleColumns(
        sourceContent,
        targetContent,
        contentType,
        speakerOptions.layout,
        prefix ? `${prefix} ` : '',
      );
    } else if (contentType === 'source') {
      text = sourceContent;
    } else {
      const template =
        CONTENT_TEMPLATES[contentType] || CONTENT_TEMPLATES.onlyTranslate;
      text = renderTemplate(template, {
        sourceContent,
        targetContent,
      }).replace(/\n+$/, '');
    }
    return withSpeakerPrefix(subtitle, text);
  };

  return (
    getSubtitleFileHeader(format) +
    subtitles
      .map((subtitle) => {
        const { startMs, endMs } = parseStartEndTime(subtitle.startEndTime);
        return serializeCue(
          {
            id: subtitle.id,
            startMs,
            endMs,
            text: buildText(subtitle),
          },
          format,
        );
      })
      .join('')
  );
}

async function backupSubtitleFile(filePath: string): Promise<void> {
  try {
    if (fs.existsSync(filePath)) {
      const backupPath = path.join(
        ensureTempDir(),
        `subtitle-backup-${getMd5(filePath)}${path.extname(filePath)}.bak`,
      );
      await fs.promises.copyFile(filePath, backupPath);
    }
  } catch (backupError) {
    logMessage(
      `Failed to back up subtitle file (continuing save): ${backupError.message}`,
      'warning',
    );
  }
}

async function writeSubtitleFile(
  filePath: string,
  subtitles: any[],
  contentType = 'source',
  speakerOptions?: {
    speakers?: SpeakerInfo[];
    embedSpeakerNames?: boolean;
    layout?: DeliveryLayout;
  },
): Promise<void> {
  const content = buildSubtitleFileContent(
    filePath,
    subtitles,
    contentType,
    speakerOptions,
  );
  await backupSubtitleFile(filePath);
  await atomicReplaceTextFile(filePath, content);
  logMessage(`Subtitle file saved successfully: ${filePath}`, 'info');
}

export function setupIpcHandlers(mainWindow: BrowserWindow) {
  ipcMain.on('message', async (event, arg) => {
    event.reply('message', `${arg} World!`);
  });

  ipcMain.on('openDialog', async (event, data) => {
    // fileType: 'srt'=subtitles only | 'media'=media only | 'manuscript'=manuscripts only | 'media-and-manuscript'=media+manuscripts | 'any'=mixed media+subtitles+manuscripts import (wizard single button)
    const { fileType } = data;
    const taskType =
      fileType === 'srt'
        ? 'translate'
        : fileType === 'manuscript'
          ? 'manuscript'
          : fileType === 'any'
            ? 'any'
            : fileType === 'media-and-manuscript'
              ? 'media-and-manuscript'
              : 'media';

    const subtitleExtensions = IMPORTABLE_SUBTITLE_EXTENSIONS.map((ext) =>
      ext.substring(1),
    );
    const mediaExtensions = MEDIA_EXTENSIONS.map((ext) => ext.substring(1));
    const manuscriptExtensions = MANUSCRIPT_EXTENSIONS.map((ext) =>
      ext.substring(1),
    );
    const filters: Electron.FileFilter[] =
      fileType === 'srt'
        ? [{ name: 'Subtitle Files', extensions: subtitleExtensions }]
        : fileType === 'manuscript'
          ? [
              {
                name: 'Reference Manuscript',
                extensions: manuscriptExtensions,
              },
            ]
          : fileType === 'any'
            ? [
                {
                  name: 'All Supported Files',
                  extensions: [
                    ...mediaExtensions,
                    ...subtitleExtensions,
                    ...manuscriptExtensions,
                  ],
                },
                { name: 'Media Files', extensions: mediaExtensions },
                { name: 'Subtitle Files', extensions: subtitleExtensions },
                {
                  name: 'Reference Manuscript',
                  extensions: manuscriptExtensions,
                },
              ]
            : fileType === 'media-and-manuscript'
              ? [
                  {
                    name: 'All Supported Files',
                    extensions: [...mediaExtensions, ...manuscriptExtensions],
                  },
                  { name: 'Media Files', extensions: mediaExtensions },
                  {
                    name: 'Reference Manuscript',
                    extensions: manuscriptExtensions,
                  },
                ]
              : [{ name: 'Media Files', extensions: mediaExtensions }];

    // macOS supports selecting files and folders together; on Windows/Linux they are mutually exclusive, so only files are enabled
    const properties: Electron.OpenDialogOptions['properties'] =
      process.platform === 'darwin'
        ? ['openFile', 'openDirectory', 'multiSelections']
        : ['openFile', 'multiSelections'];

    const result = await dialog.showOpenDialog({
      properties,
      filters,
    });

    const allValidPaths: string[] = [];
    for (const filePath of result.filePaths) {
      try {
        const stats = await fs.promises.stat(filePath);
        if (stats.isDirectory()) {
          const dirFiles = await getMediaFilesFromDirectory(filePath, taskType);
          allValidPaths.push(...dirFiles);
        } else if (
          stats.isFile() &&
          (await isAcceptableTaskFile(filePath, taskType))
        ) {
          allValidPaths.push(filePath);
        }
      } catch (error) {
        console.error(`Failed to stat file ${filePath}:`, error);
      }
    }
    event.sender.send('file-selected', allValidPaths.map(wrapFileObject));
  });

  /**
   * Reference manuscripts use a dedicated invoke channel rather than reusing the
   * file-selected broadcast, preventing selected txt/md files from being mistakenly
   * appended to the task page file list as media or subtitles. The main process
   * validates extension, size, encoding, and non-empty content before returning the
   * path; the run phase reads and validates again in case the file was moved or modified.
   */
  ipcMain.handle('manuscript:select', async () => {
    const result = await dialog.showOpenDialog(dialogWindow(mainWindow), {
      properties: ['openFile'],
      filters: [
        {
          name: 'Reference Manuscript',
          extensions: MANUSCRIPT_EXTENSIONS.map((ext) => ext.slice(1)),
        },
      ],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    try {
      const manuscript = await readManuscriptFile(result.filePaths[0]);
      return toManuscriptSelectionPayload(manuscript);
    } catch (error) {
      const code =
        error instanceof ManuscriptFileError ? error.code : 'unreadable';
      const message = error instanceof Error ? error.message : String(error);
      logMessage(`select manuscript failed (${code}): ${message}`, 'warning');
      return { errorCode: code, error: message };
    }
  });

  ipcMain.on('openUrl', (event, url) => {
    shell.openExternal(url);
  });

  // Onboarding "Try it" sample audio: copy to userData before returning — in packaged
  // builds the resources directory is read-only, and transcription outputs are written
  // alongside the media file, so it needs a writable home
  ipcMain.handle('getOnboardingSamplePath', async () => {
    const bundled = path.join(getExtraResourcesPath(), 'sample-onboarding.mp3');
    const sampleDir = path.join(app.getPath('userData'), 'sample');
    await fs.promises.mkdir(sampleDir, { recursive: true });
    const dest = path.join(sampleDir, 'sample-onboarding.mp3');
    await fs.promises.copyFile(bundled, dest);
    return dest;
  });

  ipcMain.handle('getDroppedFiles', async (event, { files, taskType }) => {
    // Process files and folders
    const allValidPaths: string[] = [];

    for (const filePath of files) {
      try {
        const stats = await fs.promises.stat(filePath);

        if (stats.isDirectory()) {
          // If it is a directory, recursively collect all files matching the task type
          const filteredFiles = await getMediaFilesFromDirectory(
            filePath,
            taskType,
          );
          allValidPaths.push(...filteredFiles);
        } else if (stats.isFile()) {
          // If it is a file, filter by task type
          if (taskType === 'manuscript') {
            if (isSupportedManuscriptPath(filePath)) {
              allValidPaths.push(filePath);
            }
          } else if (taskType === 'any') {
            if (
              isMediaFile(filePath) ||
              (await isImportableSubtitleFile(filePath)) ||
              isSupportedManuscriptPath(filePath)
            ) {
              allValidPaths.push(filePath);
            }
          } else if (
            (taskType === 'translate' &&
              (await isImportableSubtitleFile(filePath))) ||
            (taskType !== 'translate' && isMediaFile(filePath))
          ) {
            allValidPaths.push(filePath);
          }
        }
      } catch {
        // Skip this path if access fails
        continue;
      }
    }

    return allValidPaths.map(wrapFileObject);
  });

  // Read subtitle file (auto-detect srt/vtt/ass/lrc format by extension)
  ipcMain.handle(
    'readSubtitleFile',
    async (event, { filePath, strict = false }) => {
      try {
        if (!fs.existsSync(filePath)) {
          if (strict) throw new Error(`File not found: ${filePath}`);
          logMessage(`Failed to read subtitle file: file does not exist ${filePath}`, 'error');
          return [];
        }
        const content = await fs.promises.readFile(filePath, 'utf-8');
        const format = detectSubtitleFormatFromContent(filePath, content);
        return parseSubtitleEntries(content, format, { strict });
      } catch (error) {
        logMessage(`Error reading subtitle file: ${error.message}`, 'error');
        if (strict) throw error;
        return [];
      }
    },
  );

  ipcMain.handle(
    'readProofreadDataFile',
    async (event, { filePath, strict = false }) => {
      try {
        if (!filePath || !fs.existsSync(filePath)) {
          if (strict) throw new Error(`File not found: ${filePath}`);
          logMessage(`Failed to read proofread sidecar: file does not exist ${filePath}`, 'error');
          return [];
        }
        const proofreadData = await readProofreadDataFile(filePath, { strict });
        return {
          subtitles: proofreadDataToSubtitleRows(proofreadData),
          speakers: proofreadData.speakers,
          missedSpeechWarnings: proofreadData.missedSpeechWarnings || [],
          missedSpeechSummary: proofreadData.missedSpeechSummary,
        };
      } catch (error) {
        logMessage(`Error reading proofread sidecar: ${error.message}`, 'error');
        if (strict) throw error;
        return [];
      }
    },
  );

  // Read any subtitle file and convert to WebVTT text (for embedded player subtitle tracks)
  ipcMain.handle('getSubtitleAsVtt', async (event, { filePath }) => {
    try {
      if (!fs.existsSync(filePath)) {
        return { error: `File not found: ${filePath}` };
      }
      const content = await fs.promises.readFile(filePath, 'utf-8');
      const format = detectSubtitleFormatFromContent(filePath, content);
      const vtt = convertSubtitleContent(content, format, 'vtt');
      return { content: vtt };
    } catch (error) {
      logMessage(`Failed to convert subtitle to VTT: ${error.message}`, 'error');
      return { error: `Error converting subtitle: ${error.message}` };
    }
  });

  // Read raw file content
  ipcMain.handle('readRawFileContent', async (event, { filePath }) => {
    try {
      if (!fs.existsSync(filePath)) {
        logMessage(`Failed to read file: file does not exist ${filePath}`, 'error');
        return { error: `File not found: ${filePath}` };
      }
      const content = await fs.promises.readFile(filePath, 'utf-8');
      return { content };
    } catch (error) {
      logMessage(`Error reading file: ${error.message}`, 'error');
      return { error: `Error reading file: ${error.message}` };
    }
  });

  // Save subtitle file (serialize to the format matching the target file extension)
  ipcMain.handle(
    'saveSubtitleFile',
    async (event, { filePath, subtitles, contentType = 'source' }) => {
      try {
        assertTaskRunEditable({ path: filePath });
        await writeSubtitleFile(filePath, subtitles, contentType);
        return { success: true };
      } catch (error) {
        logMessage(`Error saving subtitle file: ${error.message}`, 'error');
        return {
          error: `Error saving subtitle file: ${error.message}`,
        };
      }
    },
  );

  ipcMain.handle(
    'saveProofreadDataAndRender',
    async (
      event,
      {
        proofreadDataFile,
        subtitles,
        speakers = [],
        embedSpeakerNames = false,
        outputs = [],
      }: {
        proofreadDataFile: string;
        subtitles: any[];
        speakers?: SpeakerInfo[];
        embedSpeakerNames?: boolean;
        outputs: { filePath?: string; contentType?: string }[];
      },
    ) => {
      let finishWrite: (() => void) | undefined;
      try {
        if (!proofreadDataFile || !fs.existsSync(proofreadDataFile)) {
          throw new Error(
            `Proofread data file not found: ${proofreadDataFile}`,
          );
        }
        assertTaskRunEditable({ path: proofreadDataFile });
        finishWrite = beginTaskResultWrite(proofreadDataFile);

        const updated = await updateProofreadDataFromSubtitles(
          proofreadDataFile,
          subtitles,
          speakers,
        );

        const rendered = new Set<string>();
        const layoutPaths = new Set(
          [
            ...(updated.meta.sourceSubtitleFiles || []),
            ...(updated.meta.translatedSubtitleFiles || []),
            updated.meta.tempSrtFile,
            updated.meta.tempFinalSubtitleFile,
          ]
            .filter(Boolean)
            .map((filePath) => path.resolve(filePath!).toLowerCase()),
        );
        for (const output of [
          ...subtitleOutputFilesToSave(
            updated.meta,
            updated.meta.translateContent,
          ),
          ...outputs,
        ]) {
          const filePath = output?.filePath;
          if (!filePath) continue;
          assertTaskRunEditable({ path: filePath });
          const key = path.resolve(filePath).toLowerCase();
          if (rendered.has(key)) continue;
          rendered.add(key);
          await writeSubtitleFile(
            filePath,
            subtitles,
            output.contentType || 'source',
            {
              speakers: updated.speakers,
              embedSpeakerNames,
              layout: layoutPaths.has(key) ? updated.meta : undefined,
            },
          );
        }

        const remainingFailures = (updated?.cues || []).filter(
          (cue) =>
            cue.translationStatus === 'failed' ||
            Boolean(cue.target && /^\[\u7ffb\u8bd1\u5931\u8d25:/.test(cue.target.trim())),
        );
        const translationFailures = remainingFailures.map((cue) => ({
          subtitleId: cue.id,
          error: cue.translationError,
        }));

        for (const item of getWorkItems()) {
          if (!isPipelineWorkItem(item)) continue;
          let matched = false;
          const pipelineFiles = (item.pipelineFiles || []).map((file) => {
            if (
              file.proofreadDataFile === proofreadDataFile ||
              (file.proofreadDataFile &&
                path.resolve(file.proofreadDataFile).toLowerCase() ===
                  path.resolve(proofreadDataFile).toLowerCase())
            ) {
              matched = true;
              event.sender.send('taskFileChange', {
                ...file,
                translationFailures,
              });
              return {
                ...file,
                translationFailures,
              };
            }
            return file;
          });
          if (matched) {
            const run = taskRunService()?.get(item.id);
            if (run) {
              const file = run.files.find(
                (file) =>
                  file.projection.proofreadDataFile &&
                  path.resolve(file.projection.proofreadDataFile) ===
                    path.resolve(proofreadDataFile),
              );
              if (!file) throw new Error('TASK_FILE_NOT_FOUND');
              taskRunService()!.recordProofreadEdit({
                projectId: item.id,
                runId: run.runId,
                fileId: file.fileId,
                digest: digestValue(updated),
                translationFailures,
              });
              break;
            }
            saveWorkItem(
              { ...item, pipelineFiles, updatedAt: Date.now() },
              { durable: true },
            );
            break;
          }
        }

        return { success: true };
      } catch (error) {
        logMessage(`Error saving proofread sidecar: ${error.message}`, 'error');
        return {
          error: `Error saving proofread sidecar: ${error.message}`,
        };
      } finally {
        finishWrite?.();
      }
    },
  );

  // Check whether a file exists
  ipcMain.handle('checkFileExists', async (event, { filePath }) => {
    try {
      const exists = fs.existsSync(filePath);
      return { exists };
    } catch (error) {
      logMessage(`Error checking file existence: ${error.message}`, 'error');
      return { exists: false, error: error.message };
    }
  });

  // Get list of files in a directory
  ipcMain.handle('getDirectoryFiles', async (event, { directoryPath }) => {
    try {
      const files = await fs.promises.readdir(directoryPath);
      return { files };
    } catch (error) {
      logMessage(`Error getting directory file list: ${error.message}`, 'error');
      return { files: [], error: error.message };
    }
  });

  ipcMain.handle(
    'selectDirectory',
    async (event, options?: { title?: string }) => {
      const result = await dialog.showOpenDialog({
        properties: ['openDirectory'],
        title: options?.title,
      });
      return {
        directoryPath: result.filePaths[0] || null,
        canceled: result.canceled,
      };
    },
  );

  // Select a single file
  ipcMain.handle(
    'selectFile',
    async (
      event,
      options: { type: 'video' | 'subtitle' | 'audio' | 'any'; title?: string },
    ) => {
      const { type, title } = options;

      let filters: { name: string; extensions: string[] }[] = [];

      if (type === 'video') {
        filters = [
          {
            name: 'Media Files',
            extensions: MEDIA_EXTENSIONS.map((ext) => ext.substring(1)),
          },
        ];
      } else if (type === 'subtitle') {
        filters = [
          {
            name: 'Subtitle Files',
            extensions: SUBTITLE_EXTENSIONS.map((ext) => ext.substring(1)),
          },
        ];
      } else if (type === 'audio') {
        filters = [
          {
            name: 'Audio Files',
            extensions: ['wav', 'mp3', 'm4a', 'aac', 'flac', 'ogg', 'opus'],
          },
        ];
      }

      const result = await dialog.showOpenDialog({
        properties: ['openFile'],
        title,
        filters: filters.length > 0 ? filters : undefined,
      });
      const selectedPath = result.filePaths[0] || null;
      const filePath =
        type === 'subtitle' && selectedPath
          ? (await isImportableSubtitleFile(selectedPath))
            ? selectedPath
            : null
          : selectedPath;

      return {
        filePath,
        canceled: result.canceled,
      };
    },
  );

  // Select multiple files
  ipcMain.handle(
    'selectFiles',
    async (
      event,
      options: {
        type: 'video' | 'subtitle' | 'manuscript' | 'any';
        title?: string;
        multiple?: boolean;
      },
    ) => {
      const { type, title, multiple = true } = options;

      let filters: { name: string; extensions: string[] }[] = [];

      if (type === 'video') {
        filters = [
          {
            name: 'Media Files',
            extensions: MEDIA_EXTENSIONS.map((ext) => ext.substring(1)),
          },
        ];
      } else if (type === 'subtitle') {
        filters = [
          {
            name: 'Subtitle Files',
            extensions: SUBTITLE_EXTENSIONS.map((ext) => ext.substring(1)),
          },
        ];
      } else if (type === 'manuscript') {
        filters = [
          {
            name: 'Reference Manuscript',
            extensions: MANUSCRIPT_EXTENSIONS.map((ext) => ext.slice(1)),
          },
        ];
      }

      const properties: ('openFile' | 'multiSelections')[] = ['openFile'];
      if (multiple) {
        properties.push('multiSelections');
      }

      const result = await dialog.showOpenDialog({
        properties,
        title,
        filters: filters.length > 0 ? filters : undefined,
      });
      const filePaths =
        type === 'subtitle'
          ? (
              await Promise.all(
                result.filePaths.map(async (filePath) =>
                  (await isImportableSubtitleFile(filePath)) ? filePath : null,
                ),
              )
            ).filter((filePath): filePath is string => Boolean(filePath))
          : type === 'manuscript'
            ? result.filePaths.filter((filePath) =>
                isSupportedManuscriptPath(filePath),
              )
            : result.filePaths;

      return {
        filePaths,
        canceled: result.canceled,
      };
    },
  );
}
