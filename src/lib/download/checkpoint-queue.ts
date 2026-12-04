type Entry<T> = { value: T; bytes: number; resolve: () => void; reject: (error: unknown) => void };

/** Batch writes without acknowledging a checkpoint until its DB transaction commits. */
export function createCheckpointQueue<T>(
  write: (batch: T[]) => Promise<void>,
  { maxItems = 6, maxBytes = 8 * 1024 * 1024, delayMs = 12 } = {},
) {
  const pending: Entry<T>[] = [];
  let bytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing: Promise<void> | undefined;

  function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    if (writing) return writing;
    if (!pending.length) return Promise.resolve();
    writing = Promise.resolve().then(async () => {
      while (pending.length) {
        const batch: Entry<T>[] = [];
        let size = 0;
        while (pending.length && batch.length < maxItems) {
          const next = pending[0];
          // A segment larger than the batch budget runs alone.
          if (batch.length && size + next.bytes > maxBytes) break;
          batch.push(pending.shift()!);
          size += next.bytes;
        }
        bytes -= size;
        try {
          await write(batch.map(({ value }) => value));
          batch.forEach((entry) => entry.resolve());
        } catch (error) {
          batch.forEach((entry) => entry.reject(error));
        }
      }
    }).finally(() => {
      writing = undefined;
      if (pending.length) return flush();
    });
    return writing;
  }

  function enqueue(value: T, size: number): Promise<void> {
    return new Promise((resolve, reject) => {
      pending.push({ value, bytes: size, resolve, reject });
      bytes += size;
      if (writing || pending.length >= maxItems || bytes >= maxBytes) void flush();
      else timer ??= setTimeout(() => { void flush(); }, delayMs);
    });
  }

  return { enqueue, flush };
}
