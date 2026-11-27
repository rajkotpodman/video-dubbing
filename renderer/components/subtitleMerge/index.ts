/**
 * Subtitle merge module exports
 */

// Main panel component
export { default as SubtitleMergePanel } from './SubtitleMergePanel';

// Child components
export { default as FileSelector } from './FileSelector';
export { default as StylePresets } from './StylePresets';
export { default as BasicStyleSettings } from './BasicStyleSettings';
export { default as AdvancedStyleSettings } from './AdvancedStyleSettings';
export { default as AlignmentSelector } from './AlignmentSelector';
export { default as VideoPreview } from './VideoPreview';
export { default as SubtitlePreviewOverlay } from './SubtitlePreviewOverlay';
export { default as MergeButton } from './MergeButton';

// Hooks
export { useSubtitleMerge } from './hooks/useSubtitleMerge';
export type {
  UseSubtitleMergeReturn,
  UseSubtitleMergeOptions,
} from './hooks/useSubtitleMerge';

// Constants
export * from './constants';

// Utility functions
export * from './utils/styleUtils';
