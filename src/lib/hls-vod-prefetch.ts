import type Hls from 'hls.js';
import type {
  Fragment, FragmentLoaderContext, HlsConfig, LevelDetails, Loader,
  LoaderCallbacks, LoaderConfiguration, LoaderStats,
} from 'hls.js';

const MiB = 1024 * 1024;
const CACHE_MS = 8000;
const HEADERS_MS = 1500;
const LOAD_MS = 5000;

type MediaNetwork = { saveData?: boolean; effectiveType?: string };
type FragmentIdentity = Pick<Fragment, 'sn' | 'level' | 'cc' | 'url' | 'type' | 'gap' | 'byteRange'>;
type Progress = { start: number; first: number; end: number; loaded: number; total: number };
type PrefetchResult = { url: string; data: ArrayBuffer; progress: Progress };
type Flight = {
  key: string;
  controller: AbortController;
  claimed: boolean;
  progress: Progress;
  onProgress?: () => void;
  retention: ReturnType<typeof setTimeout>;
  result: Promise<PrefetchResult | undefined>;
};

export function allowsVodPrefetch(mobile: boolean, network?: MediaNetwork) {
  if (network?.saveData) return false;
  if (mobile) return network?.effectiveType === '4g';
  return !network?.effectiveType || network.effectiveType === '4g';
}

function fragmentKey(frag: FragmentIdentity, url: string = frag.url) {
  if (frag.type !== 'main' || typeof frag.sn !== 'number' || frag.gap || frag.byteRange.length || !url) return undefined;
  return JSON.stringify([frag.level, frag.cc, frag.sn, url]);
}

export function getNextVodFragment(
  details: Pick<LevelDetails, 'live' | 'startSN' | 'fragments'> | undefined,
  current: FragmentIdentity,
) {
  if (!details || details.live || !fragmentKey(current) || typeof current.sn !== 'number') return undefined;
  const next = details.fragments[current.sn - details.startSN + 1];
  if (!next || next.sn !== current.sn + 1 || next.level !== current.level || next.cc !== current.cc ||
      next.url === current.url || !fragmentKey(next)) return undefined;
  return next;
}

function bufferAhead(video: HTMLVideoElement) {
  const { buffered, currentTime } = video;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= currentTime && currentTime < buffered.end(i)) return buffered.end(i) - currentTime;
  }
  return 0;
}

function applyProgress(stats: LoaderStats, progress: Progress) {
  stats.loading.start = progress.start;
  stats.loading.first = progress.first;
  stats.loading.end = progress.end;
  stats.loaded = progress.loaded;
  stats.total = progress.total;
  if (progress.end) stats.bwEstimate = (progress.loaded * 8000) / Math.max(1, progress.end - progress.first);
}

function resetProgress(stats: LoaderStats) {
  stats.loading.start = stats.loading.first = stats.loading.end = 0;
  stats.loaded = stats.total = stats.bwEstimate = 0;
}

async function fetchFragment(
  url: string, flight: Flight, maxBytes: number, fetchImpl: typeof fetch,
): Promise<PrefetchResult | undefined> {
  const { controller, progress } = flight;
  const headersTimeout = setTimeout(() => controller.abort(), HEADERS_MS);
  const loadTimeout = setTimeout(() => controller.abort(), LOAD_MS);
  let body: ReadableStream<Uint8Array> | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    // Same credentials mode as the default XHR loader. The URL stays untouched,
    // including an upstream signature or query embedded in a local proxy URL.
    const response = await fetchImpl(url, {
      credentials: 'same-origin', priority: 'low', signal: controller.signal,
    });
    clearTimeout(headersTimeout);
    progress.first = performance.now();
    body = response.body;
    const declaredSize = Number(response.headers.get('Content-Length'));
    const size = Number.isSafeInteger(declaredSize) && declaredSize > 0 ? declaredSize : 0;
    if (response.status !== 200 || !body || size > maxBytes ||
        response.headers.has('Content-Range') || controller.signal.aborted) return;

    progress.total = size || 0;
    flight.onProgress?.();
    reader = body.getReader();
    // Exact Content-Length avoids a second full copy for the usual case.
    let data = new Uint8Array(size || Math.min(256 * 1024, maxBytes));
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const loaded = progress.loaded + value.byteLength;
      if (controller.signal.aborted || loaded > maxBytes) return;
      if (loaded > data.byteLength) {
        const expanded = new Uint8Array(Math.min(maxBytes, Math.max(loaded, data.byteLength * 2)));
        expanded.set(data.subarray(0, progress.loaded));
        data = expanded;
      }
      data.set(value, progress.loaded);
      progress.loaded = loaded;
      flight.onProgress?.();
    }
    if (controller.signal.aborted || !progress.loaded) return;
    progress.end = performance.now();
    progress.total = progress.loaded;
    const result = data.byteLength === progress.loaded ? data : data.slice(0, progress.loaded);
    return { url: response.url || url, data: result.buffer, progress };
  } catch {
    // A speculative miss is not an HLS error. The normal loader owns retries.
    return undefined;
  } finally {
    clearTimeout(headersTimeout);
    clearTimeout(loadTimeout);
    // Abort rejected/oversized streams without waiting for the remote sender.
    if (!progress.end) {
      controller.abort();
      void (reader ? reader.cancel() : body?.cancel())?.catch(() => undefined);
    }
    reader?.releaseLock();
  }
}

export function createVodPrefetch(mobile: boolean, fetchImpl: typeof fetch = fetch) {
  const maxBytes = (mobile ? 4 : 8) * MiB;
  let slot: Flight | undefined;
  let mainLoads = 0;

  const release = (flight: Flight) => {
    if (slot === flight) slot = undefined;
    clearTimeout(flight.retention);
    flight.onProgress = undefined;
    flight.controller.abort();
  };
  const cancelUnused = () => { if (slot && !slot.claimed) release(slot); };

  function schedule(frag: FragmentIdentity) {
    const key = fragmentKey(frag);
    if (!key || mainLoads > 0 || slot?.key === key || slot?.claimed) return;
    cancelUnused();
    const flight: Flight = {
      key, claimed: false,
      controller: new AbortController(),
      progress: { start: performance.now(), first: 0, end: 0, loaded: 0, total: 0 },
      retention: setTimeout(() => { if (!flight.claimed) release(flight); }, CACHE_MS),
      result: Promise.resolve(undefined),
    };
    slot = flight;
    flight.result = fetchFragment(frag.url, flight, maxBytes, fetchImpl);
    void flight.result.then((result) => { if (!result && !flight.claimed && slot === flight) release(flight); });
  }

  class FragmentLoader implements Loader<FragmentLoaderContext> {
    private readonly base: Loader<FragmentLoaderContext>;
    private readonly usePrefetch: boolean;
    private flight?: Flight;
    private untrack?: () => void;
    private abortClaim?: () => void;
    readonly stats: LoaderStats;
    context: FragmentLoaderContext | null = null;

    constructor(config: HlsConfig) {
      this.base = new config.loader(config) as Loader<FragmentLoaderContext>;
      this.stats = this.base.stats;
      this.usePrefetch = !(config.xhrSetup || config.fetchSetup || config.progressive);
    }

    load(ctx: FragmentLoaderContext, config: LoaderConfiguration, callbacks: LoaderCallbacks<FragmentLoaderContext>) {
      this.context = ctx;
      const key = !ctx.part && !ctx.rangeStart && !ctx.rangeEnd && !ctx.resetIV && !ctx.progressData &&
        !ctx.frag.bitrateTest && !Object.keys(ctx.headers ?? {}).length && ctx.responseType === 'arraybuffer'
        ? fragmentKey(ctx.frag, ctx.url) : undefined;
      if (ctx.frag.type === 'main') {
        mainLoads++;
        this.untrack = () => { mainLoads--; };
      }
      const direct = () => this.base.load(ctx, config, callbacks);
      const flight = this.usePrefetch && slot?.key === key && !slot?.claimed ? slot : undefined;
      if (!flight) {
        if (ctx.frag.type === 'main' && typeof ctx.frag.sn === 'number') cancelUnused();
        direct();
        return;
      }

      this.flight = flight;
      flight.claimed = true;
      clearTimeout(flight.retention);
      const update = () => applyProgress(this.stats, flight.progress);
      flight.onProgress = update;
      update();
      this.abortClaim = () => callbacks.onAbort?.(this.stats, ctx, null);
      void flight.result.then((result) => {
        if (this.flight !== flight) return;
        this.flight = this.abortClaim = undefined;
        release(flight);
        if (!result) {
          resetProgress(this.stats);
          // Keep the asynchronous fallback inside HLS's normal error path.
          try { direct(); } catch (error) {
            callbacks.onError({ code: 0, text: String(error) }, ctx, null, this.stats);
          }
          return;
        }
        applyProgress(this.stats, result.progress);
        callbacks.onProgress?.(this.stats, ctx, result.data, null);
        if (this.context === ctx) callbacks.onSuccess({ url: result.url, data: result.data, code: 200 }, this.stats, ctx, null);
      });
    }

    getCacheAge() { return this.base.getCacheAge?.() ?? null; }
    getResponseHeader(name: string) { return this.base.getResponseHeader?.(name) ?? null; }

    abort() {
      this.untrack?.();
      this.untrack = undefined;
      if (this.flight) {
        release(this.flight);
        this.flight = undefined;
        this.stats.aborted = true;
        const notify = this.abortClaim;
        this.abortClaim = undefined;
        notify?.();
      } else {
        this.base.abort();
      }
    }

    destroy() {
      this.untrack?.();
      this.untrack = undefined;
      if (this.flight) release(this.flight);
      this.flight = this.abortClaim = undefined;
      this.context = null;
      this.base.destroy();
    }
  }

  function attach(hls: Hls, video: HTMLVideoElement, events: typeof Hls.Events) {
    const onHidden = () => { if (document.hidden) cancelUnused(); };
    hls.on(events.FRAG_LOADED, (_event, { frag, part }) => {
      // Do not contend with first-frame startup, seek recovery or alternate
      // audio. Speculate only once normal playback has some buffer to spare.
      if (part || frag.bitrateTest || video.paused || video.seeking || video.readyState < 2 || document.hidden ||
          hls.config.xhrSetup || hls.config.fetchSetup || hls.config.progressive || hls.nextLoadLevel !== frag.level) return;
      const connection = (navigator as Navigator & { connection?: MediaNetwork }).connection;
      const ahead = bufferAhead(video);
      if (!allowsVodPrefetch(mobile, connection) || ahead < 1 || ahead > (mobile ? 8 : 14)) return;
      const next = getNextVodFragment(hls.levels[frag.level]?.details, frag);
      if (next && (frag.stats.total || frag.stats.loaded) <= maxBytes) schedule(next);
    });
    hls.on(events.MANIFEST_LOADING, cancelUnused);
    hls.on(events.LEVEL_SWITCHING, cancelUnused);
    hls.on(events.FRAG_LOAD_EMERGENCY_ABORTED, cancelUnused);
    video.addEventListener('seeking', cancelUnused);
    video.addEventListener('pause', cancelUnused);
    video.addEventListener('waiting', cancelUnused);
    document.addEventListener('visibilitychange', onHidden);
    hls.once(events.DESTROYING, () => {
      video.removeEventListener('seeking', cancelUnused);
      video.removeEventListener('pause', cancelUnused);
      video.removeEventListener('waiting', cancelUnused);
      document.removeEventListener('visibilitychange', onHidden);
      if (slot) release(slot);
    });
  }

  return { loader: FragmentLoader, attach, schedule, cancelUnused };
}
