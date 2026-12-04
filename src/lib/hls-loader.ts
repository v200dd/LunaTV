/** Preserve playlist filtering and live-source routing; never guess fragment URLs. */
import Hls from 'hls.js';
import type { HlsConfig, LoaderCallbacks, LoaderConfiguration, LoaderContext } from 'hls.js';

interface PlaylistOptions {
  filterAds?: boolean;
  enableDirectConnect?: boolean;
  sourceKey?: string;
}

export default class OptimizedHlsLoader extends Hls.DefaultConfig.loader {
  private readonly options: PlaylistOptions;

  constructor(options: HlsConfig & PlaylistOptions) {
    super(options);
    this.options = options;
  }

  load(context: LoaderContext, config: LoaderConfiguration, callbacks: LoaderCallbacks<LoaderContext>) {
    const isPlaylist = context.type === 'manifest' || context.type === 'level';
    if (this.options.sourceKey || (isPlaylist && this.options.enableDirectConnect)) {
      try {
        const url = new URL(context.url, window.location.origin);
        if (this.options.sourceKey) url.searchParams.set('moontv-source', this.options.sourceKey);
        if (isPlaylist && this.options.enableDirectConnect) url.searchParams.set('allowCORS', 'true');
        context.url = url.toString();
      } catch {
        // The native loader handles invalid/unresolvable URLs as usual.
      }
    }
    if (isPlaylist && this.options.filterAds) {
      const onSuccess = callbacks.onSuccess;
      callbacks = {
        ...callbacks,
        onSuccess(response, stats, ctx, networkDetails) {
          if (typeof response.data === 'string') response.data = filterAds(response.data);
          onSuccess(response, stats, ctx, networkDetails);
        },
      };
    }
    super.load(context, config, callbacks);
  }
}

function filterAds(playlist: string) {
  const result: string[] = [];
  let skipNext = false;
  for (const line of playlist.split('\n')) {
    if (line.includes('#AD')) {
      skipNext = true;
      continue;
    }
    if (skipNext && line.startsWith('#EXTINF')) continue;
    if (skipNext && !line.startsWith('#')) {
      skipNext = false;
      continue;
    }
    result.push(line);
  }
  return result.join('\n');
}
