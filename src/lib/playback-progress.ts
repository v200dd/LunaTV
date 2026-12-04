type PlaybackSnapshot = Readonly<{ currentTime: number; duration: number }>;
const initial: PlaybackSnapshot = Object.freeze({ currentTime: 0, duration: 0 });

/** Only time-sensitive consumers subscribe; the playback route stays out of the media event loop. */
export function createPlaybackProgress() {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    getServerSnapshot: () => initial,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update(currentTime: number, duration: number) {
      if (!Number.isFinite(currentTime) || currentTime < 0) currentTime = 0;
      if (!Number.isFinite(duration) || duration < 0) duration = 0;
      if (currentTime === snapshot.currentTime && duration === snapshot.duration) return;
      snapshot = { currentTime, duration };
      listeners.forEach((listener) => listener());
    },
  };
}
