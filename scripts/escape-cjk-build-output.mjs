import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { decode, encode } from '@jridgewell/sourcemap-codec';

const appDir = path.resolve('app');
const cjkPattern =
  /[\u2e80-\u2eff\u2f00-\u2fff\u3000-\u303f\u3040-\u30ff\u3100-\u312f\u3130-\u318f\u3190-\u319f\u31a0-\u31bf\u31c0-\u31ef\u31f0-\u31ff\u3200-\u32ff\u3300-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua960-\ua97f\uac00-\ud7af\uf900-\ufaff\ufe10-\ufe1f\ufe30-\ufe4f\uff00-\uffef\u{1b000}-\u{1b16f}\u{20000}-\u{2fa1f}\u{30000}-\u{323af}]/gu;

function isCjk(codePoint) {
  return (
    (codePoint >= 0x2e80 && codePoint <= 0x2fff) ||
    (codePoint >= 0x3000 && codePoint <= 0x33ff) ||
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xa960 && codePoint <= 0xa97f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7af) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe1f) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe4f) ||
    (codePoint >= 0xff00 && codePoint <= 0xffef) ||
    (codePoint >= 0x1b000 && codePoint <= 0x1b16f) ||
    (codePoint >= 0x20000 && codePoint <= 0x2fa1f) ||
    (codePoint >= 0x30000 && codePoint <= 0x323af)
  );
}

function escapeCodePoint(character) {
  return Array.from(
    { length: character.length },
    (_, index) =>
      `\\u${character.charCodeAt(index).toString(16).padStart(4, '0')}`,
  ).join('');
}

function escapeCjk(text) {
  cjkPattern.lastIndex = 0;
  const escaped = text.replace(cjkPattern, escapeCodePoint);
  cjkPattern.lastIndex = 0;
  return escaped;
}

function countCjk(text) {
  return text.match(new RegExp(cjkPattern.source, 'gu'))?.length ?? 0;
}

function columnDeltas(line) {
  const offsets = new Uint32Array(line.length + 1);
  let column = 0;
  let delta = 0;
  for (const character of line) {
    for (let unit = 0; unit < character.length; unit += 1) {
      offsets[column + unit] = delta;
    }
    if (isCjk(character.codePointAt(0))) {
      delta += escapeCodePoint(character).length - character.length;
    }
    column += character.length;
    offsets[column] = delta;
  }
  return offsets;
}

function updateSourceMap(sourceMap, originalBundle) {
  if (typeof sourceMap.mappings !== 'string') {
    throw new Error('Cannot adjust a source map without mappings');
  }

  const lines = originalBundle.split('\n');
  const mappings = decode(sourceMap.mappings);
  for (let lineIndex = 0; lineIndex < mappings.length; lineIndex += 1) {
    const offsets = columnDeltas(lines[lineIndex] ?? '');
    for (const segment of mappings[lineIndex]) {
      segment[0] += offsets[Math.min(segment[0], offsets.length - 1)];
    }
  }
  sourceMap.mappings = encode(mappings);
  return sourceMap;
}

async function* walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(fullPath);
    else if (entry.isFile()) yield fullPath;
  }
}

async function processJavaScript(filePath) {
  const original = await readFile(filePath, 'utf8');
  const escaped = escapeCjk(original);
  if (escaped === original) return 0;

  await writeFile(filePath, escaped, 'utf8');
  const mapPath = `${filePath}.map`;
  try {
    const mapText = await readFile(mapPath, 'utf8');
    const sourceMap = updateSourceMap(JSON.parse(mapText), original);
    await writeFile(mapPath, escapeCjk(JSON.stringify(sourceMap)), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  return countCjk(original);
}

let escapedCharacters = 0;
for await (const filePath of walk(appDir)) {
  const extension = path.extname(filePath).toLowerCase();
  if (['.js', '.cjs', '.mjs'].includes(extension)) {
    escapedCharacters += await processJavaScript(filePath);
    continue;
  }

  const contents = await readFile(filePath);
  if (contents.includes(0)) continue;
  const text = contents.toString('utf8');
  if (!cjkPattern.test(text)) {
    cjkPattern.lastIndex = 0;
    continue;
  }
  cjkPattern.lastIndex = 0;

  if (extension === '.map') {
    await writeFile(
      filePath,
      escapeCjk(JSON.stringify(JSON.parse(text))),
      'utf8',
    );
    continue;
  }

  throw new Error(
    `CJK characters found in unsupported build output: ${filePath}`,
  );
}

console.log(
  `Escaped ${escapedCharacters} CJK characters in generated JavaScript.`,
);
