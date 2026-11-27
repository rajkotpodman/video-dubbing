'use strict';
/**
 * Directly require `.ts` source files from the repo in plain Node (transpile only, no type checking).
 * Verification scripts run the actual implementation in the app (staging, audio input adaptation) instead of a copy;
 * loaded modules must not depend on Electron (both `nativeSafePath.ts` and `whisperAudioInput.ts` satisfy this).
 */
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const repoRoot = path.resolve(__dirname, '..', '..');

if (!require.extensions['.ts']) {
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
}

/** Load a `.ts` module using a path relative to the repo root. */
function requireRepoTs(relativePath) {
  return require(path.join(repoRoot, relativePath));
}

module.exports = { requireRepoTs };
