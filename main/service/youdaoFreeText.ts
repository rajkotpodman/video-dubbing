/**
 * Subtitle text processing for Youdao free translation (pure functions, stateless, no network).
 *
 * Machine translation corrupts HTML tags, ASS override tags, ♪ notes, dialogue dashes,
 * and bracketed sound effects in subtitles, so leading/trailing markers on each line are
 * stripped and recorded before sending, then restored in place after translation. Sentences
 * split across line breaks are merged into a single paragraph for translation to avoid
 * producing two broken fragments. See D4 and D5 in
 * openspec/changes/add-youdao-free-translator/design.md for the full rule set.
 */

export interface ParagraphPlan {
  /** Single-line text sent to the server, without `\n` */
  send: string;
  /** Leading markers restored before the translated text (line-start tags, notes, dashes, etc.) */
  lead: string;
  /** Trailing markers restored after the translated text */
  trail: string;
  /** Bracket pair wrapping the whole line, restored around the translation */
  wrap?: { open: string; close: string };
}

export type CueItem =
  | { type: 'raw'; text: string }
  | { type: 'para'; index: number };

export interface CuePlan {
  /** Ordered by line sequence within the cue; `raw` is output verbatim, `para` takes the corresponding paragraph translation */
  items: CueItem[];
  paragraphs: ParagraphPlan[];
}

interface Tag {
  /** Pairing identifier; null means unpaired (positioning, color, <br>, etc.) */
  name: string | null;
  open: boolean;
}

interface Part {
  text: string;
  tag?: Tag;
  dropped?: boolean;
}

interface ParsedLine {
  raw: string;
  skip: boolean;
  leadParts: Part[];
  trailParts: Part[];
  bodyTags: Tag[];
  body: string;
  hasDash: boolean;
  wrap?: { open: string; close: string };
}

const LETTER = /\p{L}/u;
const CJK =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

const HTML_TAG_SOURCE = '<\\/?[a-zA-Z][^<>]*>';
const ASS_BLOCK_SOURCE = '\\{\\\\[^{}]*\\}';
const LEAD_PART = new RegExp(
  `^(?:\\s+|${HTML_TAG_SOURCE}|${ASS_BLOCK_SOURCE}|[♪♫]|[-–—]+\\s*)`,
);
const TRAIL_PART = new RegExp(
  `(?:\\s+|${HTML_TAG_SOURCE}|${ASS_BLOCK_SOURCE}|[♪♫])$`,
);
const INLINE_TAG = new RegExp(`${HTML_TAG_SOURCE}|${ASS_BLOCK_SOURCE}`, 'g');
const HTML_TAG = new RegExp(`^${HTML_TAG_SOURCE}$`);
const PAIRABLE_HTML = new Set(['i', 'b', 'u', 's', 'font']);
const ASS_TOGGLE = /^\{\\([ibus])([01])\}$/;
const SENTENCE_END = /[.?!\u2026\u3002\uff01\uff1f\u203c\u2047]$/;
const CLOSING_CHARS = /[\s"'”’»\u300d\u300f\uff09)\]]+$/;

function classifyTag(raw: string): Tag {
  const ass = raw.match(ASS_TOGGLE);
  if (ass) return { name: `ass:${ass[1]}`, open: ass[2] === '1' };
  if (HTML_TAG.test(raw)) {
    const name = raw.match(/^<\/?([a-zA-Z][a-zA-Z0-9]*)/)![1].toLowerCase();
    if (PAIRABLE_HTML.has(name) && !raw.endsWith('/>')) {
      return { name, open: !raw.startsWith('</') };
    }
  }
  return { name: null, open: true };
}

function endsSentence(body: string): boolean {
  return SENTENCE_END.test(body.replace(CLOSING_CHARS, ''));
}

function joinBodies(left: string, right: string): string {
  const a = left.slice(-1);
  const b = right.slice(0, 1);
  return CJK.test(a) || CJK.test(b) ? left + right : `${left} ${right}`;
}

function parseLine(raw: string): ParsedLine {
  let rest = raw;
  const leadParts: Part[] = [];
  let hasDash = false;
  for (;;) {
    const match = rest.match(LEAD_PART);
    if (!match) break;
    const piece = match[0];
    const part: Part = { text: piece };
    if (/^[-–—]/.test(piece)) hasDash = true;
    else if (/^[<{]/.test(piece)) part.tag = classifyTag(piece);
    leadParts.push(part);
    rest = rest.slice(piece.length);
  }

  const trailParts: Part[] = [];
  for (;;) {
    const match = rest.match(TRAIL_PART);
    if (!match) break;
    const piece = match[0];
    const part: Part = { text: piece };
    if (/^[<{]/.test(piece)) part.tag = classifyTag(piece);
    trailParts.unshift(part);
    rest = rest.slice(0, rest.length - piece.length);
  }

  const bodyTags: Tag[] = [];
  let body = rest
    .replace(INLINE_TAG, (piece) => {
      const tag = classifyTag(piece);
      bodyTags.push(tag);
      // emphasis tags vanish; anything else (e.g. <br>) may separate words
      return tag.name ? '' : ' ';
    })
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

  let wrap: ParsedLine['wrap'];
  const bracket = body.match(/^\[([^[\]]*)\]$/) || body.match(/^\(([^()]*)\)$/);
  if (bracket) {
    wrap = { open: body[0], close: body[body.length - 1] };
    body = bracket[1].trim();
  }

  return {
    raw,
    skip: !LETTER.test(body),
    leadParts,
    trailParts,
    bodyTags,
    body,
    hasDash,
    wrap,
  };
}

/** Split a subtitle cue into paragraphs to translate and the metadata needed to restore it. */
export function planCue(cue: string): CuePlan {
  const lines = cue.split(/\r?\n/).map(parseLine);

  // Group lines into paragraphs; lines without letters stay raw and break paragraphs.
  type Group = { lines: ParsedLine[]; closed: boolean };
  const layout: Array<ParsedLine | Group> = [];
  let current: Group | null = null;
  for (const line of lines) {
    if (line.skip) {
      current = null;
      layout.push(line);
      continue;
    }
    if (!current || line.hasDash || line.wrap || current.closed) {
      current = { lines: [line], closed: false };
      layout.push(current);
    } else {
      current.lines.push(line);
    }
    current.closed = Boolean(line.wrap) || endsSentence(line.body);
  }

  // Pair emphasis tags across the whole cue. A tag we will keep loses its
  // partner when the partner is removed (mid-line, or inside a merged
  // paragraph), so the pair is dropped together.
  const tokens: Array<{ tag: Tag; part?: Part; kept: boolean }> = [];
  for (const entry of layout) {
    if ('raw' in entry) {
      const line = entry;
      for (const part of [...line.leadParts, ...line.trailParts]) {
        if (part.tag) tokens.push({ tag: part.tag, kept: true });
      }
      continue;
    }
    entry.lines.forEach((line, index) => {
      const first = index === 0;
      const last = index === entry.lines.length - 1;
      for (const part of line.leadParts) {
        if (part.tag) tokens.push({ tag: part.tag, part, kept: first });
      }
      for (const tag of line.bodyTags) tokens.push({ tag, kept: false });
      for (const part of line.trailParts) {
        if (part.tag) tokens.push({ tag: part.tag, part, kept: last });
      }
    });
  }
  const stacks = new Map<string, Array<(typeof tokens)[number]>>();
  for (const token of tokens) {
    const { name, open } = token.tag;
    if (!name) continue;
    if (open) {
      const stack = stacks.get(name) || [];
      stack.push(token);
      stacks.set(name, stack);
      continue;
    }
    const opener = stacks.get(name)?.pop();
    if (!opener || opener.kept === token.kept) continue;
    const keptSide = opener.kept ? opener : token;
    if (keptSide.part) keptSide.part.dropped = true;
  }

  const items: CueItem[] = [];
  const paragraphs: ParagraphPlan[] = [];
  for (const entry of layout) {
    if ('raw' in entry) {
      items.push({ type: 'raw', text: entry.raw });
      continue;
    }
    const first = entry.lines[0];
    const last = entry.lines[entry.lines.length - 1];
    const visible = (parts: Part[]) =>
      parts
        .filter((part) => !part.dropped)
        .map((part) => part.text)
        .join('');
    paragraphs.push({
      send: entry.lines
        .map((line) => line.body)
        .reduce((acc, body) => joinBodies(acc, body)),
      lead: visible(first.leadParts),
      trail: visible(last.trailParts),
      wrap: first.wrap,
    });
    items.push({ type: 'para', index: paragraphs.length - 1 });
  }
  return { items, paragraphs };
}

/** Restore a cue from paragraph translations; the translations array maps 1-to-1 with `plan.paragraphs`. */
export function restoreCue(plan: CuePlan, translations: string[]): string {
  return plan.items
    .map((item) => {
      if (item.type === 'raw') return item.text;
      const paragraph = plan.paragraphs[item.index];
      let translated = (translations[item.index] ?? '').trim();
      if (/[-–—]/.test(paragraph.lead)) {
        // the dash is restored from the source; don't stack another one
        translated = translated.replace(/^(?:[-–—]+\s*)+/, '');
      }
      if (paragraph.wrap) {
        translated = paragraph.wrap.open + translated + paragraph.wrap.close;
      }
      return paragraph.lead + translated + paragraph.trail;
    })
    .join('\n');
}

/**
 * Normalization for echo comparison: NFKC (the server echoes halfwidth brackets and
 * digits as fullwidth) and strip whitespace and punctuation.
 */
export function normalizeEcho(value: string): string {
  return value.normalize('NFKC').replace(/[\s\p{P}\p{S}]+/gu, '');
}

const FULL_WIDTH_PUNCTUATION: Record<string, string> = {
  ',': '\uff0c',
  '?': '\uff1f',
  '!': '\uff01',
  ':': '\uff1a',
  ';': '\uff1b',
};

/** Normalize Chinese target translations: strip trailing newlines, convert halfwidth punctuation adjacent to Han characters to fullwidth, and convert fullwidth digits to halfwidth. */
export function normalizeChineseTranslation(value: string): string {
  return value
    .replace(/[\r\n]+$/, '')
    .replace(/[\uff10-\uff19]/g, (digit) =>
      String.fromCharCode(digit.charCodeAt(0) - 0xfee0),
    )
    .replace(
      /(?<=\p{Script=Han})[,?!:;]|[,?!:;](?=\p{Script=Han})/gu,
      (mark) => FULL_WIDTH_PUNCTUATION[mark],
    );
}
