/**
 * Minimal tool for crash diagnosis and unit testing: write scripts using the repo's tsx (node:assert/strict + case-by-case logging),
 * summarize on failure and exit with a non-zero exit code for CI checks.
 */
import assert from 'node:assert/strict';

export { assert };

let passed = 0;
const failures: string[] = [];

export async function test(
  name: string,
  run: () => void | Promise<void>,
): Promise<void> {
  try {
    await run();
    passed++;
    console.log(`✓ ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`✗ ${name}`);
    console.error(error);
  }
}

export function finish(label: string): void {
  if (failures.length > 0) {
    console.error(`\n${label}: ${failures.length} Item failed`);
    for (const name of failures) console.error(`  - ${name}`);
    process.exit(1);
  }
  console.log(`\n${label}: ${passed} Item passed`);
}
