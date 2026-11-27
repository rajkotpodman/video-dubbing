/**
 * webpack loader -- injects `import "<guard>"` at the very beginning of JASSUB's Worker entry
 * (jassub/dist/worker/worker.js) so renderer/lib/jassub/workerGuard.ts runs before any renderer.
 * See renderer/lib/jassub/syncCanvasGuard.ts for what the guard does and why.
 *
 * Do not add a newline, so upstream source line numbers stay unchanged (easier source map matching).
 * This rule matches a fixed path inside node_modules: if upstream moves the Worker entry,
 * the rule won't match and the build won't fail -- so renderer/lib/__tests__/jassubWorkerGuardWiring.test.ts
 * checks this path against the real jassub package; please do not delete those test cases.
 */
module.exports = function jassubWorkerGuardLoader(source) {
  const { guard } = this.getOptions();
  if (!guard) {
    throw new Error(
      '[jassub-worker-guard-loader] Missing `guard` option (absolute path to the guard module); please check renderer/next.config.js.',
    );
  }
  return `import ${JSON.stringify(guard)};${source}`;
};
