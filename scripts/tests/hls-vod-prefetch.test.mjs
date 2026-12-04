import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';

import { allowsVodPrefetch, createVodPrefetch, getNextVodFragment } from '../../src/lib/hls-vod-prefetch.ts';

const url = (name) => `https://fixture.example/api/proxy/segment?url=${encodeURIComponent(`https://media.example/${name}?sig=fixture`)}`;
const fragment = (sn, fields = {}) => ({
  sn, level: 0, cc: 1, url: url(`chunk-${sn === 51 ? 'b7' : 'x2'}.ts`),
  type: 'main', gap: false, byteRange: [], stats: { total: 180, loaded: 180 }, ...fields,
});
const context = (frag, fields = {}) => ({ url: frag.url, frag, part: null, responseType: 'arraybuffer', ...fields });

function fakeConfig(params = {}) {
  const directLoads = [];
  const stats = {
    aborted: false, loaded: 0, retry: 0, total: 0, bwEstimate: 0, chunkCount: 0,
    loading: { start: 0, first: 0, end: 0 },
  };
  return {
    directLoads, stats,
    config: { ...params, loader: class {
      stats = stats;
      load(ctx, _config, callbacks) { directLoads.push({ ctx, callbacks }); }
      abort() {}
      destroy() {}
    } },
  };
}

function receiver() {
  const calls = [];
  return { calls, callbacks: {
    onProgress(stats, ctx, data) { calls.push({ type: 'progress', stats, ctx, data }); },
    onSuccess(response, stats, ctx) { calls.push({ type: 'success', response, stats, ctx }); },
    onAbort(stats, ctx) { calls.push({ type: 'abort', stats, ctx }); },
    onError(error) { calls.push({ type: 'error', error }); },
    onTimeout() { calls.push({ type: 'timeout' }); },
  } };
}

function heldFetch() {
  const requests = [];
  const fetch = (url, { signal, ...options }) => new Promise((resolve, reject) => {
    requests.push({ url, signal, resolve, options });
    signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true });
  });
  return { requests, fetch };
}

test('chooses the actual next URL, including proxy query and signature', () => {
  const now = fragment(50);
  const next = fragment(51);
  const details = { live: false, startSN: 50, fragments: [now, next] };
  assert.equal(getNextVodFragment(details, now), next);
  assert.equal(getNextVodFragment(details, next), undefined);
  assert.equal(getNextVodFragment({ ...details, live: true }, now), undefined);
  for (const unsafe of [
    { cc: 2 }, { sn: 53 }, { level: 1 }, { gap: true }, { byteRange: [12, 30] },
    { url: now.url }, { type: 'audio' },
  ]) {
    assert.equal(getNextVodFragment({ ...details, fragments: [now, { ...next, ...unsafe }] }, now), undefined);
  }
});

test('does not speculate on data saver, unknown mobile network, or slow links', () => {
  assert.equal(allowsVodPrefetch(false), true);
  assert.equal(allowsVodPrefetch(true), false);
  assert.equal(allowsVodPrefetch(true, { effectiveType: '4g' }), true);
  assert.equal(allowsVodPrefetch(false, { effectiveType: '3g' }), false);
  assert.equal(allowsVodPrefetch(false, { effectiveType: '4g', saveData: true }), false);
});

test('foreground takes over an in-flight request without a second network request', async () => {
  const fragmentToLoad = fragment(51);
  const origin = heldFetch();
  const pool = createVodPrefetch(false, origin.fetch);
  const { config, directLoads, stats } = fakeConfig();
  const loader = new pool.loader(config);
  const { callbacks, calls } = receiver();
  pool.schedule(fragmentToLoad);
  pool.schedule(fragmentToLoad);
  loader.load(context(fragmentToLoad), {}, callbacks);
  assert.equal(origin.requests.length + directLoads.length, 1);
  assert.equal(origin.requests[0].url, fragmentToLoad.url);
  assert.equal(origin.requests[0].options.priority, 'low');
  stats.retry = 2;
  origin.requests[0].resolve(new Response(Uint8Array.of(12, 34, 56), { headers: { 'Content-Length': '3' } }));
  await tick();
  assert.deepEqual(calls.map((call) => call.type), ['progress', 'success']);
  assert.deepEqual(new Uint8Array(calls[1].response.data), Uint8Array.of(12, 34, 56));
  assert.equal(calls[1].stats, stats);
  assert.equal(calls[1].stats.total, 3);
  assert.equal(calls[1].stats.retry, 2);
  assert.ok(stats.loading.end >= stats.loading.first && stats.loading.first >= stats.loading.start);
  assert.equal(directLoads.length, 0);
  loader.destroy();
});

test('completed speculative result is single-use and never shared between players', async () => {
  const next = fragment(51);
  const pool = createVodPrefetch(false, async () => new Response(Uint8Array.of(1, 2)));
  const other = createVodPrefetch(false, () => assert.fail('other player should not prefetch'));
  const { config, directLoads } = fakeConfig();
  pool.schedule(next);
  await tick();
  const { callbacks, calls } = receiver();
  const loader = new pool.loader(config);
  loader.load(context(next), {}, callbacks);
  await tick();
  assert.equal(calls.filter((call) => call.type === 'success').length, 1);
  loader.destroy();
  const same = new pool.loader(config);
  const separate = new other.loader(config);
  same.load(context(next), {}, callbacks);
  separate.load(context(next), {}, callbacks);
  assert.equal(directLoads.length, 2);
  same.destroy();
  separate.destroy();
});

test('foreground demand has priority over speculative requests', () => {
  const next = fragment(51);
  const pool = createVodPrefetch(false, () => assert.fail('duplicate speculative request'));
  const { config, directLoads } = fakeConfig();
  const loader = new pool.loader(config);
  loader.load(context(next), {}, receiver().callbacks);
  pool.schedule(next);
  pool.schedule(fragment(52));
  assert.equal(directLoads.length, 1);
  loader.destroy();
});

test('failed speculative request falls back to the normal loader exactly once', async () => {
  const next = fragment(51);
  for (const invalid of [
    () => new Response(null, { status: 503 }),
    () => new Response(Uint8Array.of(1), { status: 206, headers: { 'Content-Range': 'bytes 0-0/90' } }),
    () => new Response(Uint8Array.of(1), { headers: { 'Content-Length': String(9 * 1024 * 1024) } }),
  ]) {
    const origin = heldFetch();
    const pool = createVodPrefetch(false, origin.fetch);
    const { config, directLoads, stats } = fakeConfig();
    const loader = new pool.loader(config);
    const { callbacks, calls } = receiver();
    pool.schedule(next);
    loader.load(context(next), {}, callbacks);
    origin.requests[0].resolve(invalid());
    await tick();
    assert.equal(directLoads.length, 1);
    assert.equal(stats.loading.start, 0);
    assert.deepEqual(calls, []);
    loader.destroy();
  }
});

test('stream byte cap applies even when Content-Length is absent', async () => {
  const next = fragment(51);
  let cancelled = false;
  const pool = createVodPrefetch(true, async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(3 * 1024 * 1024)); },
    cancel() { cancelled = true; },
  })));
  const { config, directLoads } = fakeConfig();
  const loader = new pool.loader(config);
  pool.schedule(next);
  loader.load(context(next), {}, receiver().callbacks);
  await tick();
  assert.equal(directLoads.length, 1);
  assert.equal(cancelled, true);
  loader.destroy();
});

test('byte-range, parts, custom headers and progressive loads stay with HLS', async () => {
  const next = fragment(51);
  for (const [fields, options] of [
    [{ rangeEnd: 123 }, {}], [{ part: {} }, {}], [{ headers: { Accept: 'custom' } }, {}],
    [{}, { progressive: true }], [{}, { xhrSetup: () => {} }],
  ]) {
    const origin = heldFetch();
    const pool = createVodPrefetch(false, origin.fetch);
    const { config, directLoads } = fakeConfig(options);
    const loader = new pool.loader(config);
    pool.schedule(next);
    loader.load(context(next, fields), {}, receiver().callbacks);
    await tick();
    assert.equal(directLoads.length, 1);
    assert.equal(origin.requests[0].signal.aborted, true);
    loader.destroy();
  }
});

test('aborting claimed work does not fall back to an obsolete request', async () => {
  const next = fragment(51);
  const origin = heldFetch();
  const pool = createVodPrefetch(false, origin.fetch);
  const { config, directLoads } = fakeConfig();
  const loader = new pool.loader(config);
  const { callbacks, calls } = receiver();
  pool.schedule(next);
  loader.load(context(next), {}, callbacks);
  loader.abort();
  await tick();
  assert.equal(origin.requests[0].signal.aborted, true);
  assert.deepEqual(calls.map((call) => call.type), ['abort']);
  assert.equal(directLoads.length, 0);
  loader.destroy();
});

test('player event wiring skips startup and cancels unclaimed work on seek/level switch', async (t) => {
  const doc = new EventTarget();
  doc.hidden = false;
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  t.after(() => { delete globalThis.document; });
  const now = fragment(50);
  const next = fragment(51);
  const origin = heldFetch();
  const pool = createVodPrefetch(false, origin.fetch);
  const hls = new EventEmitter();
  hls.config = {};
  hls.nextLoadLevel = 0;
  hls.levels = [{ details: { live: false, fragments: [now, next], startSN: 50 } }];
  const video = new EventTarget();
  Object.assign(video, { paused: false, seeking: false, readyState: 2, currentTime: 4, buffered: { length: 0 } });
  const events = {
    FRAG_LOADED: 'frag', MANIFEST_LOADING: 'manifest', LEVEL_SWITCHING: 'level',
    FRAG_LOAD_EMERGENCY_ABORTED: 'emergency', DESTROYING: 'destroy',
  };
  pool.attach(hls, video, events);
  const loaded = () => hls.emit(events.FRAG_LOADED, events.FRAG_LOADED, { frag: now, part: null });
  loaded();
  assert.equal(origin.requests.length, 0);
  video.buffered = { length: 1, start: () => 0, end: () => 8 };
  loaded();
  assert.equal(origin.requests.length, 1);
  video.dispatchEvent(new Event('seeking'));
  assert.equal(origin.requests[0].signal.aborted, true);
  loaded();
  hls.emit(events.LEVEL_SWITCHING);
  assert.equal(origin.requests[1].signal.aborted, true);
  loaded();
  hls.emit(events.DESTROYING);
  assert.equal(origin.requests[2].signal.aborted, true);
  await tick();
});

test('real HTTP: one signed-URL request while the player takes over a partially delivered segment', { timeout: 8000 }, async (t) => {
  const requests = [];
  let started;
  let sendRest;
  const responseStarted = new Promise((resolve) => { started = resolve; });
  const server = createServer((request, response) => {
    requests.push(request.url);
    response.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': '4' });
    response.write(Buffer.from([1, 2]));
    sendRest = () => response.end(Buffer.from([3, 4]));
    started();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const next = fragment(51, { url: `http://127.0.0.1:${server.address().port}/next.ts?sign=lower%2Bcase` });
  const pool = createVodPrefetch(false);
  const { config, directLoads } = fakeConfig();
  const loader = new pool.loader(config);
  t.after(() => loader.destroy());
  pool.schedule(next);
  await responseStarted;
  const done = new Promise((resolve, reject) => {
    loader.load(context(next), {}, { onSuccess: resolve, onError: reject });
  });
  sendRest();
  assert.deepEqual(new Uint8Array((await done).data), Uint8Array.of(1, 2, 3, 4));
  assert.deepEqual(requests, ['/next.ts?sign=lower%2Bcase']);
  assert.equal(directLoads.length, 0);
});
