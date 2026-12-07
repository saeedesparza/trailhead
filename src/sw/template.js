// Service worker. Built by the `serviceWorker()` plugin in vite.config.ts, which swaps
// in the real precache list and version. Not bundled; copied as-is with those two values filled.
//
// Strategy:
//   - Install: cache the whole built app (HTML, JS chunks, CSS, icons, manifest) under one version.
//   - Same-origin GETs inside our scope: cache first. The precache is complete and versioned,
//     so the app opens with no network at all (gym basement).
//   - Google Fonts: stale-while-revalidate in a separate cache (nice to have offline, not required).
//   - Anything else (Supabase API, auth): not touched. Sync handles being offline itself.
//   - A new version waits until the page says "reload" (SKIP_WAITING), so an open workout
//     never has its JS swapped out from under it.

const VERSION = __VERSION__;
const PRECACHE = __PRECACHE__;
const APP_CACHE = `trailhead-app-${VERSION}`;
const FONT_CACHE = 'trailhead-fonts-v1';
const SCOPE = new URL(self.registration.scope).pathname; // "/trailhead/"

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(APP_CACHE).then((cache) => cache.addAll(PRECACHE.map((p) => new Request(p, { cache: 'reload' })))),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith('trailhead-app-') && key !== APP_CACHE) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin && url.pathname.startsWith(SCOPE)) {
    event.respondWith(fromApp(req, url));
  } else if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(staleWhileRevalidate(req));
  }
});

async function fromApp(req, url) {
  const cache = await caches.open(APP_CACHE);
  // Any page navigation inside the app gets the cached shell.
  // ignoreVary: module scripts are requested in CORS mode with headers the precache requests
  // didn't have, and a `Vary` response header would make them miss. Every file in this cache
  // belongs to one version, so the URL alone identifies it.
  if (req.mode === 'navigate') {
    const shell = await cache.match(SCOPE, { ignoreSearch: true, ignoreVary: true });
    if (shell) return shell;
  }
  const hit = await cache.match(req, { ignoreSearch: url.pathname === SCOPE, ignoreVary: true });
  if (hit) return hit;
  return fetch(req);
}

async function staleWhileRevalidate(req) {
  const cache = await caches.open(FONT_CACHE);
  const hit = await cache.match(req);
  const network = fetch(req)
    .then((res) => {
      if (res.ok || res.type === 'opaque') cache.put(req, res.clone());
      return res;
    })
    .catch(() => undefined);
  return hit ?? (await network) ?? Response.error();
}
