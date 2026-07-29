'use strict';

// Notifications must survive the page being closed, which is the whole reason
// this runs in a service worker rather than the page.

/**
 * Bumped whenever the shell changes; the activate handler drops every older
 * cache. Without that, an app installed to a home screen keeps serving the
 * app.js it was installed with forever.
 */
const SHELL_CACHE = 'code-mirror-shell-v3';

/**
 * Only the files that make up the UI itself. Never `/api` and never `/attach`:
 * a cached session list is worse than no session list, and the whole point of
 * the page is that what it shows is live.
 */
const SHELL = [
  '/', '/app.js', '/keys.js', '/manifest.webmanifest', '/icon.svg',
  '/vendor/xterm.js', '/vendor/xterm.css', '/vendor/addon-fit.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL_CACHE)
    .then((cache) => cache.addAll(SHELL))
    // A shell that fails to precache is not a reason to refuse to install; the
    // fetch handler falls back to the network anyway.
    .catch(() => {})
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n !== SHELL_CACHE).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

/**
 * Network first, cache only as a fallback.
 *
 * The daemon is usually a laptop, and a laptop sleeps. Serving the shell from
 * cache when it does means the installed app opens and says the daemon is
 * unreachable, instead of showing the browser's dinosaur — which reads as the
 * app itself being broken.
 */
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/attach') return;

  event.respondWith((async () => {
    try {
      const response = await fetch(event.request);
      if (response.ok) {
        const cache = await caches.open(SHELL_CACHE);
        cache.put(event.request, response.clone());
      }
      return response;
    } catch (err) {
      const cached = await caches.match(event.request, { ignoreSearch: true });
      if (cached) return cached;
      throw err;
    }
  })());
});

self.addEventListener('push', (event) => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch { /* keep the defaults */ }
  const title = payload.title || 'code-mirror';
  event.waitUntil(self.registration.showNotification(title, {
    body: payload.body || 'A session needs your attention.',
    // One tag per session, so a session that asks twice replaces its own
    // notification instead of stacking up.
    tag: payload.sessionId ? `session-${payload.sessionId}` : 'code-mirror',
    renotify: Boolean(payload.sessionId),
    requireInteraction: true,
    data: { sessionId: payload.sessionId || null },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const sessionId = event.notification.data?.sessionId;
  const target = sessionId ? `/?session=${sessionId}` : '/';

  // Prefer focusing a tab that is already open over piling up new ones.
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (new URL(client.url).origin === self.location.origin) {
        await client.focus();
        if (sessionId) client.postMessage({ t: 'open-session', sessionId });
        return;
      }
    }
    await self.clients.openWindow(target);
  })());
});
