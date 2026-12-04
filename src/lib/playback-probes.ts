export interface ProbeOptions<T, R> {
  concurrency: number;
  budgetMs: number;
  settleAfterFirstMs: number;
  signal?: AbortSignal;
  probe: (item: T, index: number, signal: AbortSignal) => Promise<R | undefined>;
}

/** Select from the results already available, without blocking playback on slow probes. */
export function collectPlaybackProbes<T, R>(items: readonly T[], options: ProbeOptions<T, R>): Promise<R[]> {
  if (!items.length || options.signal?.aborted) return Promise.resolve([]);
  const concurrency = Math.max(1, Math.trunc(options.concurrency) || 1);
  return new Promise<R[]>((resolve) => {
    const results = new Map<number, R>();
    const controller = new AbortController();
    let cursor = 0;
    let active = 0;
    let done = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const deadline = setTimeout(finish, options.budgetMs);

    function finish() {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearTimeout(grace);
      options.signal?.removeEventListener('abort', finish);
      controller.abort();
      resolve([...results.keys()].sort((a, b) => a - b).map((index) => results.get(index)!));
    }

    function start() {
      while (!done && !results.size && active < concurrency && cursor < items.length) {
        const index = cursor++;
        active++;
        void Promise.resolve().then(() => {
          if (!done) return options.probe(items[index], index, controller.signal);
        }).then((result) => {
          if (done || result === undefined) return;
          results.set(index, result);
          // Give the in-flight competitors a brief opportunity to finish, but
          // never start additional candidates after a usable source is found.
          grace ??= setTimeout(finish, options.settleAfterFirstMs);
        }).catch(() => {
          // Failed candidates don't prevent another source from being tried.
        }).finally(() => {
          active--;
          if (done) return;
          if (!active && (results.size || cursor >= items.length)) finish();
          else start();
        });
      }
    }

    options.signal?.addEventListener('abort', finish, { once: true });
    start();
  });
}
