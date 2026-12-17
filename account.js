/* rapidhomies account layer: daily streak, solved counter, sign-in (Google / email), cloud sync (Firestore),
   install as an app (PWA) and daily reminders (Firebase Cloud Messaging).
   Works without Firebase too: then the streak lives on this device and there is no sign-in button. */
(function () {
'use strict';
const CFG = self.RH_FIREBASE, VAPID = self.RH_VAPID;
const ON = !!(CFG && CFG.apiKey);
const EMU = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && /[?&]emu=1/.test(location.search);
const T = (ru, en) => (document.documentElement.lang === 'en' ? en : ru);
const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LSg = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } };
const LSs = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };
const iso = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
const today = () => iso(new Date());
const pDay = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const daysBetween = (a, b) => Math.round((pDay(b) - pDay(a)) / 864e5);
const addDays = (s, n) => { const d = pDay(s); d.setDate(d.getDate() + n); return iso(d); };
const plural = (n, a, b, c) => { const m = n % 10, h = n % 100; return m === 1 && h !== 11 ? a : m >= 2 && m <= 4 && (h < 12 || h > 14) ? b : c; };
const dayWord = n => T(`${n} ${plural(n, 'день', 'дня', 'дней')}`, `${n} ${n === 1 ? 'day' : 'days'}`);

const UA = navigator.userAgent || '';
const IOS = /iPad|iPhone|iPod/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const ANDROID = /Android/i.test(UA);
const INAPP = /FBAN|FBAV|FB_IAB|Instagram|Line\/|Telegram|TikTok|musical_ly|WhatsApp|Snapchat|LinkedInApp|Twitter|GSA\/|; wv\)/i.test(UA);
const MOBILE = IOS || ANDROID || /Mobi/i.test(UA);
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const platform = () => (IOS ? 'ios' : ANDROID ? 'android' : 'desktop');
const pushSupported = () => 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window;

// ---------------- local state (guest progress, and a mirror of the cloud while signed in) ----------------
const blank = () => ({ streak: { n: 0, last: null, best: 0 }, solved: 0, first: 0, sessions: 0, days: {}, chess: null, pend: { solved: 0, first: 0, sessions: 0, days: {} } });
let me = Object.assign(blank(), LSg('rh:me', {}));
const keep = () => LSs('rh:me', me);
let user = null, doc = null, db = null, unsub = null, fb = null, messaging = null;

const streakOf = s => (!s || !s.last ? 0 : daysBetween(s.last, today()) <= 1 ? s.n : 0);
const streakNow = () => streakOf(me.streak);
// walk practice days onto a streak record: the same day changes nothing, the next day adds one, a gap starts over
function walk(s, days) {
  const r = { n: s.n || 0, last: s.last || null, best: s.best || 0 };
  for (const d of days.slice().sort()) {
    if (!r.last) { r.n = 1; r.last = d; }
    else { const g = daysBetween(r.last, d); if (g === 1) { r.n++; r.last = d; } else if (g > 1) { r.n = 1; r.last = d; } }
    r.best = Math.max(r.best, r.n);
  }
  return r;
}
const trimDays = days => { const ks = Object.keys(days).sort(); const old = ks.slice(0, Math.max(0, ks.length - 60)); for (const k of old) delete days[k]; return old; };

// ---------------- Firebase loading ----------------
const loaded = {};
const script = src => loaded[src] || (loaded[src] = new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => { delete loaded[src]; rej(new Error('load ' + src)); }; document.head.appendChild(s); }));
const V = '/vendor/firebase/firebase-';
async function loadCore() {
  await script(V + 'app-compat.js');
  await Promise.all([script(V + 'auth-compat.js'), script(V + 'firestore-compat.js')]);
  if (!fb) {
    fb = window.firebase;
    if (!fb.apps.length) fb.initializeApp(CFG);
    if (EMU) { fb.auth().useEmulator('http://localhost:9099', { disableWarnings: true }); fb.firestore().useEmulator('localhost', 8080); }
    db = fb.firestore();
  }
  return fb;
}
async function loadMessaging() {
  await loadCore();
  await script(V + 'messaging-compat.js');
  if (!messaging) messaging = fb.messaging();
  return messaging;
}

// ---------------- tracking (called by the app) ----------------
const MILE = { 3: ['3 дня подряд!', '3 days in a row!'], 7: ['Неделя подряд! 🎉', 'A whole week! 🎉'], 14: ['Две недели подряд!', 'Two weeks in a row!'], 30: ['Месяц подряд! 🏆', 'A month in a row! 🏆'], 50: ['50 дней подряд!', '50 days in a row!'], 100: ['100 дней подряд! 👑', '100 days in a row! 👑'], 365: ['Год подряд! 👑', 'A whole year! 👑'] };
function track(ev) {
  ev = ev || {};
  const t = today(), before = streakNow();
  if (ev.finished) {
    me.sessions++; if (!user) me.pend.sessions++;
    keep();
    if (user) write({ sessions: fb.firestore.FieldValue.increment(1) });
    return;
  }
  const s = walk(me.streak, [t]);
  me.streak = s; me.solved++; if (ev.first) me.first++;
  me.days[t] = (me.days[t] || 0) + 1;
  const old = trimDays(me.days);
  if (!user) { me.pend.solved++; if (ev.first) me.pend.first++; me.pend.days[t] = (me.pend.days[t] || 0) + 1; }
  keep();
  if (user) {
    const F = fb.firestore.FieldValue;
    const days = { [t]: F.increment(1) }; for (const k of old) days[k] = F.delete();
    write({ streak: s.n, best: s.best, lastDay: s.last, solved: F.increment(1), firstTry: F.increment(ev.first ? 1 : 0), days, tz: (-new Date().getTimezoneOffset() || 0) });
  }
  const after = streakNow();
  if (after > before) toast(MILE[after] ? `🔥 ${T(MILE[after][0], MILE[after][1])}` : `🔥 ${T(`${dayWord(after)} подряд`, `${after}-day streak`)}`, !!MILE[after]);
  pill();
}
function write(data) {
  if (!user || !db) return;
  data.lastSeen = fb.firestore.FieldValue.serverTimestamp();
  db.collection('users').doc(user.uid).set(data, { merge: true }).catch(e => console.warn('rh: save failed', e && e.code));
}
// the app's own streak from before accounts existed, read once
function seed(s, solved) {
  if (LSg('rh:seeded', false)) return;
  LSs('rh:seeded', true);
  if (s && s.last && (!me.streak.last || s.last > me.streak.last)) { me.streak = { n: s.n || 1, last: s.last, best: Math.max(s.best || 0, me.streak.best || 0) }; me.pend.days[s.last] = me.pend.days[s.last] || 1; }
  if (solved > me.solved) { me.pend.solved += solved - me.solved; me.solved = solved; }
  keep(); pill();
}
function setChess(name) {
  if (!name || me.chess === name) return;
  me.chess = name; keep();
  if (user) write({ chess: String(name).slice(0, 60) });
}

// ---------------- positions done (a lesson never repeats them, also on another device) ----------------
const POSMAX = 4000;
function posKey(id) { let x = 2166136261; id = String(id); for (let i = 0; i < id.length; i++) { x ^= id.charCodeAt(i); x = Math.imul(x, 16777619); } return (x >>> 0).toString(36); }
let posQ = LSg('rh:posq', {}) || {}, posT = null;
// value: date first shown | state (s shown, w to review, k solved) | box | due | last answer | shard | lichess id
function markPos(id, date, st, extra) {
  const k = posKey(id), v = [String(date), st].concat(extra || []).join('|').replace(/\|+$/, '');
  if ((doc && doc.pos && doc.pos[k] === v) || posQ[k] === v) return;
  posQ[k] = v; LSs('rh:posq', posQ);
  clearTimeout(posT); posT = setTimeout(flushPos, 1200);
}
function flushPos() {
  if (!user || !db) return;
  const keys = Object.keys(posQ); if (!keys.length) return;
  const have = (doc && doc.pos) || {}; // an update of a key already there does not grow the map
  if (Object.keys(have).length + keys.filter(k => !(k in have)).length > POSMAX) return;
  const q = posQ; posQ = {}; LSs('rh:posq', posQ);
  db.collection('users').doc(user.uid).set({ pos: q }, { merge: true })
    .catch(e => { posQ = Object.assign(q, posQ); LSs('rh:posq', posQ); console.warn('rh: pos save failed', e && e.code); });
}

// ---------------- opening courses (per-move repetition), synced like positions ----------------
const OPMAX = { op: 3000, opc: 100 };
let opQ = LSg('rh:opq', null) || { op: {}, opc: {} }, opT = null;
function markOp(f, k, v) {
  if (!OPMAX[f]) return;
  if ((doc && doc[f] && doc[f][k] === v) || opQ[f][k] === v) return;
  opQ[f][k] = String(v).slice(0, 400); LSs('rh:opq', opQ);
  clearTimeout(opT); opT = setTimeout(flushOp, 1500);
}
function flushOp() {
  if (!user || !db) return;
  const out = {};
  for (const f of ['op', 'opc']) { const n = Object.keys(opQ[f]).length; if (n && Object.keys((doc && doc[f]) || {}).length + n <= OPMAX[f]) out[f] = opQ[f]; }
  if (!Object.keys(out).length) return;
  const q = opQ; opQ = { op: out.op ? {} : q.op, opc: out.opc ? {} : q.opc }; LSs('rh:opq', opQ);
  db.collection('users').doc(user.uid).set(out, { merge: true })
    .catch(e => { for (const f in out) opQ[f] = Object.assign(out[f], opQ[f]); LSs('rh:opq', opQ); console.warn('rh: op save failed', e && e.code); });
}

// ---------------- sign-in ----------------
async function onUser(u) {
  if (unsub) { unsub(); unsub = null; }
  user = u; doc = null;
  if (!u) {
    // signed out: this device goes back to an empty guest record, so the next account does not inherit it
    if (LSg('rh:acct', null)) { me = blank(); keep(); LSs('rh:acct', null); posQ = {}; LSs('rh:posq', posQ); opQ = { op: {}, opc: {} }; LSs('rh:opq', opQ); }
    pill(); return;
  }
  if (LSg('rh:acct', null) && LSg('rh:acct', null) !== u.uid) { const p = me.pend; me = blank(); me.pend = p; }
  LSs('rh:acct', u.uid);
  const ref = db.collection('users').doc(u.uid);
  const F = fb.firestore.FieldValue;
  const prov = (u.providerData[0] && u.providerData[0].providerId) || 'password';
  const base = { name: (u.displayName || (u.email || '').split('@')[0] || '').slice(0, 80), photo: (u.photoURL || '').slice(0, 500) || null, provider: prov, lang: document.documentElement.lang === 'en' ? 'en' : 'ru', platform: platform(), installed: standalone(), tz: (-new Date().getTimezoneOffset() || 0), lastSeen: F.serverTimestamp() };
  try {
    const snap = await ref.get();
    if (!snap.exists) {
      const days = Object.assign({}, me.days); trimDays(days);
      await ref.set(Object.assign(base, { createdAt: F.serverTimestamp(), streak: me.streak.n || 0, best: me.streak.best || 0, lastDay: me.streak.last || null, solved: me.solved, firstTry: me.first, sessions: me.sessions, days, chess: me.chess || null }));
    } else {
      const c = snap.data(), p = me.pend;
      const s = walk({ n: c.streak || 0, last: c.lastDay || null, best: c.best || 0 }, Object.keys(p.days));
      const days = {}; for (const [k, v] of Object.entries(p.days)) days[k] = F.increment(v);
      const all = Object.assign({}, c.days || {}); for (const k of Object.keys(p.days)) all[k] = 1;
      for (const k of trimDays(all)) days[k] = F.delete();
      const upd = Object.assign(base, { streak: s.n, best: s.best, lastDay: s.last, solved: F.increment(p.solved), firstTry: F.increment(p.first), sessions: F.increment(p.sessions), days });
      if (!c.chess && me.chess) upd.chess = me.chess;
      await ref.set(upd, { merge: true });
    }
    me.pend = blank().pend; keep();
  } catch (e) { console.warn('rh: sign-in sync failed', e && e.code); toast(T('Не получилось сохранить прогресс. Проверь интернет.', 'Could not save progress. Check your connection.')); }
  if (user !== u) return;
  unsub = ref.onSnapshot(sn => {
    if (!sn.exists) return;
    doc = sn.data();
    me.streak = { n: doc.streak || 0, last: doc.lastDay || null, best: doc.best || 0 };
    me.solved = doc.solved || 0; me.first = doc.firstTry || 0; me.sessions = doc.sessions || 0; me.days = doc.days || {};
    if (doc.chess && !me.chess) me.chess = doc.chess;
    keep(); pill(); fillChess();
    if (doc.pos) window.dispatchEvent(new CustomEvent('rh:pos', { detail: doc.pos }));
    if (doc.op || doc.opc) window.dispatchEvent(new CustomEvent('rh:op', { detail: { op: doc.op || {}, opc: doc.opc || {} } }));
    if (!refreshed) refreshPushToken();
    if (sheetOpen()) sheet();
  }, e => console.warn('rh: listen failed', e && e.code));
  window.dispatchEvent(new Event('rh:user'));
  flushPos(); flushOp();
}
// a new device: put the saved Chess.com name into the start screen
function fillChess() { const i = document.querySelector('#u'); if (i && !i.value && me.chess) i.value = me.chess; }

const ERR = {
  'auth/invalid-email': ['Проверь адрес почты.', 'Check the email address.'],
  'auth/missing-password': ['Введи пароль.', 'Enter a password.'],
  'auth/user-not-found': ['Такой почты нет. Нажми «Создать» или войди через Google.', 'No account with this email. Press "Create one" or use Google.'],
  'auth/wrong-password': ['Неверная почта или пароль.', 'Wrong email or password.'],
  'auth/invalid-credential': ['Неверная почта или пароль. Нет аккаунта? Нажми «Создать».', 'Wrong email or password. No account? Press "Create one".'],
  'auth/invalid-login-credentials': ['Неверная почта или пароль. Нет аккаунта? Нажми «Создать».', 'Wrong email or password. No account? Press "Create one".'],
  'auth/email-already-in-use': ['Эта почта уже зарегистрирована. Нажми «Войти».', 'This email is already registered. Press "Sign in".'],
  'auth/weak-password': ['Пароль: минимум 6 символов.', 'Password: at least 6 characters.'],
  'auth/too-many-requests': ['Слишком много попыток. Подожди пару минут.', 'Too many tries. Wait a couple of minutes.'],
  'auth/network-request-failed': ['Нет интернета. Попробуй ещё раз.', 'No connection. Try again.'],
  'auth/unauthorized-domain': ['Этот адрес сайта не добавлен в Firebase (Authorized domains).', 'This site address is not added in Firebase (Authorized domains).'],
  'auth/operation-not-allowed': ['Этот способ входа ещё не включён в Firebase.', 'This sign-in method is not enabled in Firebase yet.'],
  'rh/wrong-password': ['Неверный пароль. Если входил через Google, нажми Google. Или «Забыл пароль».', 'Wrong password. If you used Google, press Google. Or "Forgot password".'],
  'auth/popup-closed-by-user': ['Окно Google закрылось. Попробуй ещё раз.', 'The Google window closed. Try again.'],
  'auth/web-storage-unsupported': ['Браузер блокирует вход. Открой сайт в Safari или Chrome.', 'This browser blocks sign-in. Open the site in Safari or Chrome.'],
  'auth/internal-error': ['Google не ответил. Попробуй ещё раз или войди по почте.', 'Google did not answer. Try again or use email.'],
  'auth/account-exists-with-different-credential': ['Эта почта уже вошла другим способом. Попробуй Google или пароль.', 'This email used another sign-in method. Try Google or the password.'],
};
const errText = e => { const m = ERR[e && e.code]; return m ? T(m[0], m[1]) : T('Не получилось. Попробуй ещё раз.', 'Something went wrong. Try again.') + (e && e.code ? ` (${String(e.code).replace('auth/', '')})` : ''); };

async function google() {
  await loadCore();
  const p = new fb.auth.GoogleAuthProvider(); p.setCustomParameters({ prompt: 'select_account' });
  // On phones a popup opens a second tab (on iPhone it can even hand off to a Google app), so the
  // whole sign-in happens in this tab instead and comes back here. Same-origin authDomain makes it work in Safari.
  if (MOBILE || /[?&]redir=1/.test(location.search)) { LSs('rh:redir', Date.now()); return fb.auth().signInWithRedirect(p); }
  try { await fb.auth().signInWithPopup(p); }
  catch (e) {
    if (e && /popup-blocked|operation-not-supported|web-storage-unsupported/.test(e.code || '')) return fb.auth().signInWithRedirect(p);
    if (e && /popup-closed|cancelled-popup/.test(e.code || '')) return;
    throw e;
  }
}
// One Tap: Google shows its own small card "Continue as Tima" over the page. One tap signs in,
// without a popup, a new tab or leaving the page, so it works the same on phones and computers.
const GCLIENT = '291495870890-cb5invkim6kvu86a9kieck1020qgcjdc.apps.googleusercontent.com';
let gsiReady = null;
function oneTap() {
  if (!ON || INAPP || user || EMU || !/^https:$/.test(location.protocol)) return;
  gsiReady = gsiReady || script('https://accounts.google.com/gsi/client').then(() => {
    google.accounts.id.initialize({
      client_id: GCLIENT, itp_support: true, use_fedcm_for_prompt: true, cancel_on_tap_outside: false, context: 'signin',
      callback: async r => {
        try { await loadCore(); await fb.auth().signInWithCredential(fb.auth.GoogleAuthProvider.credential(r.credential)); }
        catch (e) { toast(errText(e)); }
      },
    });
  }).catch(() => { gsiReady = null; });
  gsiReady.then(() => { try { if (!user) google.accounts.id.prompt(); } catch (e) {} });
}
// Email: one button. An existing account signs in; a new email gets an account at once.
async function emailAuth(email, pass) {
  await loadCore();
  const a = fb.auth();
  try { await a.signInWithEmailAndPassword(email, pass); return 'in'; }
  catch (e) {
    if (!/invalid-credential|invalid-login-credentials|user-not-found|wrong-password/.test(e.code || '')) throw e;
    try { await a.createUserWithEmailAndPassword(email, pass); return 'up'; }
    catch (e2) { if (/email-already-in-use/.test(e2.code || '')) throw { code: 'rh/wrong-password' }; throw e2; }
  }
}

// ---------------- leave an in-app browser (Instagram, Telegram, Facebook...) for the real one ----------------
// Google does not allow sign-in inside those browsers. Android opens the link in the phone's browser through
// an intent link; iPhone (iOS 17+) opens Safari through x-safari-https. The Chess.com name goes along.
function realBrowserURL() {
  const q = new URLSearchParams(); const n = me.chess || (document.querySelector('#u') || {}).value; if (n) q.set('u', n); q.set('in', '1');
  return location.origin + '/?' + q.toString();
}
function openReal() {
  const url = realBrowserURL();
  if (ANDROID) location.href = 'intent://' + url.replace(/^https:\/\//, '') + '#Intent;scheme=https;S.browser_fallback_url=' + encodeURIComponent(url) + ';end';
  else if (IOS) location.href = 'x-safari-' + url;
  setTimeout(() => {
    if (document.hidden) return;
    const menu = () => toast(T('Нажми ⋯ вверху → «Открыть в браузере».', 'Tap ⋯ at the top → Open in browser.'));
    try { navigator.clipboard.writeText(url).then(() => toast(T('Ссылка скопирована. Открой Safari или Chrome и вставь её.', 'Link copied. Open Safari or Chrome and paste it.')), menu); } catch (e) { menu(); }
  }, 1500);
}

// ---------------- install as an app ----------------
let deferred = null;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferred = e; pill(); });
addEventListener('appinstalled', () => { deferred = null; LSs('rh:installed', true); if (user) write({ installed: true }); pill(); toast(T('Готово: приложение на главном экране 📲', 'Done: the app is on your home screen 📲')); });
const canInstall = () => !standalone() && (!!deferred || IOS);
async function install() {
  if (deferred) { const d = deferred; deferred = null; d.prompt(); try { await d.userChoice; } catch (e) {} pill(); if (sheetOpen()) sheet(); return; }
  sheet('ios');
}

// ---------------- reminders ----------------
const pushOn = () => !!(doc && doc.push && doc.push.on) && pushSupported() && Notification.permission === 'granted';
async function getToken() {
  const m = await loadMessaging();
  const reg = await navigator.serviceWorker.ready;
  return m.getToken({ vapidKey: VAPID, serviceWorkerRegistration: reg });
}
// Save this device's push token on the user's doc, newest last, at most 8 devices (oldest dropped).
async function saveToken(token, extra) {
  const have = (doc && doc.push && Array.isArray(doc.push.tokens)) ? doc.push.tokens : [];
  const tokens = have.filter(t => t !== token).concat(token).slice(-8);
  await db.collection('users').doc(user.uid).set(Object.assign({ push: Object.assign({ tokens }, extra || {}) }, extra && extra.on ? { tz: (-new Date().getTimezoneOffset() || 0), lang: document.documentElement.lang === 'en' ? 'en' : 'ru' } : {}), { merge: true });
  if (doc) doc.push = Object.assign({}, doc.push, { tokens }, extra || {});
  LSs('rh:pushtok', token);
}
async function enablePush() {
  if (!user) return sheet();
  if (IOS && !standalone()) return sheet('ios', true);
  if (!pushSupported()) { toast(T('Этот браузер не умеет присылать напоминания.', 'This browser cannot show reminders.')); return; }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') { toast(T('Уведомления запрещены. Разреши их для сайта в настройках браузера.', 'Notifications are blocked. Allow them for this site in the browser settings.')); return; }
  try {
    const token = await getToken();
    if (!token) throw new Error('no token');
    await saveToken(token, { on: true, hour: 19 });
    if (sheetOpen()) sheet();
    toast(T('🔔 Включено. Сейчас придёт проверочное уведомление.', '🔔 On. A test notification is on its way.'));
    setTimeout(() => testPush(true), 1200);
  } catch (e) { console.warn('rh: push', e); toast(T('Не получилось включить напоминания', 'Could not turn reminders on') + (e && e.code ? ` (${String(e.code).replace('messaging/', '')})` : '') + '.'); }
}
async function disablePush() {
  if (!user) return;
  const tok = LSg('rh:pushtok', null);
  const F = fb.firestore.FieldValue;
  await db.collection('users').doc(user.uid).set({ push: Object.assign({ on: false }, tok ? { tokens: F.arrayRemove(tok) } : {}) }, { merge: true }).catch(() => {});
  try { if (messaging) await messaging.deleteToken(); } catch (e) {}
  LSs('rh:pushtok', null);
}
// On every visit: if reminders are on and this browser allows them, make sure its current token is on the doc.
// Tokens change (browser updates, cleared data, the server dropping a dead one), and a missing token = no reminder.
let refreshed = false;
async function refreshPushToken(force) {
  if (!user || !doc || !VAPID || !pushSupported() || Notification.permission !== 'granted') return false;
  if (!(doc.push && doc.push.on)) return false;
  if (refreshed && !force) return true;
  refreshed = true;
  try {
    const tok = await getToken();
    if (!tok) return false;
    const have = Array.isArray(doc.push.tokens) ? doc.push.tokens : [];
    if (!have.includes(tok)) await saveToken(tok);
    else LSs('rh:pushtok', tok);
    return true;
  } catch (e) { console.warn('rh: push token', e && (e.code || e.message)); refreshed = false; return false; }
}
async function testPush(quiet, again) {
  try {
    if (Notification.permission !== 'granted') { toast(T('Уведомления запрещены в браузере. Разреши их для сайта в настройках.', 'Notifications are blocked in this browser. Allow them for this site in the settings.')); return; }
    await refreshPushToken(true);
    const idt = await user.getIdToken();
    const r = await fetch('/api/remind', { method: 'POST', headers: { Authorization: 'Bearer ' + idt } });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.sent) { if (!quiet) toast(T(`Отправил на ${j.sent} ${j.sent === 1 ? 'устройство' : j.sent < 5 ? 'устройства' : 'устройств'}. Уведомление придёт через пару секунд 🔔`, `Sent to ${j.sent} device${j.sent === 1 ? '' : 's'}. It arrives in a few seconds 🔔`)); return; }
    if (r.ok && j.dead && !j.sent) {
      // the browser's subscription expired: get a fresh one and try once more
      refreshed = false; try { if (messaging) await messaging.deleteToken(); } catch (e) {}
      if (!again) return testPush(quiet, true);
      toast(T('Подписка устройства слетела. Нажми «Выключить», потом включи напоминания снова.', 'This device lost its subscription. Turn reminders off and on again.')); return;
    }
    if (r.ok && !j.devices) { toast(T('Нет подписанных устройств. Включи напоминания заново.', 'No devices subscribed. Turn reminders on again.')); return; }
    toast(T('Не дошло', 'Not delivered') + (j.errors && j.errors[0] ? ': ' + j.errors[0] : j.error ? ': ' + j.error : '.'));
  } catch (e) { toast(T('Не дошло. Проверь интернет.', 'Not delivered. Check your connection.')); }
}

// ---------------- UI: the pill in the top bar ----------------
function pill() {
  const bar = document.querySelector('.langbar'); if (!bar) return;
  let b = bar.querySelector('.rh-pill');
  const n = streakNow();
  if (!ON && !n && !canInstall()) { if (b) b.remove(); return; }
  if (!b) { b = document.createElement('button'); b.className = 'rh-pill'; b.onclick = () => sheet(); bar.prepend(b); }
  const face = user ? (user.photoURL ? `<img src="${esc(user.photoURL)}" alt="" referrerpolicy="no-referrer">` : `<span class="rh-av">${esc(((user.displayName || user.email || '?')[0] || '?').toUpperCase())}</span>`) : '';
  const fire = `<span class="rh-fire${n ? '' : ' off'}">🔥${n}</span>`;
  const who = user ? `<span class="rh-name">${esc(String(user.displayName || (user.email || '').split('@')[0] || '').split(' ')[0].slice(0, 14))}</span>` : '';
  b.innerHTML = user ? fire + face + who : ON ? (n ? fire : '') + `<span class="rh-in">${T('Войти', 'Sign in')}</span>` : fire;
  b.setAttribute('aria-label', user ? T(`Профиль, серия ${n}`, `Profile, streak ${n}`) : ON ? T('Войти', 'Sign in') : T(`Серия ${n}`, `Streak ${n}`));
}

// ---------------- UI: toast ----------------
let toastT = null;
function toast(msg, big) {
  let el = document.querySelector('.rh-toast');
  if (!el) { el = document.createElement('div'); el.className = 'rh-toast'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
  el.textContent = msg; el.classList.toggle('big', !!big);
  el.classList.remove('show'); void el.offsetWidth; el.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('show'), big ? 3200 : 2400);
}

// ---------------- UI: the sheet (sign-in / profile / install help) ----------------
const sheetOpen = () => !!document.querySelector('.rh-sheet');
function close() { const s = document.querySelector('.rh-wrap'); if (s) s.remove(); document.removeEventListener('keydown', esc_); }
function esc_(e) { if (e.key === 'Escape') close(); }
function week() {
  const t = today(); let out = '';
  for (let i = 6; i >= 0; i--) {
    const d = addDays(t, -i), on = !!me.days[d];
    const wd = pDay(d).toLocaleDateString(document.documentElement.lang === 'en' ? 'en-GB' : 'ru-RU', { weekday: 'short' }).replace('.', '');
    out += `<span class="rh-d${on ? ' on' : ''}${i === 0 ? ' now' : ''}"><i>${on ? '🔥' : ''}</i><small>${esc(wd)}</small></span>`;
  }
  return `<div class="rh-week">${out}</div>`;
}
function statsHTML() {
  const n = streakNow(), pct = me.solved ? Math.round(me.first / me.solved * 100) : 0;
  return `<div class="rh-big"><span class="rh-flame${n ? '' : ' off'}">🔥</span><b>${n}</b><span>${T(`${plural(n, 'день', 'дня', 'дней')} подряд`, n === 1 ? 'day in a row' : 'days in a row')}</span></div>
    ${week()}
    <div class="rh-facts"><div><b>${me.solved}</b><span>${T('позиций решено', 'positions solved')}</span></div><div><b>${me.solved ? pct + '%' : '—'}</b><span>${T('с первой попытки', 'on the first try')}</span></div><div><b>${me.streak.best || n}</b><span>${T('лучшая серия', 'best streak')}</span></div></div>`;
}
function iosHelp(forPush) {
  return `<h2>${T('Установить на iPhone', 'Install on iPhone')}</h2>
    ${forPush ? `<p class="rh-mute">${T('На iPhone напоминания приходят только из приложения на главном экране.', 'On iPhone, reminders only work from the app on the home screen.')}</p>` : ''}
    <ol class="rh-steps"><li>${T('Открой сайт в <b>Safari</b>', 'Open the site in <b>Safari</b>')}</li>
    <li>${T('Нажми <b>Поделиться</b>', 'Tap <b>Share</b>')} <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M12 3v12M7 8l5-5 5 5M5 12v8h14v-8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></li>
    <li>${T('Выбери <b>На экран «Домой»</b>', 'Choose <b>Add to Home Screen</b>')}</li>
    <li>${T('Открой <b>Rapidhomies</b> с главного экрана', 'Open <b>Rapidhomies</b> from the home screen')}</li></ol>
    <button class="btn big ghost" data-a="back">${T('Понятно', 'Got it')}</button>`;
}
function sheet(view, flag) {
  close();
  const w = document.createElement('div'); w.className = 'rh-wrap';
  let body = '';
  if (view === 'ios') body = iosHelp(flag);
  else if (user) {
    const canPush = !!VAPID && (pushSupported() || IOS);
    body = `<div class="rh-who">${user.photoURL ? `<img src="${esc(user.photoURL)}" alt="" referrerpolicy="no-referrer">` : `<span class="rh-av big">${esc(((user.displayName || user.email || '?')[0]).toUpperCase())}</span>`}<div><b>${esc(user.displayName || (user.email || '').split('@')[0])}</b><small>${esc(user.email || '')}</small></div></div>
      ${statsHTML()}
      ${canPush ? (pushOn()
        ? `<div class="rh-row"><span>🔔 ${T('Напоминания включены: вечером, если не занимался', 'Reminders on: in the evening if you have not practised')}</span></div><div class="rh-row"><button class="btn" data-a="pushtest">${T('Тест', 'Test')}</button><button class="rh-link" data-a="pushoff">${T('Выключить', 'Turn off')}</button></div>`
        : pushSupported() && Notification.permission === 'denied'
        ? `<p class="rh-mute">🔕 ${T('Уведомления для сайта запрещены в браузере. Разреши их в настройках сайта (значок слева от адреса) и обнови страницу.', 'Notifications are blocked for this site. Allow them in the site settings (icon left of the address) and reload.')}</p>`
        : `<button class="btn big" data-a="push">🔔 ${T('Напоминать, чтобы не терять серию', 'Remind me so I keep my streak')}</button>`) : ''}
      ${canInstall() ? `<button class="btn big ghost" data-a="install">📲 ${T('Установить приложение', 'Install the app')}</button>` : ''}
      <button class="rh-link rh-out" data-a="out">${T('Выйти', 'Sign out')}</button>`;
  } else if (!ON) {
    body = `${statsHTML()}<p class="rh-mute">${T('Прогресс хранится на этом устройстве.', 'Progress is kept on this device.')}</p>
      ${canInstall() ? `<button class="btn big" data-a="install">📲 ${T('Установить приложение', 'Install the app')}</button>` : ''}`;
  } else {
    const n = streakNow();
    body = `<h2>${n ? T(`Сохрани серию: ${dayWord(n)}`, `Save your ${n}-day streak`) : T('Вход', 'Sign in')}</h2>
      <p class="rh-mute">${T('Серия и прогресс сохранятся и будут на телефоне и компьютере.', 'Your streak and progress are saved and follow you to any device.')}</p>
      ${INAPP ? `<button class="btn big" data-a="real">${IOS ? T('Открыть в Safari', 'Open in Safari') : T('Открыть в браузере', 'Open in the browser')}</button>
      <p class="rh-hint">${T('Здесь Google-вход не работает. В браузере — в одно касание.', 'Google sign-in does not work here. In the browser it takes one tap.')}</p>` : `<button class="rh-g" data-a="google"><svg viewBox="0 0 48 48" width="22" height="22" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.2-.1-2.3-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.2-.1-2.3-.4-3.5z"/></svg>${T('Продолжить с Google', 'Continue with Google')}</button>
      <p class="rh-hint">${T('Нет аккаунта? Google создаст его сам.', 'No account? Google creates one for you.')}</p>`}
      <div class="rh-or"><span>${T('или почта', 'or email')}</span></div>
      <form class="rh-form" novalidate>
        <input type="email" name="email" autocomplete="email" placeholder="${T('Почта', 'Email')}" required>
        <input type="password" name="pass" autocomplete="current-password" placeholder="${T('Пароль (от 6 символов)', 'Password (6+ characters)')}" required minlength="6">
        <button class="btn big${INAPP ? ' ghost' : ''}" type="submit">${T('Продолжить', 'Continue')}</button>
      </form>
      <p class="rh-err" role="alert" hidden></p>
      <p class="rh-alt">${T('Новая почта — аккаунт создастся сам.', 'New email? The account is made for you.')} <button class="rh-link" data-a="reset">${T('Забыл пароль', 'Forgot password')}</button></p>
      ${canInstall() ? `<button class="rh-link" data-a="install">📲 ${T('Установить приложение', 'Install the app')}</button>` : ''}`;
  }
  w.innerHTML = `<div class="rh-back" data-a="x"></div><div class="rh-sheet" role="dialog" aria-modal="true"><button class="rh-x" data-a="x" aria-label="${T('Закрыть', 'Close')}">✕</button>${body}</div>`;
  document.body.appendChild(w);
  document.addEventListener('keydown', esc_);
  if (ON && !user && view !== 'ios') oneTap();
  const err = m => { const e = w.querySelector('.rh-err'); if (e) { e.textContent = m; e.hidden = !m; } };
  const busy = (el, on) => { if (el) { el.disabled = on; el.classList.toggle('rh-busy', on); } };
  w.onclick = async ev => {
    const a = ev.target.closest('[data-a]'); if (!a) return;
    const act = a.dataset.a;
    if (act === 'x') return close();
    if (act === 'back') return user || !ON ? sheet() : close();
    if (act === 'real') return openReal();
    if (act === 'install') return install();
    if (act === 'push') { busy(a, true); await enablePush(); return sheetOpen() && view !== 'ios' ? sheet() : null; }
    if (act === 'pushoff') { await disablePush(); toast(T('Напоминания выключены', 'Reminders off')); return; }
    if (act === 'pushtest') return testPush();
    if (act === 'out') { await disablePush().catch(() => {}); refreshed = false; try { window.google && google.accounts && google.accounts.id.disableAutoSelect(); } catch (e) {} await fb.auth().signOut(); close(); toast(T('Ты вышел', 'Signed out')); return; }
    if (act === 'google') { err(''); busy(a, true); try { await google(); } catch (e) { err(errText(e)); } busy(a, false); return; }
    if (act === 'reset') {
      const em = w.querySelector('input[name=email]').value.trim();
      if (!em) { err(T('Впиши почту, и я пришлю ссылку для нового пароля.', 'Type your email and I will send a reset link.')); return; }
      try { await loadCore(); await fb.auth().sendPasswordResetEmail(em); err(''); toast(T('Ссылка отправлена на почту', 'Reset link sent')); } catch (e) { err(errText(e)); }
    }
  };
  const f = w.querySelector('.rh-form');
  if (f) f.onsubmit = async ev => {
    ev.preventDefault(); err('');
    const em = f.email.value.trim(), pw = f.pass.value;
    if (!/^\S+@\S+\.\S+$/.test(em)) return err(errText({ code: 'auth/invalid-email' }));
    if (pw.length < 6) return err(errText({ code: pw ? 'auth/weak-password' : 'auth/missing-password' }));
    const btn = f.querySelector('button'); busy(btn, true);
    try { const how = await emailAuth(em, pw); if (how === 'up') toast(T('Аккаунт создан ✓', 'Account created ✓')); } catch (e) { err(errText(e)); busy(btn, false); }
  };
  const first = w.querySelector('.rh-g, .btn, .rh-x'); if (first && matchMedia('(hover:hover)').matches) first.focus({ preventScroll: true });
}

// ---------------- nudges after a finished lesson (one at a time) ----------------
const later = (k, days) => { const v = LSg('rh:later:' + k, null); return v && daysBetween(v, today()) < days; };
function nudge(host) {
  if (!host) return;
  const n = streakNow();
  let html = '', k = '';
  if (ON && !user && !later('in', 1)) { k = 'in'; html = `<p><b>${n ? T(`🔥 ${dayWord(n)} подряд.`, `🔥 ${n}-day streak.`) : ''} ${T('Войди, чтобы не потерять серию.', 'Sign in so you never lose it.')}</b></p><div class="rh-nb"><button class="btn" data-n="in">${T('Войти', 'Sign in')}</button>`; }
  else if (user && VAPID && (pushSupported() || IOS) && !pushOn() && !later('push', 3)) { k = 'push'; html = `<p><b>🔔 ${T('Напомнить вечером, если забудешь? Так серия не прервётся.', 'Remind you in the evening if you forget? That keeps the streak alive.')}</b></p><div class="rh-nb"><button class="btn" data-n="push">${T('Напоминать', 'Remind me')}</button>`; }
  else if (canInstall() && !later('app', 3)) { k = 'app'; html = `<p><b>📲 ${T('Поставь Rapidhomies на главный экран: открывается в одно касание.', 'Put Rapidhomies on your home screen: one tap to open.')}</b></p><div class="rh-nb"><button class="btn" data-n="app">${T('Установить', 'Install')}</button>`; }
  if (!k) return;
  const el = document.createElement('div'); el.className = 'rh-nudge';
  el.innerHTML = html + `<button class="btn ghost" data-n="no">${T('Не сейчас', 'Not now')}</button></div>`;
  const at = host.querySelector('#more, .btn.big');
  if (at) host.insertBefore(el, at); else host.appendChild(el);
  el.onclick = ev => {
    const b = ev.target.closest('[data-n]'); if (!b) return;
    if (b.dataset.n === 'no') { LSs('rh:later:' + k, today()); el.remove(); return; }
    el.remove();
    if (b.dataset.n === 'in') sheet(); else if (b.dataset.n === 'push') enablePush(); else install();
  };
}

// ---------------- boot ----------------
// ?u=<chess name>&in=1 comes from the "Open in Safari / browser" button
const QS = new URLSearchParams(location.search), ARRIVED = QS.get('in') === '1';
if (QS.has('in') || QS.has('u')) {
  const n = (QS.get('u') || '').slice(0, 60);
  if (n) { const put = () => { const i = document.querySelector('#u'); if (i && !i.value) i.value = n; }; put(); document.addEventListener('DOMContentLoaded', put); setTimeout(put, 500); }
  QS.delete('in'); QS.delete('u');
  try { history.replaceState(null, '', location.pathname + (QS.toString() ? '?' + QS : '') + location.hash); } catch (e) {}
}
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}
if (standalone() && !LSg('rh:installed', false)) LSs('rh:installed', true);
if (ON) {
  const start = () => loadCore().then(f => {
    const back = Date.now() - (+LSg('rh:redir', 0) || 0) < 10 * 60e3; LSs('rh:redir', 0);
    if (back) toast(T('Входим…', 'Signing in…'));
    f.auth().getRedirectResult().then(r => { if (r && r.user) toast(T('Готово, ты вошёл ✓', 'Signed in ✓')); else if (back && !f.auth().currentUser) toast(T('Вход не завершён. Попробуй ещё раз или войди по почте.', 'Sign-in did not finish. Try again or use email.')); }).catch(e => { toast(errText(e)); });
    let first = true;
    f.auth().onAuthStateChanged(u => {
      if (u && sheetOpen()) { close(); toast(T('Готово, ты вошёл ✓', 'Signed in ✓')); }
      onUser(u);
      if (first) {
        first = false;
        // came here from an in-app browser to sign in: open the sign-in right away
        if (!u && ARRIVED) setTimeout(() => sheet(), 300);
        // a guest who already practised: Google offers "Continue as …" by itself
        else if (!u && (me.sessions > 0 || me.solved > 0)) oneTap();
      }
    });
  }).catch(e => console.warn('rh: firebase did not load', e));
  // after the page has drawn, so the first screen is not slower
  if (document.readyState === 'complete') setTimeout(start, 50); else addEventListener('load', () => setTimeout(start, 50));
}
document.addEventListener('DOMContentLoaded', pill);
if (document.readyState !== 'loading') setTimeout(pill, 0);

window.RHA = { track, seed, setChess, streakNow, nudge, refresh: () => { pill(); if (sheetOpen()) { const v = document.querySelector('.rh-steps') ? 'ios' : undefined; sheet(v); } }, open: () => sheet(), signedIn: () => !!user, enabled: ON, posKey, markPos, pos: () => (doc && doc.pos) || {} };
window.RHA.install = install; window.RHA.canInstall = canInstall;
window.RHA.markOp = markOp; window.RHA.op = () => ({ op: (doc && doc.op) || {}, opc: (doc && doc.opc) || {} });
})();
