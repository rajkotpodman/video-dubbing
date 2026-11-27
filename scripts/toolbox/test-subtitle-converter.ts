import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import iconv from 'iconv-lite';
import {
  convertSubtitleFile,
  cleanSubtitleFormatting,
  previewSubtitleFile,
} from '../../main/helpers/toolbox/subtitleConverter';

async function runTests() {
  console.log('Running subtitleConverter tests...');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartsub-test-converter-'));

  try {
    // 1. Style cleaning test
    const rawStyled = '{\\an8\\pos(100,200)}<i>hello</i> <b>world</b>\uff01\\Nsecond line';
    const cleaned = cleanSubtitleFormatting(rawStyled);
    assert.strictEqual(cleaned, 'hello world\uff01\nsecond line');

    // 2. Create a GBK coded SRT test file
    const srtContent = `1
00:00:01,000 --> 00:00:03,500
This is the first Chinese subtitle\u3002

2
00:00:04,000 --> 00:00:06,000
This is the second sentence of Chinese subtitles\u3002
`;
    const gbkPath = path.join(tmpDir, 'test_gbk.srt');
    fs.writeFileSync(gbkPath, iconv.encode(srtContent, 'gbk'));

    // Test preview
    const preview = await previewSubtitleFile(gbkPath);
    assert.strictEqual(preview.cues.length, 2);
    assert.strictEqual(preview.encoding, 'GB18030');
    assert.strictEqual(preview.cues[0].text, 'This is the first Chinese subtitle\u3002');

    // 3. Convert GBK SRT for UTF-8 VTT
    const r1 = await convertSubtitleFile({
      filePath: gbkPath,
      targetFormat: 'vtt',
      targetEncoding: 'utf-8',
      chineseConversion: 's2t',
      outputDir: tmpDir,
    });

    assert.strictEqual(r1.success, true);
    assert.ok(r1.outputPath && fs.existsSync(r1.outputPath));
    assert.strictEqual(path.extname(r1.outputPath), '.vtt');
    const vttContent = fs.readFileSync(r1.outputPath, 'utf-8');
    assert.ok(vttContent.startsWith('WEBVTT'));
    assert.ok(vttContent.includes('This is the first Chinese subtitle')); // s2t Traditional Chinese conversion successful

    // 4. Convert to plain text TXT (No timeline)
    const r2 = await convertSubtitleFile({
      filePath: gbkPath,
      targetFormat: 'txt',
      targetEncoding: 'utf-8',
      includeTimestampsInTxt: false,
      outputDir: tmpDir,
    });

    assert.strictEqual(r2.success, true);
    const txtContent = fs.readFileSync(r2.outputPath!, 'utf-8');
    assert.strictEqual(
      txtContent.trim(),
      'This is the first Chinese subtitle\u3002\n\nThis is the second sentence of Chinese subtitles\u3002',
    );

    console.log('All subtitleConverter tests passed successfully!');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
