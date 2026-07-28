'use strict';

// Notifications must survive the page being closed, which is the whole reason
// this runs in a service worker rather than the page.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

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
