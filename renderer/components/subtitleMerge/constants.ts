/**
 * Subtitle merge feature constants and style presets
 */

import type { SubtitleStyle, StylePreset } from '../../../types/subtitleMerge';

/**
 * Returns a CJK-friendly default font by platform.
 * Arial lacks CJK glyphs, causing Chinese subtitles to fall back to a random font in libass during burn-in.
 */
export const getPlatformDefaultFont = (): string => {
  if (typeof navigator === 'undefined') return 'Arial';
  const ua = `${navigator.platform || ''} ${navigator.userAgent || ''}`;
  if (/mac/i.test(ua)) return 'PingFang SC';
  if (/win/i.test(ua)) return 'Microsoft YaHei';
  return 'Noto Sans CJK SC';
};

/**
 * Default subtitle style
 */
export const DEFAULT_STYLE: SubtitleStyle = {
  fontName: 'Arial',
  fontSize: 24,
  primaryColor: '#FFFFFF',
  outlineColor: '#000000',
  backColor: '#000000',
  backOpacity: 50,
  bold: false,
  italic: false,
  underline: false,
  borderStyle: 1,
  outline: 2,
  shadow: 1,
  alignment: 2,
  marginL: 20,
  marginR: 20,
  marginV: 20,
};

/**
 * Default subtitle style (font determined dynamically by runtime platform)
 */
export const getDefaultStyle = (): SubtitleStyle => ({
  ...DEFAULT_STYLE,
  fontName: getPlatformDefaultFont(),
});

/**
 * Preset style list
 */
export const STYLE_PRESETS: StylePreset[] = [
  {
    id: 'compact_bottom_single',
    name: 'Compact Bottom Single-Line',
    nameKey: 'presetCompactBottom',
    style: {
      ...DEFAULT_STYLE,
      fontName: 'Arial',
      fontSize: 12,
      primaryColor: '#FFFFFF',
      outlineColor: '#000000',
      backColor: '#000000',
      backOpacity: 50,
      bold: false,
      borderStyle: 1,
      outline: 1,
      shadow: 0.5,
      alignment: 2,
      marginL: 16,
      marginR: 16,
      marginV: 8,
    },
  },
  {
    id: 'bilibili_knowledge',
    name: 'Bilibili Knowledge',
    nameKey: 'presetBilibili',
    style: {
      ...DEFAULT_STYLE,
      fontName: 'Arial Unicode MS',
      fontSize: 30,
      bold: true,
      borderStyle: 3,
      backOpacity: 100,
      outline: 3,
      shadow: 0,
      highlightColor: '#FFFF00',
      highlightTerms: ['Video Dubbing'],
    },
  },
  {
    id: 'netflix_bilingual',
    name: 'Netflix Bilingual',
    nameKey: 'presetNetflix',
    style: {
      ...DEFAULT_STYLE,
      fontName: 'Courier New',
      fontSize: 22,
      primaryColor: '#FFFF00',
      secondLineColor: '#FFFFFF',
      outline: 0.6,
      shadow: 1,
      backOpacity: 80,
      marginV: 24,
    },
  },
  {
    id: 'variety_glow',
    name: 'Variety Fancy',
    nameKey: 'presetVariety',
    style: {
      ...DEFAULT_STYLE,
      fontName: 'Arial Unicode MS',
      fontSize: 32,
      bold: true,
      italic: true,
      primaryColor: '#FFFFFF',
      outlineColor: '#80205D',
      outline: 3.5,
      shadow: 0,
      glow: 3,
      glowColor: '#F472B6',
    },
  },
  {
    id: 'classic',
    name: 'Classic White with Black Outline',
    nameKey: 'presetClassic',
    style: {
      fontName: 'Arial',
      fontSize: 24,
      primaryColor: '#FFFFFF',
      outlineColor: '#000000',
      backColor: '#000000',
      backOpacity: 50,
      bold: false,
      italic: false,
      underline: false,
      borderStyle: 1,
      outline: 2,
      shadow: 1,
      alignment: 2,
      marginL: 20,
      marginR: 20,
      marginV: 20,
    },
  },
  {
    id: 'movie',
    name: 'Movie Subtitles',
    nameKey: 'presetMovie',
    style: {
      fontName: 'Georgia',
      fontSize: 28,
      primaryColor: '#FFFFC8',
      outlineColor: '#000000',
      backColor: '#000000',
      backOpacity: 50,
      bold: false,
      italic: false,
      underline: false,
      borderStyle: 1,
      outline: 2,
      shadow: 2,
      alignment: 2,
      marginL: 30,
      marginR: 30,
      marginV: 30,
    },
  },
  {
    id: 'youtube',
    name: 'YouTube Style',
    nameKey: 'presetYoutube',
    style: {
      fontName: 'Roboto',
      fontSize: 22,
      primaryColor: '#FFFFFF',
      outlineColor: '#000000',
      backColor: '#000000',
      // YouTube style: slightly more opaque background box, closer to the official player look
      backOpacity: 80,
      bold: false,
      italic: false,
      underline: false,
      borderStyle: 3,
      // In background box mode, outline acts as box padding (libass requires >0 to draw the box)
      outline: 2,
      shadow: 0,
      alignment: 2,
      marginL: 20,
      marginR: 20,
      marginV: 15,
    },
  },
  {
    id: 'black_box',
    name: 'White on Black Box',
    nameKey: 'presetBlackBox',
    style: {
      fontName: 'Arial',
      fontSize: 24,
      primaryColor: '#FFFFFF',
      outlineColor: '#000000',
      backColor: '#000000',
      // Fully opaque: completely covers the subtitle area, ideal for busy scenes or when subtitles need to stand out
      backOpacity: 100,
      bold: false,
      italic: false,
      underline: false,
      borderStyle: 3,
      outline: 3,
      shadow: 0,
      alignment: 2,
      marginL: 20,
      marginR: 20,
      marginV: 20,
    },
  },
  {
    id: 'clean',
    name: 'Clean Minimal',
    nameKey: 'presetClean',
    style: {
      fontName: 'Helvetica Neue',
      fontSize: 22,
      primaryColor: '#FFFFFF',
      outlineColor: '#333333',
      backColor: '#000000',
      backOpacity: 50,
      bold: false,
      italic: false,
      underline: false,
      borderStyle: 1,
      outline: 1,
      shadow: 0,
      alignment: 2,
      marginL: 20,
      marginR: 20,
      marginV: 25,
    },
  },
  {
    id: 'bold_impact',
    name: 'Bold Impact',
    nameKey: 'presetBoldImpact',
    style: {
      fontName: 'Impact',
      fontSize: 26,
      primaryColor: '#FFFF00',
      outlineColor: '#000000',
      backColor: '#000000',
      backOpacity: 50,
      bold: true,
      italic: false,
      underline: false,
      borderStyle: 1,
      outline: 3,
      shadow: 2,
      alignment: 2,
      marginL: 20,
      marginR: 20,
      marginV: 20,
    },
  },
];

/**
 * Font size range
 */
export const FONT_SIZE_RANGE = {
  min: 12,
  max: 72,
  default: 24,
};

/**
 * Outline width range
 */
export const OUTLINE_RANGE = {
  min: 0,
  max: 10,
  default: 2,
};

/**
 * Shadow distance range
 */
export const SHADOW_RANGE = {
  min: 0,
  max: 10,
  default: 1,
};

/**
 * Background opacity range (percentage)
 */
export const BACK_OPACITY_RANGE = {
  min: 0,
  max: 100,
  step: 5,
  default: 50,
};

/**
 * Margin range
 */
export const MARGIN_RANGE = {
  min: 0,
  max: 200,
  default: 20,
};

/**
 * Border style options
 */
export const BORDER_STYLE_OPTIONS = [
  { value: 1, label: 'Outline + Shadow', labelKey: 'borderStyleOutline' },
  { value: 3, label: 'Background Box', labelKey: 'borderStyleBox' },
];
