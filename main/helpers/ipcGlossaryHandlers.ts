import { dialogWindow } from '../automation/events';
import { ipcMain } from '../automation/handlers';
import fs from 'fs';
import path from 'path';
import { BrowserWindow, dialog } from 'electron';
import type { GlossaryFileFormat } from '../../types/glossary';
import {
  parseGlossaryContent,
  serializeGlossaryEntries,
} from '../glossary/core';
import {
  GlossaryManagerError,
  createGlossary,
  deleteGlossary,
  deleteGlossaryEntry,
  getGlossary,
  importGlossaryEntries,
  listGlossaries,
  moveGlossary,
  saveGlossaryEntry,
  updateGlossary,
  addContextGlossaryEntry,
} from './glossaryManager';
import { logMessage } from './storeManager';

function errorCode(error: unknown): string {
  if (error instanceof GlossaryManagerError) return error.code;
  return error instanceof Error ? error.message : String(error);
}

function safeFileName(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim() || 'glossary';
}

export function setupGlossaryHandlers(mainWindow: BrowserWindow): void {
  ipcMain.handle('glossaries:list', () => listGlossaries());
  ipcMain.handle('glossaries:add-context-entry', (_event, input) => {
    try {
      const data = addContextGlossaryEntry(input || {});
      return {
        success: !data.conflict,
        data,
        ...(data.conflict ? { error: 'ENTRY_CONFLICT' } : {}),
      };
    } catch (error) {
      return { success: false, error: errorCode(error) };
    }
  });

  ipcMain.handle('glossaries:create', (_event, input) => {
    try {
      return { success: true, data: createGlossary(input || {}) };
    } catch (error) {
      return { success: false, error: errorCode(error) };
    }
  });

  ipcMain.handle('glossaries:update', (_event, { id, patch }) => {
    try {
      return { success: true, data: updateGlossary(id, patch || {}) };
    } catch (error) {
      return { success: false, error: errorCode(error) };
    }
  });

  ipcMain.handle('glossaries:delete', (_event, id: string) => ({
    success: deleteGlossary(id),
  }));

  ipcMain.handle(
    'glossaries:move',
    (_event, { id, direction }: { id: string; direction: -1 | 1 }) => {
      try {
        return {
          success: true,
          data: moveGlossary(id, direction === -1 ? -1 : 1),
        };
      } catch (error) {
        return { success: false, error: errorCode(error) };
      }
    },
  );

  ipcMain.handle('glossaries:save-entry', (_event, { glossaryId, entry }) => {
    try {
      return {
        success: true,
        data: saveGlossaryEntry(glossaryId, entry || {}),
      };
    } catch (error) {
      return { success: false, error: errorCode(error) };
    }
  });

  ipcMain.handle(
    'glossaries:delete-entry',
    (_event, { glossaryId, entryId }) => ({
      success: deleteGlossaryEntry(glossaryId, entryId),
    }),
  );

  ipcMain.handle(
    'glossaries:import',
    async (_event, glossaryId: string, sourcePath?: string) => {
      try {
        if (!getGlossary(glossaryId)) {
          return { success: false, error: 'GLOSSARY_NOT_FOUND' };
        }
        const result = sourcePath
          ? { canceled: false, filePaths: [sourcePath] }
          : await dialog.showOpenDialog(dialogWindow(mainWindow), {
              title: 'Import glossary entries',
              filters: [
                { name: 'CSV / TXT', extensions: ['csv', 'txt'] },
                { name: 'CSV', extensions: ['csv'] },
                { name: 'TXT', extensions: ['txt'] },
              ],
              properties: ['openFile'],
            });
        if (result.canceled || result.filePaths.length === 0) {
          return { success: false, canceled: true };
        }
        const filePath = result.filePaths[0];
        const extension = path.extname(filePath).toLowerCase();
        const format: GlossaryFileFormat | null =
          extension === '.csv' ? 'csv' : extension === '.txt' ? 'txt' : null;
        if (!format) return { success: false, error: 'UNSUPPORTED_FILE_TYPE' };
        const content = await fs.promises.readFile(filePath, 'utf-8');
        const entries = parseGlossaryContent(content, format);
        if (!entries.length) {
          return { success: false, error: 'NO_VALID_ENTRIES' };
        }
        const imported = importGlossaryEntries(glossaryId, entries);
        logMessage(
          `Glossary import completed: ${path.basename(filePath)}, added ${imported.added}, updated ${imported.updated}, skipped ${imported.skipped}`,
          'info',
        );
        return { success: true, data: imported };
      } catch (error) {
        logMessage(`Glossary import failed: ${errorCode(error)}`, 'error');
        return { success: false, error: errorCode(error) };
      }
    },
  );

  ipcMain.handle(
    'glossaries:export',
    async (
      _event,
      {
        glossaryId,
        format,
        outputPath,
      }: {
        glossaryId: string;
        format: GlossaryFileFormat;
        outputPath?: string;
      },
    ) => {
      try {
        const glossary = getGlossary(glossaryId);
        if (!glossary) {
          return { success: false, error: 'GLOSSARY_NOT_FOUND' };
        }
        const normalizedFormat: GlossaryFileFormat =
          format === 'txt' ? 'txt' : 'csv';
        const result = outputPath
          ? { canceled: false, filePath: outputPath }
          : await dialog.showSaveDialog(dialogWindow(mainWindow), {
              title: 'Export glossary',
              defaultPath: `${safeFileName(glossary.name)}.${normalizedFormat}`,
              filters: [
                {
                  name: normalizedFormat.toUpperCase(),
                  extensions: [normalizedFormat],
                },
              ],
            });
        if (result.canceled || !result.filePath) {
          return { success: false, canceled: true };
        }
        const serialized = serializeGlossaryEntries(
          glossary.entries,
          normalizedFormat,
        );
        await fs.promises.writeFile(
          result.filePath,
          normalizedFormat === 'csv' ? `\uFEFF${serialized}` : serialized,
          { encoding: 'utf-8', flag: outputPath ? 'wx' : 'w' },
        );
        logMessage(
          `Glossary "${glossary.name}" exported: ${result.filePath}`,
          'info',
        );
        return { success: true, data: { filePath: result.filePath } };
      } catch (error) {
        logMessage(`Glossary export failed: ${errorCode(error)}`, 'error');
        return { success: false, error: errorCode(error) };
      }
    },
  );

  ipcMain.handle('glossaries:export-template', async () => {
    try {
      const result = await dialog.showSaveDialog(dialogWindow(mainWindow), {
        title: 'Export glossary import template',
        defaultPath: 'glossary-import-template.csv',
        filters: [{ name: 'CSV', extensions: ['csv'] }],
      });
      if (result.canceled || !result.filePath) {
        return { success: false, canceled: true };
      }
      const serialized = serializeGlossaryEntries([], 'csv');
      await fs.promises.writeFile(
        result.filePath,
        `\uFEFF${serialized}`,
        'utf-8',
      );
      logMessage(`Glossary CSV import template exported: ${result.filePath}`, 'info');
      return { success: true, data: { filePath: result.filePath } };
    } catch (error) {
      logMessage(`Glossary CSV import template export failed: ${errorCode(error)}`, 'error');
      return { success: false, error: errorCode(error) };
    }
  });

  logMessage('Glossary IPC handlers registered', 'info');
}
