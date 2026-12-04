/** Only connect to an already selected playback origin, never to every candidate. */
export function getPlaybackOrigin(source: string, base: string): string | undefined {
  if (!source) return undefined;
  try {
    const current = new URL(base);
    const selected = new URL(source, current);
    if (selected.origin === current.origin || selected.username || selected.password ||
        !['http:', 'https:'].includes(selected.protocol) ||
        (current.protocol === 'https:' && selected.protocol !== 'https:')) return undefined;
    return selected.origin;
  } catch {
    return undefined;
  }
}

export function preconnectPlaybackOrigin(source: string, doc = document) {
  const origin = getPlaybackOrigin(source, doc.baseURI);
  if (!origin) return;
  const hints = Array.from(doc.head.querySelectorAll<HTMLLinkElement>('link[data-lunatv-media-origin]'));
  if (hints.some((link) => link.href === `${origin}/`)) return;
  if (hints.length >= 3) hints[0].remove();
  const link = doc.createElement('link');
  link.rel = 'preconnect';
  link.href = origin;
  link.crossOrigin = 'anonymous';
  link.dataset.lunatvMediaOrigin = 'true';
  doc.head.appendChild(link);
}

export function getResumeStart(savedPosition: number | null | undefined): number {
  return typeof savedPosition === 'number' && Number.isFinite(savedPosition) && savedPosition > 0 ? savedPosition : -1;
}
