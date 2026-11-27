'use strict';
// Custom loader: overrides the official addon.js logic that resolves via npm platform subpackages.
// Loads native sherpa-onnx.node from the bundled directory via process.dlopen instead.
// SHERPA_ONNX_LIB_DIR is injected via env by the main process when creating the worker / running self-checks,
// pointing to bundled extraResources/sherpa/native/<platformKey>/; .dylib/.so/.dll dependencies in the
// same directory are resolved via PATH/LD_LIBRARY_PATH injected by the worker and macOS @loader_path
// rewriting (rewritten at build time by scripts/fetch-sherpa-native.mjs).
const path = require('path');

const libDir = process.env.SHERPA_ONNX_LIB_DIR;
if (!libDir) {
  throw new Error(
    'SHERPA_ONNX_LIB_DIR is not set; cannot locate sherpa-onnx native library',
  );
}

const nativePath = path.join(libDir, 'sherpa-onnx.node');
const mod = { exports: {} };
process.dlopen(mod, nativePath);
module.exports = mod.exports;
