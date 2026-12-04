import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as drain } from 'node:timers/promises';

import { collectPlaybackProbes } from '../../src/lib/playback-probes.ts';
import { createPlaybackProgress } from '../../src/lib/playback-progress.ts';

function hold(signal) {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true });
  });
}

test('uses finished results and aborts slow candidates without launching another batch', { timeout: 2000 }, async () => {
  const called = [];
  let released = false;
  const result = await collectPlaybackProbes(['good', 'slow', 'unused'], {
    concurrency: 2, budgetMs: 1000, settleAfterFirstMs: 15,
    async probe(source, _index, signal) {
      called.push(source);
      if (source === 'good') return 'playable';
      signal.addEventListener('abort', () => { released = true; }, { once: true });
      await hold(signal);
    },
  });
  assert.deepEqual(result, ['playable']);
  assert.deepEqual(called, ['good', 'slow']);
  assert.equal(released, true);
});

test('hard deadline returns empty even if a candidate never settles', { timeout: 2000 }, async () => {
  let signal;
  const result = await collectPlaybackProbes(['stall'], {
    concurrency: 1, budgetMs: 15, settleAfterFirstMs: 500,
    probe(_, _index, probeSignal) { signal = probeSignal; return new Promise(() => {}); },
  });
  assert.deepEqual(result, []);
  assert.ok(signal?.aborted);
});

test('probe pool refills failed slots, keeps stable result order, and respects the concurrency limit', async () => {
  const started = [];
  const complete = [];
  let active = 0;
  let peak = 0;
  const results = collectPlaybackProbes([0, 1, 2, 3, 4], {
    concurrency: 2, budgetMs: 2000, settleAfterFirstMs: 200,
    probe(value) {
      started.push(value);
      peak = Math.max(peak, ++active);
      return new Promise((resolve) => { complete[value] = (result) => { active--; resolve(result); }; });
    },
  });
  await drain();
  assert.deepEqual(started, [0, 1]);
  complete[0](undefined);
  await drain();
  assert.deepEqual(started, [0, 1, 2]);
  complete[2]('later choice');
  complete[1]('earlier choice');
  assert.deepEqual(await results, ['earlier choice', 'later choice']);
  assert.equal(peak, 2);
  assert.deepEqual(started, [0, 1, 2]);
});

test('navigation abort prevents pending or future probes and resolves immediately', async () => {
  const parent = new AbortController();
  let started = 0;
  const options = {
    signal: parent.signal, concurrency: 1, budgetMs: 2000, settleAfterFirstMs: 100,
    probe(_source, _index, signal) { started++; return hold(signal); },
  };
  const pending = collectPlaybackProbes([1, 2], options);
  await drain();
  parent.abort();
  assert.deepEqual(await pending, []);
  assert.deepEqual(await collectPlaybackProbes([1, 2], options), []);
  assert.equal(started, 1);
});

test('progress notifications are scoped, deduplicated, and support immediate seek updates', () => {
  const store = createPlaybackProgress();
  const observed = [];
  const zero = store.getServerSnapshot();
  assert.equal(store.getSnapshot(), zero);
  const dismiss = store.subscribe(() => observed.push(store.getSnapshot()));
  store.update(1.281, 100);
  const first = store.getSnapshot();
  store.update(1.281, 100);
  assert.equal(store.getSnapshot(), first);
  store.update(85.037, 100);
  store.update(-1, NaN);
  dismiss();
  store.update(2, 100);
  assert.deepEqual(observed, [
    { currentTime: 1.281, duration: 100 },
    { currentTime: 85.037, duration: 100 },
    { currentTime: 0, duration: 0 },
  ]);
});
