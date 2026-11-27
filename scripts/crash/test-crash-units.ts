/**
 * Unified entry point for crash diagnostics unit tests (yarn test:crash).
 *
 * Runs each test-*.ts file in this directory sequentially, each in its own process: output is not interleaved, and a failure in one suite will not
 * swallow results of the remaining suites. To add a new suite, just name it test-*.ts; no need to update this file or package.json.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const dir = __dirname;
const self = path.basename(__filename);
const suites = fs
  .readdirSync(dir)
  .filter((name) => /^test-.+\.ts$/.test(name) && name !== self)
  .sort();

if (suites.length === 0) {
  console.error('No test suites found');
  process.exit(1);
}

const tsxCli = require.resolve('tsx/cli');
const failed: string[] = [];

for (const suite of suites) {
  console.log(`\n=== ${suite} ===`);
  const result = spawnSync(process.execPath, [tsxCli, path.join(dir, suite)], {
    stdio: 'inherit',
  });
  if (result.status !== 0) failed.push(suite);
}

if (failed.length > 0) {
  console.error(`\nFailed suites: ${failed.join(', ')}`);
  process.exit(1);
}
console.log(`\nAll ${suites.length} kits passed`);
