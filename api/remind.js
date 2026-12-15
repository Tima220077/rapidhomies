// Daily reminder (Vercel cron, see vercel.json) and a self-test for a signed-in user.
// Needs two Vercel environment variables: FIREBASE_SERVICE_ACCOUNT (the service-account JSON) and CRON_SECRET.
const { initializeApp, getApps, cert } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');
const { getAuth } = require('firebase-admin/auth');

const SITE = (process.env.SITE_URL || 'https://rapidhomies.vercel.app').replace(/\/$/, '');

function init() {
  if (getApps().length) return;
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT is not set');
  const sa = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
  initializeApp({ credential: cert(sa) });
}

// the user's own calendar day, from the offset (minutes east of UTC) their browser saved
function localDay(tz, now = Date.now()) {
  const d = new Date(now + (Number.isFinite(tz) ? tz : 240) * 60000);
  return d.toISOString().slice(0, 10);
}
const dayDiff = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
const plural = (n, a, b, c) => { const m = n % 10, h = n % 100; return m === 1 && h !== 11 ? a : m >= 2 && m <= 4 && (h < 12 || h > 14) ? b : c; };

function message(u, now) {
  const en = u.lang === 'en';
  const day = localDay(u.tz, now);
  const gap = u.lastDay ? dayDiff(u.lastDay, day) : null;
  const n = gap === 1 ? (u.streak || 0) : 0; // streak still alive until midnight
  if (n > 0) return en
    ? { title: `🔥 Your ${n}-day streak ends at midnight`, body: 'One position from your own games keeps it going.' }
    : { title: `🔥 Серия ${n} ${plural(n, 'день', 'дня', 'дней')} сгорит в полночь`, body: 'Одна позиция из твоих партий, и серия продолжится.' };
  return en
    ? { title: '♟️ 3 minutes of chess?', body: 'Puzzles from your own games are waiting. One position starts a new streak.' }
    : { title: '♟️ 3 минуты на шахматы?', body: 'Задачи из твоих партий ждут. Одна позиция, и новая серия началась.' };
}

// who gets a reminder today: reminders on, not practised today, active in the last 30 days
function due(u, now) {
  if (!u.push || !u.push.on || !Array.isArray(u.push.tokens) || !u.push.tokens.length) return false;
  const day = localDay(u.tz, now);
  if (u.lastDay === day) return false;
  if (u.lastDay && dayDiff(u.lastDay, day) > 30) return false;
  return true;
}

async function send(db, ref, u, msg) {
  const tokens = u.push.tokens.slice(-10);
  const r = await getMessaging().sendEachForMulticast({
    tokens,
    webpush: {
      notification: { title: msg.title, body: msg.body, icon: SITE + '/icons/icon-192.png', badge: SITE + '/icons/badge-96.png', tag: 'rh-reminder', renotify: true },
      fcmOptions: { link: SITE + '/?from=reminder' },
    },
  });
  const dead = [];
  r.responses.forEach((x, i) => {
    const c = x.error && x.error.code;
    if (c === 'messaging/registration-token-not-registered' || c === 'messaging/invalid-registration-token' || c === 'messaging/invalid-argument') dead.push(tokens[i]);
  });
  if (dead.length) await ref.update({ 'push.tokens': FieldValue.arrayRemove(...dead) });
  return { sent: r.successCount, dead: dead.length };
}

module.exports = async (req, res) => {
  try {
    init();
    const db = getFirestore();
    const authz = req.headers.authorization || '';

    // a signed-in user asks for a test reminder to their own devices
    if (req.method === 'POST') {
      const idt = authz.replace(/^Bearer\s+/i, '');
      let uid;
      try { uid = (await getAuth().verifyIdToken(idt)).uid; } catch (e) { return res.status(401).json({ error: 'not signed in' }); }
      const ref = db.collection('users').doc(uid);
      const snap = await ref.get();
      const u = snap.exists ? snap.data() : null;
      if (!u || !u.push || !Array.isArray(u.push.tokens) || !u.push.tokens.length) return res.status(200).json({ sent: 0, reason: 'no devices' });
      const out = await send(db, ref, u, message(u, Date.now()));
      return res.status(200).json(out);
    }

    // the daily run: only Vercel's cron (or someone with the secret)
    if (!process.env.CRON_SECRET || authz !== 'Bearer ' + process.env.CRON_SECRET) return res.status(401).json({ error: 'unauthorized' });
    const now = Date.now();
    const q = await db.collection('users').where('push.on', '==', true).get();
    let checked = 0, sent = 0, removed = 0;
    for (const s of q.docs) {
      checked++;
      const u = s.data();
      if (!due(u, now)) continue;
      try { const r = await send(db, s.ref, u, message(u, now)); sent += r.sent; removed += r.dead; } catch (e) { console.warn('remind', s.id, e.message); }
    }
    return res.status(200).json({ checked, sent, removed });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: e.message });
  }
};
module.exports.localDay = localDay;
module.exports.due = due;
module.exports.message = message;
