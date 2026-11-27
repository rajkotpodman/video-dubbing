/**
 * End-to-end quality inspection pipeline smoke test (pure Node, no Electron window):
 * uses bundled zipvoice test audio to run the full analyze → inspectRange → prepare flow,
 * verifies ffmpeg filter_complex (atrim concatenation + gain + 24k resampling) works as expected;
 * finally feeds the prepared ref.wav to tts-worker for a real clone synthesis
 * (end-to-end verification of pipeline output ↔ clone engine contract).
 *
 * Run: npm run smoke:voice-clone
 */
import fs from 'fs';
import path from 'path';
import { Worker } from 'worker_threads';
import {
  analyzeCloneSource,
  inspectCloneRange,
  prepareCloneReference,
  disposeCloneAnalysisSession,
} from '../../main/helpers/voiceClone/cloneAudioPipeline';
import { readWavInfo } from '../../main/helpers/dubbing/audioPipeline';
import { CLONE_TARGET_RANGES } from '../../types/voiceClone';

async function main() {
  // npm run executes from the repository root; compiled artifacts live under node_modules/.cache, so __dirname cannot be used as root.
  const root = process.cwd();
  const src = path.join(
    root,
    'node_modules/.cache/tts-smoke/sherpa-onnx-zipvoice-distill-int8-zh-en-emilia/test_wavs/leijun-1.wav',
  );
  if (!fs.existsSync(src)) {
    console.error(`missing test wav: ${src}`);
    process.exit(1);
  }
  const outDir = path.join(root, 'node_modules/.cache/voice-clone-poc');
  fs.mkdirSync(outDir, { recursive: true });

  const target = CLONE_TARGET_RANGES.zipvoice;
  console.log('── analyze ──');
  const session = await analyzeCloneSource(src, 'zipvoice', {
    tempDir: outDir,
  });
  console.log(
    `duration=${session.durationMs}ms segments=${session.segments.length} envelope=${session.envelope.length} bins`,
  );
  console.log(
    `suggestion=${session.suggestion ? `${session.suggestion.startMs}–${session.suggestion.endMs} (score ${session.suggestion.score})` : 'null'}`,
  );
  if (!session.suggestion) throw new Error('expected a suggestion');

  console.log('\n── inspectRange (suggested range) ──');
  const report = inspectCloneRange(
    session,
    session.suggestion.startMs,
    session.suggestion.endMs,
    target,
  );
  console.log(JSON.stringify(report, null, 2));

  console.log('\n── prepare ──');
  const refOut = path.join(outDir, 'smoke-ref.wav');
  const { refWavPath, report: finalReport } = await prepareCloneReference(
    session,
    session.suggestion.startMs,
    session.suggestion.endMs,
    target,
    refOut,
  );
  const info = readWavInfo(refWavPath);
  console.log(
    `ref.wav: ${info.sampleRate}Hz ${info.channels}ch ${info.bitsPerSample}bit ${info.durationMs}ms`,
  );
  console.log(
    `final verdict=${finalReport.verdict} speech=${finalReport.speechMs}ms issues=[${finalReport.issues.map((i) => i.code).join(', ')}]`,
  );

  if (info.sampleRate !== 24000 || info.channels !== 1) {
    throw new Error('ref.wav format mismatch (expect 24k mono)');
  }
  if (finalReport.verdict === 'poor') {
    throw new Error('final report should not be poor for clean test wav');
  }
  disposeCloneAnalysisSession(session.id);

  // ── Pipeline output → clone synthesis (runs only when the zipvoice model is already cached in PoC) ──
  const modelDir = path.join(
    root,
    'node_modules/.cache/tts-smoke/sherpa-onnx-zipvoice-distill-int8-zh-en-emilia',
  );
  const vocoder = path.join(
    root,
    'node_modules/.cache/tts-smoke/vocos_24khz.onnx',
  );
  if (fs.existsSync(path.join(modelDir, 'encoder.int8.onnx'))) {
    console.log('\n── clone synthesis with prepared ref ──');
    const durationMs = await synthesizeWithRef(root, modelDir, vocoder, {
      refWavPath: refWavPath,
      refText: 'That was thirty-six years ago, 1987. I was admitted to the Computer Science Department of Wuhan University.',
      text: 'Hello everyone, this is a cloned speech synthesized using the reference audio finalized by the quality inspection pipeline.',
      outWavPath: path.join(outDir, 'smoke-clone.wav'),
    });
    console.log(`clone synth OK: ${durationMs}ms audio`);
  } else {
    console.log('\n(zipvoice model not cached, skip clone synthesis)');
  }
  console.log('\nsmoke OK');
}

/** Clone-synthesize via the tts-worker message protocol (same path as production). */
function synthesizeWithRef(
  root: string,
  modelDir: string,
  vocoder: string,
  req: {
    refWavPath: string;
    refText: string;
    text: string;
    outWavPath: string;
  },
): Promise<number> {
  const platformKey = `${process.platform}-${process.arch}`;
  const libDir = path.join(root, 'extraResources/sherpa/native', platformKey);
  const workerFile = path.join(
    root,
    'extraResources/sherpa/worker/tts-worker.js',
  );
  const model = {
    modelType: 'zipvoice',
    encoder: path.join(modelDir, 'encoder.int8.onnx'),
    decoder: path.join(modelDir, 'decoder.int8.onnx'),
    vocoder,
    tokens: path.join(modelDir, 'tokens.txt'),
    dataDir: path.join(modelDir, 'espeak-ng-data'),
    lexicon: path.join(modelDir, 'lexicon.txt'),
    numThreads: 4,
  };
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerFile, {
      env: {
        ...process.env,
        SHERPA_ONNX_LIB_DIR: libDir,
        PATH: `${libDir}${path.delimiter}${process.env.PATH ?? ''}`,
        LD_LIBRARY_PATH: `${libDir}${path.delimiter}${process.env.LD_LIBRARY_PATH ?? ''}`,
      },
    });
    const finish = (fn: () => void) => {
      worker.terminate().then(fn, fn);
    };
    worker.on('message', (msg: any) => {
      if (msg.type === 'done') finish(() => resolve(msg.durationMs));
      else if (msg.type === 'error')
        finish(() => reject(new Error(msg.message)));
    });
    worker.on('error', (e) => finish(() => reject(e)));
    worker.postMessage({
      type: 'synthesize',
      id: 's1',
      model,
      text: req.text,
      sid: 0,
      speed: 1,
      outWavPath: req.outWavPath,
      generationConfig: { refWavPath: req.refWavPath, refText: req.refText },
    });
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
