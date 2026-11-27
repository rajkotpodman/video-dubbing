/**
 * Shared counter for test:summary. test-summary.ts and test-summary-cap.ts write to the same counters,
 * printing a single total summary line at the end.
 */
export let passed = 0;
export let failed = 0;

export function ok(value: unknown, name: string): void {
  if (value) {
    passed++;
  } else {
    failed++;
    console.error(`x ${name}`);
  }
}

export function equal<T>(actual: T, expected: T, name: string): void {
  const success = JSON.stringify(actual) === JSON.stringify(expected);
  ok(success, name);
  if (!success) {
    console.error(`  expected: ${JSON.stringify(expected)}`);
    console.error(`  actual:   ${JSON.stringify(actual)}`);
  }
}

export function reportSummaryTests(): void {
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}
