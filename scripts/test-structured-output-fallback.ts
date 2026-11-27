/// <reference path="./test-globals.d.ts" />
import {
  isStructuredOutputUnsupportedError,
  resolveStructuredOutputMode,
  runWithStructuredOutputFallback,
  type StructuredOutputMode,
} from '../main/service/structuredOutputFallback';
import { TaskCancelledError } from '../main/helpers/taskContext';
import {
  BATCH_SCHEMA_MAX_PROPERTIES,
  makeBatchSchema,
} from '../main/translate/constants/schema';

let passed = 0;
let failed = 0;

function eq(actual: unknown, expected: unknown, name: string): void {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  if (actualJson === expectedJson) {
    passed++;
  } else {
    failed++;
    console.error(
      `✗ ${name}\n    expected: ${expectedJson}\n    actual:   ${actualJson}`,
    );
  }
}

async function run(): Promise<void> {
  // resolveStructuredOutputMode: structuredOutput priority → useJsonMode compatibility → default
  eq(
    resolveStructuredOutputMode({ structuredOutput: 'json_schema' }),
    'json_schema',
    'resolve: explicit structuredOutput wins',
  );
  eq(
    resolveStructuredOutputMode({ useJsonMode: false }),
    'disabled',
    'resolve: legacy useJsonMode=false → disabled',
  );
  eq(
    resolveStructuredOutputMode({}, 'json_schema'),
    'json_schema',
    'resolve: falls back to caller default',
  );
  eq(
    resolveStructuredOutputMode({ structuredOutput: 'bogus' }, 'json_object'),
    'json_object',
    'resolve: invalid stored value ignored',
  );

  // isStructuredOutputUnsupportedError: must match both subject and negation keywords
  eq(
    isStructuredOutputUnsupportedError(
      new Error('response_format is unsupported by this model'),
    ),
    true,
    'unsupported-error: matches response_format + unsupported',
  );
  eq(
    isStructuredOutputUnsupportedError(new Error('401 Unauthorized')),
    false,
    'unsupported-error: auth error not matched',
  );

  // fallback chain: json_schema → json_object → disabled, stepping down until success
  {
    const tried: StructuredOutputMode[] = [];
    const result = await runWithStructuredOutputFallback({
      startMode: 'json_schema',
      shouldFallback: () => true,
      attempt: async (mode) => {
        tried.push(mode);
        if (mode !== 'disabled') throw new Error(`fail at ${mode}`);
        return 'ok';
      },
    });
    eq(result, 'ok', 'chain: degrades to disabled and succeeds');
    eq(
      tried,
      ['json_schema', 'json_object', 'disabled'],
      'chain: tries modes in priority order',
    );
  }

  // When shouldFallback returns false, rethrow immediately without further fallback
  {
    const tried: StructuredOutputMode[] = [];
    let error: unknown;
    try {
      await runWithStructuredOutputFallback({
        startMode: 'json_object',
        shouldFallback: (_from, err) => isStructuredOutputUnsupportedError(err),
        attempt: async (mode) => {
          tried.push(mode);
          throw new Error('500 internal server error');
        },
      });
    } catch (e) {
      error = e;
    }
    eq(
      (error as Error)?.message,
      '500 internal server error',
      'gate: unrelated error rethrown',
    );
    eq(tried, ['json_object'], 'gate: no fallback for unrelated error');
  }

  // strict mode: throw the first error directly (used for auto-detection)
  {
    const tried: StructuredOutputMode[] = [];
    let error: unknown;
    try {
      await runWithStructuredOutputFallback({
        startMode: 'json_schema',
        strict: true,
        shouldFallback: () => true,
        attempt: async (mode) => {
          tried.push(mode);
          throw new Error('response_format is unsupported');
        },
      });
    } catch (e) {
      error = e;
    }
    eq(!!error, true, 'strict: throws first error');
    eq(tried, ['json_schema'], 'strict: no degradation');
  }

  // Task cancellation does not involve downgrade
  {
    const tried: StructuredOutputMode[] = [];
    let error: unknown;
    try {
      await runWithStructuredOutputFallback({
        startMode: 'json_schema',
        shouldFallback: () => true,
        attempt: async (mode) => {
          tried.push(mode);
          throw new TaskCancelledError();
        },
      });
    } catch (e) {
      error = e;
    }
    eq(error instanceof TaskCancelledError, true, 'cancel: rethrown as-is');
    eq(tried, ['json_schema'], 'cancel: no fallback after cancellation');
  }

  // The starting mode is disabled There is only itself on the time chain
  {
    const tried: StructuredOutputMode[] = [];
    let error: unknown;
    try {
      await runWithStructuredOutputFallback({
        startMode: 'disabled',
        shouldFallback: () => true,
        attempt: async (mode) => {
          tried.push(mode);
          throw new Error('boom');
        },
      });
    } catch (e) {
      error = e;
    }
    eq((error as Error)?.message, 'boom', 'tail: disabled failure rethrown');
    eq(tried, ['disabled'], 'tail: no further modes after disabled');
  }

  // dynamic batch schema factory (design D2)
  {
    const echoSchema = makeBatchSchema(['1', '2', '3']) as any;
    eq(
      Object.keys(echoSchema.properties),
      ['1', '2', '3'],
      'batch-schema: one property per subtitle id',
    );
    eq(echoSchema.required, ['1', '2', '3'], 'batch-schema: all ids required');
    eq(
      echoSchema.additionalProperties,
      false,
      'batch-schema: no additional properties',
    );
    eq(
      echoSchema.properties['1'].required,
      ['src', 'tr'],
      'batch-schema: echo entries require src and tr',
    );
    eq(
      echoSchema.properties['1'].additionalProperties,
      false,
      'batch-schema: echo entries closed',
    );

    const plainSchema = makeBatchSchema(['7'], { echo: false }) as any;
    eq(
      plainSchema.properties['7'].type,
      'string',
      'batch-schema: non-echo entries are plain strings',
    );
    eq(
      BATCH_SCHEMA_MAX_PROPERTIES,
      100,
      'batch-schema: property cap constant exposed',
    );
  }

  console.log(
    `\nstructured-output-fallback: ${passed} passed, ${failed} failed`,
  );
  if (failed > 0) process.exit(1);
}

void run();
