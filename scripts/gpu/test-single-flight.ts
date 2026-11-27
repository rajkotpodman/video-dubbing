import { createSingleFlightCache } from '../../main/helpers/singleFlightCache';
import { assert, finish, test } from './testkit';

/** Manually resolved computation: counts calls and lets tests hold it in the "in-flight" state. */
function controllableCompute<T>() {
  const calls: Array<{
    resolve: (value: T) => void;
    reject: (error: Error) => void;
  }> = [];
  const compute = () =>
    new Promise<T>((resolve, reject) => {
      calls.push({ resolve, reject });
    });
  return { compute, calls };
}

async function main() {
  await test('Concurrent calls share the same computation (multiple callers querying GPU environment at startup)', async () => {
    const { compute, calls } = controllableCompute<string>();
    const cache = createSingleFlightCache(compute);

    const first = cache.get();
    const second = cache.get();
    const third = cache.get();
    assert.equal(calls.length, 1, 'Three concurrent calls should trigger only one probe');

    calls[0].resolve('env');
    assert.deepEqual(await Promise.all([first, second, third]), [
      'env',
      'env',
      'env',
    ]);
  });

  await test('Returns cached result after computation without recomputing', async () => {
    let runs = 0;
    const cache = createSingleFlightCache(async () => ++runs);
    assert.equal(await cache.get(), 1);
    assert.equal(await cache.get(), 1);
    assert.equal(runs, 1);
  });

  await test('Falsy results (0, empty string) are also cached as valid values', async () => {
    let runs = 0;
    const cache = createSingleFlightCache(async () => {
      runs++;
      return 0;
    });
    assert.equal(await cache.get(), 0);
    assert.equal(await cache.get(), 0);
    assert.equal(runs, 1);
  });

  await test('forceRefresh recomputes and subsequent calls receive the new result', async () => {
    const { compute, calls } = controllableCompute<string>();
    const cache = createSingleFlightCache(compute);

    const initial = cache.get();
    calls[0].resolve('old');
    assert.equal(await initial, 'old');

    const refreshed = cache.get(true);
    assert.equal(calls.length, 2, 'forceRefresh must actually re-probe');
    calls[1].resolve('new');
    assert.equal(await refreshed, 'new');
    assert.equal(await cache.get(), 'new');
    assert.equal(calls.length, 2, 'Hits cache after refresh completes without recomputing');
  });

  await test('clear followed by forceRefresh (get-gpu-environment pattern): normal calls during refresh join it', async () => {
    const { compute, calls } = controllableCompute<string>();
    const cache = createSingleFlightCache(compute);

    const initial = cache.get();
    calls[0].resolve('old');
    assert.equal(await initial, 'old');

    cache.clear();
    const refreshed = cache.get(true);
    const joiner = cache.get();
    assert.equal(calls.length, 2, 'While refresh is in progress, normal calls should join it rather than starting another');
    calls[1].resolve('new');
    assert.equal(await refreshed, 'new');
    assert.equal(await joiner, 'new');
  });

  await test('clear invalidates an in-flight old computation: original callers still receive its result, but it is not cached', async () => {
    const { compute, calls } = controllableCompute<string>();
    const cache = createSingleFlightCache(compute);

    const stale = cache.get();
    cache.clear();
    const fresh = cache.get();
    assert.equal(calls.length, 2, 'Calls after clear must not join the old computation');

    calls[1].resolve('fresh');
    assert.equal(await fresh, 'fresh');
    // Old computation finishes after the new one: stale result must not overwrite the cache
    calls[0].resolve('stale');
    assert.equal(await stale, 'stale');
    assert.equal(await cache.get(), 'fresh');
  });

  await test('Failures are not cached: all waiters receive the error and the next call re-probes', async () => {
    const { compute, calls } = controllableCompute<string>();
    const cache = createSingleFlightCache(compute);

    const a = cache.get();
    const b = cache.get();
    assert.equal(calls.length, 1);
    calls[0].reject(new Error('probe failed'));
    await assert.rejects(a, /probe failed/);
    await assert.rejects(b, /probe failed/);

    const retry = cache.get();
    assert.equal(calls.length, 2, 'Failed probes should not be cached');
    calls[1].resolve('ok');
    assert.equal(await retry, 'ok');
  });

  await test('Synchronous throws in compute become rejections and do not leave the cache stuck in-flight', async () => {
    let shouldThrow = true;
    const cache = createSingleFlightCache<string>(() => {
      if (shouldThrow) throw new Error('boom');
      return Promise.resolve('fine');
    });
    await assert.rejects(cache.get(), /boom/);
    shouldThrow = false;
    assert.equal(await cache.get(), 'fine');
  });

  finish('solo cache');
}

void main();
