/**
 * Subtitle proofreading type definitions
 */

// Detected subtitle type
export type DetectedSubtitleType =
  | 'source'
  | 'translated'
  | 'bilingual'
  | 'unknown';

// Detected subtitle information
export interface DetectedSubtitle {
  type: DetectedSubtitleType;
  filePath: string;
  language?: string;
  confidence: number; // Match confidence 0-100
}

// Subtitle detection result
export interface SubtitleDetectionResult {
  videoFile: string;
  detectedSubtitles: DetectedSubtitle[];
}

// Subtitle matching rule
export interface SubtitleMatchRule {
  id: string;
  name: string;
  sourcePattern: string;
  targetPattern: string;
  priority: number;
  isDefault?: boolean;
}

// Subtitle matching result
export interface SubtitleMatchResult {
  baseName: string;
  source?: string;
  target?: string;
  sourceLanguage?: string;
  targetLanguage?: string;
}

// ============ Batch Proofreading Tasks ============

// Single proofreading item (one video/subtitle pair)
export interface ProofreadItem {
  id: string;
  videoPath?: string;
  sourceSubtitlePath: string;
  targetSubtitlePath?: string;
  proofreadDataFile?: string;
  sourceLanguage?: string; // Auto-detected language
  targetLanguage?: string;
  lastPosition: number; // Last proofread subtitle index
  totalCount: number; // Total subtitle count
  modifiedCount: number; // Modification count
  status: 'pending' | 'in_progress' | 'completed';
  // Available subtitle list (includes detected and user-uploaded subtitles)
  detectedSubtitles?: DetectedSubtitle[];
}

// Proofreading task (contains multiple items)
export interface ProofreadTask {
  id: string;
  name: string; // Task name, defaults to the first filename
  createdAt: number;
  updatedAt: number;
  items: ProofreadItem[]; // Included proofreading items
  currentItemIndex: number; // Index of the item currently being proofread
  status: 'in_progress' | 'completed';
}

/** File completion is authoritative, including after reopening a finished batch. */
export function deriveProofreadTaskStatus(
  items: Pick<ProofreadItem, 'status'>[],
): ProofreadTask['status'] {
  return items.length > 0 && items.every((item) => item.status === 'completed')
    ? 'completed'
    : 'in_progress';
}

// Legacy history record for backward compatibility (to be migrated)
export interface ProofreadHistory {
  id: string;
  createdAt: number;
  updatedAt: number;
  videoPath?: string;
  sourceSubtitlePath: string;
  targetSubtitlePath?: string;
  proofreadDataFile?: string;
  sourceLanguage: string;
  targetLanguage: string;
  lastPosition: number;
  modifiedCount: number;
  totalCount: number;
  status: 'in_progress' | 'completed';
  displayName?: string;
}

// Subtitle configuration for standalone proofreading mode
export interface StandaloneSubtitleConfig {
  videoPath?: string;
  sourceSubtitlePath: string;
  targetSubtitlePath?: string;
  proofreadDataFile?: string;
  sourceLanguage?: string;
  targetLanguage?: string;
}

// Language detection result
export interface LanguageDetectionResult {
  code: string; // ISO 639-1 code
  name: string; // Language name
  confidence: number; // Confidence score
}
