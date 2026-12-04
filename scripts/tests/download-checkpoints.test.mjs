import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';

import { createCheckpointQueue } from '../../src/lib/download/checkpoint-queue.ts';
import { saveSegmentsBatch } from '../../src/lib/download/download-idb.ts';
import { getPlaybackOrigin, getResumeStart } from '../../src/lib/playback-origin.ts';

test('checkpoints coalesce but are not acknowledged until the write commits', async () => {
  let finish;
  let returnCount = 0;
  const written = [];
  const queue = createCheckpointQueue(async (batch) => {
    written.push(batch);
    await new Promise((resolve) => { finish = resolve; });
  }, { delayMs: 60000 });
  const promises = [0, 1, 2, 3].map((index) => queue.enqueue(index, 1024).then(() => { returnCount++; }));
  const flushed = queue.flush();
  await tick();
  assert.deepEqual(written, [[0, 1, 2, 3]]);
  assert.equal(returnCount, 0);
  finish();
  await flushed;
  await Promise.all(promises);
  assert.equal(returnCount, 4);
});

test('checkpoint batches cap item count and bytes, and serialize writes', async () => {
  const batches = [];
  let active = 0;
  const queue = createCheckpointQueue(async (batch) => {
    assert.equal(active++, 0);
    batches.push(batch);
    await tick();
    active--;
  }, { maxItems: 2, maxBytes: 10, delayMs: 60000 });
  const pending = [['a', 4], ['b', 5], ['c', 11], ['d', 5], ['e', 1], ['f', 1]].map(([item, bytes]) => queue.enqueue(item, bytes));
  await queue.flush();
  await Promise.all(pending);
  assert.deepEqual(batches, [['a', 'b'], ['c'], ['d', 'e'], ['f']]);
});

test('a failed checkpoint rejects only its batch and a subsequent batch still commits', async () => {
  const checkpoint = new Error('out of quota');
  const queue = createCheckpointQueue(async ([value]) => { if (value === 0) throw checkpoint; }, { maxItems: 1 });
  const failure = assert.rejects(queue.enqueue(0, 1024), (error) => error === checkpoint);
  const good = queue.enqueue(1, 1024);
  await queue.flush();
  await failure;
  await good;
});

test('IndexedDB checkpoint reuses a connection and awaits transaction completion', async (t) => {
  const transactions = [];
  const puts = [];
  let opens = 0;
  const db = {
    transaction(store, mode) {
      assert.deepEqual([store, mode], ['segments', 'readwrite']);
      const transaction = { objectStore: () => ({ put: (value) => { puts.push(value); return {}; } }) };
      transactions.push(transaction);
      return transaction;
    },
  };
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: {
    open() {
      opens++;
      const request = { result: db };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  } });
  t.after(() => { delete globalThis.indexedDB; });
  const record = (index) => ({ taskId: 'fixture', segmentIndex: index, data: new Uint8Array([index]).buffer });
  let acknowledged = false;
  const first = saveSegmentsBatch([record(0), record(1)]).then(() => { acknowledged = true; });
  await tick();
  assert.equal(acknowledged, false);
  transactions[0].oncomplete();
  await first;
  const next = saveSegmentsBatch([record(2)]);
  await tick();
  assert.equal(opens, 1);
  assert.deepEqual(puts.map((value) => [value.segmentIndex, value.data.size]), [[0, 1], [1, 1], [2, 1]]);
  transactions[1].error = new Error('rollback');
  transactions[1].onabort();
  await assert.rejects(next, /rollback/);
});

test('only cross-origin selected web media uses a connection hint; resume positions stay finite', () => {
  const base = 'https://site.example/play';
  assert.equal(getPlaybackOrigin('https://cdn.example/hls/main.m3u8?signature=fixture', base), 'https://cdn.example');
  for (const url of ['/api/proxy/m3u8?url=https://cdn.example/v.m3u8', '', 'http://cdn.example/v', 'blob:https://cdn.example/fixture']) {
    assert.equal(getPlaybackOrigin(url, base), undefined);
  }
  assert.equal(getResumeStart(73.25), 73.25);
  for (const time of [null, undefined, NaN, Infinity, 0, -20]) assert.equal(getResumeStart(time), -1);
});
