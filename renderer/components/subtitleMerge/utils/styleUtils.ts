/**
 * Subtitle style tool function
 * for frontend CSS Preview simulation
 */

import type {
  SubtitleStyle,
  SubtitleAlignment,
} from '../../../../types/subtitleMerge';
import {
  absoluteSubtitleY,
  subtitleAnchor,
} from '../../../../types/subtitleCanvas';
import { subtitleGlow } from '../../../../types/subtitleAppearance';
import { parseSubtitleColor } from '../../../../types/subtitleColor';

/**
 * libass subtitle burning "equivalent script height": FontSize is based on this value, then scaled to the actual video height.
 * Preview uses "preview box height / this value" as the scale factor so CSS simulated font size matches the burned-in font size,
 * remaining WYSIWYG regardless of preview box size or video resolution.
 *
 * This value is calibrated from measured "font ink height" (more reliable than back-calculating from em, as full-block chars █ exceed em and cause bias):
 *   - libass: Hiragino "char" at FontSize=72, frame height 720 -> ink height ≈ 141px, frame ratio ≈ 19.6%;
 *   - Browser canvas measureText: CJK font ink height ≈ 0.91 * font-size (CJK fonts nearly fill the em square).
 *   Setting the two ratios equal -> equivalent height = 72 * 0.91 / 0.196 ≈ 333 (largely independent of font and resolution).
 * Measured at K=333: preview (PingFang) and burned-in (Hiragino) font sizes match at both 24 and 72 (deviation < 1%).
 */
export const LIBASS_SRT_PLAYRES_Y = 333;

/**
 * Convert subtitle style to CSS style object
 * Used for front-end real-time preview
 * @param scale Scale factor of preview box relative to libass script height (box height / 288), defaults to 1
 */
export function subtitleStyleToCSS(
  style: SubtitleStyle,
  scale: number = 1,
): React.CSSProperties {
  const s = scale > 0 ? scale : 1;
  const css: React.CSSProperties = {
    fontFamily: style.fontName,
    fontSize: `${style.fontSize * s}px`,
    color: style.primaryColor,
    fontWeight: style.bold ? 'bold' : 'normal',
    fontStyle: style.italic ? 'italic' : 'normal',
    textDecoration: style.underline ? 'underline' : 'none',
    textAlign: getTextAlign(style.alignment),
    padding: `${4 * s}px ${8 * s}px`,
    // libass line spacing ≈ 1.2em; match preview so multi-line subtitle previews are not taller than burned-in output
    lineHeight: 1.2,
    // Wrapping behavior matched to libass (WrapStyle is not set in force_style, so by default it wraps only on spaces):
    //   - pre-wrap: preserves explicit line breaks and spaces, and soft-wraps at spaces (English / space-separated text wraps);
    //   - word-break: keep-all: forbids breaking inside CJK characters, so long pure-CJK lines (without spaces) do not wrap
    //     and overflow the frame, centered and clipped by the preview box's overflow-hidden;
    //   - overflow-wrap: normal: does not force-break long strings.
    // Result: pure CJK lines do not wrap, while space-separated text wraps at spaces, matching the burned-in output (WYSIWYG).
    whiteSpace: 'pre-wrap',
    wordBreak: 'keep-all',
    overflowWrap: 'normal',
  };

  // Background opacity (0-100%, default 50, same semantics as backOpacityToAssAlpha on the burning side)
  const backAlpha = (style.backOpacity ?? 50) / 100;

  // Handle according to border style
  if (style.borderStyle === 3) {
    // Background box mode: color and opacity follow user settings (matching burned-in output);
    // libass background boxes are sharp rectangles with no rounded corners, ensuring fallback preview stays accurate
    css.backgroundColor = colorWithOpacity(style.backColor, backAlpha);
  } else {
    // border + shadow mode
    const shadows: string[] = [];

    // Text outline effect (outline offset scales proportionally to keep visual weight consistent with font size)
    if (style.outline > 0) {
      const outlineSize = Math.min(style.outline, 4);
      for (let x = -outlineSize; x <= outlineSize; x++) {
        for (let y = -outlineSize; y <= outlineSize; y++) {
          if (x !== 0 || y !== 0) {
            shadows.push(`${x * s}px ${y * s}px 0 ${style.outlineColor}`);
          }
        }
      }
    }

    // Shadow effect (shadow color also applies background opacity, consistent with BackColour alpha on the burning side)
    if (style.shadow > 0) {
      shadows.push(
        `${style.shadow * s}px ${style.shadow * s}px ${style.shadow * s}px ${colorWithOpacity(style.backColor, backAlpha)}`,
      );
    }

    if (shadows.length > 0) {
      css.textShadow = shadows.join(', ');
    }
    const glow = subtitleGlow(style);
    if (glow)
      css.filter = `drop-shadow(0 0 ${glow * s}px ${style.glowColor || '#FFFFFF'})`;
  }

  return css;
}

/**
 * Get the positioning style of the subtitle container
 * @param scale Scale factor of preview box relative to libass script height (box height / 288), defaults to 1
 */
export function getSubtitleContainerStyle(
  style: SubtitleStyle,
  containerWidth: number,
  containerHeight: number,
  scale: number = 1,
): React.CSSProperties {
  const s = scale > 0 ? scale : 1;
  const css: React.CSSProperties = {
    position: 'absolute',
    display: 'flex',
    justifyContent: getJustifyContent(style.alignment),
    alignItems: getAlignItems(style.alignment),
    padding: `${style.marginV * s}px ${style.marginR * s}px ${style.marginV * s}px ${style.marginL * s}px`,
    boxSizing: 'border-box',
    width: '100%',
    pointerEvents: 'none',
  };

  // Set position based on vertical alignment
  const verticalPosition = getVerticalPosition(style.alignment);
  const absoluteY = absoluteSubtitleY(style);
  if (absoluteY !== undefined) {
    css.paddingTop = 0;
    css.paddingBottom = 0;
    css.top = `${absoluteY}%`;
    css.transform = `translateY(-${subtitleAnchor(style).vertical * 100}%)`;
  } else if (verticalPosition === 'top') {
    css.top = 0;
  } else if (verticalPosition === 'middle') {
    css.top = '50%';
    css.transform = 'translateY(-50%)';
  } else {
    css.bottom = 0;
  }

  return css;
}

/**
 * Get text alignment based on alignment
 */
function getTextAlign(
  alignment: SubtitleAlignment,
): 'left' | 'center' | 'right' {
  // 1,4,7 = left
  // 2,5,8 = center
  // 3,6,9 = right
  const col = (alignment - 1) % 3;
  if (col === 0) return 'left';
  if (col === 1) return 'center';
  return 'right';
}

/**
 * Get level flex Alignment
 */
function getJustifyContent(
  alignment: SubtitleAlignment,
): 'flex-start' | 'center' | 'flex-end' {
  const col = (alignment - 1) % 3;
  if (col === 0) return 'flex-start';
  if (col === 1) return 'center';
  return 'flex-end';
}

/**
 * Get vertical flex Alignment
 */
function getAlignItems(
  alignment: SubtitleAlignment,
): 'flex-start' | 'center' | 'flex-end' {
  const row = Math.floor((alignment - 1) / 3);
  if (row === 0) return 'flex-end'; // 1,2,3 bottom
  if (row === 1) return 'center'; // 4,5,6 middle
  return 'flex-start'; // 7,8,9 top
}

/**
 * Get vertical position
 */
function getVerticalPosition(
  alignment: SubtitleAlignment,
): 'top' | 'middle' | 'bottom' {
  // 1,2,3 = bottom
  // 4,5,6 = middle
  // 7,8,9 = top
  const row = Math.floor((alignment - 1) / 3);
  if (row === 0) return 'bottom';
  if (row === 1) return 'middle';
  return 'top';
}

/**
 * Complete colors only; incomplete draft input has no CSS preview.
 */
function colorWithOpacity(value: string, opacity: number = 1): string {
  const color = parseSubtitleColor(value);
  return color
    ? `rgba(${color.red}, ${color.green}, ${color.blue}, ${color.opacity * opacity})`
    : 'transparent';
}

/**
 * Format duration
 */
export function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);

  if (h > 0) {
    return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }
  return `${m}:${s.toString().padStart(2, '0')}`;
}
