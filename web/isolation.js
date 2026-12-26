// Service worker which adds the headers for cross-origin isolation, for servers
// where they can't be configured (e.g. GitHub Pages).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.cache === 'only-if-cached' && e.request.mode !== 'same-origin') return;
  if (!e.request.url.startsWith(self.location.origin + '/')) return;
  e.respondWith(fetch(e.request).then((r) => {
    if (r.status === 0) return r;
    const headers = new Headers(r.headers);
    headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
    return new Response(r.body, { status: r.status, statusText: r.statusText, headers });
  }));
});
