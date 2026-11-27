/**
 * assStyleBuilder unit tests (pure functions, no Electron dependency).
 * Run: yarn test:ass-builder
 */

import {
  buildAssStyleLine,
  buildAssDocument,
  cssColorToAss,
  backOpacityToAssAlpha,
  convertAlignment,
} from '../main/helpers/assStyleBuilder';
import { parseSubtitleCues } from '../main/helpers/subtitleFormats';
import type { SubtitleStyle } from '../types/subtitleMerge';

let failed = 0;

function assertEqual(actual: unknown, expected: unknown, label: string) {
  const ok = actual === expected;
  if (!ok) failed++;
  console.log(
    `${ok ? '✅' : '❌'} ${label}${ok ? '' : ` | expected=${expected} actual=${actual}`}`,
  );
}

function assertContains(haystack: string, needle: string, label: string) {
  const ok = haystack.includes(needle);
  if (!ok) failed++;
  console.log(
    `${ok ? '✅' : '❌'} ${label}${ok ? '' : ` | missing: ${needle}`}`,
  );
}

const baseStyle: SubtitleStyle = {
  fontName: 'Arial',
  fontSize: 24,
  primaryColor: '#FFFFFF',
  outlineColor: '#112233',
  backColor: '#FF0000',
  backOpacity: 30,
  bold: false,
  italic: false,
  underline: false,
  borderStyle: 3,
  outline: 2,
  shadow: 0,
  alignment: 2,
  marginL: 20,
  marginR: 20,
  marginV: 20,
};

// --- alpha Conversion ---
assertEqual(backOpacityToAssAlpha(100), 0, 'opacity 100% → alpha 0x00');
assertEqual(backOpacityToAssAlpha(0), 255, 'opacity 0% → alpha 0xFF');
assertEqual(backOpacityToAssAlpha(30), 179, 'opacity 30% → alpha 179(0xB3)');
assertEqual(
  backOpacityToAssAlpha(undefined),
  128,
  'Default opacity → alpha 128 (backward compatible)',
);

// --- color conversion ---
assertEqual(cssColorToAss('#FF0000', 179), '&HB30000FF', 'red + alpha 0xB3');
assertEqual(cssColorToAss('#FFFFFF'), '&H00FFFFFF', 'white opaque');
assertEqual(
  cssColorToAss('rgb( 255 , 0 , 20 )'),
  '&H001400FF',
  'RGB whitespace',
);
assertEqual(
  cssColorToAss('rgba( 255, 0, 20, 0.5 )'),
  '&H801400FF',
  'RGBA opacity',
);
assertEqual(
  cssColorToAss('rgba(255,0,20,0.5)', 128),
  '&HC01400FF',
  'RGBA times background opacity',
);
assertEqual(
  cssColorToAss('rgba(255,0,20,0)'),
  '&HFF1400FF',
  'Transparent color',
);

// --- Alignment conversion ---
assertEqual(convertAlignment(2), 2, 'numpad 2 (bottom center) → ASS 2');
assertEqual(convertAlignment(5), 10, 'numpad 5 (middle center) → ASS 10');
assertEqual(convertAlignment(8), 6, 'numpad 8 (top center) → ASS 6');
for (let alignment = 1; alignment <= 9; alignment++) {
  const value = buildAssStyleLine({
    ...baseStyle,
    alignment: alignment as SubtitleStyle['alignment'],
  })
    .slice('Style: '.length)
    .split(',')[18];
  assertEqual(
    Number(value),
    alignment,
    `V4+ style keeps numpad alignment ${alignment}`,
  );
}

// --- Style line: background box mode (core fix: OutlineColour uses background color) ---
const boxStyleLine = buildAssStyleLine(baseStyle);
console.log(`\n[BorderStyle=3] ${boxStyleLine}\n`);
assertContains(
  boxStyleLine,
  ',&HB30000FF,&HB30000FF,',
  'background box mode: both OutlineColour and BackColour use background color + alpha',
);
assertContains(boxStyleLine, ',3,2,0,', 'BorderStyle=3 / Outline=2 / Shadow=0');

// --- Background box mode clamps Outline=0 to 1 (libass only draws the background box when border > 0) ---
const zeroOutlineBoxLine = buildAssStyleLine({ ...baseStyle, outline: 0 });
assertContains(
  zeroOutlineBoxLine,
  ',3,1,0,',
  'background box mode Outline=0 → clamped to 1 (ensures box is visible)',
);
const zeroOutlinePlainLine = buildAssStyleLine({
  ...baseStyle,
  borderStyle: 1,
  outline: 0,
});
assertContains(
  zeroOutlinePlainLine,
  ',1,0,0,',
  'border+shadow mode Outline=0 keeps 0 (no outline is valid)',
);

// --- Background box mode clamps Shadow to 0 (avoids same-color offset shadow boxes) ---
const boxShadowLine = buildAssStyleLine({ ...baseStyle, shadow: 3 });
assertContains(
  boxShadowLine,
  ',3,2,0,',
  'background box mode Shadow=3 → clamped to 0 (hidden in UI, WYSIWYG)',
);

// --- Style line: border+shadow mode (unchanged behavior, shadow gains alpha) ---
const outlineStyleLine = buildAssStyleLine({
  ...baseStyle,
  borderStyle: 1,
  shadow: 1,
});
console.log(`\n[BorderStyle=1] ${outlineStyleLine}\n`);
assertContains(
  outlineStyleLine,
  ',&H00332211,&HB30000FF,',
  'border+shadow mode: OutlineColour=outline color (opaque), BackColour=background color + alpha',
);

// --- Full documentation ---
const srt = `1
00:00:01,000 --> 00:00:03,500
first line chinese
Second line

2
00:00:05,000 --> 00:00:08,000
bring{curly braces}the text of
`;
const cues = parseSubtitleCues(srt, 'srt');
const doc = buildAssDocument(cues, baseStyle);
console.log('--- generated ASS Documentation ---');
console.log(doc);
console.log('---');
assertContains(
  doc,
  'PlayResX: 384',
  'PlayResX=384 (matches ffmpeg implicit SRT conversion)',
);
assertContains(doc, 'PlayResY: 288', 'PlayResY=288');
assertContains(doc, 'ScaledBorderAndShadow: yes', 'ScaledBorderAndShadow=yes');
assertContains(
  doc,
  'Dialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,first line chinese\\NSecond line',
  'multi-line cue hard line break \\N',
);
assertContains(doc, 'bring\uFF5Bcurly braces\uFF5Dthe text of', 'Convert curly braces to fullwidth to avoid being parsed as ASS override tags');

if (failed > 0) {
  console.error(`\n${failed} Item assertion failed`);
  process.exit(1);
}
console.log('\nAll assertions passed');
