/**
 * ASS document generator: SubtitleStyle -> full ASS text.
 *
 * Shared by hard-subtitle burning and preview (JASSUB) to ensure WYSIWYG parity.
 *
 * Intentionally keeps PlayResX=384 / PlayResY=288 — the exact script resolution used by ffmpeg's
 * implicit SRT-to-ASS conversion (libass default). As a result, existing users' saved font sizes,
 * margins, outlines, and shadows render identically to the legacy force_style approach (zero
 * regression), while changing from an implicit default to an explicit declaration: any video
 * resolution scales proportionally by videoHeight / 288.
 */

import type {
  SubtitleStyle,
  SubtitleAlignment,
} from '../../types/subtitleMerge';
import type { SubtitleCue } from './subtitleFormats';
import { formatAssTime } from './subtitleFormats';
import { subtitleTextRuns, subtitleGlow } from '../../types/subtitleAppearance';
import { parseSubtitleColor } from '../../types/subtitleColor';
import { mapAssOverrideBlocks } from '../../types/assOverrides';
import {
  ASS_PLAY_RES_X,
  ASS_PLAY_RES_Y,
  absoluteSubtitleY,
  subtitleAnchor,
} from '../../types/subtitleCanvas';

/** Shared ASS script resolution for burning and preview (matches ffmpeg's implicit SRT conversion) */
export { ASS_PLAY_RES_X, ASS_PLAY_RES_Y } from '../../types/subtitleCanvas';

/** Default background opacity (percentage, ~legacy hardcoded alpha=128) */
export const DEFAULT_BACK_OPACITY = 50;

/**
 * Convert frontend numpad-style Alignment to ASS/SSA legacy Alignment.
 *
 * Frontend numpad style: 7/8/9 = top row, 4/5/6 = middle row, 1/2/3 = bottom row (left/center/right).
 * SSA legacy encoding (only for FFmpeg force_style compatibility, not used in V4+ Style lines):
 *   bottom 1/2/3; middle 9/10/11; top 5/6/7.
 */
export function convertAlignment(numpadAlignment: SubtitleAlignment): number {
  const alignmentMap: Record<SubtitleAlignment, number> = {
    1: 1,
    2: 2,
    3: 3,
    4: 9,
    5: 10,
    6: 11,
    7: 5,
    8: 6,
    9: 7,
  };
  return alignmentMap[numpadAlignment] || 2;
}

/**
 * Convert CSS color to ASS color format.
 * CSS: #RRGGBB or rgba(r, g, b, a)
 * ASS: &HAABBGGRR (Alpha, Blue, Green, Red; alpha 00 = opaque, FF = fully transparent)
 */
export function cssColorToAss(cssColor: string, alpha: number = 0): string {
  const color = parseSubtitleColor(cssColor);
  if (!color) throw new Error(`Invalid subtitle color: ${cssColor}`);
  // Color opacity and the separate background/glow opacity multiply.
  const opacity = color.opacity * (1 - Math.max(0, Math.min(255, alpha)) / 255);
  const clampedAlpha = Math.round((1 - opacity) * 255);
  const toHex = (v: number) => v.toString(16).padStart(2, '0').toUpperCase();

  return `&H${toHex(clampedAlpha)}${toHex(color.blue)}${toHex(color.green)}${toHex(color.red)}`;
}

export function assPrimaryColorTags(color: string): string {
  const ass = cssColorToAss(color);
  // Override colors use BGR; unlike style colors, their alpha is a separate tag.
  return `{\\1c&H${ass.slice(4)}&\\1a&H${ass.slice(2, 4)}&}`;
}

/** Background opacity (0-100%) -> ASS alpha (0-255, inverted semantics: 00 = opaque) */
export function backOpacityToAssAlpha(backOpacity: number | undefined): number {
  const opacity = Number.isFinite(backOpacity)
    ? Math.max(0, Math.min(100, backOpacity as number))
    : DEFAULT_BACK_OPACITY;
  return Math.round((1 - opacity / 100) * 255);
}

/**
 * Build a [V4+ Styles] Style line.
 *
 * Color mapping follows libass's actual rendering semantics (core fix for the background color bug):
 * - BorderStyle=3 (opaque box): OutlineColour draws the background box and BackColour draws its shadow;
 *   both use the user's background color + opacity (same color for shadow to avoid a mismatched edge when shadow > 0);
 *   Outline controls the box padding. In this mode libass does not draw text outlines, so reusing OutlineColour has no downside.
 * - BorderStyle=1 (outline + shadow): OutlineColour uses the outline color (opaque),
 *   and BackColour uses the background/shadow color + user opacity.
 */
export function buildAssStyleLine(style: SubtitleStyle): string {
  const assAlpha = backOpacityToAssAlpha(style.backOpacity);
  const isBoxMode = style.borderStyle === 3;

  const primaryColour = cssColorToAss(style.primaryColor);
  const outlineColour = isBoxMode
    ? cssColorToAss(style.backColor, assAlpha)
    : cssColorToAss(style.outlineColor);
  const backColour = cssColorToAss(style.backColor, assAlpha);

  // libass only draws the background box when border > 0 (box = outline area filled as a solid rectangle).
  // In box mode Outline acts as box padding; clamp to at least 1 to avoid the confusion of
  // "selected background box with border width 0 -> no box visible at all".
  const effectiveOutline = isBoxMode
    ? Math.max(style.outline, 1)
    : style.outline;
  // In box mode Shadow draws a same-color offset "shadow box" (double-edge look).
  // The UI hides shadow settings in this mode, so clamp to 0 here for WYSIWYG parity.
  const effectiveShadow = isBoxMode ? 0 : style.shadow;

  // Style lines are comma-separated fixed-column CSV; commas or newlines in font names shift
  // subsequent fields and cause silent libass misrendering. ASS has no escape syntax, so strip them
  // (font family names themselves do not contain these characters).
  const safeFontName = style.fontName.replace(/[,\r\n]/g, ' ').trim();

  const fields = [
    'Default', // Name
    safeFontName, // Fontname
    String(style.fontSize), // Fontsize
    primaryColour, // PrimaryColour
    '&H000000FF', // SecondaryColour (karaoke only, unused)
    outlineColour, // OutlineColour
    backColour, // BackColour
    style.bold ? '-1' : '0', // Bold
    style.italic ? '-1' : '0', // Italic
    style.underline ? '-1' : '0', // Underline
    '0', // StrikeOut
    '100', // ScaleX
    '100', // ScaleY
    '0', // Spacing
    '0', // Angle
    String(style.borderStyle), // BorderStyle
    String(effectiveOutline), // Outline
    String(effectiveShadow), // Shadow
    String(style.alignment), // V4+ uses numpad alignment directly.
    String(style.marginL), // MarginL
    String(style.marginR), // MarginR
    String(style.marginV), // MarginV
    '1', // Encoding
  ];

  return `Style: ${fields.join(',')}`;
}

/** Escape ASS Dialogue text: convert newlines to \N and neutralize curly braces that could start override tags */
function escapeAssText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\{/g, '\uff5b') // Fullwidth replacement to avoid parsing as override tags
    .replace(/\}/g, '\uff5d')
    .replace(/\n/g, '\\N');
}

export function styledAssText(text: string, style: SubtitleStyle): string {
  if (
    !style.secondLineColor &&
    !style.highlightTerms?.some((term) => term.trim())
  )
    return escapeAssText(text);
  return subtitleTextRuns(text, style)
    .map((run) => `${assPrimaryColorTags(run.color)}${escapeAssText(run.text)}`)
    .join('');
}

export function assGlowTags(style: SubtitleStyle): string {
  const glow = subtitleGlow(style);
  const color = cssColorToAss(style.glowColor || '#FFFFFF', 96);
  return glow
    ? `{\\1a&HFF&\\3c&H${color.slice(4)}&\\3a&H${color.slice(2, 4)}&\\bord${style.outline + glow}\\blur${glow}\\shad0}`
    : '';
}

export function assGlowText(text: string, style: SubtitleStyle): string {
  const tags = assGlowTags(style);
  return (
    tags +
    mapAssOverrideBlocks(text, (tag) => {
      if (tag.startsWith('\\r')) return `${tag}${tags.slice(1, -1)}`;
      if (/^\\1a(?:&|$)/.test(tag)) return '\\1a&HFF&';
      if (/^\\alpha(?:&|$)/.test(tag)) return `${tag}\\1a&HFF&`;
      return tag;
    })
  );
}

/**
 * Generate a complete ASS document (Script Info + Styles + Events).
 * Shared by burning and preview so both renderers receive identical input.
 */
export function buildAssDocument(
  cues: SubtitleCue[],
  style: SubtitleStyle,
): string {
  const anchor = subtitleAnchor(style);
  const position =
    absoluteSubtitleY(style) === undefined
      ? ''
      : `{\\an${style.alignment}\\pos(${Number(anchor.x.toFixed(3))},${Number(anchor.y.toFixed(3))})}`;
  const header = `[Script Info]
ScriptType: v4.00+
Collisions: Normal
PlayResX: ${ASS_PLAY_RES_X}
PlayResY: ${ASS_PLAY_RES_Y}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
${buildAssStyleLine(style)}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const events = cues
    .filter((cue) => cue.text.trim() !== '' && cue.endMs > cue.startMs)
    .flatMap((cue) => {
      const timing = `${formatAssTime(cue.startMs)},${formatAssTime(cue.endMs)},Default,,0,0,0,,`;
      const text = styledAssText(cue.text, style);
      const glow = assGlowTags(style);
      return glow
        ? [
            `Dialogue: 0,${timing}${position}${assGlowText(text, style)}`,
            `Dialogue: 1,${timing}${position}${text}`,
          ]
        : [`Dialogue: 0,${timing}${position}${text}`];
    })
    .join('\n');

  return header + events + '\n';
}
