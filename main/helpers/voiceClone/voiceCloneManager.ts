import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { app } from 'electron';
import { store } from '../store';
import type { ClonedVoice } from '../../../types/voiceClone';

/**
 * Read/write management for cloned voices (My Voices) (patterned after ttsProviderManager) + per-voice file directory:
 * `userData/voiceClones/<id>/` (ref.wav reference audio / sample.wav preview sample).
 * Deleting a voice also cleans up its directory -- reference audio is part of the voice itself, not a cache.
 */

export function getVoiceClonesRoot(): string {
  const root = path.join(app.getPath('userData'), 'voiceClones');
  if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
  return root;
}

export function getClonedVoiceDir(id: string): string {
  const dir = path.join(getVoiceClonesRoot(), id);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function newClonedVoiceId(): string {
  return `cv_${randomUUID()}`;
}

export function getClonedVoices(): ClonedVoice[] {
  return store.get('clonedVoices') || [];
}

export function getClonedVoiceById(
  id: string | undefined,
): ClonedVoice | undefined {
  if (!id) return undefined;
  return getClonedVoices().find((v) => v.id === id);
}

export function saveClonedVoice(voice: ClonedVoice): void {
  const list = getClonedVoices();
  const i = list.findIndex((v) => v.id === voice.id);
  if (i >= 0) list[i] = voice;
  else list.push(voice);
  store.set('clonedVoices', list);
}

export function renameClonedVoice(id: string, name: string): ClonedVoice {
  const voice = getClonedVoiceById(id);
  if (!voice) throw new Error(`Cloned voice does not exist: ${id}`);
  const next = { ...voice, name: name.trim() || voice.name };
  saveClonedVoice(next);
  return next;
}

export function removeClonedVoice(id: string): void {
  store.set(
    'clonedVoices',
    getClonedVoices().filter((v) => v.id !== id),
  );
  const dir = path.join(getVoiceClonesRoot(), id);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
}

/** Default naming: "My Voice N" (N = current count + 1; duplicates are not checked since id is the unique identifier). */
export function nextClonedVoiceName(prefix: string): string {
  return `${prefix} ${getClonedVoices().length + 1}`;
}
