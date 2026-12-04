export type ByteRange = { offset: number; length: number };

const SPLIT_THRESHOLD = 2 * 1024 * 1024;
const MAX_PROFILES = 64;
const MAX_SPLIT_SIZE = 32 * 1024 * 1024;
const RANGE_COOLDOWN_MS = 30000;

function reason(signal?: AbortSignal) {
  return signal?.reason ?? new DOMException('Download cancelled', 'AbortError');
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw reason(signal);
}

// Avoid requiring AbortSignal.any()/timeout() in older mobile browsers.
function forwardAbort(signal: AbortSignal | undefined, target: AbortController) {
  if (!signal) return () => {};
  const abort = () => target.abort(reason(signal));
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  return () => signal.removeEventListener('abort', abort);
}

// Each permit spans both the headers and the body. No download holds a permit
// while waiting for another permit, including during split-range fallback.
function createLimiter(limit: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function run<T>(signal: AbortSignal | undefined, work: () => Promise<T>) {
    throwIfAborted(signal);
    if (active >= limit) {
      await new Promise<void>((resolve, reject) => {
        const ready = () => {
          signal?.removeEventListener('abort', abort);
          resolve();
        };
        const abort = () => {
          const index = waiting.indexOf(ready);
          if (index >= 0) waiting.splice(index, 1);
          reject(reason(signal));
        };
        waiting.push(ready);
        signal?.addEventListener('abort', abort, { once: true });
      });
    } else {
      active++;
    }
    try {
      throwIfAborted(signal);
      return await work();
    } finally {
      const next = waiting.shift();
      // Hand the permit directly to the next waiter to preserve the limit.
      if (next) next();
      else active--;
    }
  };
}

function parseContentRange(value: string | null) {
  const match = value?.match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/i);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === '*' ? null : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start ||
      (total !== null && (!Number.isSafeInteger(total) || end >= total))) {
    return null;
  }
  return { start, end, total };
}

async function discard(response: Response) {
  await response.body?.cancel().catch(() => undefined);
}

async function readRange(response: Response, start: number, end: number, total?: number) {
  const range = parseContentRange(response.headers.get('Content-Range'));
  if (response.status !== 206 || range?.start !== start || range.end !== end ||
      (total !== undefined && range.total !== total)) {
    await discard(response);
    throw new Error(`下载失败: ${response.status}（Content-Range 不匹配）`);
  }
  const data = await response.arrayBuffer();
  if (data.byteLength !== end - start + 1) throw new Error('下载失败: 分片长度不匹配');
  return { data, total: range.total };
}

async function copyRangeBody(response: Response, output: Uint8Array, start: number, end: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('下载失败: 分片响应为空');
  let cursor = start;
  let completed = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (cursor + value.byteLength > end + 1) throw new Error('下载失败: 分片长度不匹配');
      output.set(value, cursor);
      cursor += value.byteLength;
    }
    if (cursor !== end + 1) throw new Error('下载失败: 分片长度不匹配');
    completed = true;
  } finally {
    if (!completed) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function profileKey(url: string) {
  try {
    const parsed = new URL(url, globalThis.location?.href ?? 'http://localhost');
    // Different upstreams can share one reverse proxy.
    const upstream = parsed.searchParams.get('url');
    return upstream
      ? `${parsed.origin}${parsed.pathname}|${new URL(upstream).origin}`
      : parsed.origin;
  } catch {
    return url;
  }
}

export function createSegmentFetcher(concurrency: number, fetchImpl: typeof fetch = fetch) {
  const limit = Math.min(16, Math.max(1, Math.trunc(concurrency) || 1));
  const run = createLimiter(limit);
  const profiles = new Map<string, { size: number; retryAfter: number }>();
  const remember = (key: string, size: number, retryAfter = 0) => {
    if (!profiles.has(key) && profiles.size >= MAX_PROFILES) {
      const first = profiles.keys().next();
      if (!first.done) profiles.delete(first.value);
    }
    profiles.set(key, { size, retryAfter });
  };

  return async (
    url: string,
    options: { headers?: HeadersInit; range?: ByteRange | null; signal?: AbortSignal; timeout?: number } = {},
  ): Promise<ArrayBuffer> => {
    const { headers, range, signal, timeout = 60000 } = options;
    const key = profileKey(url);
    const request = <T>(read: (response: Response) => Promise<T>, start?: number, end?: number,
      groupSignal = signal, ifRange?: string) => run(groupSignal, async () => {
      const requestHeaders = new Headers(headers);
      if (start !== undefined) requestHeaders.set('Range', `bytes=${start}-${end}`);
      if (ifRange) requestHeaders.set('If-Range', ifRange);
      const controller = new AbortController();
      const unlink = forwardAbort(groupSignal, controller);
      const timer = setTimeout(() => controller.abort(new DOMException('Segment download timed out', 'TimeoutError')), timeout);
      try {
        const response = await fetchImpl(url, { headers: requestHeaders, signal: controller.signal });
        return await read(response);
      } finally {
        clearTimeout(timer);
        unlink();
      }
    });

    if (range) {
      const end = range.offset + range.length - 1;
      if (!Number.isSafeInteger(range.offset) || !Number.isSafeInteger(end) || range.offset < 0 || range.length <= 0) {
        throw new Error('无效的 HLS 字节范围');
      }
      return request(async (response) => (await readRange(response, range.offset, end)).data, range.offset, end);
    }

    const readFull = async (response: Response, disableSplit = false) => {
      if (response.status !== 200) {
        await discard(response);
        throw new Error(`下载失败: ${response.status}`);
      }
      const data = await response.arrayBuffer();
      if (disableSplit) remember(key, 0, Date.now() + RANGE_COOLDOWN_MS);
      else if ((profiles.get(key)?.retryAfter ?? 0) <= Date.now()) {
        remember(key, response.headers.get('Accept-Ranges')?.toLowerCase() === 'bytes' ? data.byteLength : 0);
      }
      return data;
    };

    const profile = profiles.get(key);
    const size = profile?.size ?? 0;
    // The first range contains useful bytes. Its headers give us the total while
    // its body is still arriving, so the remaining range may start in parallel.
    if (limit > 1 && size >= SPLIT_THRESHOLD && size <= MAX_SPLIT_SIZE) {
      const firstEnd = Math.ceil(size / 2) - 1;
      const group = new AbortController();
      const unlink = forwardAbort(signal, group);
      let tail: Promise<void> | undefined;
      let tailError: unknown;
      let tailFailed = false;
      try {
        const result = await request(async (response) => {
          if (response.status === 200) return { data: await readFull(response, true), total: 0 };
          const range = parseContentRange(response.headers.get('Content-Range'));
          const total = range?.total;
          if (response.status !== 206 || !range || !total || total > MAX_SPLIT_SIZE ||
              range.start !== 0 || range.end !== Math.min(firstEnd, total - 1)) {
            await discard(response);
            throw new Error(`下载失败: ${response.status}（首段 Content-Range 不匹配）`);
          }
          const data = new Uint8Array(total);
          const end = range.end;
          if (end + 1 < total) {
            const version = response.headers.get('ETag');
            const ifRange = version?.startsWith('"') ? version : undefined;
            // Queue the second request, but release the first request's permit
            // as soon as its body is consumed. Never wait on a queued permit
            // from inside another permit, even when all workers split at once.
            tail = request(async (response) => {
              const rest = parseContentRange(response.headers.get('Content-Range'));
              const tailVersion = response.headers.get('ETag');
              if (response.status !== 206 || rest?.start !== end + 1 || rest.end !== total - 1 ||
                  rest.total !== total || (version && tailVersion && version !== tailVersion)) {
                await discard(response);
                throw new Error(`下载失败: ${response.status}（后段 Content-Range 或版本不匹配）`);
              }
              await copyRangeBody(response, data, end + 1, total - 1);
            }, end + 1, total - 1, group.signal, ifRange).catch((error) => {
              tailError = error;
              tailFailed = true;
              group.abort(error);
            });
          }
          await copyRangeBody(response, data, 0, end);
          return { data: data.buffer, total };
        }, 0, firstEnd, group.signal);
        await tail;
        if (tailFailed) throw tailError;
        throwIfAborted(signal);
        if (result.total && (profiles.get(key)?.retryAfter ?? 0) <= Date.now()) remember(key, result.total);
        return result.data;
      } catch (error) {
        group.abort(error);
        await tail;
        throwIfAborted(signal);
        remember(key, 0, Date.now() + RANGE_COOLDOWN_MS);
        return request((response) => readFull(response, true));
      } finally {
        unlink();
      }
    }
    return request((response) => readFull(response));
  };
}
