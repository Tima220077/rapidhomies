/* rapidhomies service worker: makes the site installable, opens fast offline-tolerant, shows reminders. */
const CACHE = 'rh-v78';
// The engine (7 MB) lives in its own cache that a new version of the site does not wipe:
// it used to be downloaded again after every update, and puzzles waited for it.
// v77: new name = every browser downloads the engine once more (a broken cached copy kept it from starting)
const ENGINE_CACHE = 'rhe-sf18-v77';
const SHELL = ['/', '/index.html', '/chess.js', '/pieces.css', '/manifest.webmanifest', '/icons/icon-192.png'];

// Reminders. The server sends data-only Web Push messages (through Firebase Cloud Messaging) and this
// worker always shows them itself. The Firebase SDK is not loaded here on purpose: it hides a message
// whenever a tab of the site is visible and hands it to the page, which then showed nothing.
function payload(e) {
  let j = {};
  try { j = e.data ? e.data.json() : {}; } catch (x) { try { j = { data: { body: e.data.text() } }; } catch (y) {} }
  const d = j.data || {}, n = j.notification || {}, o = j.fcmOptions || {};
  return {
    title: d.title || n.title || 'rapidhomies',
    body: d.body || n.body || '',
    link: d.link || o.link || n.click_action || '/?from=reminder',
    tag: d.tag || n.tag || 'rh-reminder',
  };
}
self.addEventListener('push', e => {
  const p = payload(e);
  e.waitUntil(self.registration.showNotification(p.title, {
    body: p.body, icon: '/icons/icon-192.png', badge: '/icons/badge-96.png',
    tag: p.tag, renotify: true, data: { link: p.link },
  }));
});

self.addEventListener('notificationclick', e => {
  const d = e.notification.data || {};
  const link = new URL(d.link || (d.FCM_MSG && d.FCM_MSG.fcmOptions && d.FCM_MSG.fcmOptions.link) || '/', location.origin);
  e.notification.close();
  e.waitUntil((async () => {
    const all = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) if (new URL(c.url).origin === location.origin) { await c.focus(); return; }
    await clients.openWindow(link.origin === location.origin ? link.href : '/');
  })());
});

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if ((k !== CACHE && k.startsWith('rh-')) || (k !== ENGINE_CACHE && k.startsWith('rhe-'))) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;           // chess.com, lichess, Google: straight to the network
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/__/') || url.pathname === '/firebase-config.js' || url.pathname === '/sw.js') return;
  if (req.mode === 'navigate') {
    // pages: network first, so a new version shows at once; the cached copy when offline
    const home = url.pathname === '/' || url.pathname === '/index.html';
    e.respondWith(fetch(req).then(r => { if (home && r.ok) { const cp = r.clone(); caches.open(CACHE).then(c => c.put('/', cp)); } return r; })
      .catch(() => caches.match(home ? '/' : req).then(r => r || caches.match('/'))));
    return;
  }
  if (url.pathname.startsWith('/engine/')) {
    e.respondWith(caches.open(ENGINE_CACHE).then(async c => {
      const hit = await c.match(url.pathname);
      if (hit) return hit;
      const r = await fetch(req);
      if (r.ok && r.status === 200) c.put(url.pathname, r.clone());
      return r;
    }));
    return;
  }
  // files: served from the cache at once and refreshed in the background
  e.respondWith(caches.open(CACHE).then(async c => {
    const hit = await c.match(req);
    const net = fetch(req).then(r => { if (r.ok && r.status === 200) c.put(req, r.clone()); return r; }).catch(() => hit);
    return hit || net;
  }));
});
