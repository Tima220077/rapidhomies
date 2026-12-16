// Daily reminder (Vercel cron, see vercel.json) and a self-test for a signed-in user.
// No secret key: Vercel signs in to Google with its own OIDC token (Workload Identity Federation)
// and acts as the service account below. Nothing here is secret; each value can be overridden by a
// Vercel env var of the same name. Optional: CRON_SECRET, SITE_URL.
const { getVercelOidcToken } = require('@vercel/oidc');
const { ExternalAccountClient } = require('google-auth-library');

const SITE = (process.env.SITE_URL || 'https://rapidhomies.vercel.app').replace(/\/$/, '');
const E = {
  GCP_PROJECT_ID: 'daring-anagram-466015-t4',
  GCP_PROJECT_NUMBER: '291495870890',
  GCP_SERVICE_ACCOUNT_EMAIL: 'rapidhomies-remind@daring-anagram-466015-t4.iam.gserviceaccount.com',
  GCP_WORKLOAD_IDENTITY_POOL_ID: 'vercel',
  GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: 'vercel',
  ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => v)),
};
const PROJECT = E.GCP_PROJECT_ID;
// public web API key (same as in firebase-config.js); used only to check a user's sign-in token
const WEB_API_KEY = E.FIREBASE_WEB_API_KEY || 'AIzaSyDBQLpLyPH4C76P_Ljo3UnU12vERGm7bmE';
const FS = () => `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;

let client;
function auth() {
  if (client) return client;
  client = ExternalAccountClient.fromJSON({
    type: 'external_account',
    audience: `//iam.googleapis.com/projects/${E.GCP_PROJECT_NUMBER}/locations/global/workloadIdentityPools/${E.GCP_WORKLOAD_IDENTITY_POOL_ID}/providers/${E.GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID}`,
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    token_url: 'https://sts.googleapis.com/v1/token',
    service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${E.GCP_SERVICE_ACCOUNT_EMAIL}:generateAccessToken`,
    subject_token_supplier: { getSubjectToken: () => getVercelOidcToken() },
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  });
  return client;
}
async function gfetch(url, body, method) {
  const { token } = await auth().getAccessToken();
  const r = await fetch(url, { method: method || (body ? 'POST' : 'GET'), headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error((j.error && j.error.message) || ('HTTP ' + r.status)); e.status = r.status; e.body = j; throw e; }
  return j;
}

// Firestore REST values -> plain JS
function val(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(val);
  if ('mapValue' in v) return fields(v.mapValue.fields);
  return null;
}
function fields(f) { const o = {}; for (const k in f || {}) o[k] = val(f[k]); return o; }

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

// one Web Push per device. Data-only on purpose: the site's service worker always shows it, also when a tab of
// the site is open (a "notification" message is hidden by Firebase's SDK then). Urgency high wakes Android.
function fcmBody(token, msg) {
  return { message: {
    token,
    data: { title: msg.title, body: msg.body, link: SITE + '/?from=reminder', tag: 'rh-reminder' },
    webpush: { headers: { Urgency: 'high', TTL: String(6 * 3600) } },
  } };
}
const isDead = e => e.status === 404 || /UNREGISTERED|registration-token-not-registered|NOT_FOUND/.test(JSON.stringify(e.body || {}))
  || (e.status === 400 && /INVALID_ARGUMENT/.test(JSON.stringify(e.body || {})) && /token/i.test(e.message || ''));

async function send(uid, u, msg) {
  const tokens = [...new Set(u.push.tokens)].slice(-10);
  let sent = 0; const dead = [], errors = [];
  for (const token of tokens) {
    try { await gfetch(`https://fcm.googleapis.com/v1/projects/${PROJECT}/messages:send`, fcmBody(token, msg)); sent++; }
    catch (e) {
      if (isDead(e)) dead.push(token);
      else { errors.push(String(e.message || e.status).slice(0, 160)); console.warn('fcm', uid, e.status, e.message); }
    }
  }
  if (dead.length) await gfetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents:commit`, { writes: [{
    transform: { document: `projects/${PROJECT}/databases/(default)/documents/users/${uid}`,
      fieldTransforms: [{ fieldPath: 'push.tokens', removeAllFromArray: { values: dead.map(s => ({ stringValue: s })) } }] },
  }] }).catch(e => console.warn('remind: could not drop dead tokens', uid, e.message));
  return { sent, dead: dead.length, devices: tokens.length, errors };
}

// the last daily run, kept next to the day in meta/remind, so it can be checked later in the Firestore console
async function saveRun(r) {
  const n = k => ({ integerValue: String(r[k] || 0) });
  await gfetch(`${FS()}/meta/remind?updateMask.fieldPaths=last`, { fields: { last: { mapValue: { fields: {
    at: { timestampValue: new Date().toISOString() }, checked: n('checked'), due: n('due'), sent: n('sent'), removed: n('removed'), failed: n('failed'),
    errors: { arrayValue: { values: (r.errors || []).slice(0, 5).map(s => ({ stringValue: s })) } },
  } } } } }, 'PATCH').catch(e => console.warn('remind: could not save run', e.message));
}

async function getUser(uid) {
  try { const d = await gfetch(`${FS()}/users/${uid}`); return fields(d.fields); } catch (e) { if (e.status === 404) return null; throw e; }
}

// one daily run per UTC day, kept in meta/remind (clients cannot read or write meta/)
async function claimDay(now) {
  const day = new Date(now).toISOString().slice(0, 10);
  const name = `${FS()}/meta/remind`;
  let prev = null;
  try { prev = fields((await gfetch(name)).fields); } catch (e) { if (e.status !== 404) throw e; }
  if (prev && prev.day === day) return false;
  await gfetch(name + '?updateMask.fieldPaths=day', { fields: { day: { stringValue: day } } }, 'PATCH');
  return true;
}

module.exports = async (req, res) => {
  try {
    const authz = req.headers.authorization || '';

    // a signed-in user asks for a test reminder to their own devices
    if (req.method === 'POST') {
      const idt = authz.replace(/^Bearer\s+/i, '');
      const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + WEB_API_KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken: idt }) });
      const j = await r.json().catch(() => ({}));
      const uid = r.ok && j.users && j.users[0] && j.users[0].localId;
      if (!uid) return res.status(401).json({ error: 'not signed in' });
      const u = await getUser(uid);
      if (!u || !u.push || !Array.isArray(u.push.tokens) || !u.push.tokens.length) return res.status(200).json({ sent: 0, devices: 0, reason: 'no devices' });
      const out = await send(uid, u, message(u, Date.now()));
      console.log('remind test', uid, JSON.stringify(out));
      return res.status(200).json(out);
    }

    // health check: proves Vercel can reach Firestore; shows only a count
    if (req.query && req.query.check) {
      const q = await gfetch(`${FS()}:runAggregationQuery`, { structuredAggregationQuery: { structuredQuery: { from: [{ collectionId: 'users' }] }, aggregations: [{ alias: 'n', count: {} }] } });
      return res.status(200).json({ ok: true, users: Number(q[0] && q[0].result && q[0].result.aggregateFields.n.integerValue || 0) });
    }

    // the daily run: Vercel cron at 15:00 UTC (19:00 Baku). With CRON_SECRET set, only Vercel's cron may call it;
    // without it, a call before 14:00 UTC or a second call the same day does nothing.
    const now = Date.now();
    if (E.CRON_SECRET) { if (authz !== 'Bearer ' + E.CRON_SECRET) return res.status(401).json({ error: 'unauthorized' }); }
    else if (new Date(now).getUTCHours() < 14) return res.status(200).json({ skipped: 'too early' });
    if (!(await claimDay(now))) return res.status(200).json({ skipped: 'already ran today' });

    const q = await gfetch(`${FS()}:runQuery`, { structuredQuery: {
      from: [{ collectionId: 'users' }],
      where: { fieldFilter: { field: { fieldPath: 'push.on' }, op: 'EQUAL', value: { booleanValue: true } } },
    } });
    const run = { checked: 0, due: 0, sent: 0, removed: 0, failed: 0, errors: [] };
    for (const row of q) {
      if (!row.document) continue;
      run.checked++;
      const uid = row.document.name.split('/').pop();
      const u = fields(row.document.fields);
      if (!due(u, now)) continue;
      run.due++;
      try {
        const r = await send(uid, u, message(u, now));
        run.sent += r.sent; run.removed += r.dead;
        if (!r.sent) run.failed++;
        run.errors.push(...r.errors);
      } catch (e) { run.failed++; run.errors.push(String(e.message).slice(0, 160)); console.warn('remind', uid, e.message); }
    }
    console.log('remind run', JSON.stringify(run));
    await saveRun(run);
    return res.status(200).json(run);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: e.message });
  }
};
module.exports.localDay = localDay;
module.exports.due = due;
module.exports.message = message;
module.exports.fields = fields;
module.exports.fcmBody = fcmBody;
module.exports.isDead = isDead;
