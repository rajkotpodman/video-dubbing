import assert from 'assert';
import iconv from 'iconv-lite';
import {
  detectBufferEncoding,
  decodeBufferToString,
  encodeStringToBuffer,
} from '../../main/helpers/toolbox/encodingDetector';

function runTests() {
  console.log('Running encodingDetector tests...');

  // 1. Test standards UTF-8
  const utf8Text = '1\n00:00:01,000 --> 00:00:04,000\nhello\uff0cworld\uff01Hello World.';
  const utf8Buf = Buffer.from(utf8Text, 'utf-8');
  const r1 = detectBufferEncoding(utf8Buf);
  assert.strictEqual(r1.encoding, 'UTF-8');
  assert.strictEqual(r1.hasBom, false);
  const d1 = decodeBufferToString(utf8Buf);
  assert.strictEqual(d1.text, utf8Text);

  // 2. test strip BOM of UTF-8
  const bomBuf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), utf8Buf]);
  const r2 = detectBufferEncoding(bomBuf);
  assert.strictEqual(r2.encoding, 'UTF-8 with BOM');
  assert.strictEqual(r2.hasBom, true);
  const d2 = decodeBufferToString(bomBuf);
  assert.strictEqual(d2.text, utf8Text); // BOM should be automatically removed

  // 3. test GBK / GB18030
  const gbkText = 'Chinese subtitle test\uff0cContains common Chinese characters and punctuation marks\u3002';
  const gbkBuf = iconv.encode(gbkText, 'gbk');
  const r3 = detectBufferEncoding(gbkBuf);
  assert.strictEqual(r3.encoding, 'GB18030');
  assert.strictEqual(r3.hasBom, false);
  const d3 = decodeBufferToString(gbkBuf);
  assert.strictEqual(d3.text, gbkText);

  // 4. test Big5
  const big5Text = 'Traditional Chinese subtitles test\uff0cConvert Traditional Chinese\u3002';
  const big5Buf = iconv.encode(big5Text, 'big5');
  const r4 = detectBufferEncoding(big5Buf);
  assert.ok(r4.encoding === 'Big5' || r4.encoding === 'GB18030');
  const d4 = decodeBufferToString(big5Buf, 'big5');
  assert.strictEqual(d4.text, big5Text);

  // 5. Test coding writeback
  const outUtf8Bom = encodeStringToBuffer('testBOM', 'utf-8-bom');
  assert.strictEqual(outUtf8Bom[0], 0xef);
  assert.strictEqual(outUtf8Bom[1], 0xbb);
  assert.strictEqual(outUtf8Bom[2], 0xbf);

  const outGbk = encodeStringToBuffer('Chinese test\nnewline', 'gb18030');
  const backGbk = iconv.decode(outGbk, 'gb18030');
  assert.strictEqual(backGbk, 'Chinese test\r\nnewline');

  console.log('All encodingDetector tests passed successfully!');
}

runTests();
