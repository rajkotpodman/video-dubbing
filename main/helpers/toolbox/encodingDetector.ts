/**
 * Cross-platform character encoding detection and encoding/decoding utility module
 *
 * Primarily targets legacy Windows ANSI (GBK/GB2312/GB18030), Big5, and UTF-8/UTF-16 subtitle files with BOM,
 * providing deterministic BOM sniffing, Node native TextDecoder fatal-mode validation, and seamless fault-tolerant fallback.
 */

import iconv from 'iconv-lite';
import type { EncodingDetectResult } from '../../../types/toolbox';

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const UTF16LE_BOM = Buffer.from([0xff, 0xfe]);
const UTF16BE_BOM = Buffer.from([0xfe, 0xff]);

/**
 * Detect the text encoding of a Buffer
 */
export function detectBufferEncoding(buffer: Buffer): EncodingDetectResult {
  if (!buffer || buffer.length === 0) {
    return {
      encoding: 'UTF-8',
      hasBom: false,
      confidence: 1.0,
      sampleText: '',
    };
  }

  // 1. Check known BOM headers
  if (buffer.length >= 3 && buffer.subarray(0, 3).equals(UTF8_BOM)) {
    const text = buffer.subarray(3).toString('utf-8');
    return {
      encoding: 'UTF-8 with BOM',
      hasBom: true,
      confidence: 1.0,
      sampleText: text.slice(0, 200),
    };
  }

  if (buffer.length >= 2 && buffer.subarray(0, 2).equals(UTF16LE_BOM)) {
    try {
      const text = new TextDecoder('utf-16le').decode(buffer.subarray(2));
      return {
        encoding: 'UTF-16LE',
        hasBom: true,
        confidence: 1.0,
        sampleText: text.slice(0, 200),
      };
    } catch {
      // Continue trying next options
    }
  }

  if (buffer.length >= 2 && buffer.subarray(0, 2).equals(UTF16BE_BOM)) {
    try {
      const text = new TextDecoder('utf-16be').decode(buffer.subarray(2));
      return {
        encoding: 'UTF-16BE',
        hasBom: true,
        confidence: 1.0,
        sampleText: text.slice(0, 200),
      };
    } catch {
      // Continue trying next options
    }
  }

  // 2. Try BOM-less UTF-8 (strict fatal validation)
  try {
    const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
    const text = utf8Decoder.decode(buffer);
    return {
      encoding: 'UTF-8',
      hasBom: false,
      confidence: 0.99,
      sampleText: text.slice(0, 200),
    };
  } catch {
    // Throwing TypeError indicates invalid UTF-8 byte sequences (most likely GBK / GB18030 / Big5)
  }

  // 3. Try GB18030 (backward compatible with GBK and GB2312)
  try {
    const gbDecoder = new TextDecoder('gb18030', { fatal: true });
    const text = gbDecoder.decode(buffer);
    // Check if the decoded text contains common CJK characters
    const hasChinese = /[\u4e00-\u9fa5]/.test(text);
    return {
      encoding: 'GB18030',
      hasBom: false,
      confidence: hasChinese ? 0.95 : 0.8,
      sampleText: text.slice(0, 200),
    };
  } catch {
    // Not standard GB18030
  }

  // 4. Try Big5 (Traditional Chinese)
  try {
    const big5Decoder = new TextDecoder('big5', { fatal: true });
    const text = big5Decoder.decode(buffer);
    return {
      encoding: 'Big5',
      hasBom: false,
      confidence: 0.85,
      sampleText: text.slice(0, 200),
    };
  } catch {
    // Not Big5
  }

  // 5. Final fallback: non-fatal fault-tolerant UTF-8 decoding
  const fallbackText = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  return {
    encoding: 'UTF-8',
    hasBom: false,
    confidence: 0.5,
    sampleText: fallbackText.slice(0, 200),
  };
}

/**
 * Decode a Buffer into a clean string (automatically strips BOM header and normalizes line endings)
 */
export function decodeBufferToString(
  buffer: Buffer,
  forcedEncoding?: string,
): { text: string; detectedEncoding: string } {
  const detect = detectBufferEncoding(buffer);
  const targetEncoding = (forcedEncoding && forcedEncoding !== 'auto')
    ? forcedEncoding.toLowerCase()
    : detect.encoding.toLowerCase();

  let raw = '';

  if (targetEncoding.includes('utf-8 with bom') || (targetEncoding.includes('utf-8') && detect.hasBom)) {
    raw = buffer.subarray(3).toString('utf-8');
  } else if (targetEncoding.includes('utf-16le')) {
    const offset = detect.hasBom ? 2 : 0;
    raw = new TextDecoder('utf-16le').decode(buffer.subarray(offset));
  } else if (targetEncoding.includes('utf-16be')) {
    const offset = detect.hasBom ? 2 : 0;
    raw = new TextDecoder('utf-16be').decode(buffer.subarray(offset));
  } else if (targetEncoding.includes('gb') || targetEncoding === 'ansi') {
    raw = iconv.decode(buffer, 'gb18030');
  } else if (targetEncoding.includes('big5')) {
    raw = iconv.decode(buffer, 'big5');
  } else {
    raw = buffer.toString('utf-8');
  }

  // Normalize line endings to standard \n
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  return {
    text: normalized,
    detectedEncoding: detect.encoding,
  };
}

/**
 * Encode text into a Buffer with the target character set
 */
export function encodeStringToBuffer(
  text: string,
  targetEncoding: 'utf-8' | 'utf-8-bom' | 'gb18030' | 'big5' = 'utf-8',
): Buffer {
  // Normalize line endings: use \r\n if target is GB18030/ANSI on Windows, otherwise keep \n
  const outputText = targetEncoding === 'gb18030'
    ? text.replace(/\r?\n/g, '\r\n')
    : text.replace(/\r\n/g, '\n');

  switch (targetEncoding) {
    case 'utf-8-bom':
      return Buffer.concat([UTF8_BOM, Buffer.from(outputText, 'utf-8')]);
    case 'gb18030':
      return iconv.encode(outputText, 'gb18030');
    case 'big5':
      return iconv.encode(outputText, 'big5');
    case 'utf-8':
    default:
      return Buffer.from(outputText, 'utf-8');
  }
}
