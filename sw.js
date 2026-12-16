/* rapidhomies service worker: makes the site installable, opens fast offline-tolerant, shows reminders. */
const CACHE = 'rh-v38.1';
const SHELL = ['/', '/index.html', '/chess.js', '/pieces.css', '/manifest.webmanifest', '/icons/icon-192.png'];

// Firebase Cloud Messaging: only when the site is configured.
try { importScripts('/firebase-config.js'); } catch (e) {}
if (self.RH_FIREBASE && self.RH_FIREBASE.apiKey) {
  try {
    importScripts('/vendor/firebase/firebase-app-compat.js', '/vendor/firebase/firebase-messaging-compat.js');
    firebase.initializeApp(self.RH_FIREBASE);
    const messaging = firebase.messaging();
    // Messages sent with a "notification" part are shown by the SDK itself; data-only ones are shown here.
    messaging.onBackgroundMessage(m => {
      if (m.notification) return;
      const d = m.data || {};
      if (!d.title) return;
      self.registration.showNotification(d.title, { body: d.body || '', icon: '/icons/icon-192.png', badge: '/icons/badge-96.png', tag: 'rh-reminder', data: { link: d.link || '/' } });
    });
  } catch (e) { /* reminders off, the rest still works */ }
}

self.addEventListener('notificationclick', e => {
  const link = (e.notification.data && (e.notification.data.link || (e.notification.data.FCM_MSG && e.notification.data.FCM_MSG.fcmOptions && e.notification.data.FCM_MSG.fcmOptions.link))) || '/';
  e.notification.close();
  e.waitUntil((async () => {
    const all = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) if (new URL(c.url).origin === location.origin) { await c.focus(); return; }
    await clients.openWindow(link);
  })());
});

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE && k.startsWith('rh-')) await caches.delete(k);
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
  // files: served from the cache at once and refreshed in the background
  e.respondWith(caches.open(CACHE).then(async c => {
    const hit = await c.match(req);
    const net = fetch(req).then(r => { if (r.ok && r.status === 200) c.put(req, r.clone()); return r; }).catch(() => hit);
    return hit || net;
  }));
});
