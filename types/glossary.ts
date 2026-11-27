/**
 * Global and project translation glossaries.
 *
 * Legacy glossaries without a `projectId` remain globally scoped. Project
 * glossaries apply only to matching work items and take precedence over global
 * glossaries; within the same scope, the first glossary wins for identical source terms.
 */

export interface GlossaryEntry {
  id: string;
  source: string;
  target: string;
  note?: string;
  createdAt: number;
  updatedAt: number;
}

export interface Glossary {
  id: string;
  projectId?: string;
  name: string;
  description?: string;
  enabled: boolean;
  order: number;
  entries: GlossaryEntry[];
  createdAt: number;
  updatedAt: number;
}

/** Glossary entry with resolved runtime priority, ready for batch matching. */
export interface ResolvedGlossaryEntry extends GlossaryEntry {
  glossaryId: string;
  glossaryName: string;
  glossaryOrder: number;
  entryOrder: number;
}

export interface GlossaryConflict {
  source: string;
  kept: ResolvedGlossaryEntry;
  ignored: ResolvedGlossaryEntry;
}

export interface GlossaryResolution {
  entries: ResolvedGlossaryEntry[];
  conflicts: GlossaryConflict[];
}

export type GlossaryImportNote =
  | { kind: 'missing' }
  | { kind: 'provided'; value: string };

export interface GlossaryImportEntry {
  source: string;
  target: string;
  note: GlossaryImportNote;
}

export type GlossaryFileFormat = 'csv' | 'txt';
