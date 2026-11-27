'use strict';

// validateSpeakerDiarizationModelDir determines whether the model is complete based on file size.
// The 3D-Speaker model was re-uploaded (1 byte larger); both old and new versions must pass validation,
// otherwise newly downloaded models cannot be installed, or already-installed old models are treated as missing.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

const originalLoad = Module._load;
const originalTs = require.extensions['.ts'];
require.extensions['.ts'] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        esModuleInterop: true,
      },
    }).outputText,
    filename,
  );
Module._load = function (request, parent, isMain) {
  if (parent?.filename.endsWith('/speakerDiarization/modelCatalog.ts')) {
    if (request === 'electron') return { app: { getPath: () => os.tmpdir() } };
    if (request === '../storagePaths') return {};
    if (request === '../config/downloadConfig') return {};
  }
  return originalLoad.call(this, request, parent, isMain);
};

const {
  SPEAKER_DIARIZATION_ASSETS,
  SPEAKER_DIARIZATION_EMBEDDING_BYTES,
  SPEAKER_DIARIZATION_EMBEDDING_FILE,
  SPEAKER_DIARIZATION_SEGMENTATION_BYTES,
  validateSpeakerDiarizationModelDir,
} = require('../main/helpers/speakerDiarization/modelCatalog.ts');

const ORIGINAL_EMBEDDING_BYTES = 39_593_761;
const REUPLOADED_EMBEDDING_BYTES = 39_593_762;
const segmentationFile = path.join('pyannote', 'model.onnx');

// Only file size is needed; use truncate to generate sparse files.
function modelDir(root, name, sizes) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'pyannote'), { recursive: true });
  if (sizes.segmentation !== undefined) {
    const file = path.join(dir, segmentationFile);
    fs.writeFileSync(file, '');
    fs.truncateSync(file, sizes.segmentation);
  }
  if (sizes.embedding !== undefined) {
    const file = path.join(dir, SPEAKER_DIARIZATION_EMBEDDING_FILE);
    fs.writeFileSync(file, '');
    fs.truncateSync(file, sizes.embedding);
  }
  return dir;
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smartsub-diarization-'));
try {
  // Download progress and post-download verification are based on the current upstream file size.
  assert.equal(SPEAKER_DIARIZATION_EMBEDDING_BYTES, REUPLOADED_EMBEDDING_BYTES);
  assert.equal(
    SPEAKER_DIARIZATION_ASSETS.embedding.downloadBytes,
    REUPLOADED_EMBEDDING_BYTES,
  );

  assert.deepEqual(
    validateSpeakerDiarizationModelDir(
      modelDir(root, 'reuploaded', {
        segmentation: SPEAKER_DIARIZATION_SEGMENTATION_BYTES,
        embedding: REUPLOADED_EMBEDDING_BYTES,
      }),
    ),
    { ok: true, missing: [] },
    'The current upstream model file should pass verification',
  );
  assert.deepEqual(
    validateSpeakerDiarizationModelDir(
      modelDir(root, 'original', {
        segmentation: SPEAKER_DIARIZATION_SEGMENTATION_BYTES,
        embedding: ORIGINAL_EMBEDDING_BYTES,
      }),
    ),
    { ok: true, missing: [] },
    'The model file installed before the previous model should be verified before reuploading.',
  );
  assert.deepEqual(
    validateSpeakerDiarizationModelDir(
      modelDir(root, 'truncated-embedding', {
        segmentation: SPEAKER_DIARIZATION_SEGMENTATION_BYTES,
        embedding: ORIGINAL_EMBEDDING_BYTES - 1,
      }),
    ),
    { ok: false, missing: [SPEAKER_DIARIZATION_EMBEDDING_FILE] },
    'Incomplete voiceprint models should be rejected',
  );
  assert.deepEqual(
    validateSpeakerDiarizationModelDir(
      modelDir(root, 'oversized-embedding', {
        segmentation: SPEAKER_DIARIZATION_SEGMENTATION_BYTES,
        embedding: REUPLOADED_EMBEDDING_BYTES + 1,
      }),
    ),
    { ok: false, missing: [SPEAKER_DIARIZATION_EMBEDDING_FILE] },
    'models with sizes outside the known versions should be rejected',
  );
  assert.deepEqual(
    validateSpeakerDiarizationModelDir(
      modelDir(root, 'truncated-segmentation', {
        segmentation: SPEAKER_DIARIZATION_SEGMENTATION_BYTES - 1,
        embedding: REUPLOADED_EMBEDDING_BYTES,
      }),
    ),
    { ok: false, missing: [segmentationFile] },
    'Incomplete segmentation models should be rejected',
  );
  assert.deepEqual(
    validateSpeakerDiarizationModelDir(modelDir(root, 'empty', {})),
    {
      ok: false,
      missing: [segmentationFile, SPEAKER_DIARIZATION_EMBEDDING_FILE],
    },
    'All missing documents should be reported',
  );
} finally {
  fs.rmSync(root, { recursive: true, force: true });
  Module._load = originalLoad;
  if (originalTs) require.extensions['.ts'] = originalTs;
  else delete require.extensions['.ts'];
}

console.log('✓ speaker diarization model validation tests passed (8)');
