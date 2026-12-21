{
'use strict';
const { Chess } = window.ChessLib;
const C = window.Coach;
const $ = s => document.querySelector(s);
const app = $('#app');
const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const WANT = 100;         // rapid games for the first diagnosis
const NODES = 30000;      // engine budget per position for the bulk pass
const MAX_KEEP = 250;     // games kept on this device
const MORE = 20;          // older games per "analyse more" click
const SET = 4;            // positions per lesson

// ---------------- language ----------------
let LANG = 'ru';
const L = (ru, en) => (LANG === 'en' ? en : ru);
const pl = (n, r1, r2, r5, e1, en) => (LANG === 'en' ? (n === 1 ? e1 : en) : C.plural(n, r1, r2, r5));
const num = x => (LANG === 'en' ? String(x) : String(x).replace('.', ','));
let rerender = null;
function setLang(l, redraw) {
  LANG = l === 'en' ? 'en' : 'ru';
  C.setLang(LANG);
  LS.set('coach:lang', LANG);
  document.documentElement.lang = LANG;
  document.title = L('Шахматный тренер', 'Chess coach');
  for (const b of document.querySelectorAll('.langbar [data-l]')) b.setAttribute('aria-pressed', String(b.dataset.l === LANG));
  if (redraw && rerender) rerender();
  if (window.RHA) window.RHA.refresh();
}

// ---------------- storage ----------------
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } },
};
const today = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const addDays = (iso, n) => { const [y, m, d] = iso.split('-').map(Number); const t = new Date(y, m - 1, d + n); return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0'); };
const daysBetween = (a, b) => { const p = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }; return Math.round((p(b) - p(a)) / 864e5); };
// short notation: Russian piece letters in RU (Кf5, Сxe5, 0-0), plain SAN in EN
const RU_PC = { K: 'Кр', Q: 'Ф', R: 'Л', B: 'С', N: 'К' };
const SN = san => (!san ? '' : LANG === 'en' ? san : String(san).replace(/^O-O-O/, '0-0-0').replace(/^O-O/, '0-0').replace(/^[KQRBN]/, c => RU_PC[c]).replace(/=([QRBN])/, (x, c) => '=' + RU_PC[c]));
const fmtDate = ms => ms ? new Date(ms).toLocaleDateString(LANG === 'en' ? 'en-GB' : 'ru-RU', { day: 'numeric', month: 'long' }) : '';

let S = null; // current player state
let STFULL = false; // browser storage ran out
function key(u) { return 'coach:v1:' + u.toLowerCase(); }
function load(u) {
  return LS.get(key(u), null) || { user: u, games: {}, baseline: null, cards: {}, day: null, log: [] };
}
function save() {
  if (!S) return;
  // keep the newest games only
  const ids = Object.keys(S.games).sort((a, b) => (S.games[b].end || 0) - (S.games[a].end || 0));
  for (const id of ids.slice(MAX_KEEP)) delete S.games[id];
  if (!LS.set(key(S.user), S)) {
    // storage full: drop the oldest games (not the PGNs, which openings and re-analysis need)
    const old = Object.keys(S.games).sort((a, b) => (S.games[a].end || 0) - (S.games[b].end || 0));
    let ok = false;
    while (old.length > 20 && !ok) { for (const id of old.splice(0, 20)) delete S.games[id]; ok = LS.set(key(S.user), S); }
    if (!ok) { console.warn('coach: storage is full'); STFULL = true; }
  }
  LS.set('coach:last', S.user);
}

// ---------------- engine ----------------
let wasmP = null;
const WASM_BYTES = 7295411; // engine/stockfish-18-lite-single.wasm (the loader checks the same number)
// v76: the engine files live in their own cache (sw.js, 'rhe-…'). If the engine does not start from them,
// they are deleted once, so the next start downloads them fresh.
let dropped = false, bootRetried = false;
async function dropEngineCache(why) {
  if (dropped) return; dropped = true;
  dbg('drop engine cache: ' + why);
  try { if (window.caches) for (const k of await caches.keys()) if (k.startsWith('rhe-')) await caches.delete(k); } catch (e) {}
  wasmP = null; jsP = null;
}
// v78: the engine's script is also loaded by the page and handed to the worker as a blob. Found live with ?dbg=1:
// right after a new version of the site, while the service worker was being replaced, the worker's own request for
// its script hung, and Stockfish stayed silent for good (eng1 silent, eng2 20 s later fine). A blob needs no request.
let jsP = null;
function engineJs() {
  if (!jsP) jsP = (async () => {
    try {
      const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 15000);
      const r = await fetch('engine/stockfish-18-lite-single.js', { signal: ac.signal }).finally(() => clearTimeout(t));
      if (r.ok) { const txt = await r.text(); if (txt.length > 10000) return URL.createObjectURL(new Blob([txt], { type: 'text/javascript' })); }
    } catch (e) {}
    jsP = null; return null; // the worker then loads the file itself
  })();
  return jsP;
}
window.rhJs = engineJs;
function wasmBlob() {
  if (!wasmP) wasmP = (async () => {
    try {
      // a stalled mobile download must not hold the engine forever: give up after 20 s, the worker then loads it itself
      const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 20000);
      const r = await fetch('engine/stockfish-18-lite-single.wasm', { signal: ac.signal }).finally(() => clearTimeout(t));
      if (r.ok) {
        const buf = await r.arrayBuffer();
        dbg('wasm ' + buf.byteLength + ' bytes');
        // v76: a broken copy in the browser's cache (cut-off download) kept the engine from ever starting: throw it away
        if (buf.byteLength !== WASM_BYTES) { await dropEngineCache('wasm size ' + buf.byteLength); throw new Error('bad-wasm'); }
        return URL.createObjectURL(new Blob([buf], { type: 'application/wasm' }));
      }
    } catch (e) { /* fall back to the worker loading it itself */ }
    wasmP = null; return null;
  })();
  return wasmP;
}
window.rhWasm = wasmBlob;
// ?dbg=1 in the address: a small log of what the engine does, on screen (for finding problems on a phone)
const DBG = /[?&]dbg=1/.test(location.search);
let dbgN = 0;
function dbg(m) {
  if (!DBG) return;
  let el = document.getElementById('rhdbg');
  if (!el) { el = document.createElement('pre'); el.id = 'rhdbg'; el.style.cssText = 'position:fixed;left:4px;top:4px;z-index:9999;max-width:60vw;max-height:40vh;overflow:auto;margin:0;padding:6px;font:11px/1.3 monospace;background:rgba(0,0,0,.8);color:#7f7;border-radius:6px;pointer-events:none;white-space:pre-wrap'; document.body.appendChild(el); }
  el.textContent = (((performance.now() / 1000).toFixed(1) + 's ' + m) + '\n' + el.textContent).slice(0, 3000);
}
window.rhDbg = dbg; window.rhDropEngineCache = dropEngineCache; // the analysis board (explore.js) uses the same download instead of a second 7 MB copy
// v72: every live engine, so they can be checked when the page comes back (see probeEngines)
const ENGINES = new Set();
class Engine {
  constructor(opt) {
    this.cb = null; this.lines = {};
    ENGINES.add(this);
    const hash = (opt && opt.hash) || 32;
    this.id = ++dbgN; this.bulk = !!(opt && opt.hash); dbg('eng' + this.id + ' new' + (opt && opt.hash ? ' bulk' : ''));
    // one deadline for the whole start (download + compile): it used to start only after the download,
    // so a stalled download left "Checking the position…" on screen for good
    const ok = new Promise((res, rej) => { this._ok = res; this._rej = rej; }); ok.catch(() => {});
    this.boot = setTimeout(() => { if (this._ok) this.fail(); }, 45000);
    this.ready = (async () => {
      // Download the engine on the main thread and hand it to the worker as a blob:
      // some in-app browsers block network requests made from inside workers.
      // One download serves every engine (they used to fetch the same 7 MB file each).
      const [blob, js] = await Promise.all([wasmBlob(), engineJs()]);
      dbg('eng' + this.id + ' wasm ' + (blob ? 'blob' : 'none') + ', js ' + (js ? 'blob' : 'file'));
      if (this.dead) throw new Error('engine-timeout');
      this.w = new Worker((js || 'engine/stockfish-18-lite-single.js') + (blob ? '#' + encodeURIComponent(blob) : ''));
      let first = true;
      // v77: a worker that says nothing at all within 20 s never starts (found live: a broken cached copy of the
      // engine files). Give up early, drop the cached copy and start a fresh engine instead of waiting 45 s.
      this.mute = setTimeout(() => { if (first && !this.dead) { dbg('eng' + this.id + ' silent 20 s'); this.fail(); } }, 20000);
      this.w.onmessage = e => { if (first) { first = false; clearTimeout(this.mute); dbg('eng' + this.id + ' first: ' + String(e.data).slice(0, 40)); } this.on(String(e.data)); };
      this.w.onerror = e => { dbg('eng' + this.id + ' worker error ' + (e && e.message)); this.fail(); };
      this.send('uci'); this.send('setoption name Hash value ' + hash); this.send('isready');
      return ok;
    })();
    this.ready.then(() => { clearTimeout(this.boot); dbg('eng' + this.id + ' ready'); }, e => { clearTimeout(this.boot); dbg('eng' + this.id + ' ready FAILED ' + (e && e.message)); });
    // searches wait for the engine to be up (a search sent before that went to a worker that did not exist yet)
    this.chain = this.ready.catch(() => {});
  }
  send(c) { if (this.w) try { this.w.postMessage(c); } catch (e) { this.fail(); } }
  // v72: a phone (or a laptop that slept) can kill the worker while the page is in the background, without any error.
  // The engine then never answers again, and every screen waited in vain ("Stockfish does not work").
  // `isready` is answered at once even during a search; no answer in time = dead: replace it.
  probe(ms) {
    if (this.dead || !this.w || this._ok || this._probe) return; // still starting: the boot deadline covers that
    this._probe = setTimeout(() => { this._probe = null; this.fail(); }, ms || 4000);
    this.send('isready');
  }
  // the worker crashed or a search never finished: answer the waiting search and start fresh next time
  fail() {
    dbg('eng' + this.id + ' fail');
    clearTimeout(this.mute);
    clearTimeout(this.dog); clearTimeout(this.boot); clearTimeout(this._probe); this._probe = null;
    ENGINES.delete(this);
    const cb = this.cb; this.cb = null;
    try { if (this.w) this.w.terminate(); } catch (e) {}
    if (engine === this) engine = null;
    this.dead = true;
    if (this._ok && this._rej) {
      this._ok = null; this._rej(new Error('engine-crash'));
      // the engine never started: drop the cached files, and have the screen's engine start again right away
      dropEngineCache('engine did not start').then(() => { if (!this.bulk && !engine && !bootRetried) { bootRetried = true; getEngine(); } });
    }
    if (cb) cb({ lines: [], failed: true });
  }
  on(l) {
    if (l === 'readyok') {
      if (this._ok) { this._ok(); this._ok = null; }
      if (this._probe) { clearTimeout(this._probe); this._probe = null; }
      return;
    }
    if (!this.cb) return;
    if (l.startsWith('info') && l.includes(' pv ')) {
      const mp = +((l.match(/ multipv (\d+)/) || [0, 1])[1]);
      if (/ (lower|upper)bound /.test(l) && this.lines[mp]) return; // keep the last exact line (full PV)
      const cp = l.match(/score cp (-?\d+)/), mt = l.match(/score mate (-?\d+)/);
      this.lines[mp] = { cp: cp ? +cp[1] : null, mate: mt ? +mt[1] : null, pv: l.split(' pv ')[1].trim().split(' ') };
    } else if (l.startsWith('bestmove')) {
      clearTimeout(this.dog);
      const cb = this.cb; this.cb = null;
      const out = Object.keys(this.lines).map(Number).sort((a, b) => a - b).map(k => this.lines[k]);
      const bm = l.split(' ')[1];
      if (!out.length && bm && bm !== '(none)') out.push({ cp: 0, mate: null, pv: [bm] });
      cb({ lines: out });
    }
  }
  analyse(fen, o) {
    const run = () => new Promise(res => {
      if (this.dead) return res({ lines: [], failed: true });
      if (o && o.token && o.token !== cardToken) { dbg('eng' + this.id + ' stale'); return res({ lines: [], stale: true }); } // the screen that asked is gone
      this.lines = {}; const t0 = performance.now(); this.cb = r => { if (!this.bulk) dbg('eng' + this.id + ' done ' + Math.round(performance.now() - t0) + 'ms lines=' + (r.lines ? r.lines.length : 0) + (r.failed ? ' FAILED' : '')); res(r); };
      this.dog = setTimeout(() => this.fail(), 30000);
      if (o && o.newgame) { this.send('ucinewgame'); }
      this.send('setoption name MultiPV value ' + ((o && o.multipv) || 1));
      this.send('position fen ' + fen);
      // o.ms: a time cap for searches a person waits on (Stockfish stops at whichever limit comes first)
      this.send('go nodes ' + ((o && o.nodes) || NODES) + (o && o.ms ? ' movetime ' + o.ms : ''));
    });
    const p = this.chain.then(run);
    this.chain = p.catch(() => {});
    return p;
  }
}
let engine = null; // the engine for screens a person waits on; the bulk analysis never uses it
function getEngine() { if (!engine || engine.dead) engine = new Engine(); return engine; }
function probeEngines() { for (const e of ENGINES) e.probe(4000); }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') probeEngines(); });
window.addEventListener('pageshow', e => { if (e.persisted) probeEngines(); });
window.addEventListener('online', probeEngines);
// resolve with `p`, or with `dflt` after `ms`: a screen never waits longer than that for the engine
function within(p, ms, dflt) { return Promise.race([p, new Promise(r => setTimeout(() => r(dflt), ms))]); }

// ---------------- Chess.com import ----------------
async function getJSON(url, tries) {
  let r;
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 20000);
  try {
    try { r = await fetch(url, { signal: ac.signal }); } catch (e) { throw new Error('network'); }
    if (r.status === 404) throw new Error('notfound');
    if (r.status === 429) { clearTimeout(t); if ((tries || 0) >= 3) throw new Error('http429'); await new Promise(s => setTimeout(s, 1500)); return getJSON(url, (tries || 0) + 1); }
    if (!r.ok) throw new Error('http' + r.status);
    try { return await r.json(); } catch (e) { throw new Error('network'); }
  } finally { clearTimeout(t); }
}
// Chess.com has no time-control filter: games come only as whole monthly archives. So: newest months first,
// 3 months at a time, keep only rapid, stop as soon as there are enough (or after a year with almost no rapid).
const RAPID_MIN = 30; // fewer rapid games than this is too little for conclusions: blitz games are added
async function fetchRecent(user, want, onStep) {
  const archives = (await getJSON('https://api.chess.com/pub/player/' + encodeURIComponent(user.toLowerCase()) + '/games/archives')).archives || [];
  const rapid = [], blitz = [], other = [];
  const months = archives.slice(-36).reverse();
  for (let k = 0; k < months.length; k += 3) {
    const batch = await Promise.all(months.slice(k, k + 3).map(u => getJSON(u).catch(() => ({ games: [] }))));
    for (const { games } of batch) for (const g of (games || []).slice().reverse()) {
      if (g.rules !== 'chess' || !g.pgn) continue;
      (g.time_class === 'rapid' ? rapid : g.time_class === 'blitz' ? blitz : other).push(g);
    }
    onStep && onStep(rapid.length, rapid);
    if (rapid.length >= want) break;
    // a year with little rapid: this player plays blitz; stop once there is enough rapid + blitz
    if (k + 3 >= 12 && rapid.length < RAPID_MIN && rapid.length + blitz.length >= want) break;
    if (k + 3 >= 12 && rapid.length + blitz.length < 5 && other.length >= want) break;
  }
  if (rapid.length >= RAPID_MIN) return { list: rapid.slice(0, want), mode: 'rapid' };
  // little rapid: all rapid games first (they may already be in analysis), then the newest blitz games
  if (rapid.length + blitz.length >= 5) return { list: rapid.concat(blitz).slice(0, want), mode: 'blitz' };
  // almost no rapid or blitz: take all the games there are (bullet last), so nobody is turned away
  const rank = g => (g.time_class === 'bullet' ? 1 : 0);
  const rest = other.map((g, i) => [g, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(x => x[0]);
  return { list: rapid.concat(blitz, rest).slice(0, want), mode: 'all' };
}

// Older games that are not analysed yet (for "analyse more games").
async function fetchOlder(user, want, have, onStep) {
  const archives = (await getJSON('https://api.chess.com/pub/player/' + encodeURIComponent(user.toLowerCase()) + '/games/archives')).archives || [];
  const out = [];
  for (let k = archives.length - 1; k >= 0 && k >= archives.length - 120; k--) {
    const { games } = await getJSON(archives[k]);
    for (const g of (games || []).slice().reverse()) {
      if (g.rules !== 'chess' || !g.pgn || have.has(g.url)) continue;
      if (!isSlow(g.time_class)) continue;
      out.push(g);
    }
    onStep && onStep(out.length);
    if (out.length >= want) break;
  }
  return out.slice(0, want);
}

// ---------------- analysis pipeline ----------------
function summarize(rec) {
  const g = C.parseGame({ pgn: rec.pgn, url: rec.url, time_class: rec.tc, end_time: rec.end / 1000 }, S.user);
  return g ? C.classifyGame(g, rec.ev) : null;
}
function refreshSummaries() {
  for (const rec of Object.values(S.games)) if (rec.ev && (!rec.sum || rec.sum.v !== C.VERSION) && rec.pgn) rec.sum = summarize(rec);
}
// A list of games that can grow while older months still download, so the engines start on the first month.
function gameFeed() {
  const F = { items: [], done: false, err: null, w: [] };
  F.ping = () => { const w = F.w; F.w = []; w.forEach(f => f()); };
  F.push = gs => { if (gs.length) { F.items.push(...gs); F.ping(); } };
  F.end = err => { F.done = true; F.err = err || null; F.ping(); };
  F.wait = () => new Promise(r => F.w.push(r));
  return F;
}
async function analyseList(src, onProg) {
  const F = Array.isArray(src) ? gameFeed() : src;
  if (Array.isArray(src)) { F.push(src); F.end(); }
  const parsed = [], ids = new Set(); let seen = 0, total = 0;
  const take = () => {
    while (seen < F.items.length) {
      const g = F.items[seen++]; const p = C.parseGame(g, S.user);
      if (p && !S.games[p.id] && !ids.has(p.id)) { ids.add(p.id); parsed.push({ raw: g, p }); total += p.fens.length; }
    }
  };
  take();
  let done = 0, next = 0, finished = 0; const t0 = performance.now();
  // games are independent: several engines (one per CPU core but one) analyse different games at once.
  // Same engine, same node budget per position, so the result is the same as one by one, only faster. Measured Dec 16: 1 vs 2 engines on the same 51 games gave the same mistakes.
  // Phones/tablets stay at max 6 (heat, memory). Computers use every core but one, up to 12.
  // Safari does not report deviceMemory: a computer then counts as 8 GB (was 4 -> only 4 engines on Macs).
  const touch = (navigator.maxTouchPoints || 0) > 0 && !!(window.matchMedia && matchMedia('(pointer: coarse)').matches);
  const cap = touch ? 6 : 12;
  const cores = navigator.hardwareConcurrency || 2, mem = navigator.deviceMemory || (touch ? 4 : 8);
  const W = Math.max(1, Math.min(cap, cores - 1, mem < 4 ? 2 : mem < 8 ? 4 : cap, F.done ? parsed.length : cap));
  async function worker(id) {
    // every analysis worker has its own engine: worker 0 used to share the puzzle engine, so a puzzle's
    // check waited in line behind the bulk analysis (and fought it for the CPU)
    // v72: 16 MB hash (the default) is plenty for 30k-node searches and saves memory: phones ran out with many engines
    let eng = new Engine({ hash: 16 });
    try { await eng.ready; } catch (e) { if (id > 0) return; eng = new Engine({ hash: 16 }); await eng.ready; }
    for (;;) {
      take();
      if (next >= parsed.length) { if (F.done) break; await F.wait(); continue; }
      const gi = next++;
      const { raw, p } = parsed[gi];
      let mine = 0;
      const run = () => C.analyseGame(p, async (f, o) => { const r = await eng.analyse(f, o); if (r.failed) throw new Error('engine-crash'); return r; }, {
        nodes: NODES,
        onPosition: () => { done++; mine++; if (done % 4 === 0) onProg(Math.min(finished, parsed.length - 1), parsed.length, done, total, (performance.now() - t0) / done, !F.done); },
      });
      let ev;
      // if the engine crashes mid-game, start a fresh one and redo this game once; never save fake evals
      // v72: up to 3 fresh engines per game (a phone can kill one in the background), then give up
      for (let tries = 0; ; tries++) {
        try { ev = await run(); break; }
        catch (err) {
          if (tries >= 2) throw err;
          save(); done -= mine; mine = 0;
          try { eng.w.terminate(); } catch (e) {}
          await sleep(400 * (tries + 1));
          eng = new Engine({ hash: 16 }); await eng.ready;
        }
      }
      // deeper re-check of the moves flagged as mistakes (keeps the fast evals if the engine fails here)
      try { ev = await C.verifyGame(p, ev, async (f, o) => { const r = await eng.analyse(f, o); if (r.failed) throw new Error('engine-crash'); return r; }, { nodes: 120000 }); } catch (err) {}
      const slim = ev.map(s => ({ c: s.c, m: s.m, b: s.b, p: (s.p || []).slice(0, 8) }));
      S.games[p.id] = { url: p.url, tc: p.timeClass, end: p.date, pgn: raw.pgn, ev: slim, sum: C.classifyGame(p, slim) };
      finished++;
      if (finished % 3 === 0) save();
    }
    try { eng.w.terminate(); } catch (e) {}
    ENGINES.delete(eng);
  }
  await Promise.all(Array.from({ length: W }, (_, i) => worker(i)));
  save();
  if (F.err) throw F.err;
  return parsed.length;
}

// ---------------- derived views ----------------
// Rapid only: the app is for players who think over their moves (product decision, 2026-12-11).
// PGN imports without a time control are kept.
const isSlow = tc => !tc || tc === 'rapid' || !!(S && (S.allTc || (S.tcMode === 'blitz' && tc === 'blitz')));
function tcCounts() { const g = Object.values(S.games); return { slow: g.filter(x => isSlow(x.tc)).length, fast: g.filter(x => !isSlow(x.tc)).length }; }
function summaries() { return Object.values(S.games).filter(g => isSlow(g.tc)).map(g => g.sum).filter(Boolean).sort((a, b) => a.date - b.date); }
function allEvents() {
  return summaries().flatMap(s => s.events.map(e => ({ ...e, id: s.id + '#' + e.i })));
}
// WHY the player errs (situations + board habits), and the personal rule for one mistake
function whyList() { return C.buildWhy(summaries(), allEvents()); }
const WHY_HIT = {
  fast: e => e.sit && e.sit.fast, slow: e => e.sit && e.sit.slow, m_free: e => e.labels.includes('missed') && e.bestSan && e.bestSan.includes('x'), m_mate: e => e.labels.includes('missed') && e.myMate > 0, afterCap: e => e.sit && e.sit.afterCap, afterCheck: e => e.sit && e.sit.afterCheck,
  grab: e => e.sit && e.sit.grab, ahead: e => e.sit && e.sit.ahead,
  movedDefender: e => !!e.movedDefender, b_back: e => !!(C.unseenOf(e) || {}).b_back, b_quiet: e => !!(C.unseenOf(e) || {}).b_quiet, b_knight: e => !!(C.unseenOf(e) || {}).b_knight, b_long: e => !!(C.unseenOf(e) || {}).b_long, p_fork: e => e.punish === 'fork', p_mate: e => /^mate/.test(e.punish || ''), p_check: e => e.punish === 'check',
};
function ruleFor(e, why) { const w = (why || whyList()).find(w => WHY_HIT[w.id] && WHY_HIT[w.id](e)); return w ? w.rule : null; }
function whyHTML(why) {
  if (!why.length) return `<div class="whybox"><p class="kicker">${L('Почему это происходит', 'Why it happens')}</p><p class="muted small">${L('Пока не видно ситуации, в которой ты ошибаешься заметно чаще, чем обычно. Я не буду гадать. Добавь старые партии (кнопка ниже), и с большим числом партий причина станет видна.', 'No situation yet where you err clearly more than usual. I will not guess: add older games (button below), and with more games the reason becomes visible.')}</p></div>`;
  return `<div class="whybox"><p class="kicker">${L('Почему это происходит', 'Why it happens')}</p>
    ${why.slice(0, 3).map((w, i) => `<details class="why" ${i === 0 ? 'open' : ''}><summary><b>${esc(w.title)}</b> <span class="tag ${w.tier}">${w.tier === 'own' ? L('это именно твоё', 'this is yours') : w.tier === 'hint' ? L('гипотеза', 'hypothesis') : L('как у многих', 'common')}</span></summary><p>${esc(w.why)}</p></details>`).join('')}</div>`;
}
function progressView(sums) {
  const base = S.baseline ? new Set(S.baseline.ids) : null;
  const after = base ? sums.filter(s => !base.has(s.id)) : [];
  if (base && after.length >= 10) return { mode: 'baseline', cmp: C.compare(sums.filter(s => base.has(s.id)), after), n2: after.length };
  const half = Math.floor(sums.length / 2);
  return { mode: 'split', cmp: C.compare(sums.slice(0, half), sums.slice(half)), sinceBase: after.length };
}

// ---------------- board ----------------
const FILES = 'abcdefgh';
function boardHTML(fen, o) {
  o = o || {};
  const ch = new Chess(fen); const flip = o.flip;
  const hl = o.hl || {};
  let h = `<div class="board${o.small ? ' small' : ''}" data-flip="${!!flip}" role="grid" aria-label="${L('Шахматная доска', 'Chessboard')}">`;
  for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
    const file = flip ? 7 - f : f, rank = flip ? r + 1 : 8 - r;
    const sq = FILES[file] + rank; const p = ch.get(sq);
    const dark = (file + rank) % 2 === 1 ? ' d' : '';
    const cls = 'sq' + dark + (hl[sq] ? ' ' + hl[sq] : '');
    const coord = (r === 7 ? `<i class="cf">${FILES[file]}</i>` : '') + (f === 0 ? `<i class="cr">${rank}</i>` : '');
    h += `<button class="${cls}" data-sq="${sq}" tabindex="${o.small ? -1 : 0}" aria-label="${sq}${p ? ' ' + C.NAME_NOM[p.type] : ''}">${coord}${p ? `<span class="pc ${p.color}${p.type}"></span>` : ''}</button>`;
  }
  return h + (o.arrows && o.arrows.length ? arrowsSVG(o.arrows, flip) : '') + '</div>';
}
// coloured arrows over the board: bad = your move, opp = opponent's reply, best = the right move
function arrowsSVG(arrows, flip) {
  const col = { bad: '#e5484d', opp: '#f59e0b', best: '#22a06b', a: '#2563eb', b: '#ea580c' };
  const xy = sq => { const f = sq.charCodeAt(0) - 97, r = +sq[1]; return [(flip ? 7 - f : f) + 0.5, (flip ? r - 1 : 8 - r) + 0.5]; };
  let badges = '';
  let d = '<defs>' + Object.entries(col).map(([k, c]) => `<marker id="ah-${k}" viewBox="0 0 4 4" refX="2" refY="2" markerWidth="2.2" markerHeight="2.2" orient="auto"><path d="M0,0 L4,2 L0,4 z" fill="${c}"/></marker>`).join('') + '</defs>';
  for (const a of arrows) {
    if (!a.uci || a.uci.length < 4) continue;
    const [x1, y1] = xy(a.uci.slice(0, 2)), [x2, y2] = xy(a.uci.slice(2, 4));
    const len = Math.hypot(x2 - x1, y2 - y1) || 1, k = (len - 0.32) / len;
    d += `<line x1="${x1}" y1="${y1}" x2="${x1 + (x2 - x1) * k}" y2="${y1 + (y2 - y1) * k}" stroke="${col[a.c]}" stroke-width="0.17" stroke-linecap="round" opacity="0.88" marker-end="url(#ah-${a.c})"/>`;
    if (a.lbl) { const mx = x1 + (x2 - x1) * 0.5, my = y1 + (y2 - y1) * 0.5; badges += `<circle cx="${mx}" cy="${my}" r="0.3" fill="${col[a.c]}" stroke="#fff" stroke-width="0.06"/><text x="${mx}" y="${my + 0.11}" text-anchor="middle" font-size="0.32" font-weight="900" fill="#fff" font-family="Inter,system-ui,sans-serif">${a.lbl}</text>`; }
  }
  d += badges;
  return `<svg class="arrows" viewBox="0 0 8 8" aria-hidden="true">${d}</svg>`;
}
// one mistake as a picture + 3-4 short coloured lines (same colours as the arrows)
function storyHTML(e, o) {
  const st = C.story(e);
  const lines = (o && o.skip) ? st.lines.filter(l => !o.skip.includes(l.c)) : st.lines;
  return `<div class="story">${o && o.noBoard ? '' : boardHTML(e.fen, { small: true, flip: e.color === 'b', arrows: st.arrows })}
    <ul>${lines.map(l => `<li class="${l.c}">${esc(l.t)}</li>`).join('')}</ul></div>`;
}

// ---------------- screens ----------------
let screenTok = 0;
// ---- free analysis board (explore.js) shown in place of the lesson board ----
let XP = null;
function xpClose() {
  if (XP) { try { XP.destroy(); } catch (e) {} XP = null; }
  const x = $('#xp'); if (x) { x.hidden = true; x.innerHTML = ''; }
  const b = document.querySelector('.play .bwrap'); if (b) b.hidden = false;
}
function xpOpen(o) {
  xpClose();
  const x = $('#xp'), b = document.querySelector('.play .bwrap');
  if (!x || !window.Explorer) return null;
  if (b) b.hidden = true; x.hidden = false;
  XP = window.Explorer.mount(x, Object.assign({ lang: LANG }, o));
  return XP;
}
const uciLine = (fen, sans) => { const c = new Chess(fen), out = []; for (const s of sans || []) { let m = null; try { m = c.move(s); } catch (e) {} if (!m) break; out.push(m.from + m.to + (m.promotion || '')); } return out; };
function shell(inner, redraw) {
  xpClose();
  screenTok++; cardToken = null; // any engine search for the old screen is now stale
  const nav = inner.match(/<nav class="sidenav"[\s\S]*?<\/nav>/);
  if (nav) inner = inner.replace(nav[0], '') + nav[0]; // the menu goes last, so the page's own header stays first
  app.innerHTML = inner;
  document.body.classList.toggle('hasnav', !!nav);
  document.body.classList.toggle('focus', /class="band lesson[" ]/.test(inner) && !nav); // phone: lesson/puzzle gets the whole screen
  rerender = redraw || null;
  window.scrollTo(0, 0); document.body.scrollTop = 0;
  fitBoard(); lbw();
}
function lbw() { const b = document.querySelector('.langbar'); if (b) document.documentElement.style.setProperty('--lbw', Math.ceil(b.getBoundingClientRect().width) + 'px'); }
try { new ResizeObserver(lbw).observe(document.querySelector('.langbar')); } catch (e) {}
// laptop/desktop: board fills the screen height like on Chess.com / Lichess (phones keep their own --bs sizing)
// board tap = Next/◀▶ only on touch screens (phones, tablets); a mouse never moves the game by clicking the board
const tapNav = () => !!(window.matchMedia && matchMedia('(pointer: coarse)').matches) && !matchMedia('(any-pointer: fine)').matches || (navigator.maxTouchPoints > 0 && window.innerWidth <= 700);
function fitBoard() {
  const r = document.documentElement;
  const pc = window.innerWidth > 900 && document.querySelector('.lesson > .play > .pcol');
  if (!pc) { r.style.removeProperty('--dbs'); return; }
  const sec = pc.parentElement.parentElement, cs = getComputedStyle(sec);
  const w = sec.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 28 - 32 - 300;
  const h = window.innerHeight - (pc.getBoundingClientRect().top + window.scrollY) - 20;
  const ev = pc.querySelector('.evbar') ? 0 : 28; // no eval bar: the board takes the whole column
  const s = Math.round(Math.max(320, Math.min(w, h - ev, 1000))) + 'px';
  if (r.style.getPropertyValue('--dbs') !== s) r.style.setProperty('--dbs', s);
}
window.addEventListener('resize', () => requestAnimationFrame(fitBoard));

const QUOTE = () => `<blockquote class="quote"><p>${L('<span class="q1">Сильнее не от <s>новых дебютов</s>,</span><span class="q2">а от того, что реже зеваешь.</span>', '<span class="q1">Not by knowing <s>more openings</s>.</span><span class="q2">By blundering less.</span>')}</p><cite>— ${L('Тима', 'Tima')}</cite></blockquote>`;
function startScreen(err) {
  const last = LS.get('coach:last', '');
  shell(`
  <section class="band hero2">
    <p class="brand"><i></i>rapidhomies</p>
    ${QUOTE()}
    <p class="lead">${L('Разберу твои партии, найду зевки, которые ты повторяешь, и дам план на 10 минут в день.', 'I analyse your games, find the blunders you repeat, and give you a 10-minute daily plan.')}</p>
    <form id="f" class="start" autocomplete="off">
      <label for="u" class="sr">${L('Ник на Chess.com', 'Chess.com username')}</label>
      <input id="u" name="u" placeholder="${L('Ник на Chess.com', 'Chess.com username')}" value="${esc(last)}" required spellcheck="false" autocapitalize="off">
      <button class="btn big" type="submit">${L('Разобрать мои партии →', 'Analyse my games →')}</button>
    </form>
    ${err ? `<p class="err" role="alert">${esc(err)}</p>` : ''}
    <p class="sub">${L('Или', 'Or')} <label class="link" for="pgn" tabindex="0" role="button" id="pgnl">${L('загрузи файл PGN', 'upload a PGN file')}</label>. <input type="file" id="pgn" accept=".pgn,text/plain" hidden></p>
    <table class="vs"><thead><tr><th></th><th>Chess.com Game Review</th><th>rapidhomies</th></tr></thead><tbody>
      <tr><th>${L('Партии', 'Games')}</th><td>${L('по одной; бесплатно — 1 в день', 'one at a time; free: 1 a day')}</td><td>${L(`${WANT} сразу, бесплатно`, `${WANT} at once, free`)}</td></tr>
      <tr><th>${L('Ошибки', 'Mistakes')}</th><td>${L('этой партии', 'in that game')}</td><td>${L('которые повторяются', 'the ones you repeat')}</td></tr>
      <tr><th>${L('Тренировка', 'Training')}</th><td>${L('перехаживаешь ход в этой партии', 'retry a move in that game')}</td><td>${L('твои позиции возвращаются через 1, 3, 7, 21 день', 'your positions come back after 1, 3, 7, 21 days')}</td></tr>
    </tbody></table>
    <details class="why"><summary>${L('Почему это работает', 'Why this works')}</summary><ul>
      ${L(`<li><b>Сам ищешь ход, а не смотришь разбор.</b> Попытка вспомнить и найти ответ запоминается лучше, чем перечитывание (Roediger и Karpicke, 2006). Даже неудачная попытка перед ответом помогает (Kornell и соавт., 2009).</li>
      <li><b>Повтор через паузу.</b> Позиция возвращается через 1, 3, 7 и 21 день: распределённая практика надёжнее, чем всё за один раз (Cepeda и соавт., 2006).</li>
      <li><b>Привычка против зевков.</b> Большинство партий до 1800 решают не знания, а зевки. Короткая проверка перед каждым ходом (Дэн Хейсман, «проверка на безопасность») их убирает.</li>
      <li><b>Честная статистика.</b> Ошибка считается на каждую подходящую позицию, а «стало лучше» пишется только если разница больше случайной.</li>`,
      `<li><b>You find the move instead of reading an analysis.</b> Trying to recall and find the answer sticks better than re-reading (Roediger and Karpicke, 2006). Even a failed attempt before seeing the answer helps (Kornell et al., 2009).</li>
      <li><b>Spaced repeats.</b> A position comes back after 1, 3, 7 and 21 days: spread-out practice works better than doing it all at once (Cepeda et al., 2006).</li>
      <li><b>A habit against blunders.</b> Below 1800 most games are decided by blunders, not knowledge. A short check before every move (Dan Heisman's "safety check") removes them.</li>
      <li><b>Honest numbers.</b> Mistakes are counted per position where they were possible, and "better" is shown only when the difference is bigger than chance.</li>`)}
    </ul></details>
  </section>`, () => startScreen(err));
  $('#f').onsubmit = e => { e.preventDefault(); const u = $('#u').value.trim().replace(/^@/, ''); if (u) begin(u); };
  $('#pgn').onchange = e => { const f = e.target.files[0]; if (f) f.text().then(beginPGN); };
  $('#pgnl').onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#pgn').click(); } }; // keyboard users can open the file picker too
}

let lastLoad = [0, null, null];
let WAIT = null; // puzzles while the first analysis runs (see waitStart)
function loadingScreen() {
  shell(`<section class="band load"><div class="card loadcard">
    <div class="loadq">${QUOTE()}</div>
    <div class="ring"><svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="52" class="track"/><circle cx="60" cy="60" r="52" class="bar" id="bar"/></svg><span id="pct">0%</span></div>
    <h2 id="lt">${L('Скачиваю партии…', 'Downloading games…')}</h2><p id="ls" class="muted">${L('Это нужно сделать только один раз.', 'This only needs to happen once.')}</p>
    <div id="wgo"></div>
  </div></section>`, () => { loadingScreen(); setLoad(...lastLoad); });
}
function setLoad(p, t, s) {
  lastLoad = [p, t, s];
  if (WAIT) { WAIT.p = p; waitPaint(); }
  const bar = $('#bar'); if (!bar) return;
  const C2 = 2 * Math.PI * 52; bar.style.strokeDasharray = C2; bar.style.strokeDashoffset = C2 * (1 - p);
  $('#pct').textContent = Math.round(p * 100) + '%';
  if (t) $('#lt').textContent = t; if (s != null) $('#ls').textContent = s;
}
function errText(e) {
  return e.message === 'notfound' ? L('Не нашёл такого игрока на Chess.com. Проверь ник.', 'No such player on Chess.com. Check the username.')
    : e.message === 'norapid' ? L(`У этого игрока ${e.n ? `всего ${e.n} ${C.plural(e.n, 'партия', 'партии', 'партий')}` : 'нет партий'} в рапид на Chess.com, а нужно хотя бы 5. Тренер разбирает только рапид (10 минут и дольше): там есть время подумать, и ошибки показывают настоящие привычки. Сыграй несколько партий в рапид и возвращайся.`, `This player has ${e.n || 'no'} rapid games on Chess.com; at least 5 are needed. The coach only analyses rapid (10 minutes or more): there is time to think, so mistakes show real habits. Play a few rapid games and come back.`)
    : e.message === 'nogames' ? L('У этого игрока нет обычных шахматных партий.', 'This player has no standard chess games.')
    : e.message === 'nomore' ? L('Больше старых партий на Chess.com не нашлось.', 'No more older games found on Chess.com.')
    : e.message === 'network' ? L('Не получилось связаться с Chess.com. Проверь интернет или загрузи файл PGN.', 'Could not reach Chess.com. Check your internet or upload a PGN file.')
    : e.message === 'engine-crash' ? L('Шахматный движок остановился (часто из-за нехватки памяти). Готовые партии сохранены: нажми «Обновить партии», чтобы продолжить.', 'The chess engine stopped (often low memory). Finished games are saved: press Refresh games to continue.')
    : e.message === 'engine-timeout' ? L('Шахматный движок не запустился в этом браузере. Попробуй Chrome, Safari или Firefox последней версии.', 'The chess engine did not start in this browser. Try an up-to-date Chrome, Safari or Firefox.')
    : L('Что-то пошло не так: ', 'Something went wrong: ') + e.message;
}

async function begin(user, opts) {
  S = load(user);
  if (window.RHA) window.RHA.setChess(user);
  if (Object.keys(S.games).length < 50) waitStart(user); else WAIT = null; // a refresh of a few new games is quick: no puzzles
  loadingScreen();
  wasmBlob(); // start downloading the engine while the games download
  try {
    // The analysis starts on the newest month while older months still download.
    // The newest rapid games are in the final list whatever comes later, so the result is the same.
    const F = gameFeed(); let sent = 0;
    const send = gs => {
      if (!sent && gs[0] && gs[0].pgn) {
        const p = C.parseGame(gs[0], user); // fix the exact spelling of the username
        if (p) { const h = /\[White "([^"]+)"\]/.exec(gs[0].pgn); const b = /\[Black "([^"]+)"\]/.exec(gs[0].pgn); S.user = [h && h[1], b && b[1]].find(x => x && x.toLowerCase() === user.toLowerCase()) || user; }
      }
      sent += gs.length; F.push(gs);
    };
    fetchRecent(user, WANT, (n, rapid) => {
      if (!sent) setLoad(0.02, L('Скачиваю партии…', 'Downloading games…'), L(`Нашёл партий в рапид: ${n}`, `Rapid games found: ${n}`));
      send(rapid.slice(sent, WANT));
    }).then(got => {
      S.allTc = got.mode === 'all'; S.tcMode = got.mode;
      send(got.list.slice(sent));
      F.end(got.list.length ? null : new Error('nogames'));
    }, e => F.end(e));
    await runAnalysis(F);
  } catch (e) {
    const m = errText(e);
    WAIT = null;
    if (Object.keys(S.games).length >= ((opts && opts.update) ? 1 : 5)) { if (!S.baseline) S.baseline = { at: Date.now(), ids: Object.keys(S.games) }; save(); home(m); return; }
    startScreen(m);
  }
}

// Analyse older games (or games from a PGN file) on top of what is already there.
async function addGames(getList) {
  loadingScreen();
  try {
    const list = await getList();
    if (!list.length) throw new Error('nomore');
    const before = new Set(Object.keys(S.games));
    await runAnalysis(list, true);
    // games played before the first diagnosis belong to the "before training" baseline
    const added = Object.keys(S.games).filter(id => !before.has(id));
    if (S.baseline) for (const id of added) if ((S.games[id].end || 0) < S.baseline.at && !S.baseline.ids.includes(id)) S.baseline.ids.push(id);
    save();
    home(added.length ? L(`Готово: разобрал ещё ${added.length} ${C.plural(added.length, 'партию', 'партии', 'партий')}. Новые позиции добавлены в уроки.`, `Done: analysed ${added.length} more ${added.length === 1 ? 'game' : 'games'}. New positions were added to your lessons.`)
      : L('Новых партий не нашлось.', 'No new games found.'));
  } catch (e) { home(errText(e)); }
}
function moreGames() {
  const n = Math.min(MORE, MAX_KEEP - Object.keys(S.games).length);
  addGames(() => fetchOlder(S.user, n, new Set(Object.keys(S.games)), k => setLoad(0.02, L('Ищу старые партии…', 'Looking for older games…'), L(`Нашёл ${k}`, `Found ${k}`))));
}
function morePGN(text) {
  addGames(async () => C.splitPgn(text).map(pgn => ({ pgn })).filter(g => { const p = C.parseGame(g, S.user); return p && !S.games[p.id]; }).reverse().slice(0, 60));
}

async function beginPGN(text) {
  const games = C.splitPgn(text);
  const names = {};
  for (const g of games) for (const t of ['White', 'Black']) { const m = new RegExp('\\[' + t + ' "([^"]+)"\\]').exec(g); if (m) names[m[1]] = (names[m[1]] || 0) + 1; }
  const user = Object.keys(names).sort((a, b) => names[b] - names[a])[0];
  if (!user) return startScreen(L('В файле не нашлось партий.', 'No games found in the file.'));
  S = load(user);
  waitStart(null);
  loadingScreen();
  wasmBlob();
  const list = games.map(pgn => ({ pgn })).reverse().slice(0, WANT);
  try { await runAnalysis(list); } catch (e) { WAIT = null; startScreen(L('Не получилось разобрать файл: ', 'Could not read the file: ') + e.message); }
}

async function runAnalysis(list, noHome) {
  const feed = !Array.isArray(list);
  const fresh = feed ? list : list.filter(g => { const p = C.parseGame(g, S.user); return p && !S.games[p.id]; });
  if (feed || fresh.length) {
    setLoad(0.03, L('Запускаю Stockfish…', 'Starting Stockfish…'), L('Шахматный движок работает прямо в твоём браузере.', 'The chess engine runs right in your browser.'));
    S.pending = true;
    await analyseList(fresh, (gi, gn, done, total, msPer, more) => {
      // while older months still download, the total is not known yet: no time estimate
      const left = more ? null : Math.max(0, Math.round(((total - done) * msPer) / 1000));
      if (WAIT) { WAIT.left = left; WAIT.gi = gi + 1; WAIT.gn = more ? 0 : gn; WAIT.more = more; }
      setLoad(more ? Math.min(0.1, 0.03 + 0.001 * done / 10) : 0.03 + 0.97 * done / total,
        more ? L(`Разбираю партию ${gi + 1}`, `Analysing game ${gi + 1}`) : L(`Разбираю партию ${gi + 1} из ${gn}`, `Analysing game ${gi + 1} of ${gn}`),
        more ? L('Пока скачиваю старые партии.', 'Still downloading older games.')
          : left > 75 ? L(`Осталось около ${Math.round(left / 60)} мин.`, `About ${Math.round(left / 60)} min left`) : L(`Осталось около ${left} сек.`, `About ${left} s left`));
    });
  }
  delete S.pending;
  refreshSummaries();
  if (!S.baseline) S.baseline = { at: Date.now(), ids: Object.keys(S.games) };
  save();
  if (noHome) return;
  // solving a puzzle while waiting: don't pull the player out of it, the strip on top turns into a button
  if (WAIT && WAIT.tok && WAIT.tok === cardToken) { WAIT.done = true; waitPaint(true); return; }
  WAIT = null;
  home();
}

// ---------------- lesson pool ----------------
function lessonEvents(all) { return allEvents().filter(e => (all || e.cat !== 'other') && e.best); }
function rankedCats() { return C.buildDNA(summaries()).ranked.filter(x => x.cat !== 'convert' && x.cat !== 'time').map(x => x.cat); }
function unseenCount() { return lessonEvents(true).filter(e => newPos(e.id) || duePos(e.id)).length; }

// ---------------- home (Chess DNA + lesson + progress) ----------------
function tcLine() {
  const g = Object.values(S.games), n = g.filter(x => isSlow(x.tc)).length;
  const r = g.filter(x => x.tc === 'rapid').length, b = g.filter(x => x.tc === 'blitz' && isSlow(x.tc)).length;
  const P = k => C.plural(k, 'партия', 'партии', 'партий');
  if (S.allTc) return L(`Рапида и блица мало: беру все партии (${n}).`, `Little rapid or blitz: using all games (${n}).`);
  if (S.tcMode === 'blitz') return L(`Рапида мало (${r}): добавил блиц (${b}).`, `Little rapid (${r}): added blitz (${b}).`);
  return '';
}
function home(note) {
  if (!note && STFULL) note = L('Память браузера заполнена: часть старых партий не сохранилась. Освободи место или удали другого игрока.', 'Browser storage is full: some older games were not saved. Free up space or remove another player.');
  if (!note && S.pending) note = L('Разбор прервался. Нажми «Обновить партии» в «Настройки».', 'Analysis was interrupted. Press Refresh games under Settings.');
  LASTTAB = 'home';
  refreshSummaries();
  const sums = summaries();
  if (sums.length) setTimeout(() => getEngine(), 1500); // the next screen is training: have the engine up by then
  const dna = C.buildDNA(sums);
  const nGames = Object.keys(S.games).length;
  const T3 = topThree();
  const { W, n, fin, td } = tdNow();
  const parts = tdParts(n, T3), nx = parts.find(p => !td.done[p.k]);
  const started = parts.some(p => td.done[p.k]);
  const dots = Array.from({ length: 7 }, (_, i) => i + 1).map(i => `<li class="${W.done[i] ? 'ok' : i === n ? 'now' : ''}"><span>${W.done[i] ? '✓' : i}</span></li>`).join('');
  const btn = fin ? L('▶ Ещё тренировка', '▶ More training') : started ? L('▶ Продолжить', '▶ Continue') : L('▶ Начать', '▶ Start');
  shell(`
  <header class="top band"><div class="who"><span class="av">${esc(S.user[0] || '?').toUpperCase()}</span><span><b>${esc(S.user)}</b><small>${L(`${dna.games} ${C.plural(dna.games, 'партия', 'партии', 'партий')} разобрано`, `${dna.games} ${dna.games === 1 ? 'game' : 'games'} analysed`)}</small></span></div></header>
  ${note ? `<p class="band note" role="status">${esc(note)}</p>` : ''}
  ${tcLine() ? `<p class="band tcline">${esc(tcLine())}</p>` : ''}
  <section class="band main"><div class="card plan today">
    <p class="kicker">${L('Тренировка дня', "Today's training")} · ${L(`День ${n} из 7`, `Day ${n} of 7`)}</p>
    <h2>${fin ? L('Тренировка дня пройдена ✓', "Today's training is done ✓") : L('~10 минут на твои ошибки', '~10 minutes on your mistakes')}</h2>
    <ol class="tdp">${parts.map((p, i) => `<li class="${td.done[p.k] ? 'ok' : p === nx ? 'cur' : ''}"><span class="pn">${td.done[p.k] ? '✓' : i + 1}</span><span class="pt"><b>${esc(p.t)}</b><small>${esc(p.d)}</small></span></li>`).join('')}</ol>
    <button class="btn big" id="go">${btn}</button>
    <ol class="wkdots" aria-label="${L('Неделя', 'Week')}">${dots}</ol>
    <p class="muted small wkt">${fin ? (n < 7 ? L(`Завтра — день ${n + 1}.`, `Tomorrow: day ${n + 1}.`) : L('Неделя пройдена ✓ Завтра начнётся новая. Сыграй 3 партии и обнови их в «Настройки».', 'Week done ✓ A new one starts tomorrow. Play 3 games and refresh them under Settings.')) : L('7 дней подряд по ~10 минут. Пропустил день — продолжишь с того же.', '7 days of ~10 minutes. Missed a day? You continue where you stopped.')}</p>
  </div></section>
  <section class="band"><details class="card moreall"${S.pending ? ' open' : ''}><summary>${L('Настройки', 'Settings')}</summary>
    <div class="row"><button class="btn ghost" id="upd">${L('Обновить партии', 'Refresh games')}</button><button class="btn ghost" id="sw">${L('Сменить игрока', 'Switch player')}</button></div>
    ${window.RHA && window.RHA.canInstall && window.RHA.canInstall() && matchMedia('(max-width:900px)').matches ? `<div class="row"><button class="btn ghost" id="fsapp">📲 ${L('На весь экран, без панели браузера', 'Full screen, no browser bars')}</button></div>` : ''}
    <div class="row"><button class="btn ghost" id="older" ${nGames >= MAX_KEEP ? 'disabled' : ''}>${L(`+${MORE} старых партий`, `+${MORE} older games`)}</button></div>
    <p class="muted small">${nGames >= MAX_KEEP ? L(`Достигнут предел: ${MAX_KEEP} партий на этом устройстве.`, `Limit reached: ${MAX_KEEP} games on this device.`) + ' ' : ''}<label class="link" for="pgn2">${L('Добавить PGN', 'Add a PGN file')}</label> <input type="file" id="pgn2" accept=".pgn,text/plain" hidden></p>
  </details></section>
  <footer class="band foot"><details><summary>${L('Источники и данные', 'Credits and data')}</summary><p>${L('Оценки позиций', 'Position evaluations')}: <a href="https://stockfishchess.org" target="_blank" rel="noopener">Stockfish 18</a> (GPLv3), ${L('прямо в твоём браузере. Исходный код движка', 'right in your browser. Engine source code')}: <a href="https://github.com/nmrugg/stockfish.js" target="_blank" rel="noopener">stockfish.js</a>. ${L('Фигуры', 'Pieces')}: Colin M.L. Burnett, CC BY-SA 3.0. ${L('Партии: публичный API Chess.com. Новые задачи: открытая база lichess.org (CC0). Дебюты: lichess-org/chess-openings (CC0). Данные хранятся только на этом устройстве.', 'Games: the public Chess.com API. New puzzles: the open lichess.org database (CC0). Openings: lichess-org/chess-openings (CC0). Your data stays on this device only.')} <button class="link" id="wipe">${L('Удалить мои данные', 'Delete my data')}</button></p></details></footer>
  ${navHTML('home')}`, () => home(note));

  $('#go').onclick = () => (fin ? free(extraLesson)() : tdStart());
  $('#older').onclick = () => moreGames();
  if ($('#fsapp')) $('#fsapp').onclick = () => window.RHA.install();
  $('#pgn2').onchange = e => { const f = e.target.files[0]; if (f) f.text().then(morePGN); };
  navWire();
  $('#upd').onclick = () => begin(S.user, { update: true });
  $('#sw').onclick = () => { LS.set('coach:last', ''); startScreen(); };
  $('#wipe').onclick = () => { if ($('#wipe').dataset.sure) { try { localStorage.removeItem(key(S.user)); localStorage.removeItem('coach:last'); } catch (e) {} S = null; startScreen(); } else { $('#wipe').dataset.sure = 1; $('#wipe').textContent = L('Точно удалить? Нажми ещё раз', 'Really delete? Click again'); } };
}

// ---------------- training of the day: 7 days, each = mistakes from your games + puzzles + an opening review ----------------
// The day number moves on only when the day's mistakes and puzzles are both done; a missed calendar day changes nothing.
function weekNow() {
  let W = S.week; if (!W || !W.done || W.v !== 2) W = S.week = { v: 2, start: today(), done: {} };
  const vals = Object.values(W.done);
  if (vals.length >= 7 && !vals.includes(today())) { W = S.week = { v: 2, start: today(), done: {} }; save(); }
  return W;
}
function tdNow() {
  const W = weekNow(), t = today();
  const dn = Object.entries(W.done).find(([, v]) => v === t);
  const n = dn ? +dn[0] : ([1, 2, 3, 4, 5, 6, 7].find(i => !W.done[i]) || 7);
  if (!S.td || S.td.date !== t || S.td.n !== n) S.td = { date: t, n, done: dn ? { a: true, b: true } : {} };
  return { W, n, fin: !!dn, td: S.td };
}
const trainPat = x => { const list = lessonEvents(true).filter(x.pred).sort((a, b) => byStrong(a, b) || b.date - a.date); return () => (availPos(list) ? trainList(list, x.title) : extraLesson()); };
function tdParts(n, T3) {
  const s = [0, 1, 2, 'bc', 0, 1, 2][(n - 1) % 7];
  let a = null;
  if (s === 'bc' && bcPool().length >= 3 && availPos(bcPool())) a = { k: 'a', kind: 'bc', t: L('Проверка перед ходом', 'Blunder check'), d: L('5 позиций из твоих партий: заметь зевок до хода', '5 positions from your games: spot the blunder before you move'), go: blunderCheck };
  if (!a) {
    const x = T3.length ? T3[(s === 'bc' ? 0 : s) % T3.length] : null;
    a = x ? { k: 'a', kind: 'mist', t: x.title, d: L('6 позиций из твоих партий', '6 positions from your games'), go: trainPat(x) }
      : { k: 'a', kind: 'mist', t: L('Ошибки из твоих партий', 'Mistakes from your games'), d: L('6 позиций', '6 positions'), go: lesson };
  }
  const out = [a, { k: 'b', kind: 'pz', t: L('5 задач на твои темы', '5 puzzles on your themes'), d: L('новые позиции из базы lichess', 'new positions from the lichess database'), go: () => dailyPuzzles(false) }];
  const due = opDue();
  if (due) out.push({ k: 'c', kind: 'op', t: L('Повтор дебюта', 'Opening review'), d: L(`${due} ${C.plural(due, 'ход', 'хода', 'ходов')} пора повторить`, `${due} move${due > 1 ? 's' : ''} due`), go: dueCourse });
  return out;
}
function tdStart() {
  const { n, td } = tdNow();
  if (!availPos(lessonEvents(true))) td.done.a = true; // nothing new or due from your games: the day is puzzles
  const p = tdParts(n, topThree()).find(x => !td.done[x.k]);
  if (!p) return free(extraLesson)();
  td.cur = p.k; td.kind = p.kind; td.mark = false; save();
  p.go();
}
// a session started from the menu (not from today's training) never ticks the day
const free = fn => (...a) => { if (S.td) S.td.cur = null; return fn(...a); };
function tdMark(day) {
  const td = S.td; if (!td || td.date !== today() || !td.cur) return;
  const kind = day.isDaily ? 'pz' : day.isBC ? 'bc' : 'mist';
  if (kind !== td.kind) return;
  td.done[td.cur] = true; td.cur = null; td.mark = true;
  if (td.done.a && td.done.b) { const W = weekNow(); if (!W.done[td.n]) W.done[td.n] = today(); }
}
function opDue() {
  try { const R = rep0(); if (!Object.keys(R.courses).length) return 0; const now = Date.now(); return Object.values(R.cards).filter(c => c && c.due <= now).length; } catch (e) { return 0; }
}
async function dueCourse() {
  if (S.td) { S.td.done.c = true; S.td.cur = null; save(); }
  if (!(await openingsLoad())) return;
  const R = rep0(); let best = null;
  for (const ck of Object.keys(R.courses)) { const K = courseOf(ck); if (!K) continue; const due = K.lines.reduce((a, l) => a + lineState(K.c.color, l.moves).due, 0); if (due && (!best || due > best.due)) best = { ck, due }; }
  if (!best) return toTab('open');
  LASTTAB = 'open';
  if (NAV.d === 0) { NAV.d = 1; NAV.fns[1] = TABFN.open; NAV.fns.length = 2; try { history.pushState({ rh: 1 }, ''); } catch (e) {} } // Back from the course: openings, then Home
  go(() => repHome(best.ck));
}

// ---------------- «Мои ошибки»: like Chess.com Insights, but each mistake comes with a position from your game and a fix ----------------
function mistakes() {
  LASTTAB = 'mist';
  refreshSummaries();
  const sums = summaries(), dna = C.buildDNA(sums), T3 = topThree();
  const all = lessonEvents(true), nAll = all.length, nTech = all.filter(tech).length;
  for (const t of T3) { const l = all.filter(t.pred); t.tech = l.filter(tech).length * 2 >= l.length; }
  const why = nAll ? eloWhy(T3) : null;
  const lostIds = why ? why.ids : new Set();
  const exOf = t => { const l = all.filter(t.pred).sort((a, b) => (lostIds.has(b.gameId) - lostIds.has(a.gameId)) || byStrong(a, b) || b.drop - a.drop); return l[0]; };
  const ph = dna.phases, cw = dna.byColor.w, cb = dna.byColor.b, pc = x => Math.round((x[1] / x[0]) * 100);
  const phaseLine = ['op', 'mid', 'end'].filter(p => ph[p][0] >= 30).map(p => {
    const r = ph[p][1] ? Math.round(ph[p][0] / ph[p][1]) : null; const nm = { op: L('в дебюте', 'in the opening'), mid: L('в середине партии', 'in the middlegame'), end: L('в эндшпиле', 'in the endgame') }[p];
    return r && r <= 150 ? L(`${nm} — 1 на ${r} ${C.plural(r, 'ход', 'хода', 'ходов')}`, `${nm} 1 per ${r} moves`) : L(`${nm} — почти нет`, `${nm} almost none`);
  });
  const best = why && why.best && why.best.n >= 2 ? why.best : null;
  const costCard = why ? `<section class="band"><div class="card cost">
    <p class="kicker">${L('Почему ты проигрываешь', 'Why you lose')}</p>
    <h2>${best ? L(`Больше всего партий стоит ошибка «${esc(best.t.title.toLowerCase())}»`, `The mistake that costs most games: "${esc(best.t.title.toLowerCase())}"`) : L('Где ты теряешь очки', 'Where you lose points')}</h2>
    <p>${best ? L(`Она была в ${best.n} из ${why.lostAll} твоих проигранных партий.`, `It happened in ${best.n} of your ${why.lostAll} lost games.`) : L(`В ${why.anyN} из ${why.lost} последних проигранных партий была одна из ошибок ниже.`, `${why.anyN} of your ${why.lost} latest lost games had one of the mistakes below.`)}</p>
    <button class="btn big mkgo" data-i="${best ? T3.indexOf(best.t) : 0}">▶ ${L('Исправить её', 'Fix it')}</button>
    <p class="muted small">${L(`Рейтинг в ${why.tcn} за последние ${why.n} ${C.plural(why.n, 'партию', 'партии', 'партий')}: ${why.from} → ${why.to}.`, `${why.tcn} rating over the last ${why.n} games: ${why.from} → ${why.to}.`)} ${T3.length > 1 ? L('Все ошибки — ниже ↓', 'All mistakes below ↓') : ''}</p>
  </div></section>` : '';
  shell(`
  <header class="top band"><div><h1 class="pgh">${L('Мои ошибки', 'My mistakes')}</h1><small class="muted">${L(`${dna.games} ${C.plural(dna.games, 'партия', 'партии', 'партий')} разобрано · ${nAll} ${C.plural(nAll, 'ошибка', 'ошибки', 'ошибок')}`, `${dna.games} games analysed · ${nAll} mistakes`)}</small></div></header>
  ${nAll ? '' : `<section class="band"><div class="card"><p>${L('Пока ошибок нет: разбери больше партий в «Настройки» на главной.', 'No mistakes yet: analyse more games under Settings on Home.')}</p></div></section>`}
  ${costCard}
  ${T3.map((t, i) => { const ex = exOf(t), ln = why && why.per ? why.per[t.key] || 0 : 0; return `<section class="band"><div class="card mk">
    <p class="kicker">№${i + 1} · ${L(`${t.n} ${C.plural(t.n, 'раз', 'раза', 'раз')}`, `${t.n}×`)}${ln ? ' · ' + L(`в ${ln} ${C.plural(ln, 'проигранной партии', 'проигранных партиях', 'проигранных партиях')}`, `in ${ln} lost game${ln > 1 ? 's' : ''}`) : ''} · <em class="tk ${t.tech ? 'tb' : 'tc'}">${t.tech ? L('зевок', 'blunder') : L('расчёт', 'calculation')}</em></p>
    <h2>${esc(t.title)}</h2>
    <button class="btn big mkgo" data-i="${i}">▶ ${L('Исправить', 'Fix it')}</button>
    ${ex ? exampleBlock(ex) : ''}
    <p class="fixl"><b>${L('Как исправить', 'How to fix it')}:</b> ${esc(fixOf(t))}</p>
    <details class="mkall" data-i="${i}"><summary>${L(`Все позиции (${t.n})`, `All positions (${t.n})`)}</summary><div class="t3p top3"></div></details>
  </div></section>`; }).join('')}
  ${nAll ? `<section class="band"><div class="card diag">
    <p class="kicker">${L('Два вида ошибок', 'Two kinds of mistakes')}</p>
    <div class="dbar"><div class="drow"><span>${L('Зевки', 'Blunders')}<small>${L('видно за один ход', 'visible in one move')}</small></span><b>${nTech}</b><i style="--w:${Math.round(nTech / nAll * 100)}%"></i></div>
      <div class="drow calc"><span>${L('Ошибки расчёта', 'Calculation mistakes')}<small>${L('нужно было считать на 2–3 хода', 'needed 2–3 moves of calculation')}</small></span><b>${nAll - nTech}</b><i style="--w:${Math.round((nAll - nTech) / nAll * 100)}%"></i></div></div>
    <p class="dfix">${L('Зевки уходят от привычки: перед каждым ходом 3 секунды смотришь, может ли соперник что-то съесть или поставить шах. Ошибки расчёта уходят, когда досчитываешь: что он ответит на мой ход и что будет дальше.', 'Blunders go away with a habit: before every move, 3 seconds to see if the opponent can take something or give check. Calculation mistakes go away when you calculate to the end: what will they reply, and what then.')}</p>
  </div></section>` : ''}
  ${nAll ? `<section class="band"><details class="card moreall"><summary>${L('Подробнее: шахматная ДНК и прогресс', 'More: chess DNA and progress')}</summary>
    <div class="facts">
      <div class="fact"><b>${dna.record.w} · ${dna.record.d} · ${dna.record.l}</b><span>${L('победы · ничьи · поражения', 'wins · draws · losses')}</span></div>
      ${cw[0] >= 5 && cb[0] >= 5 ? `<div class="fact"><b>${pc(cw)}% / ${pc(cb)}%</b><span>${L('очков белыми / чёрными', 'score with white / black')}</span></div>` : ''}
      ${dna.normal[0] >= 50 && sums.some(s => s.opp.time) ? timeFact(dna) : ''}
    </div>
    ${phaseLine.length ? `<p>${L('Серьёзные ошибки', 'Serious mistakes')}: ${phaseLine.join(' · ')}</p>` : ''}
    <h3 class="h">${L('Прогресс', 'Progress')}</h3>${progressHTML(progressView(sums), dna)}
  </details></section>` : ''}
  ${navHTML('mist')}`, () => mistakes());
  navWire();
  document.querySelectorAll('.mkgo').forEach(b => b.onclick = () => free(trainPat(T3[+b.dataset.i]))());
  document.querySelectorAll('.mkall').forEach(d => d.ontoggle = () => { const pan = d.querySelector('.t3p'); if (d.open && !pan.dataset.done) { pan.dataset.done = 1; t3Panel(T3[+d.dataset.i], pan); } });
}

// ---------------- «Задачи»: puzzles from the database and positions from your games ----------------
function puzzles() {
  LASTTAB = 'pz';
  const unseen = unseenCount(), bcp = bcPool();
  const dDone = S.daily && S.daily.date === today() && S.daily.finished;
  shell(`
  <header class="top band"><div><h1 class="pgh">${L('Задачи', 'Puzzles')}</h1>${streakNow() ? `<small class="muted">🔥 ${L(`${streakNow()} ${C.plural(streakNow(), 'день', 'дня', 'дней')} подряд`, `${streakNow()}-day streak`)}</small>` : ''}</div></header>
  <section class="band"><div class="card focus">
    <p class="kicker">${L('Задачи на твои темы', 'Puzzles on your themes')}</p>
    <h2>${L('Новые позиции из базы lichess', 'New positions from the lichess database')}</h2>
    <p class="muted small">${esc(dailyThemes().map(x => (THEME_NAME()[x.theme] || x.theme) + (x.n ? ` (${x.n})` : '')).join(' · '))}</p>
    <div class="pzbar"><label for="pzr" class="muted small">${L('Рейтинг задач', 'Puzzle rating')}</label><select id="pzr">${['auto', 1200, 1400, 1600, 1800, 2000, 2200, 2400].map(v => `<option value="${v}" ${String(S.pzRating || 'auto') === String(v) ? 'selected' : ''}>${v === 'auto' ? L(`авто (~${pzTarget()})`, `auto (~${pzTarget()})`) : v}</option>`).join('')}</select></div>
    <button class="btn big" id="daily">▶ ${dDone ? L('Ещё 5 задач', '5 more puzzles') : L('Решить 5 задач', 'Solve 5 puzzles')}</button>
  </div></section>
  <section class="band"><div class="card">
    <p class="kicker">${L('Из твоих партий', 'From your games')}</p>
    <h2>${L('Позиции, где ты ошибся', 'Positions where you went wrong')}</h2>
    <p class="muted small">${unseen ? L(`Новых и на повтор: ${unseen}`, `New and due: ${unseen}`) : L('Новых позиций нет: сыграй партии и обнови их на главной.', 'No new positions: play games and refresh them on Home.')}</p>
    <div class="row"><button class="btn" id="more" ${unseen ? '' : 'disabled'}>▶ ${L('6 позиций', '6 positions')}</button>${bcp.length >= 3 ? `<button class="btn ghost" id="bc">${L('Проверка перед ходом', 'Blunder check')}</button>` : ''}</div>
  </div></section>
  ${navHTML('pz')}`, () => puzzles());
  navWire();
  $('#pzr').onchange = ev => { S.pzRating = ev.target.value; if (S.daily) S.daily.finished = true; save(); };
  $('#daily').onclick = () => free(dailyPuzzles)(!!dDone);
  if ($('#more')) $('#more').onclick = () => free(extraLesson)();
  if ($('#bc')) $('#bc').onclick = () => free(blunderCheck)();
}

function evidence(it, dna) {
  if (it.cat === 'convert') return L(`${it.k} из ${it.n} ${C.plural(it.n, 'партии', 'партий', 'партий')}, где у тебя был почти выигрыш, не закончились победой.`, `${it.k} of ${it.n} games where you were nearly winning did not end in a win.`);
  if (it.cat === 'time') return L(`С малым временем на часах: ${Math.round(it.rate * 100)}% ходов были ошибками (${it.k} из ${it.n}). С нормальным временем: ${num(Math.round((dna.normal[1] / Math.max(1, dna.normal[0])) * 1000) / 10)}%.`,
    `With little time on the clock: ${Math.round(it.rate * 100)}% of moves were mistakes (${it.k} of ${it.n}). With normal time: ${num(Math.round((dna.normal[1] / Math.max(1, dna.normal[0])) * 1000) / 10)}%.`);
  return L(`Это случилось ${it.k} ${C.plural(it.k, 'раз', 'раза', 'раз')} в ${dna.games} ${C.plural(dna.games, 'партии', 'партиях', 'партиях')}: примерно ${num(it.per10)} на 10 партий.`,
    `This happened ${it.k} ${it.k === 1 ? 'time' : 'times'} in ${dna.games} games: about ${num(it.per10)} per 10 games.`);
}
function timeFact(dna) {
  const it = dna.items.find(i => i.cat === 'time'); if (!it || it.n < 10) return '';
  return `<div class="fact"><b>${Math.round(it.rate * 100)}% / ${Math.round((dna.normal[1] / dna.normal[0]) * 100)}%</b><span>${L('ошибок в цейтноте / с нормальным временем', 'mistakes in time trouble / with normal time')}</span></div>`;
}
function exampleBlock(e) {
  // v69: arrows only (no yellow squares), and each text line starts with the dot of its arrow colour, so the line IS the legend
  const st = C.story(e), lines = [];
  for (const l of st.lines) {
    if (l.c === 'bad') lines.push(`<li class="bad"><b>${L('Твой ход', 'Your move')}:</b> ${esc(SN(e.playedSan || ''))}</li>`);
    else if (l.c === 'opp') lines.push(`<li class="opp">${esc(l.t)}</li>`);
    else if (l.c === 'best' && e.bestSan) lines.push(`<li class="best"><b>${L('Лучше', 'Better')}:</b> ${esc(SN(e.bestSan))}</li>`);
  }
  const url = safeUrl(e.url);
  return `<div class="ex exs">${boardHTML(e.fen, { small: true, flip: e.color === 'b', hl: {}, arrows: st.arrows })}
    <div><p class="exh">${L('Из партии', 'From your game')} ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">vs ${esc(e.opponent)}</a>` : 'vs ' + esc(e.opponent)}</p>
    <ul class="exl">${lines.join('')}</ul></div></div>`;
}

function progressHTML(pv, dna) {
  const cats = (dna.ranked.length ? dna.ranked.map(r => r.cat) : ['hang', 'threat', 'missed']).slice(0, 4);
  const label = { better: [L('Лучше', 'Better'), 'ok'], worse: [L('Внимание', 'Watch out'), 'bad'], same: [L('Пока не ясно', 'Too early to tell'), 'mid'], few: [L('Мало данных', 'Not enough data'), 'mid'] };
  const per10 = (k, g) => g ? num(Math.round((k / g) * 100) / 10) : '–';
  const rows = cats.map(c => {
    const r = pv.cmp[c]; const [t, cls] = label[r.status];
    const nums = c === 'convert' ? L(`${r.k1} из ${r.n1} → ${r.k2} из ${r.n2}`, `${r.k1} of ${r.n1} → ${r.k2} of ${r.n2}`) : L(`${per10(r.k1, r.g1)} → ${per10(r.k2, r.g2)} на 10 партий`, `${per10(r.k1, r.g1)} → ${per10(r.k2, r.g2)} per 10 games`);
    return `<div class="prow"><span>${esc(C.CATS[c].short)}</span><span class="nums">${nums}</span><span class="chip ${cls}">${t}</span></div>`;
  }).join('');
  const lg = S.log || []; const solved = lg.reduce((a, x) => a + x.total, 0), first = lg.reduce((a, x) => a + x.first, 0);
  const head = pv.mode === 'baseline'
    ? `<p class="muted small">${L(`До тренировок → ${pv.n2} новых партий.`, `Before training → ${pv.n2} new games.`)}</p>`
    : `<p class="muted small">${L('Старые → новые партии.', 'Older → newer games.')} ${L(`Сыграй 10 новых партий (сейчас ${pv.sinceBase || 0}) и нажми «Обновить партии».`, `Play 10 new games (now ${pv.sinceBase || 0}) and tap Refresh games.`)}</p>`;
  return head + `<div class="prog">${rows}</div>` +
    `<p class="muted small">${L('«Лучше» и «Внимание» — только если разница не случайна.', '"Better" and "Watch out" show only when the change is not chance.')}</p>` +
    (solved ? `<p>${L(`Уроки: решено ${solved} ${C.plural(solved, 'позиция', 'позиции', 'позиций')}, с первой попытки ${Math.round(first / solved * 100)}%.`, `Lessons: ${solved} ${solved === 1 ? 'position' : 'positions'} solved, ${Math.round(first / solved * 100)}% on the first try.`)}</p>` : '');
}

// ---------------- lessons ----------------
const BOX_DAYS = [0, 1, 3, 7, 21];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const safeUrl = u => (/^https:\/\/(www\.)?(chess\.com|lichess\.org)\//i.test(u || '') ? u : '');
const sess = () => (S.mode === 'extra' && S.extra ? S.extra : S.mode === 'daily' && S.daily ? S.daily : S.mode === 'bc' && S.bc ? S.bc : S.day);
const TIER = () => ({ easy: L('Лёгкая', 'Easy'), medium: L('Средняя', 'Medium'), hard: L('Сложная', 'Hard'), multi: L('Несколько ходов', 'Multi-move') });
// the position before the opponent's last move (to tell a recapture from really winning material)
const PREVFEN = new Map(); const GAMEFENS = new Map(); // parsed once per game
function prevFenOf(e) {
  if (!e.prev || !e.gameId) return null;
  const k = e.gameId + '#' + e.i;
  if (PREVFEN.has(k)) return PREVFEN.get(k);
  let f = null;
  const rec = S.games[e.gameId];
  if (rec && rec.pgn) {
    f = gameOf(e).fens[e.i - 1] || null;
  }
  PREVFEN.set(k, f);
  return f;
}
// the whole game of a mistake (positions, moves), parsed once
function gameOf(e) {
  if (GAMEFENS.has(e.gameId)) return GAMEFENS.get(e.gameId);
  const rec = S.games[e.gameId]; let g = { fens: [], uci: [], san: [] };
  if (rec && rec.pgn) { const p = C.parseGame({ pgn: rec.pgn, url: rec.url, time_class: rec.tc, end_time: rec.end / 1000 }, S.user); if (p) g = { fens: p.fens, uci: p.uci, san: p.san }; }
  GAMEFENS.set(e.gameId, g); return g;
}
function info(e) { if (!e._pi) e._pi = C.puzzleInfo(e.fen, e.pv && e.pv.length ? e.pv : [e.best], e.myMate, prevFenOf(e), e.prev); return e._pi; }
// A clear example: the move cost at least 2 pawns (engine, before vs after the move) and the board is not a bare
// endgame. Lessons and lists start with these, so the first position shows a mistake the player can feel.
const PVAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
function swingOf(e) {
  if (e._sw != null) return e._sw;
  const rec = S.games[e.gameId], ev = rec && rec.ev; let v = 0;
  if (ev && ev[e.i] && ev[e.i + 1]) {
    const cp = s => s.m != null ? (s.m > 0 ? 2000 : -2000) : (s.c || 0);
    v = (cp(ev[e.i]) - cp(ev[e.i + 1])) * (e.color === 'w' ? 1 : -1);
  } else v = (e.lostMat || e.bestGain || 0) * 100;
  return (e._sw = v);
}
function bareEnd(e) { let n = 0; for (const ch of e.fen.split(' ')[0]) if ('nbrqNBRQ'.includes(ch)) n++; return n <= 2; }
function strong(e) { return swingOf(e) >= 200 && !bareEnd(e) && !(e.myMate > 0 && swingOf(e) < 300); }
const byStrong = (a, b) => strong(b) - strong(a);
function multiSteps(e) { const n = Math.ceil(((info(e).lineLen) || 1) / 2); return Math.max(2, Math.min(3, n)); }
const catOf = e => (e.cat === 'other' ? 'other' : e.cat);

// The daily set, ordered by difficulty: 3 easy positions of your most common mistake,
// 2 medium/hard ones of other kinds, then 1 multi-move puzzle from your hardest common mistake.
// Positions due for review (spaced repetition) take the place of easy ones.
// The player's 3 most repeated mistakes that have positions to train on. A proven personal reason goes first.
// ---- material outcome of a line, in plain words (counted to where the exchanges stop) ----
const PV_ = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const ACC_ = () => ({ p: L('пешку', 'a pawn'), n: L('коня', 'a knight'), b: L('слона', 'a bishop'), r: L('ладью', 'a rook'), q: L('ферзя', 'the queen'), k: '' });
// Play a line and cut it where the material settles: the last capture, plus a recapture that follows.
// A line that ends in mate is kept whole. keepAll: no cut (mate lines).
function settleLine(fen, ucis, maxPlies, keepAll) {
  const ch = new Chess(fen), out = [];
  let lastCap = -1;
  for (const u of (ucis || []).slice(0, maxPlies || 10)) {
    if (!keepAll && (lastCap < 0 ? out.length >= 4 : out.length - lastCap > 2)) break;
    let m = null; try { m = ch.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] || undefined }); } catch (err) {}
    if (!m) break;
    out.push({ mv: m, fen: ch.fen() });
    if (m.captured || m.promotion) lastCap = out.length - 1;
    if (ch.isGameOver()) break;
  }
  if (keepAll || (out.length && ch.isCheckmate())) return out;
  return lastCap >= 0 ? out.slice(0, lastCap + 1) : out.slice(0, Math.min(2, out.length));
}
// what `me` lost and won in these moves; equal trades cancel out
function tally(moves, me) {
  const lost = [], won = []; let promo = 0;
  for (const m of moves) { if (m.captured) (m.color === me ? won : lost).push(m.captured); if (m.promotion) promo += (m.color === me ? 1 : -1) * (PV_[m.promotion] - 1); }
  for (let i = lost.length - 1; i >= 0; i--) { const j = won.indexOf(lost[i]); if (j >= 0) { lost.splice(i, 1); won.splice(j, 1); } }
  const sum = a => a.reduce((s, t) => s + PV_[t], 0);
  return { lost, won, net: sum(won) - sum(lost) + promo };
}
function listW(a) {
  const A = ACC_(), pawns = a.filter(t => t === 'p').length;
  const out = a.filter(t => t !== 'p').sort((x, y) => PV_[y] - PV_[x]).map(t => A[t]);
  if (pawns === 1) out.push(A.p); else if (pawns > 1) out.push(L(`${pawns} ${C.plural(pawns, 'пешку', 'пешки', 'пешек')}`, `${pawns} pawns`));
  return out.join(L(' и ', ' and '));
}
const pawnsN = n => L(`${n} ${C.plural(n, 'пешку', 'пешки', 'пешек')}`, `${n} ${n === 1 ? 'pawn' : 'pawns'}`);
function lossWords(t) {
  const n = -t.net;
  if (n <= 0) return L('материал равный, но позиция у соперника лучше.', 'material is level, but the opponent is better.');
  if (t.lost.length && !t.won.length) return L(`ты теряешь ${listW(t.lost)}.`, `you lose ${listW(t.lost)}.`);
  if (t.lost.length) return L(`ты отдаёшь ${listW(t.lost)} за ${listW(t.won)}. У тебя на ${pawnsN(n)} меньше.`, `you give ${listW(t.lost)} for ${listW(t.won)}: ${pawnsN(n)} down.`);
  return L(`у тебя на ${pawnsN(n)} меньше.`, `you are ${pawnsN(n)} down.`);
}
function gainWords(t) {
  const n = t.net;
  if (t.won.length && !t.lost.length) return L(`ты выигрываешь ${listW(t.won)}.`, `you win ${listW(t.won)}.`);
  if (t.won.length && n >= 1) return L(`ты забираешь ${listW(t.won)} за ${listW(t.lost)}. У тебя на ${pawnsN(n)} больше.`, `you take ${listW(t.won)} for ${listW(t.lost)}: ${pawnsN(n)} up.`);
  return L(`у тебя на ${pawnsN(n)} больше.`, `you are ${pawnsN(n)} up.`);
}
const ruleHero = (rule, sm) => `<div class="rulehero${sm ? ' sm' : ''}"><span class="rl">${L('Твоё правило', 'Your rule')}</span><p>${esc(rule)}</p></div>`;
const freeTake = e => !!(e.bestSan && e.bestSan.includes('x') && e.prev && e.best && e.best.slice(2, 4) === e.prev.slice(2, 4));
// The logic of one mistake in one sentence, without chess notation (the board shows the moves).
function plainWhy(e, spoil) {
  // concrete: pieces, squares, the reply. Nothing general: if there is no concrete reason, say nothing.
  // A missed win is not explained before the player looks for the move (spoil=false), the result card says enough.
  if (!spoil && !(e.lostMat >= 2 || e.theirMate > 0)) return '';
  let c = null; try { c = C.causeText ? C.causeText(e) : null; } catch (x) {}
  if (c && c.t) return c.t;
  const NOM = C.NAME_NOM, ACC = C.NAME_ACC;
  if (e.movedDefender) {
    const d = e.movedDefender, fem = d.lost === 'r' || d.lost === 'p';
    return L(`Твой ${NOM[d.piece]} защищал ${ACC[d.lost]}. Он ушёл, и ${NOM[d.lost]} остал${fem ? 'ась' : 'ся'} без защиты.`, `Your ${NOM[d.piece]} was guarding the ${NOM[d.lost]}. It left, and the ${NOM[d.lost]} was unprotected.`);
  }
  if (!(e.lostMat >= 2 || e.theirMate > 0) && e.myMate > 0) return L(`Здесь был мат в ${e.myMate}.`, `There was mate in ${e.myMate}.`);
  if (e.theirMate > 0 && e.reply) return L(`После этого хода у соперника мат: ${SN(e.reply)}.`, `After this move the opponent mates: ${e.reply}.`);
  return '';
}
// The rule for one position: the rule of its repeating pattern first.
function ruleOf(e) {
  const top = topThree().find(x => x.pred(e));
  if (top && top.rule) return top.rule;
  const r = ruleFor(e); if (r) return r;
  if (!/[nbrqNBRQ]/.test(e.fen.split(' ')[0])) return L('В пешечном эндшпиле король — боевая фигура: веди его к пешкам и считай ходы.', 'In pawn endings the king is a fighting piece: walk it to the pawns and count moves.');
  return (C.CATS[e.cat] && C.CATS[e.cat].rule) || C.CATS.tactic.rule;
}

// The player's 3 most repeated mistakes, named as BOARD PATTERNS (chunks a player can learn to spot),
// not as situations ("after a long think"). Each position belongs to one pattern only, so the lists do not overlap.
// A pattern proven to be personal (statistics in core.buildWhy) goes before the plain ones.
const TOP_HABITS = new Set(['movedDefender', 'p_fork', 'p_check', 'p_mate', 'm_free', 'm_mate', 'b_back', 'b_knight', 'b_long', 'b_quiet', 'grab']);
const lossyE = e => e.lostMat >= 2 || e.theirMate > 0;
const PATS = () => [
  { key: 'king', pred: e => e.cat === 'king', t: L('Пропускаешь мат своему королю', 'You allow mate against your king'), rule: C.CATS.king.rule },
  { key: 'fork', pred: e => e.lostMat >= 2 && e.punish === 'fork', t: L('Подставляешь фигуры под вилку', 'You walk into forks'), rule: L('Может одна его фигура бить две мои?', 'Can one of their pieces hit two of mine?') },
  { key: 'md', pred: e => e.lostMat >= 2 && !!e.movedDefender, t: L('Уводишь фигуру, которая защищала другую', 'You move away a piece that was defending another'), rule: L('Кого защищает фигура, которой я хожу?', 'What is the piece I move guarding?') },
  { key: 'chk', pred: e => e.lostMat >= 2 && e.punish === 'check', t: L('Допускаешь шах, после которого теряешь фигуру', 'Your move allows a check that wins your piece'), rule: L('После моего хода: есть у него шах, который бьёт и фигуру?', 'After my move: does he have a check that also hits a piece?') },
  { key: 'hang', pred: e => e.cat === 'hang', t: L('Ставишь фигуру под бой', 'You put pieces where they can be taken'), rule: C.CATS.hang.rule },
  { key: 'threat', pred: e => e.cat === 'threat', t: L('Не замечаешь, что твою фигуру уже атакуют', "You don't notice your piece is already attacked"), rule: C.CATS.threat.rule },
  { key: 'mymate', pred: e => e.cat === 'missed' && e.myMate > 0, t: L('Не видишь свой мат', 'You miss your own mates'), rule: L('Король рядом? Перебери все свои шахи.', 'King nearby? Try all your checks.') },
  { key: 'free', pred: e => e.cat === 'missed' && freeTake(e), t: L('Не забираешь фигуры, которые тебе отдали', "You don't take pieces left for free"), rule: L('Какую его фигуру можно взять даром?', 'Which of his pieces can I take for free?') },
  { key: 'win', pred: e => e.cat === 'missed', t: L('Упускаешь ход, который выигрывает материал', 'You miss moves that win material'), rule: C.CATS.missed.rule },
  { key: 'quiet', pred: e => e.cat === 'tactic' && (e.punish === 'attack' || e.punish === 'quiet'), t: L('Не видишь тихий ход соперника с угрозой', "You miss the opponent's quiet move with a threat"), rule: L('Какой его тихий ход создаёт угрозу?', 'Which quiet move of theirs makes a threat?') },
  { key: 'tactic', pred: e => e.cat === 'tactic', t: L('Не проверяешь ответ соперника на свой ход', "You don't check the opponent's reply to your move"), rule: C.CATS.tactic.rule },
];
// "How to fix it": one habit in plain words for each repeated mistake — when to check, what to look at, what to do.
const FIXK = { 'w:movedDefender': 'md', 'w:p_fork': 'fork', 'w:p_check': 'chk', 'w:p_mate': 'king', 'w:m_free': 'free', 'w:m_mate': 'mymate', 'w:b_quiet': 'quiet', 'w:grab': 'grab' };
const FIXES = () => ({
  hang: L('Перед каждым ходом проверь: может ли соперник съесть фигуру на поле, куда ты идёшь? Если да и защиты нет — ищи другой ход.', 'Before every move: is the square I move to attacked? If it can be taken and nothing defends it, pick another move.'),
  threat: L('После каждого хода соперника спроси: какую мою фигуру он сейчас атакует? Сначала убери или защити её, потом свой план.', 'First look at what their last move attacks. Save the piece, then play your plan.'),
  king: L('Перед ходом найди все его шахи. Нет форточки у короля — сделай её ходом пешки.', 'Before moving, find all their checks. If your king has no air, give it some with a pawn move.'),
  fork: L('Перед ходом: может одна его фигура (чаще конь) бить две мои? Если да — поставь фигуры иначе.', 'Before moving: can one of their pieces (usually a knight) hit two of mine? If yes, place them differently.'),
  md: L('Перед ходом: кого защищает эта фигура? Уйдёт — кто останется без защиты?', 'Before moving: what is this piece guarding? If it leaves, what is left unprotected?'),
  chk: L('После своего хода найди все его шахи. Если шах бьёт и фигуру — не делай этот ход.', 'After your move, find all their checks. If a check also hits a piece, do not play it.'),
  mymate: L('Его король рядом? Перебери все свои шахи, прежде чем ходить.', 'Their king nearby? Try every check you have before you move.'),
  free: L('Каждый ход сначала спроси: какую его фигуру можно взять даром? Потом всё остальное.', 'Every move, first ask: which of their pieces can I take for free? Then everything else.'),
  win: L('Перед ходом перебери все свои шахи и взятия. Один из них часто выигрывает.', 'Before moving, go through all your checks and captures. One of them often wins.'),
  quiet: L('После его хода спроси: что он хочет сделать следующим ходом? Сначала ответь на угрозу.', 'After their move ask: what do they want to do next? Answer the threat first.'),
  tactic: L('Выбрал ход — не делай сразу. 3 секунды: какие у него шахи и взятия после него?', 'Picked a move? Wait 3 seconds: what checks and captures do they have after it?'),
  grab: L('Тебе отдают фигуру? Сначала найди, что он сделает после взятия.', 'Something offered for free? First find what they do after you take.'),
});
const fixOf = t => { const k = FIXK[t.key] || t.key.replace(/^[pw]:/, ''); return FIXES()[k] || (t.rule ? L(`Перед каждым ходом спроси себя: «${t.rule}» Нашёл проблему — ищи другой ход.`, `Before every move ask: "${t.rule}" Found a problem? Pick another move.`) : ''); };
// ---------------- why the rating drops + a personal 7-day plan ----------------
// Rating trend in the time control played most, and which repeated mistake shows up in the lost games.
function eloWhy(T3) {
  const me = (S.user || '').toLowerCase(), hv = (pgn, k) => { const m = pgn.match(new RegExp('\\[' + k + ' "([^"]*)"\\]')); return m ? m[1] : ''; };
  const gs = Object.entries(S.games).filter(([, x]) => x.pgn).map(([id, x]) => {
    const w = hv(x.pgn, 'White').toLowerCase() === me, r = hv(x.pgn, 'Result');
    return { id, tc: x.tc, end: x.end || 0, elo: +hv(x.pgn, w ? 'WhiteElo' : 'BlackElo') || 0, lost: r === (w ? '0-1' : '1-0') };
  });
  const cnt = {}; for (const g of gs) cnt[g.tc] = (cnt[g.tc] || 0) + 1;
  const tc = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0];
  const last = gs.filter(g => g.tc === tc && g.elo).sort((a, b) => a.end - b.end).slice(-30);
  if (last.length < 5) return null;
  const from = last[0].elo, to = last[last.length - 1].elo, lost = last.filter(g => g.lost);
  const evs = lessonEvents(true), ids = new Set(lost.map(g => g.id));
  let best = null;
  const per = {}, allIds = new Set(gs.filter(g => g.lost).map(g => g.id));
  for (const t of T3) { const n = new Set(evs.filter(e => allIds.has(e.gameId) && t.pred(e)).map(e => e.gameId)).size; per[t.key] = n; if (n && (!best || n > best.n)) best = { t, n }; }
  const lostE = evs.filter(e => ids.has(e.gameId)), anyN = new Set(lostE.map(e => e.gameId)).size, techN = new Set(lostE.filter(tech).map(e => e.gameId)).size;
  const tcn = { rapid: L('рапиде', 'rapid'), blitz: L('блице', 'blitz'), bullet: L('пуле', 'bullet'), daily: L('заочных', 'daily') }[tc] || tc;
  return { from, to, n: last.length, tcn, lost: lost.length, best, anyN, techN, per, ids: allIds, lostAll: allIds.size };
}
let T3C = null;
function topThree() {
  const evs = lessonEvents(true);
  const ck = LANG + ':' + S.user + ':' + evs.length + ':' + Object.keys(S.games).length;
  if (T3C && T3C.k === ck) return T3C.v;
  const cands = [];
  for (const w of whyList()) if (w.tier !== 'hint' && TOP_HABITS.has(w.id) && WHY_HIT[w.id]) {
    const h = WHY_HIT[w.id];
    cands.push({ key: 'w:' + w.id, t: w.title, rule: w.rule, pred: /^p_|movedDefender/.test(w.id) ? e => lossyE(e) && h(e) : h });
  }
  for (const p of PATS()) cands.push({ key: 'p:' + p.key, t: p.t, rule: p.rule, pred: p.pred });
  // every position goes to the first pattern that fits it
  const own = new Map();
  for (const e of evs) { const c = cands.find(c => c.pred(e)); if (c) own.set(e.id, c.key); }
  const out = [];
  for (const c of cands) {
    const n = evs.filter(e => own.get(e.id) === c.key).length;
    if (n >= 2) out.push({ key: c.key, title: c.t, n, rule: c.rule, pred: e => own.get(e.id) === c.key });
  }
  const v = out.sort((a, b) => b.n - a.n).slice(0, 3);
  T3C = { k: ck, v };
  return v;
}
// every position of one repeated mistake: the rule, a button to train it, and a clean list (tap a row to solve it).
// No mini boards here: on a phone they were tiny and their captions overlapped.
function t3Panel(t, pan) {
  const list = lessonEvents(true).filter(t.pred).sort((a, b) => byStrong(a, b) || b.date - a.date);
  let shown = 0;
  const row = (e, i) => `<li class="t3r"><button class="t3go" data-id="${esc(e.id)}"><span class="t3n">${i + 1}</span><span class="t3o">vs ${esc(e.opponent || '?')}<small>${esc(fmtDate(e.date))} · ${L('ход', 'move')} ${e.moveNo} · ${e.color === 'w' ? L('белые', 'White') : L('чёрные', 'Black')}</small></span><span class="t3s">${L('Решить', 'Solve')} ›</span></button>${safeUrl(e.url) ? `<a class="t3l" href="${esc(safeUrl(e.url))}" target="_blank" rel="noopener" title="${L('Открыть партию', 'Open the game')}">${L('партия', 'game')} ↗</a>` : ''}</li>`;
  pan.innerHTML = `<p class="muted small">${L(`Позиций: ${list.length}. Нажми на любую, чтобы решить.`, `${list.length} positions. Tap one to solve it.`)}</p>
    <ol class="t3list"></ol><button class="btn ghost" data-k="more" hidden>${L('Показать ещё', 'Show more')}</button>`;
  const ol = pan.querySelector('.t3list'), more = pan.querySelector('[data-k=more]');
  const page = () => { ol.insertAdjacentHTML('beforeend', list.slice(shown, shown + 10).map((e, k) => row(e, shown + k)).join('')); shown = Math.min(list.length, shown + 10); more.hidden = shown >= list.length; };
  page();
  more.onclick = page;
  ol.onclick = ev => { const b = ev.target.closest('.t3go'); const e = b && list.find(x => x.id === b.dataset.id); if (e) trainList([e], t.title); };
}
// ---------------- blunders vs thinking mistakes ----------------
// A technical blunder: the opponent punished it in one move, or you missed a one-move win. It was not hard to see:
// attention was elsewhere. A habit fixes it (Heisman's safety check before every move), not more knowledge.
function tech(e) {
  if (e._tk != null) return e._tk;
  const v = e.cat === 'hang' || e.cat === 'threat' || (e.cat === 'king' && e.theirMate === 1) || e.punish === 'mate1'
    || (e.lostMat >= 2 && e.punish === 'capture') || (e.cat === 'missed' && (e.myMate === 1 || freeTake(e)));
  return (e._tk = !!v);
}
// positions for the blunder check: your move lost material at once, and a safe move existed
const drillable = e => tech(e) && lossyE(e) && !!(e.played && e.best && e.played !== e.best && e.playedSan && e.bestSan);
const bcPool = () => lessonEvents(true).filter(drillable);
// the daily lesson is for thinking mistakes; one-move blunders go to the blunder check (if enough positions are left).
// «Тренировать мои ошибки» keeps all of them.
function lessonPool() { const all = lessonEvents(true); const calc = all.filter(e => !tech(e)); return calc.length >= 6 && bcPool().length >= 3 ? calc : all; }
const calcLessons = () => lessonPool().length < lessonEvents(true).length;

// today's plan: blunder check, lesson, puzzles. Each step is done once a day; the home screen shows the next one.
function planSteps() {
  const t = today(), done = s => !!(s && s.date === t && s.finished);
  const out = [];
  // a step with nothing new and nothing due today is skipped: it would only repeat solved positions
  const bcp = bcPool();
  if (bcp.length >= 3 && (availPos(bcp) || (S.bc && S.bc.date === t))) out.push({ k: 'bc', t: L('Проверка перед ходом', 'Blunder check'), d: L('5 позиций: заметь зевок до хода', '5 positions: spot the blunder before you move'), min: 2, done: done(S.bc), go: blunderCheck });
  if (lessonEvents(true).length && (availPos(lessonPool()) || (S.day && S.day.date === t))) out.push({ k: 'day', t: calcLessons() ? L('Урок: ошибки расчёта', 'Lesson: calculation mistakes') : L('Урок на твои ошибки', 'Lesson on your mistakes'), d: L('6 позиций из твоих партий', '6 positions from your games'), min: 5, done: done(S.day), go: lesson });
  out.push({ k: 'pz', t: L('5 задач на твои темы', '5 puzzles on your themes'), d: L('новые задачи из базы lichess', 'new puzzles from the lichess database'), min: 3, done: done(S.daily), go: () => dailyPuzzles(false) });
  return out;
}
const planNext = () => planSteps().find(s => !s.done);

// ---------------- blunder check (one of two moves is the blunder you played) ----------------
const BCQ = () => [L('Что атакует его последний ход?', 'What does their last move attack?'), L('Что он может бить и чем шаховать после моего хода?', 'After my move, what can they capture or check?'), L('Что мой ход оставляет без защиты?', 'What does my move leave unprotected?')];
const bcQi = e => (e.cat === 'threat' ? 0 : e.movedDefender ? 2 : 1);
function buildBC() {
  const t = today();
  if (S.bc && S.bc.date === t && S.bc.ids.length && !S.bc.finished && S.bc.idx < S.bc.ids.length) return S.bc;
  syncPos();
  const pick = freshFirst(bcPool()).slice(0, 5);
  if (!pick.length) { S.bc = null; return { ids: [] }; }
  S.bc = { date: t, ids: pick.map(e => e.id), meta: {}, order: {}, idx: 0, first: 0, finished: false, isBC: true };
  save();
  return S.bc;
}
function blunderCheck() {
  const b = buildBC();
  if (!b.ids.length) return home(nothingLeft(bcPool()));
  S.mode = 'bc'; save(); bcCard();
}
function bcCard() {
  const day = S.bc;
  const e = allEvents().find(x => x.id === day.ids[day.idx]);
  if (!e || !drillable(e)) { day.idx++; save(); return day.idx < day.ids.length ? bcCard() : finish(); }
  if (!(S.seen && S.seen[e.id])) { markSeen(e.id); save(); }
  day.order = day.order || {};
  if (day.order[e.id] == null) { day.order[e.id] = Math.random() < 0.5 ? 0 : 1; save(); }
  const bad = { uci: e.played, san: e.playedSan, ok: false }, good = { uci: e.best, san: e.bestSan, ok: true };
  const opts = day.order[e.id] ? [good, bad] : [bad, good];
  const flip = e.color === 'b', token = {};
  const alive = () => token === cardToken && $('#bcmsg');
  const hl0 = e.prev ? { [e.prev.slice(0, 2)]: 'last', [e.prev.slice(2, 4)]: 'last' } : {};
  shell(`<header class="top band"><button class="btn ghost" id="back">← ${L('Назад', 'Back')}</button>
    <div class="dots">${day.ids.map((_, i) => `<span class="${i < day.idx ? 'on' : i === day.idx ? 'cur' : ''}"></span>`).join('')}</div></header>
  <section class="band lesson bc">
    <p class="kicker">${L('Проверка перед ходом', 'Blunder check')}</p>
    <h2>${L('Один ход — зевок. Какой сыграешь?', 'One move is a blunder. Which do you play?')}</h2>
    <div class="play"><div class="pcol"><div class="bwrap">${EVBAR.replace('class="evbar"', 'class="evbar" style="visibility:hidden"')}<div id="bd"></div></div></div>
      <div class="side">
        <p class="meta">${L(`Ты <b>${flip ? 'чёрными' : 'белыми'}</b>`, `You are <b>${flip ? 'Black' : 'White'}</b>`)}${e.prevSan ? ' · ' + L('соперник сыграл', 'they played') + ' <b>' + esc(SN(e.prevSan)) + '</b>' : ''}</p>
        <div class="bcopts">${opts.map((o, k) => `<button class="bco ${k ? 'b' : 'a'}" data-k="${k}"><i>${k ? 'B' : 'A'}</i><b>${esc(SN(o.san).replace(/[+#]+$/, ''))}</b></button>`).join('')}</div>
        <div id="bcmsg" class="msg" aria-live="polite"></div>
        <div id="after"></div></div></div>
  </section>`, null);
  cardToken = token;
  $('#back').onclick = () => backTab();
  paintBoard($('#bd'), e.fen, { flip, hl: hl0, arrows: opts.map((o, k) => ({ uci: o.uci, c: k ? 'b' : 'a', lbl: k ? 'B' : 'A' })) });
  let busy = false;
  document.querySelectorAll('.bco').forEach(b => b.onclick = async () => {
    if (busy) return; busy = true;
    const o = opts[+b.dataset.k];
    document.querySelectorAll('.bco').forEach(x => { x.disabled = true; x.classList.add(opts[+x.dataset.k].ok ? 'good' : 'bad'); });
    b.classList.add('pick');
    // the card: a right first answer moves it up, a wrong one brings it back later (same as the lessons)
    const c = S.cards[e.id] || { box: 0, n: 0, ok: 0 };
    const once = !(day.ans && day.ans[e.id]); day.ans = day.ans || {}; day.ans[e.id] = 1;
    if (o.ok && once) day.first++;
    if (c.last !== today()) { answerCard(c, o.ok && once); S.cards[e.id] = c; }
    markSeen(e.id); bumpStreak(); save();
    if (window.RHA) window.RHA.track({ first: o.ok });
    paintBoard($('#bd'), e.fen, { flip, hl: hl0 });
    await slideMove(o.uci, $('#bd'), 450); if (!alive()) return;
    const ch = new Chess(e.fen);
    try { ch.move({ from: o.uci.slice(0, 2), to: o.uci.slice(2, 4), promotion: o.uci[4] || 'q' }); } catch (err) {}
    paintBoard($('#bd'), ch.fen(), { flip, hl: { [o.uci.slice(0, 2)]: 'from', [o.uci.slice(2, 4)]: o.ok ? 'to' : 'bad' } });
    if (!o.ok && e.replyUci) {
      await sleep(350); if (!alive()) return;
      await slideMove(e.replyUci, $('#bd'), 450); if (!alive()) return;
      try { ch.move({ from: e.replyUci.slice(0, 2), to: e.replyUci.slice(2, 4), promotion: e.replyUci[4] || 'q' }); } catch (err) {}
      paintBoard($('#bd'), ch.fen(), { flip, hl: { [e.replyUci.slice(0, 2)]: 'from', [e.replyUci.slice(2, 4)]: 'bad' } });
    }
    const why = plainWhy(e, true), pm = L(SN(e.playedSan), e.playedSan);
    $('#bcmsg').className = 'msg ' + (o.ok ? 'ok' : 'bad');
    $('#bcmsg').innerHTML = o.ok
      ? `<p><b>${L('Верно.', 'Right.')}</b> ${why && !why.includes(pm) ? L(`<b>${esc(pm)}</b> — зевок: `, `<b>${esc(pm)}</b> was the blunder: `) : ''}${esc(why)}</p>`
      : `<p><b>${L('Зевок.', 'Blunder.')}</b> ${why ? esc(why) : L(`Лучше <b>${esc(SN(e.bestSan))}</b>.`, `<b>${esc(e.bestSan)}</b> was better.`)}</p>`;
    $('#after').innerHTML = `<div class="nxbar"><button class="btn big" id="nx">${day.idx + 1 < day.ids.length ? L('Дальше', 'Next') : L('Закончить', 'Finish')}</button></div>`;
    let gone = false;
    const next = () => { if (gone) return; gone = true; day.idx++; save(); day.idx < day.ids.length ? bcCard() : finish(); };
    $('#nx').onclick = next;
    // phone: after the answer a tap on the board = Next (people swipe/tap like reels). Computer: no board click — the button, Enter or →.
    const bd = $('#bd'); if (tapNav()) { bd.classList.add('tapnext'); bd.onclick = next; }
    SEEKEY = ev => { if (!$('#nx') || $('#bd') !== bd) { SEEKEY = null; return; } if (ev.key === 'ArrowRight' || ev.key === 'Enter') { ev.preventDefault(); next(); } };
    $('#nx').focus({ preventScroll: true });
  });
}

// ---------------- positions already done never come back while new ones are left ----------------
// Each position has a card. Solved on the first try: retired, it does not come back.
// Missed: spaced repetition, back after 1, 3, 7 and 21 days; a right answer moves it up a box, a miss sends it to box 1.
// Shown but left without an answer: back the next day. Nothing else comes back, so a list runs out instead of looping.
function usedPos(id) { return !!((S.seen && S.seen[id]) || S.cards[id]); }
function retiredPos(id) { const c = S.cards[id]; return !!c && (c.done || (c.box >= 5)); }
function wrongPos(id) { const c = S.cards[id]; return !!c && !retiredPos(id) && (c.lastOk === false || (c.lastOk === undefined && c.ok < c.n)); }
// due for review today (never twice the same day)
function duePos(id) {
  const c = S.cards[id], t = today();
  if (c) return !retiredPos(id) && (c.last || '') < t && (c.due || '') <= t;
  const s = S.seen && S.seen[id];
  return !!s && s < t;
}
const newPos = id => !usedPos(id);
function dueDate(id) { const c = S.cards[id]; return c ? (c.due || '') : ((S.seen && S.seen[id]) ? addDays(S.seen[id], 1) : ''); }
// the next day a position of this list comes back (none: '')
function nextDue(list) { let d = ''; for (const e of list) { if (retiredPos(e.id) || newPos(e.id)) continue; const x = dueDate(e.id); if (x && (!d || x < d)) d = x; } return d; }
const availPos = list => list.some(e => newPos(e.id) || duePos(e.id));
// a card after one answer. first: right on the first try.
function answerCard(c, first) {
  c.n = (c.n || 0) + 1; if (first) c.ok = (c.ok || 0) + 1; c.lastOk = !!first;
  c.box = first ? (c.box ? c.box + 1 : 5) : 1; // a new position solved at once retires straight away
  if (c.box >= 5) { c.done = 1; c.due = ''; } else { c.done = 0; c.due = addDays(today(), BOX_DAYS[c.box]); }
  c.last = today();
  return c;
}
function posState(id) { return S.cards[id] ? (retiredPos(id) ? 'k' : 'w') : 's'; }
function lastTouch(id) { return (S.cards[id] && S.cards[id].last) || (S.seen && S.seen[id]) || ''; }
function posVal(id) { const c = S.cards[id] || {}; return [c.box || 0, c.due || '', c.last || '']; }
function markSeen(id) {
  S.seen = S.seen || {};
  if (!S.seen[id]) S.seen[id] = today();
  if (window.RHA && window.RHA.markPos) window.RHA.markPos(id, S.seen[id], posState(id), posVal(id));
}
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
// a remote value: seenDate|state|box|due|last|shard|lichessId (older devices wrote only the first two)
function parsePosVal(v) { const f = String(v).split('|'); return { d: f[0], st: f[1], box: +f[2] || 0, due: f[3] || '', last: f[4] || '', sh: f[5] || '', lid: f[6] || '' }; }
// what this account did on another device (signed in): merge it in, the newer answer wins
function mergeRemotePos(map) {
  if (!S || !map || !window.RHA || !window.RHA.posKey) return;
  let ch = false;
  S.seen = S.seen || {};
  for (const e of allEvents()) {
    const v = map[window.RHA.posKey(e.id)]; if (!v) continue;
    const r = parsePosVal(v);
    if (!r.d) continue;
    if (!S.seen[e.id] || r.d < S.seen[e.id]) { S.seen[e.id] = r.d; ch = true; }
    if (r.st !== 'w' && r.st !== 'k') continue;
    const c = S.cards[e.id];
    if (r.last) {
      if (!c || (c.last || '') < r.last) { S.cards[e.id] = { box: r.box || (r.st === 'k' ? 5 : 1), n: (c && c.n || 0) + 1, ok: (c && c.ok || 0) + (r.st === 'k' ? 1 : 0), due: r.due, last: r.last, lastOk: r.st === 'k', done: r.st === 'k' ? 1 : 0 }; ch = true; }
    } else if (!c) { // an old device: date and state only
      S.cards[e.id] = r.st === 'w' ? { box: 1, n: 1, ok: 0, due: addDays(r.d, 1), last: r.d, lastOk: false } : { box: 5, n: 1, ok: 1, due: '', last: r.d, lastOk: true, done: 1 };
      ch = true;
    }
  }
  if (mergeRemotePz(map)) ch = true;
  if (ch) save();
}
function syncPos() { if (window.RHA && window.RHA.pos) mergeRemotePos(window.RHA.pos()); }
function pushAllPos() {
  if (!S || !window.RHA || !window.RHA.markPos) return;
  const ids = new Set([...Object.keys(S.seen || {}), ...Object.keys(S.cards || {})]);
  for (const id of ids) window.RHA.markPos(id, (S.seen && S.seen[id]) || lastTouch(id) || today(), posState(id), posVal(id));
  for (const id of Object.keys(S.pzh || {})) pushPz(id);
}
window.addEventListener('rh:pos', ev => mergeRemotePos(ev.detail));
window.addEventListener('rh:user', () => { syncPos(); pushAllPos(); });
// new first, then the ones due for review (the most overdue first). Solved ones never.
function freshFirst(list) {
  const ord = (a, b) => byStrong(a, b) || info(a).score - info(b).score;
  const fresh = list.filter(e => newPos(e.id)).sort(ord);
  const due = list.filter(e => duePos(e.id)).sort((a, b) => dueDate(a.id) < dueDate(b.id) ? -1 : dueDate(a.id) > dueDate(b.id) ? 1 : 0);
  return fresh.concat(due);
}
// "nothing new": when the next review comes, in words
function nothingLeft(list) {
  const d = nextDue(list);
  const when = !d ? '' : d <= addDays(today(), 1) ? L(' Следующее повторение — завтра.', ' Next review: tomorrow.') : L(` Следующее повторение — ${fmtDay(d)}.`, ` Next review: ${fmtDay(d)}.`);
  return L('Новых позиций нет: всё решено.', 'No new positions: all solved.') + when + L(' Добавь старые партии в «Ещё» или реши задачи из базы.', ' Add older games under «More», or solve puzzles from the database.');
}
function fmtDay(d) { const [y, m, dd] = d.split('-').map(Number); return new Date(y, m - 1, dd).toLocaleDateString(LANG === 'en' ? 'en-GB' : 'ru-RU', { day: 'numeric', month: 'long' }); }
// a lesson from a chosen list of positions (one pattern, or one position)
function trainList(list, title) {
  syncPos();
  const pick = (list.length === 1 ? list : freshFirst(list)).slice(0, 6);
  if (!pick.length) return home(nothingLeft(list));
  // open on a clear example, but never put an old position before a new one
  const nf = pick.filter(e => !usedPos(e.id)).length;
  const k = pick.slice(0, nf || pick.length).findIndex(strong); if (k > 0) pick.unshift(pick.splice(k, 1)[0]);
  const ids = pick.map(e => e.id);
  const meta = Object.fromEntries(pick.map(e => [e.id, { tier: info(e).tier, w: title || '', fresh: !usedPos(e.id) }]));
  S.extra = { date: today(), ids, meta, idx: 0, first: 0, finished: false, extra: true };
  S.mode = 'extra'; save(); card();
}
function pickSet(evs, exclude) {
  const t = today();
  const byId = Object.fromEntries(evs.map(e => [e.id, e]));
  const T = topThree();
  const tag = e => { const x = T.find(x => x.pred(e)); return x ? x.title : ''; };
  const fresh = e => !usedPos(e.id) && !exclude.has(e.id);
  const ord = (a, b) => byStrong(a, b) || info(a).score - info(b).score || b.date - a.date;
  const ids = [], meta = {};
  const add = e => { if (!e || ids.includes(e.id)) return false; ids.push(e.id); meta[e.id] = { tier: info(e).tier, w: tag(e), fresh: !usedPos(e.id) }; return true; };
  // 1) only positions you have not seen: 2 for each of the 3 mistakes, interleaved (A B C A B C)
  const pools = T.map(x => evs.filter(e => x.pred(e) && fresh(e)).sort(ord));
  for (let round = 0; round < 2; round++) pools.forEach(p => add(p.find(e => !ids.includes(e.id))));
  for (const e of evs.filter(fresh).sort(ord)) { if (ids.length >= 6) break; add(e); }
  const nFresh = ids.length;
  // 2) new ones ran out: the positions due for review come back (spaced repetition: 1, 3, 7, 21 days)
  if (ids.length < 6) {
    const back = evs.filter(e => !ids.includes(e.id) && !exclude.has(e.id) && duePos(e.id))
      .sort((a, b) => dueDate(a.id) < dueDate(b.id) ? -1 : dueDate(a.id) > dueDate(b.id) ? 1 : 0);
    for (const e of back) { if (ids.length >= 6) break; add(e); }
  }
  // nothing new and nothing due: the set stays short or empty. A solved position never comes back by itself.
  // the lesson opens on a clear example, but an old position never goes before a new one
  const k = ids.slice(0, nFresh || ids.length).findIndex(id => byId[id] && strong(byId[id])); if (k > 0) ids.unshift(ids.splice(k, 1)[0]);
  return { ids, meta };
}
function buildDay() {
  const t = today();
  if (S.day && S.day.date === t && S.day.ids.length && S.day.meta) return S.day;
  syncPos();
  const { ids, meta } = pickSet(lessonPool(), new Set());
  S.day = { date: t, ids, meta, idx: 0, first: 0, finished: false };
  save();
  return S.day;
}
function buildExtra() {
  const exclude = new Set([...(S.day && S.day.date === today() ? S.day.ids : []), ...(S.extra ? S.extra.ids : [])]);
  syncPos();
  const T = topThree(), all = lessonEvents(true);
  let mine = T.length ? all.filter(e => T.some(x => x.pred(e))) : all;
  // no new positions left on the 3 mistakes: take new ones from any mistake before repeating
  if (!mine.some(e => !usedPos(e.id)) && all.some(e => !usedPos(e.id))) mine = all;
  if (!availPos(mine) && availPos(all)) mine = all;
  let { ids, meta } = pickSet(mine, exclude);
  if (!ids.length) ({ ids, meta } = pickSet(all, exclude));
  S.extra = { date: today(), ids, meta, idx: 0, first: 0, finished: false, extra: true };
  S.mode = 'extra';
  save();
}
function lesson() {
  S.mode = 'day';
  const day = buildDay();
  // today's lesson is done: the next one is made of positions you have not seen, never the same set again
  if (day.finished || day.idx >= day.ids.length) return extraLesson();
  card();
}
function extraLesson() {
  buildExtra();
  if (!S.extra.ids.length) return home(lessonEvents(true).length ? nothingLeft(lessonEvents(true)) : L('Позиций для задач пока нет: разбери ещё партии.', 'No positions for puzzles yet: analyse more games.'));
  card();
}

// ---------------- one position from your own games ----------------
function card() {
  const day = sess();
  const evs = Object.fromEntries(allEvents().map(e => [e.id, e]));
  const e = evs[day.ids[day.idx]];
  if (!e) { day.idx++; return day.idx < day.ids.length ? card() : finish(); }
  // picked as new, but you met it meanwhile elsewhere (training, another device): skip it
  day.shown = day.shown || {};
  const pm = day.meta && day.meta[e.id];
  if (pm && pm.fresh && !day.shown[e.id] && usedPos(e.id)) { day.idx++; save(); return day.idx < day.ids.length ? card() : finish(); }
  day.shown[e.id] = 1;
  if (!(S.seen && S.seen[e.id])) { markSeen(e.id); save(); }
  const m = (day.meta && day.meta[e.id]) || { tier: info(e).tier };
  const review = S.cards[e.id] && S.cards[e.id].last && S.cards[e.id].last < today();
  // 1) WATCH: the board replays your mistake by itself (skipped for reviews: then you recall it yourself)
  day.seen = day.seen || {};
  if (!day.seen[e.id] && !review) return seeStep(e, day, m);
  const myRule = ruleOf(e);
  const cat = C.CATS[e.cat] || { title: L('Найди лучший ход', 'Find the best move'), rule: '' };
  const rec = S.games[e.gameId];
  const evA = rec && rec.ev && rec.ev[e.i + 1];
  const steps = m.tier === 'multi' ? (m.steps || 2) : 1;
  runPuzzle({
    key: e.id, fen: e.fen, flip: e.color === 'b', prev: e.prev, fallbackBest: e.best, fallbackPv: e.pv, steps, total: day.ids.length, idx: day.idx,
    pills: `<span class="pill pat">${esc(m.w || cat.title)}</span>${review ? `<span class="pill soft">${L('Повторение', 'Review')}</span>` : ''}`,
    sub: review ? L('Эту позицию ты уже видел. Вспомни правильный ход.', 'You have seen this one. Recall the right move.') : '',
    ruleTop: myRule,
    compact: true,
    threatSq: e.cat === 'threat' && e.threatened.length ? e.threatened[0].slice(1) : null,
    whyCtx: { playedSan: e.playedSan, wpPlayed: evA ? C.wpFor(evA, e.color) : null, evPlayed: evA || null, color: e.color, theirMate: e.theirMate || 0, lostMat: e.lostMat || 0, lostPiece: e.lostPiece || null, prev: e.prev, prevFen: prevFenOf(e) },
    title: L('Найди ход лучше', 'Find a better move'),
    extraHtml: () => storyHTML(e),
    rule: () => myRule,
    onDone: (ok, first) => {
      const c = S.cards[e.id] || { box: 0, n: 0, ok: 0 };
      if (first) day.first++;
      // a second try on the same day is practice: it must not move the review schedule
      if (c.last === today()) { save(); return L('Повтор для практики.', 'Practice run.'); }
      answerCard(c, first); S.cards[e.id] = c;
      markSeen(e.id); save();
      if (first) return retiredPos(e.id) ? L('Решено ✓ Эта позиция больше не попадётся.', 'Solved ✓ You will not get this one again.')
        : L(`Решено ✓ Ещё одно повторение — ${fmtDay(c.due)}.`, `Solved ✓ One more review on ${fmtDay(c.due)}.`);
      return L(`Вернётся ${c.due <= addDays(today(), 1) ? 'завтра' : fmtDay(c.due)}, чтобы закрепить.`, `Comes back ${c.due <= addDays(today(), 1) ? 'tomorrow' : 'on ' + fmtDay(c.due)} to make it stick.`);
    },
    nextLabel: day.idx + 1 < day.ids.length ? L('Дальше', 'Next') : L('Закончить урок', 'Finish the lesson'),
    onNext: () => { day.idx++; save(); day.idx < day.ids.length ? card() : finish(); },
  });
}

// WATCH step, step by step (like Chess.com Game Review and Lichess "Learn from your mistakes"):
// nothing moves by itself. It opens on the position before the mistake (opponent's last move lit up),
// ▶ shows your move, then the reply, one move per tap; ◀ goes back, also into the game before the mistake.
let SEEKEY = null;
document.addEventListener('keydown', ev => { if (SEEKEY && !ev.altKey && !ev.ctrlKey && !ev.metaKey && !/INPUT|TEXTAREA|SELECT/.test((ev.target && ev.target.tagName) || '')) SEEKEY(ev); });
function seeStep(e, day, m) {
  const token = {};
  const alive = () => token === cardToken && $('#see');
  const flip = e.color === 'b', me = e.color;
  const lossy = !!(e.replyUci && (e.lostMat >= 2 || e.theirMate > 0));
  const rec = S.games[e.gameId];
  const wpBefore = rec && rec.ev && rec.ev[e.i] ? C.wpFor(rec.ev[e.i], me) : null;
  const evB = rec && rec.ev ? rec.ev[e.i] : null, evA = rec && rec.ev ? rec.ev[e.i + 1] : null;
  const c0 = new Chess(e.fen); let myMv = null;
  try { myMv = c0.move({ from: e.played.slice(0, 2), to: e.played.slice(2, 4), promotion: e.played[4] || 'q' }); } catch (err) {}
  const fen1 = c0.fen();
  const pvA = evA && evA.p && evA.p.length ? evA.p : e.replyUci ? [e.replyUci] : [];
  const line = !lossy || !myMv ? [] : e.theirMate > 0 ? settleLine(fen1, pvA, Math.min(7, e.theirMate * 2 - 1), true) : settleLine(fen1, pvA, 10);
  const T = tally([myMv, ...line.map(x => x.mv)].filter(Boolean), me);
  const rule = ruleOf(e);
  const why = plainWhy(e);
  const sideRu = me === 'w' ? 'белые' : 'чёрные', sideEn = me === 'w' ? 'White' : 'Black';
  const resultCard = () => {
    if (!lossy) {
      const g = e.myMate > 0 ? L('мат', 'mate') : e.bestGain >= 1 ? gainRu(e.bestGain) : L('большой перевес', 'a big advantage');
      return `<p class="losscard up"><span>${L('А здесь был ход, который давал', 'There was a move here that gave you')} <b>${esc(g)}</b>.</span></p>`;
    }
    if (e.theirMate > 0) return `<p class="losscard down">${L(`Итог: тебе ставят мат за ${e.theirMate} ${C.plural(e.theirMate, 'ход', 'хода', 'ходов')}.`, `Result: you get mated in ${e.theirMate}.`)}</p>`;
    return `<p class="losscard down">${T.lost[0] ? `<span class="pc ${me}${T.lost.slice().sort((a, b) => PV_[b] - PV_[a])[0]} lossic"></span>` : ''}<span>${L('Итог', 'Result')}: ${esc(lossWords(T))}</span></p>`;
  };
  const who = c => c === me ? L('Ты', 'You') : L('Соперник', 'Opponent');
  const capTag = mv => mv.captured ? ` — <b class="${mv.color === me ? 'pos' : 'neg'}">${mv.color === me ? L('забираешь', 'you take') : L('забирает', 'takes')} ${ACC_()[mv.captured]}</b>` : '';
  const hlMove = (uci, cls) => uci ? { [uci.slice(0, 2)]: cls === 'bad' ? 'from' : 'last', [uci.slice(2, 4)]: cls || 'last' } : {};
  // frames: a few moves of the game before (context), the position before the mistake, your move, the reply line
  const G = gameOf(e); const F = [];
  const sameGame = G.fens[e.i] && G.fens[e.i].split(' ')[0] === e.fen.split(' ')[0];
  if (sameGame) for (let j = Math.max(1, e.i - 4); j < e.i; j++) {
    const mover = G.fens[j - 1].split(' ')[1];
    F.push({ ctx: true, fen: G.fens[j], hl: hlMove(G.uci[j - 1]), uci: G.uci[j - 1], ev: rec && rec.ev ? rec.ev[j] : null,
      txt: `<p class="fcap"><span class="muted">${L('Партия', 'Game')}, ${L('ход', 'move')} ${Math.floor((j - 1) / 2) + 1}.</span> ${who(mover)}: <b>${esc(SN(G.san[j - 1]))}</b></p>` });
  }
  const P0 = F.length;
  F.push({ fen: e.fen, hl: hlMove(e.prev), uci: sameGame && e.i > 0 ? G.uci[e.i - 1] : null, ev: evB,
    txt: `<p class="fcap"><b>${L(`Ход ${e.moveNo}. Ходишь ты`, `Move ${e.moveNo}. Your move`)}</b> (${L(sideRu, sideEn)}${wpBefore != null ? ', ' + esc(chanceWord(wpBefore)) : ''}).${e.prevSan ? ` ${L('Соперник только что сыграл', 'Your opponent just played')} <b>${esc(SN(e.prevSan))}</b>.` : ''}</p>
      <p class="muted small">${L('Посмотри позицию. Дальше — ▶', 'Look at the position. Next: ▶')}</p>` });
  if (myMv) F.push({ fen: fen1, hl: hlMove(e.played, 'bad'), arrows: [{ uci: e.played, c: 'bad' }], uci: e.played, ev: evA, mine: true,
    txt: `<p class="fcap">${L('Ты сыграл', 'You played')} <b class="neg">${esc(SN(myMv.san))}</b>${capTag(myMv)}${lossy ? ' — ' + L('это ошибка.', 'a mistake.') : '.'}</p>` });
  for (const x of line) {
    const lostHere = x.mv.captured && x.mv.color !== me;
    F.push({ fen: x.fen, hl: hlMove(x.mv.from + x.mv.to, lostHere ? 'bad' : 'last'), uci: x.mv.from + x.mv.to + (x.mv.promotion || ''), ev: evA,
      txt: `<p class="fcap">${who(x.mv.color)}: <b>${esc(SN(x.mv.san))}</b>${capTag(x.mv)}</p>` });
  }
  const endTxt = `${resultCard()}${why ? `<p class="whyline">${esc(why)}</p>` : ''}`;
  F[F.length - 1].txt += endTxt;
  F[F.length - 1].end = true;
  const nMain = F.length - P0;
  let cur = P0;
  const sameAsLast = !!m.w && LAST_W === m.w; LAST_W = m.w || null;
  function show(k, anim) {
    if (!alive()) return;
    const f = F[k], prev = cur; cur = k;
    const go = () => {
      if (!alive() || cur !== k) return;
      paintBoard($('#bd'), f.fen, { flip, hl: f.hl, arrows: f.arrows }); if (f.ev) setBar(f.ev, flip);
      $('#txt').innerHTML = f.txt;
      $('#cnt').textContent = f.ctx ? L('партия', 'game') : `${k - P0 + 1}/${nMain}`;
      $('#sprev').disabled = k === 0; $('#snext').disabled = k === F.length - 1;
      $('#see').classList.toggle('st2', k === F.length - 1);
    };
    // a forward step slides the piece first, so the eye follows the move; going back just jumps
    if (anim && k === prev + 1 && f.uci && !reduceMotion()) { paintBoard($('#bd'), F[prev].fen, { flip, hl: F[prev].hl }); slideMove(f.uci, $('#bd'), 260).then(go); }
    else go();
  }
  const step = d => { const k = Math.max(0, Math.min(F.length - 1, cur + d)); if (k !== cur) show(k, d > 0); };
  function explore() {
    if (XP) { xpClose(); $('#xpb').textContent = '🔍 ' + L('Разобрать на доске', 'Explore on the board'); return; }
    const gl = [e.played, ...line.map(x => x.mv.from + x.mv.to + (x.mv.promotion || ''))];
    xpOpen({ fen: e.fen, flip, me, lastMove: e.prev, line: gl, at: Math.max(0, Math.min(gl.length, cur - P0)) });
    $('#xpb').textContent = '✕ ' + L('Закрыть разбор', 'Close');
  }
  shell(`<header class="top band"><button class="btn ghost" id="back">← ${L('Назад', 'Back')}</button>
    <div class="dots">${Array.from({ length: day.ids.length }, (_, i) => `<span class="${i < day.idx ? 'on' : i === day.idx ? 'cur' : ''}"></span>`).join('')}</div></header>
  <section class="band lesson" id="see">
    <div class="intro${sameAsLast ? ' rep' : ''}">${m.w ? `<p class="introk">${L('Твоя ошибка', 'Your mistake')}</p><h2 class="introt">${esc(m.w)}</h2>` : ''}
    ${rule ? ruleHero(rule) : ''}</div>
    <div class="play"><div class="pcol"><div class="bwrap">${EVBAR}<div id="bd"></div></div><div id="xp" class="xpwrap" hidden></div></div>
      <div class="side">
        <div id="txt" class="seetxt" aria-live="polite"></div>
        <p class="meta2 muted small">vs ${esc(e.opponent)}, ${esc(fmtDate(e.date))} · <button class="linkbtn" id="xpb">🔍 ${L('Разобрать на доске', 'Explore on the board')}</button></p>
        <div class="row seenav"><button class="btn ghost navb" id="sprev" aria-label="${L('Назад на ход', 'Previous move')}" title="${L('Назад (←)', 'Back (←)')}">◀</button><span class="cnt" id="cnt"></span><button class="btn navb fwd" id="snext" aria-label="${L('Следующий ход', 'Next move')}" title="${L('Вперёд (→)', 'Next (→)')}">▶</button><button class="btn big" id="nx">${L('Найди ход лучше →', 'Find a better move →')}</button></div></div></div>
  </section>`, null);
  cardToken = token;
  const leave = () => { SEEKEY = null; };
  $('#back').onclick = () => { leave(); backTab(); };
  $('#sprev').onclick = () => step(-1);
  $('#snext').onclick = () => step(1);
  $('#xpb').onclick = explore;
  $('#nx').onclick = () => { leave(); day.seen[e.id] = 1; save(); card(); };
  SEEKEY = ev => { if (!alive()) { SEEKEY = null; return; } if (XP) return; if (ev.key === 'ArrowRight') { ev.preventDefault(); step(1); } else if (ev.key === 'ArrowLeft') { ev.preventDefault(); step(-1); } };
  // phone: tap the right/left half of the board = next/previous move. Computer: only ◀ ▶ and the arrow keys.
  if (tapNav()) $('#bd').onclick = ev => { const r = $('#bd').getBoundingClientRect(); step(ev.clientX > r.left + r.width / 2 ? 1 : -1); };
  day.seen = day.seen || {};
  show(P0, false);
}
const chanceWord = wp => wp >= 85 ? L('ты выигрываешь', 'you are winning') : wp >= 62 ? L('у тебя лучше', 'you are better') : wp >= 38 ? L('примерно равно', 'about equal') : wp >= 15 ? L('у тебя хуже', 'you are worse') : L('ты проигрываешь', 'you are losing');
const gainRu = n => n >= 8 ? L('выигрыш ферзя', 'winning a queen') : n >= 5 ? L('выигрыш ладьи', 'winning a rook') : n >= 3 ? L('выигрыш фигуры', 'winning a piece') : n === 2 ? L('выигрыш двух пешек', 'winning two pawns') : L('выигрыш пешки', 'winning a pawn');
const fmtSec = x => (Math.round(x * 10) / 10).toString().replace('.', LANG === 'en' ? '.' : ',');

function oppEyes(e, day) {
  let fenA;
  try { const c = new Chess(e.fen); c.move({ from: e.played.slice(0, 2), to: e.played.slice(2, 4), promotion: e.played[4] || 'q' }); fenA = c.fen(); }
  catch (err) { day.pre[e.id] = 1; return card(); }
  const t = e.think != null ? L(` за ${String(e.think).replace('.', ',')} сек`, ` in ${e.think} s`) : '';
  runPuzzle({
    key: e.id + '#opp', fen: fenA, flip: e.color === 'b', prev: e.played, fallbackBest: e.replyUci, steps: 1, total: day.ids.length, idx: day.idx,
    title: L('Шаг 1. Посмотри глазами соперника', 'Step 1. See it through your opponent\'s eyes'),
    pills: `<span class="pill">${L('Твоя ошибка из партии', 'Your own mistake')}</span>`,
    sub: L(`vs ${esc(e.opponent)}, ${esc(fmtDate(e.date))}, ход ${e.moveNo}. Ты сыграл <b>${esc(e.playedSan)}</b>${t}. Теперь ход соперника: <b>найди, как он тебя наказывает</b>.`,
           `vs ${esc(e.opponent)}, ${esc(fmtDate(e.date))}, move ${e.moveNo}. You played <b>${esc(e.playedSan)}</b>${t}. Now it is your opponent's move: <b>find how they punish it</b>.`),
    whyCtx: { oppView: true }, oppView: true,
    extraHtml: () => {
      return storyHTML(e, { noBoard: true, skip: ['best'] })
        + `<p class="muted">${L('Этот ход ты не увидел в партии. Теперь вернёмся на ход назад и найдём, что надо было сыграть.', 'You did not see this move in the game. Now go one move back and find what you should have played.')}</p>`;
    },
    onDone: () => '',
    nextLabel: L('Шаг 2 →', 'Step 2 →'),
    onNext: () => { day.pre[e.id] = 1; save(); card(); },
  });
}

// ---------------- the puzzle player (own positions and new puzzles) ----------------
let cardToken = null;
let LAST_W = null; // the pattern of the previous lesson screen: a repeat is shown smaller
// Slide a piece from one square to another on the board inside `root`, then resolve.
const reduceMotion = () => window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
function slideMove(uci, root, ms) {
  ms = ms == null ? 170 : ms;
  const box = (root || document).querySelector('.board');
  if (!box || reduceMotion()) return Promise.resolve();
  const a = box.querySelector(`[data-sq="${uci.slice(0, 2)}"]`), b = box.querySelector(`[data-sq="${uci.slice(2, 4)}"]`);
  const pc = a && a.querySelector('.pc');
  if (!pc || !b) return Promise.resolve();
  const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
  // keep .pc absolutely positioned (making it 'relative' collapsed it to 0×0: the piece vanished mid-move)
  a.style.zIndex = 6; pc.style.transition = `transform ${ms}ms cubic-bezier(.3,.7,.4,1)`;
  void pc.offsetWidth;
  pc.style.transform = `translate(${rb.left - ra.left}px,${rb.top - ra.top}px)`;
  return new Promise(r => setTimeout(() => {
    // land the piece in its new square, so the next redraw has nothing to flash
    pc.style.transition = 'none'; pc.style.transform = ''; a.style.zIndex = '';
    const old = b.querySelector('.pc'); if (old) old.remove();
    b.appendChild(pc); r();
  }, ms));
}
// Redraw a board in place: only squares that changed are touched (no flicker between moves).
function paintBoard(el, fen, o) {
  const cur = el.querySelector('.board');
  if (!cur || cur.dataset.flip !== String(!!o.flip)) { el.innerHTML = boardHTML(fen, o); return; }
  const tmp = document.createElement('div'); tmp.innerHTML = boardHTML(fen, o);
  const nb = tmp.firstElementChild;
  const olds = cur.querySelectorAll('.sq'), news = nb.querySelectorAll('.sq');
  for (let k = 0; k < news.length; k++) {
    const a = olds[k], b = news[k];
    if (a.className !== b.className) a.className = b.className;
    a.setAttribute('aria-label', b.getAttribute('aria-label'));
    const pa = a.querySelector('.pc'), pb = b.querySelector('.pc');
    if (pa && pb && pa.className === pb.className) { pa.removeAttribute('style'); continue; }
    if (pa) pa.remove();
    if (pb) a.appendChild(pb);
  }
  const oa = cur.querySelector('svg.arrows'), na = nb.querySelector('svg.arrows');
  if (oa) oa.remove(); if (na) cur.appendChild(na);
}
async function runPuzzle(P) {
  const token = {};
  // v72: the stored line from the game analysis lets a lesson go on (replies, next steps) before the engine is up
  const pv0 = P.fallbackPv && P.fallbackBest && P.fallbackPv[0] && P.fallbackPv[0].slice(0, 4) === P.fallbackBest.slice(0, 4) ? P.fallbackPv.slice() : null;
  const st = { fen: P.fen, last: P.prev, step: 0, tries: 0, hint: false, firstOk: true, sel: null, busy: true, done: false, played: [], lines0: null, best: null, bestWp: null, pv: pv0, oppSan: null };
  const alive = () => token === cardToken && $('#msg');
  shell(`
  <header class="top band"><button class="btn ghost" id="back">← ${L('Назад', 'Back')}</button>
    ${P.topHtml ? P.topHtml() : `<div class="dots" aria-label="${L(`Позиция ${P.idx + 1} из ${P.total}`, `Position ${P.idx + 1} of ${P.total}`)}">${Array.from({ length: P.total }, (_, i) => `<span class="${i < P.idx ? 'on' : i === P.idx ? 'cur' : ''}"></span>`).join('')}</div>`}</header>
  <section class="band lesson">
    ${P.ruleTop ? ruleHero(P.ruleTop, true) : ''}
    <div class="lesson-head">${P.pills}</div>
    <h2>${P.title || `${P.flip ? L('Чёрные', 'Black') : L('Белые', 'White')}: ${P.steps > 1 ? L(`${P.steps} лучших хода подряд`, `best ${P.steps} moves in a row`) : L('найди лучший ход', 'find the best move')}`}</h2>
    ${P.sub ? `<p class="muted">${P.sub}</p>` : ''}
    <div class="play"><div class="pcol"><div class="bwrap">${P.noEngine ? EVBAR.replace('class="evbar"', 'class="evbar" style="visibility:hidden"') : EVBAR}<div id="bd"></div></div><div id="xp" class="xpwrap" hidden></div></div>
      <div class="side"><div id="msg" class="msg" role="status" aria-live="polite">${L('Твой ход: нажми или перетащи фигуру.', 'Your move: tap or drag a piece.')}</div>
        ${P.steps > 1 ? `<div class="stepbar" id="stepbar">${Array.from({ length: P.steps }, (_, i) => `<span class="${i === 0 ? 'cur' : ''}"></span>`).join('')}</div>` : ''}
        <div class="row"><button class="btn ghost" id="hint" disabled>${L('Подсказка', 'Hint')}</button><button class="btn ghost" id="show" disabled>${L('Показать ответ', 'Show answer')}</button></div>
        <div id="after"></div></div></div>
  </section>`, null); // a language switch must not restart the puzzle; the next card uses the new language
  cardToken = token;
  // switching language mid-puzzle relabels the buttons; the texts of this card follow on the next one
  rerender = () => { if ($('#back')) $('#back').textContent = '← ' + L('Назад', 'Back'); if ($('#hint')) $('#hint').textContent = L('Подсказка', 'Hint'); if ($('#show')) $('#show').textContent = L('Показать ответ', 'Show answer'); };
  $('#back').onclick = () => (P.onBack ? P.onBack() : backTab());
  const hlLast = () => (st.last ? { [st.last.slice(0, 2)]: 'last', [st.last.slice(2, 4)]: 'last' } : {});
  const draw = extra => {
    if (!$('#bd')) return;
    const ch = new Chess(st.fen); const hl = { ...hlLast(), ...(extra || {}) };
    if (st.sel) { hl[st.sel] = 'sel'; for (const mv of ch.moves({ square: st.sel, verbose: true })) hl[mv.to] = (hl[mv.to] ? hl[mv.to] + ' ' : '') + (mv.captured ? 'cap' : 'dot'); }
    paintBoard($('#bd'), st.fen, { flip: P.flip, hl });
  };
  const say = (html, cls) => { const m = $('#msg'); if (!m) return; m.className = 'msg ' + (cls || ''); m.innerHTML = html; };
  const buttons = on => { if ($('#hint')) { $('#hint').disabled = !on; $('#show').disabled = !on; } };
  const stepbar = () => { const b = $('#stepbar'); if (b) [...b.children].forEach((s, i) => { s.className = i < st.step ? 'on' : i === st.step ? 'cur' : ''; }); };
  const slide = (uci, ms) => slideMove(uci, $('#bd'), ms);
  const apply = uci => { const ch = new Chess(st.fen); const mv = ch.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || 'q' }); st.fen = ch.fen(); st.last = uci; st.played.push(uci); return mv; };
  draw();
  // always talk to the live engine (a crashed one is replaced by getEngine)
  const eng = { get ready() { return getEngine().ready; }, analyse: (f, o) => getEngine().analyse(f, o) };
  // Limits for what a person waits on. A puzzle with a known solution never waits for the engine at all;
  // otherwise a search stops after `ms`, and if the engine is still starting or busy, the screen goes on without it.
  const QUICK = { step0: 1500, reply: 1000, check: 1500, finish: 1500, slack: 1500 };
  const quickAnalyse = (f, o, ms) => within(eng.analyse(f, Object.assign({ token, ms }, o)), ms + QUICK.slack, { lines: [], late: true });
  let engUp = false;
  // v72: wait for the engine to be up (up to `waitMs`), then search. It used to give up on an engine that was not up
  // within 3 s, for the whole step: on a phone (or while games were being analysed) that was the usual case, and then
  // a lesson stopped after one move, other good moves counted as wrong and nothing was explained.
  // The board stays live meanwhile; only a move that needs the engine's verdict waits for it.
  async function engineSearch(f, o, ms, waitMs) {
    if (P.noEngine) return { lines: [] };
    // wait for the engine; if it dies while starting, wait for its replacement (same total limit)
    const until = performance.now() + waitMs;
    let up = false;
    for (let k = 0; k < 3 && !up; k++) {
      const left = until - performance.now(); if (left <= 0) break;
      const e = getEngine();
      up = await within(e.ready.then(() => true, () => false), left, false);
      if (!up && !e.dead) break; // still starting: out of time
    }
    dbg('search up=' + up + ' alive=' + !!alive());
    if (!up || !alive()) return { lines: [], late: true };
    engUp = true;
    let r = await quickAnalyse(f, o, ms);
    dbg('search got ' + r.lines.length + (r.late ? ' late' : '') + (r.stale ? ' stale' : '') + (r.failed ? ' failed' : ''));
    // the engine was replaced or busy with an older search: one more try
    if (alive() && !r.lines.length && (r.late || r.failed)) r = await quickAnalyse(f, o, ms);
    return r;
  }
  if (!P.noEngine) eng.ready.then(() => { engUp = true; }, () => {}); // warm up in the background

  // v69: the board is live at once. The engine looks for the best move in the background;
  // only a move that is not the known best waits for it (and says so after a moment).
  function startStep() {
    st.busy = false; st.tries = 0; st.hintStage = 0; st.hintHl = null;
    const myStep = st.step;
    const onPv = st.pv && st.played.every((u, i) => st.pv[i] && st.pv[i].slice(0, 4) === u.slice(0, 4)) && st.pv[st.played.length];
    if (P.solution) {
      st.best = P.solution[st.step * 2]; st.bestP = Promise.resolve();
      // v72: puzzles from the database showed an empty eval bar (Stockfish looked dead): fill it in the background
      if (st.step === 0 && !P.noEngine && !st.bar0) engineSearch(st.fen, { nodes: 150000, multipv: 1, newgame: true }, 1200, 20000).then(r => {
        const L0 = r.lines[0]; if (!L0 || !alive() || st.bar0) return;
        st.bar0 = whiteScore(P.fen, L0); if (st.step === 0 && !st.busy && !st.done) setBar(st.bar0, P.flip);
      }, () => {});
    }
    else if (st.step > 0 && onPv) { st.best = st.pv[st.played.length]; st.bestP = Promise.resolve(); }
    else {
      st.best = st.step === 0 ? (P.fallbackBest || null) : null; // the stored best move answers at once
      st.bestWp = null;
      st.bestP = (async () => {
        try {
          const r = await engineSearch(st.fen, { nodes: 200000, multipv: st.step === 0 ? 2 : 1, newgame: st.step === 0 }, st.step === 0 ? QUICK.step0 : QUICK.reply, 15000);
          if (!alive() || st.step !== myStep) return;
          const L0 = r.lines[0];
          if (st.step === 0) st.lines0 = r.lines;
          if (L0 && L0.pv[0]) { st.best = L0.pv[0]; st.pv = st.played.concat(L0.pv); st.bestWp = wpOf(L0); }
          if (st.step === 0 && L0) { st.bar0 = whiteScore(st.fen, L0); setBar(st.bar0, P.flip); }
        } catch (err) {}
      })();
      st.bestP.then(() => { if (alive() && st.step === myStep && !st.busy && !st.done && !st.best) finish(); });
    }
    if (!alive()) return;
    buttons(true); stepbar(); draw(st.hintHl);
    say(st.step === 0 ? L('Твой ход: нажми или перетащи фигуру.', 'Your move: tap or drag a piece.')
      : L(`Соперник: <b>${esc(st.oppSan || '')}</b>. Твой ход ${st.step + 1}/${P.steps}.`, `Opponent: <b>${esc(st.oppSan || '')}</b>. Your move ${st.step + 1}/${P.steps}.`), st.step ? 'ok' : '');
  }
  // wait for the engine's answer to this step; the words appear only if it takes longer than a moment
  async function waitBest(words) {
    if (!st.bestP) return;
    let said = false; const t = setTimeout(() => { if (alive()) { said = true; say(words); } }, 450);
    try { await st.bestP; } catch (e) {}
    clearTimeout(t); return said;
  }
  async function opponentReply() {
    let rep = null;
    const onPv = st.pv && st.played.every((u, i) => st.pv[i] && st.pv[i].slice(0, 4) === u.slice(0, 4)) && st.pv[st.played.length];
    if (P.solution) rep = P.solution[st.step * 2 - 1];
    else if (onPv) rep = st.pv[st.played.length];
    else {
      const t = setTimeout(() => { if (alive()) say(L('Соперник думает…', 'Your opponent is thinking…'), 'ok'); }, 600);
      try { const r = await engineSearch(st.fen, { nodes: 120000, multipv: 1 }, QUICK.reply, 12000); rep = r.lines[0] && r.lines[0].pv[0]; } catch (err) {}
      clearTimeout(t);
    }
    if (!rep || !alive()) return false;
    await sleep(400);
    if (!alive()) return false;
    await slide(rep, 450);
    if (!alive()) return false;
    let mv; try { mv = apply(rep); } catch (e) { return false; }
    draw(); st.oppSan = mv.san;
    return true;
  }
  async function accept(uci, slid, shown) {
    st.busy = true; st.lastShown = shown ? uci : null;
    if (!slid) { await slide(uci, shown ? 750 : undefined); if (!alive()) return; }
    let mv; try { mv = apply(uci); } catch (e) { return finish(); }
    st.sel = null; draw();
    st.step++; stepbar();
    const ch = new Chess(st.fen);
    const solEnd = P.solution && st.step * 2 - 1 >= P.solution.length;
    if (st.step >= P.steps || ch.isGameOver() || solEnd) return finish();
    st.busy = true; buttons(false);
    if (shown) { draw(); setArrows($('#bd'), [{ uci, c: 'best' }], P.flip); await sleep(1600); if (!alive()) return; } // let the shown move sink in before the reply
    const ok = await opponentReply();
    if (!alive()) return;
    if (!ok || new Chess(st.fen).isGameOver()) return finish();
    return startStep();
  }
  async function showRefutation(uci, pv, mate, slid, sAfter) {
    st.busy = true; buttons(false);
    const f0 = st.fen, last0 = st.last;
    const ch = new Chess(f0); const me = ch.turn();
    if (!slid) { await slide(uci); if (!alive()) return false; }
    let mv; try { mv = ch.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || 'q' }); } catch (err) { mv = null; }
    if (!mv) { st.busy = false; return true; }
    paintBoard($('#bd'), ch.fen(), { flip: P.flip, hl: { [mv.from]: 'from', [mv.to]: 'bad' } }); setBar(sAfter, P.flip);
    const isMate = mate != null && mate > 0; // the line is from the opponent's side: positive = they mate
    const line = settleLine(ch.fen(), pv, isMate ? Math.min(7, mate * 2 - 1) : 10, isMate);
    const items = [];
    const item = m => { const mine = m.color === me; const tag = m.captured ? ` — <b class="${mine ? 'pos' : 'neg'}">${mine ? L('забираешь', 'you take') : L('забирает', 'takes')} ${ACC_()[m.captured]}</b>` : ''; return `<li class="${mine ? 'me' : 'opp'}"><b>${mine ? L('ты', 'you') : L('соперник', 'opponent')}:</b> ${esc(SN(m.san))}${tag}</li>`; };
    items.push(item(mv));
    const show = tail => say(`<b>${L('Смотри, что будет дальше:', 'Watch what happens next:')}</b><ol class="seq">${items.join('')}</ol>${tail || ''}`, 'bad');
    show();
    for (const x of line) {
      await sleep(750); if (!alive()) return false;
      await slideMove(x.mv.from + x.mv.to, $('#bd'), 700); if (!alive()) return false;
      const lost = x.mv.captured && x.mv.color !== me;
      paintBoard($('#bd'), x.fen, { flip: P.flip, hl: { [x.mv.from]: 'last', [x.mv.to]: lost ? 'bad' : 'last' } });
      items.push(item(x.mv)); show();
    }
    const T = tally([mv, ...line.map(x => x.mv)], me);
    const res = isMate ? L(`Итог: тебе ставят мат за ${mate} ${C.plural(mate, 'ход', 'хода', 'ходов')}.`, `Result: you get mated in ${mate}.`)
      : L('Итог: ', 'Result: ') + (T.net < 0 ? lossWords(T) : L('материал равный, но позиция у соперника лучше, чем после правильного хода.', 'material is level, but the opponent is better off than after the right move.'));
    show(`<p class="losscard down">${esc(res)}</p><button class="btn big" id="retry">↺ ${L('Попробовать ещё раз', 'Try again')}</button><button class="btn ghost xpbtn" id="xpr">🔍 ${L('Разобрать на доске', 'Explore on the board')}</button>`);
    const xr = $('#xpr');
    if (xr) xr.onclick = () => {
      if (XP) { xpClose(); xr.textContent = '🔍 ' + L('Разобрать на доске', 'Explore on the board'); return; }
      xpOpen({ fen: f0, flip: P.flip, me, lastMove: last0, line: [uci].concat(pv), at: items.length });
      xr.textContent = '✕ ' + L('Закрыть разбор', 'Close');
    };
    const b = $('#retry'); if (b) { b.scrollIntoView({ block: 'nearest', behavior: reduceMotion() ? 'auto' : 'smooth' }); await new Promise(r => { b.onclick = r; }); }
    xpClose();
    if (!alive()) return false;
    st.fen = f0; st.last = last0; st.sel = null; draw(st.hintHl); setBar(st.bar0, P.flip); st.busy = false; buttons(true);
    return true;
  }
  async function judge(uci, san, slid) {
    st.tries++;
    const same = (a, b) => a.slice(0, 4) === b.slice(0, 4) && (a[4] || '') === (b[4] || (a[4] ? 'q' : ''));
    if (!st.best || (!same(uci, st.best) && !P.solution && st.bestWp == null)) {
      st.busy = true; await waitBest(L('Проверяю ход…', 'Checking your move…')); st.busy = false;
      if (!alive()) return;
      if (!st.best) { say(L(`Ход <b>${esc(SN(san))}</b>.`, `Move <b>${esc(san)}</b>.`), 'ok'); return accept(uci, slid); } // no engine and nothing stored: the move stands
    }
    let good = same(uci, st.best), refute = '', refPv = null, refMate = null, refS = null;
    if (!good) {
      const ch = new Chess(st.fen); ch.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || 'q' });
      if (ch.isCheckmate()) good = true;
      else if (!P.noEngine && (P.solution || st.bestWp != null)) { // v74: a database puzzle also waits for the engine to explain the miss
        st.busy = true; const ckT = setTimeout(() => { if (alive()) say(L('Проверяю ход…', 'Checking your move…')); }, 450);
        try { const r = await engineSearch(ch.fen(), { nodes: 120000, multipv: 1 }, QUICK.check, P.solution ? 8000 : 10000); const wp = r.lines[0] ? 100 - wpOf(r.lines[0]) : 0; good = !P.solution && !!r.lines[0] && wp >= st.bestWp - 4;
          if (!good && r.lines[0] && r.lines[0].pv[0]) { const rs = C.uciToSan(ch.fen(), r.lines[0].pv[0]); if (rs) refute = rs; refPv = r.lines[0].pv.slice(0, 12); refMate = r.lines[0].mate; refS = whiteScore(ch.fen(), r.lines[0]); } } catch (err) {}
        clearTimeout(ckT); st.busy = false;
        if (!alive()) return;
      }
    }
    if (good) {
      say(uci.slice(0, 4) === st.best.slice(0, 4) ? L(`<b>Да! ${esc(san)}</b> — лучший ход.`, `<b>Yes! ${esc(san)}</b> is the best move.`) : L(`<b>${esc(san)} — тоже отличный ход!</b>`, `<b>${esc(san)} is a great move too!</b>`), 'ok');
      return accept(uci, slid);
    }
    st.firstOk = false;
    // show WHY it is bad: the board plays the punishment, then puts the position back
    if (refPv && refPv.length) { const ok = await showRefutation(uci, refPv, refMate, slid, refS); if (!ok || !alive()) return; refute = ''; }
    // 1st miss: just try again; 2nd miss: the next hint; 3rd miss: the answer
    const rf = refute ? L(` Соперник ответит <b>${esc(refute)}</b>.`, ` Your opponent answers <b>${esc(refute)}</b>.`) : '';
    if (st.tries === 1) { say(L(`«${esc(SN(san))}» — не лучший ход.`, `"${esc(SN(san))}" is not the best move.`) + rf + L(' Попробуй ещё раз.', ' Try again.'), 'bad'); draw(st.hintHl); }
    else if (st.tries === 2 && st.hintStage < 2) giveHint(L(`«${esc(SN(san))}» — снова не то.`, `"${esc(SN(san))}" is not it either.`) + rf + '<br>');
    else showStep();
  }
  // The idea behind the best move, in words, without giving the move away.
  function ideaText() {
    const t = st.step === 0 ? P.threatSq : null;
    if (t) return { hl: { [t]: 'hint' }, text: L(`Подсказка: твоя фигура на <b>${t}</b> под ударом. Спаси её или ответь сильнее.`, `Hint: your piece on <b>${t}</b> is under attack. Save it, or answer with something stronger.`) };
    const pv = P.solution ? P.solution.slice(st.step * 2) : st.pv ? st.pv.slice(st.played.length) : [st.best];
    const mt = st.step === 0 && st.lines0 && st.lines0[0] ? st.lines0[0].mate : null;
    let pi = null; try { pi = C.puzzleInfo(st.fen, pv, mt, st.step === 0 ? (P.whyCtx && P.whyCtx.prevFen) : null, st.step === 0 ? P.prev : null); } catch (e) {}
    const m = pi ? pi.motif : 'quiet';
    if (m === 'quiet' && !/[nbrqNBRQ]/.test(st.fen.split(' ')[0])) return { hl: null, text: L('Подсказка: это пешечный эндшпиль. Сосчитай ходы: кто первым дойдёт до пешек или до поля превращения? Король здесь — боевая фигура.', 'Hint: this is a pawn ending. Count the moves: who reaches the pawns or the promotion square first? The king is a fighting piece here.') };
    const T2 = {
      mate1: L('Здесь есть мат в один ход. Проверь все шахи.', 'There is mate in one here. Check every check.'),
      mate: L('Король соперника в опасности: начни с хода, который не даёт ему передышки (шах или угроза мата).', "The enemy king is in danger: start with a move that gives no time to breathe (a check or a mate threat)."),
      capture: L('Можно выиграть материал. Посмотри на все взятия: что стоит без защиты?', 'You can win material. Look at every capture: what is undefended?'),
      save: L('Одна из твоих фигур в опасности. Сначала разберись с этим.', 'One of your pieces is in danger. Deal with that first.'),
      check: L('Начни с шаха: он заставит соперника ответить, и откроется что-то ещё.', 'Start with a check: it forces a reply, and then something else opens up.'),
      fork: L('Найди ход, который нападает сразу на две цели.', 'Find a move that attacks two targets at once.'),
      attack: L('Нападай: какой ход создаёт угрозу, на которую соперник обязан ответить?', 'Attack: which move creates a threat your opponent must answer?'),
      recapture: L('Соперник только что взял. Сначала проверь, можно ли забрать обратно, и чем лучше.', 'Your opponent just captured. First check whether you can take back, and with what.'),
      quiet: L('Здесь главное — не взятие и не шах. Спроси себя: что угрожает соперник и какая моя фигура стоит хуже всех?', 'The key here is not a capture or a check. Ask yourself: what is my opponent threatening, and which of my pieces is worst placed?'),
    };
    return { hl: null, text: L('Подсказка: ', 'Hint: ') + (T2[m] || T2.quiet) };
  }
  async function giveHint(pre) {
    pre = pre || '';
    if (st.done || st.busy) return;
    if (!st.best) { st.busy = true; await waitBest(L('Ищу подсказку…', 'Finding a hint…')); st.busy = false; if (!alive() || !st.best) return; }
    st.hint = true;
    const from = st.best.slice(0, 2);
    if (!st.hintStage) { const it = ideaText(); st.hintHl = it.hl; say(pre + it.text, pre ? 'bad' : ''); st.hintStage = 1; }
    else if (st.hintStage === 1) { st.hintHl = { [from]: 'hint' }; say(pre + L(`Подсказка: ходить нужно фигурой на <b>${from}</b>.`, `Hint: move the piece on <b>${from}</b>.`), pre ? 'bad' : ''); st.hintStage = 2; }
    else return showStep();
    draw(st.hintHl);
  }
  async function showStep() {
    if (st.done || st.busy) return;
    if (!st.best) { st.busy = true; await waitBest(L('Ищу лучший ход…', 'Finding the best move…')); st.busy = false; if (!alive() || !st.best) return; }
    st.firstOk = false; st.shown = true;
    const san = C.uciToSan(st.fen, st.best);
    say(L(`Лучший ход: <b>${esc(san)}</b>.`, `Best move: <b>${esc(san)}</b>.`), 'mid');
    st.busy = true; buttons(false);
    // v64: the answer is shown, not flown: arrow + both squares first, then a slow slide, and it stays on the board
    draw({ [st.best.slice(0, 2)]: 'hint', [st.best.slice(2, 4)]: 'hint' }); setArrows($('#bd'), [{ uci: st.best, c: 'best' }], P.flip);
    await sleep(1300);
    if (!alive()) return;
    return accept(st.best, false, true);
  }
  // After the answer: the board plays the best line on by itself, so you SEE what the move wins.
  // pre-play the best line: what it wins (material, mate), cut where the material stops changing
  function lineFacts(L0) {
    const V = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
    const ch = new Chess(P.fen), me = ch.turn();
    const mv = []; let bal = 0; const bals = [];
    for (const u of L0.pv.slice(0, 7)) { let m; try { m = ch.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] || undefined }); } catch (e) { break; } if (!m) break; if (m.captured) bal += (m.color === me ? 1 : -1) * V[m.captured]; mv.push(m); bals.push(bal); if (ch.isGameOver()) break; }
    let cut = mv.length;
    const mate = L0.mate != null && L0.mate > 0 && ch.isCheckmate();
    if (!mate) { let last = -1; for (let i = 0; i < bals.length; i++) if (i === 0 ? bals[0] !== 0 : bals[i] !== bals[i - 1]) last = i; cut = last >= 0 ? last + 1 : Math.min(4, mv.length); }
    const shown = mv.slice(0, cut), net = cut ? bals[cut - 1] : 0;
    const won = shown.filter(m => m.color === me && m.captured).map(m => m.captured).sort((a, b) => V[b] - V[a])[0];
    return { me, shown, net, won, mate, V, check: !!(mv[0] && /[+#]/.test(mv[0].san)) };
  }
  // one line: WHY the best move is better (material / king safety / safety of a piece / threat / position)
  function reasonLine(L0, why) {
    const ACC = { p: L('пешку', 'a pawn'), n: L('коня', 'a knight'), b: L('слона', 'a bishop'), r: L('ладью', 'a rook'), q: L('ферзя', 'the queen') };
    const F = lineFacts(L0), x = P.whyCtx || {}, w = (why || []).join(' ');
    const tag = (ru, en, txt) => `<b>${L(ru, en)}</b> — ${txt}`;
    if (L0.mate != null && L0.mate > 0) return tag('Мат', 'Mate', L0.mate === 1 ? L('сразу, король соперника не уходит.', 'right away, the king has no escape.') : L(`за ${L0.mate} ${C.plural(L0.mate, 'ход', 'хода', 'ходов')}, что бы соперник ни делал.`, `in ${L0.mate}, whatever the opponent does.`));
    if (x.theirMate > 0) return tag('Безопасность короля', 'King safety', L(`твой ход в партии пропускал мат за ${x.theirMate}.`, `your game move allowed mate in ${x.theirMate}.`));
    if (F.net >= 1) return tag('Материал', 'Material', L(`выигрываешь ${F.won && F.V[F.won] >= F.net - 1 ? ACC[F.won] : `${F.net} ${C.plural(F.net, 'очко', 'очка', 'очков')}`}.`, `you win ${F.won && F.V[F.won] >= F.net - 1 ? ACC[F.won] : F.net + ' points'}.`));
    const save = w.match(/(уводит [а-яё]+ из-под удара|защищает [а-яё]+ на [a-h][1-8])|(moves your attacked [a-z]+ to safety|protects your [a-z]+ on [a-h][1-8])/);
    if (save) return tag('Безопасность фигур', 'Piece safety', save[0] + '.');
    if (x.lostMat >= 2) return tag('Материал', 'Material', L(`не теряешь ${x.lostPiece ? ACC[x.lostPiece] : 'материал'}, как в партии.`, `you keep ${x.lostPiece ? ACC[x.lostPiece] : 'material'} you lost in the game.`));
    const thr = w.match(/(нападает сразу на две фигуры[^.]*|нападает на [а-яё]+ соперника на [a-h][1-8])|(attacks two pieces at once[^.]*|attacks the opponent's [a-z]+ on [a-h][1-8])/);
    if (thr) return tag('Угроза', 'Threat', thr[0] + '.');
    if (F.check) return tag('Инициатива', 'Initiative', L('шах: соперник обязан отвечать, а ты ведёшь игру.', 'check: the opponent must respond and you lead.'));
    return tag('Позиция', 'Position', L('материал не меняется, но фигуры стоят лучше — это видно по оценке.', 'no material changes, but your pieces stand better — see the eval.'));
  }
  // numbers instead of words: eval after the right move vs after the game move (for the player)
  function evalLine(L0) {
    const me = new Chess(P.fen).turn(), sB = whiteScore(P.fen, L0), x = P.whyCtx || {};
    return `${L('Оценка после правильного хода', 'Eval after the right move')}: <b>${fmtEval(sB, me)}</b>` + (x.evPlayed ? `, ${L('в партии было', 'in the game it was')}: <b class="neg">${fmtEval(x.evPlayed, me)}</b>` : '') + ` <span class="muted small">(${L('плюс = в твою пользу', 'plus = good for you')})</span>`;
  }
  // what the right move gets you, in words: the material once the exchanges stop (no notation)
  function resultHTML(L0) {
    const me = new Chess(P.fen).turn(), x = P.whyCtx || {};
    const mate = L0.mate != null && L0.mate > 0;
    const line = settleLine(P.fen, L0.pv, mate ? Math.min(9, L0.mate * 2 - 1) : 10, mate);
    const mvs = line.map(y => y.mv);
    // taking back what the opponent just took is not "winning" it
    let recap = false;
    if (x.prevFen && P.prev && mvs[0] && mvs[0].captured) { try { const pm = new Chess(x.prevFen).move({ from: P.prev.slice(0, 2), to: P.prev.slice(2, 4), promotion: P.prev[4] || undefined }); if (pm && pm.captured && pm.to === mvs[0].to) { mvs.unshift(pm); recap = true; } } catch (err) {} }
    const T = tally(mvs, me);
    const up = s => s ? s[0].toUpperCase() + s.slice(1) : s;
    const txt = mate ? (L0.mate === 1 ? L('Мат!', 'Checkmate!') : L(`Мат за ${L0.mate} ${C.plural(L0.mate, 'ход', 'хода', 'ходов')}, что бы соперник ни делал.`, `Mate in ${L0.mate}, whatever the opponent does.`))
      : T.net >= 1 ? up(gainWords(T))
      : recap && T.net === 0 ? L('Ты забираешь фигуру обратно, материал равный.', 'You take the piece back, material is level.')
      : x.theirMate > 0 ? L('Ты не получаешь мат, как в партии.', 'You avoid the mate you got in the game.')
      : x.lostMat >= 2 ? L('Ты ничего не теряешь. В партии здесь ушёл материал.', 'You lose nothing. In the game you lost material here.')
      : T.net < 0 ? L('Ты отдаёшь материал, но получаешь сильную позицию.', 'You give up material, but get a strong position.')
      : L('Материал не меняется, но позиция становится лучше.', 'Material stays level, but your position gets better.');
    return `<p class="losscard up">${esc(txt)}</p>`;
  }
  // for "More": the line in notation and the engine numbers
  function detailHTML(L0) {
    const mate = L0.mate != null && L0.mate > 0;
    const line = settleLine(P.fen, L0.pv, mate ? Math.min(9, L0.mate * 2 - 1) : 10, mate);
    return `${line.length ? `<p class="small"><b>${esc(line.map(y => SN(y.mv.san)).join(' '))}</b></p>` : ''}<p class="muted small">${evalLine(L0)}</p>`;
  }
  async function playBest(L0) {
    const box = $('#bline'); if (!box) return;
    const F = lineFacts(L0), me = F.me, shown = F.shown, net = F.net, won = F.won, mate = F.mate, V = F.V;
    if (!shown.length) return;
    const ACC = { p: L('пешку', 'a pawn'), n: L('коня', 'a knight'), b: L('слона', 'a bishop'), r: L('ладью', 'a rook'), q: L('ферзя', 'the queen') };
    const res = (mate ? L('Итог: мат! 🎯', 'Result: checkmate! 🎯')
      : net >= 1 ? L(`Итог: ты выигрываешь ${won && V[won] >= net - 1 ? ACC[won] : `материал (+${net})`}.`, `Result: you win ${won && V[won] >= net - 1 ? ACC[won] : `material (+${net})`}.`)
      : net < 0 ? L('Итог: ты отдаёшь немного материала, но позиция лучше.', 'Result: you give up some material, but the position is better.')
      : L('Итог: ты ничего не теряешь.', 'Result: you lose nothing.')) + `<br><span class="small">${evalLine(L0)}</span>`;
    const items = [];
    const render = tail => { box.innerHTML = `<p class="exh">${L('Что этот ход даёт:', 'What this move gets you:')}</p><ol class="seq">${items.join('')}</ol>${tail || ''}`; };
    async function run() {
      items.length = 0; render(); if ($('#bagain')) $('#bagain').disabled = true;
      const c = new Chess(P.fen);
      paintBoard($('#bd'), P.fen, { flip: P.flip, hl: {} });
      for (const m of shown) {
        await sleep(items.length ? 900 : 500); if (!alive()) return;
        await slideMove(m.from + m.to, $('#bd'), 700); if (!alive()) return;
        c.move(m.san);
        const mine = m.color === me;
        const tag = m.captured ? (mine ? ` — <b class="pos">${L('забираешь', 'you take')} ${ACC[m.captured]}</b>` : ` — <b class="neg">${L('забирает', 'takes')} ${ACC[m.captured]}</b>`) : '';
        items.push(`<li class="${mine ? 'me' : 'opp'}"><b>${mine ? L('ты', 'you') : L('соперник', 'opponent')}:</b> ${esc(SN(m.san))}${tag}</li>`);
        paintBoard($('#bd'), c.fen(), { flip: P.flip, hl: { [m.from]: 'last', [m.to]: m.captured && mine ? 'to' : 'last' } });
        render();
      }
      render(`<p class="losscard up">${res}</p><button class="btn ghost" id="bagain">↺ ${L('Показать ещё раз', 'Show again')}</button>`);
      $('#bagain').onclick = run;
    }
    st.busy = true; await sleep(300); await run(); st.busy = false;
  }
  async function finish() {
    st.done = true; buttons(false); stepbar();
    if ($('#hint')) $('#hint').parentElement.style.display = 'none'; // nothing left to hint: give the space to the explanation
    if (!st.lines0 && !P.noEngine) { try { const r = await engineSearch(P.fen, { nodes: 200000, multipv: 2 }, QUICK.finish, 4000); if (r.lines.length) st.lines0 = r.lines; } catch (err) {} }
    if (!alive()) return;
    const first = st.firstOk && !st.hint;
    const note = P.onDone(st.firstOk, first);
    const lines = (st.lines0 && st.lines0.length ? st.lines0 : null) || (P.solution ? [{ cp: null, mate: P.mateIn || null, pv: P.solution, fb: true }] : P.fallbackBest ? [{ cp: 0, mate: null, pv: pv0 || [P.fallbackBest], fb: true }] : null);
    const bestSan = (lines && lines[0] ? C.uciToSan(P.fen, lines[0].pv[0]) : '') || (st.played[0] ? C.uciToSan(P.fen, st.played[0]) : '');
    const why = st.lines0 && st.lines0.length ? C.whyBest(P.fen, st.lines0, P.whyCtx || {}) : [];
    const pi = lines && lines[0] ? C.puzzleInfo(P.fen, lines[0].pv, lines[0].mate, P.whyCtx && P.whyCtx.prevFen, P.prev) : null;
    if (P.steps > 1 || st.played.length > 1) say(st.firstOk ? L('<b>Отлично, вся комбинация найдена!</b>', '<b>Great, you found the whole sequence!</b>') : L('Комбинация показана до конца.', 'The whole sequence is shown.'), st.firstOk ? 'ok' : 'mid');
    // phone focus mode: the board keeps its size and place; the free analysis board opens only on request
    const phone = document.body.classList.contains('focus') && matchMedia('(max-width:700px)').matches;
    const hint2 = phone ? '' : `<p class="muted small">${L('Доска свободна: ходи сам за обе стороны, ◀ ▶ — шаг по линии, под доской — оценка Stockfish.', 'The board is free: move for both sides, ◀ ▶ step through the line, Stockfish evaluates live.')}</p>`;
    const moreHTML = `<details class="more"><summary>${L('Подробнее', 'More')}</summary>
        ${lines && lines[0] && !lines[0].fb && !P.noEngine ? detailHTML(lines[0]) : ''}
        ${why.length ? `<ul class="whyl">${why.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
        ${pi ? `<p class="muted small">${L('Тема', 'Theme')}: <b>${esc(C.motifName(pi.motif))}</b></p>` : ''}
        ${P.extraHtml ? P.extraHtml() : ''}
        ${hint2}
        ${note ? `<p class="muted small">${note}</p>` : ''}</details>`;
    if ($('#msg')) $('#msg').style.display = 'none';
    const rule = P.compact && P.rule && !(phone && $('.lesson > .rulehero')) ? P.rule() : '';
    if (rule && $('.lesson > .rulehero')) $('.lesson > .rulehero').remove(); // the rule moves down into the answer, first
    $('#after').innerHTML = `<div class="explain compact">
      ${rule ? ruleHero(rule) : ''}
      <p class="verdict">${first ? '✅ ' : ''}${P.oppView ? L('Сильнейший ход соперника', "Opponent's strongest move") : L('Лучший ход', 'Best move')}: <b>${esc(SN(bestSan))}</b></p>
      ${lines && lines[0] ? resultHTML(lines[0]) : ''}
      <button class="btn big" id="next">${P.nextLabel}</button>
      ${(phone || st.lastShown) && !P.noEngine ? `<button class="btn ghost xpbtn" id="xpo">🔍 ${L('Разобрать на доске', 'Explore on the board')}</button>` : ''}
      ${moreHTML}</div>`;
    rerender = null;
    $('#next').onclick = () => P.onNext();
    if (lines && lines[0] && lines[0].pv && !lines[0].fb && !P.noEngine) setBar(whiteScore(P.fen, lines[0]), P.flip); // v72: no fake 0.0 when the engine had no answer
    // the board turns into a free analysis board: continue the game yourself, step the best line, live Stockfish
    const solved = !st.shown && st.played.length;
    const xline = solved ? st.played.slice() : (lines && lines[0] ? lines[0].pv.slice(0, 10) : st.played.slice());
    const openXp = () => xpOpen({ fen: P.fen, flip: P.flip, me: new Chess(P.fen).turn(), lastMove: P.prev, line: xline, at: solved ? st.played.length : 0 });
    // v64: a shown answer stays on the board with its arrow; the free board opens only on «Разобрать»
    if (st.lastShown) { const u = st.lastShown; draw({ [u.slice(0, 2)]: 'last', [u.slice(2, 4)]: 'last' }); setArrows($('#bd'), [{ uci: u, c: 'best' }], P.flip); }
    if (!phone && !P.noEngine && !st.lastShown) openXp();
    else if ($('#xpo')) $('#xpo').onclick = () => {
      if (XP) { xpClose(); $('#xpo').textContent = '🔍 ' + L('Разобрать на доске', 'Explore on the board'); return; }
      openXp(); $('#xpo').textContent = '✕ ' + L('Закрыть разбор', 'Close');
    };
    $('#next').focus({ preventScroll: true });
    bumpStreak();
    if (window.RHA) window.RHA.track({ first: !!first && !st.shown });
  }

  const tryMove = async (from, to, slid) => {
    if (st.busy || st.done || !alive()) return;
    const ch = new Chess(st.fen);
    const cands = ch.moves({ square: from, verbose: true }).filter(m => m.to === to);
    st.sel = null;
    if (!cands.length) { draw(st.hintHl); return; }
    // promotions: the expected piece if this is the solution square, otherwise a queen
    const want = st.best && st.best.slice(0, 4) === from + to && st.best[4] ? st.best[4] : 'q';
    const mv = cands.find(m => !m.promotion || m.promotion === want) || cands[0];
    await judge(mv.from + mv.to + (mv.promotion || ''), mv.san, slid);
  };
  const canDrag = sq => { if (st.busy || st.done) return false; const ch = new Chess(st.fen); const p = ch.get(sq); return !!p && p.color === ch.turn(); };
  dragBoard($('#bd'), { canDrag, drop: (f, t) => tryMove(f, t, true) });
  $('#bd').onclick = async ev => {
    if (Date.now() - ($('#bd')._dragged || 0) < 350) return;
    const b = ev.target.closest('[data-sq]'); if (!b || st.busy || st.done) return;
    const sq = b.dataset.sq; const ch = new Chess(st.fen); const p = ch.get(sq);
    if (p && p.color === ch.turn()) { st.sel = sq; draw(st.hintHl); return; }
    if (!st.sel) return;
    await tryMove(st.sel, sq);
  };
  $('#hint').onclick = () => giveHint('');
  $('#show').onclick = () => showStep();
  startStep();
}
// ---- evaluation bar + numbers ----
// engine line (score for the side to move) -> {c, m} from White's point of view, like the stored game evals
function whiteScore(fen, L0) { if (!L0) return null; const sg = fen.split(' ')[1] === 'b' ? -1 : 1; return { c: L0.cp != null ? L0.cp * sg : null, m: L0.mate != null ? L0.mate * sg : null }; }
// "+1.2" / "-0.4" / "0.0" / "M3" for a color (default White)
function fmtEval(s, color) {
  if (!s) return '—';
  const sg = color === 'b' ? -1 : 1;
  if (s.m != null) { const m = s.m * sg; return (m > 0 ? '' : '−') + 'M' + Math.abs(m); }
  const v = Math.round((s.c || 0) * sg / 10) / 10;
  return v === 0 ? '0.0' : (v > 0 ? '+' : '−') + Math.abs(v).toFixed(1);
}
const EVBAR = '<div class="evbar" id="evb" aria-label="eval"><i></i><b></b></div>';
function setBar(s, flip) {
  const el = $('#evb'); if (!el || !s) return;
  const w = s.m != null ? (s.m > 0 ? 100 : 0) : C.wpFor(s, 'w');
  el.classList.toggle('flip', !!flip);
  el.querySelector('i').style.height = Math.max(3, Math.min(97, w)) + '%';
  const b = el.querySelector('b'); b.textContent = fmtEval(s, 'w'); b.className = w >= 50 ? 'w' : 'k';
}
function wpOf(L0) {
  // engine line, score from the side to move's point of view
  if (L0.mate != null) return L0.mate > 0 ? 100 : 0;
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * L0.cp)) - 1);
}

// ---------------- daily new puzzles (lichess puzzle database, CC0) ----------------
// New positions every day, on the same themes as your own mistakes.
const THEMES = {
  // defensive themes for mistakes that are about what the OPPONENT can do to you
  hang: ['defensiveMove'], tactic: ['defensiveMove', 'fork', 'pin', 'defensiveMove', 'intermezzo'], threat: ['defensiveMove', 'intermezzo'],
  missed: ['fork', 'hangingPiece', 'discoveredAttack', 'pin'], king: ['defensiveMove'],
  convert: ['endgame', 'crushing'], time: ['short'], other: ['advantage'],
};
const THEME_NAME = () => ({ hangingPiece: L('висящая фигура', 'hanging piece'), fork: L('вилка', 'fork'), pin: L('связка', 'pin'), skewer: L('сквозной удар', 'skewer'), discoveredAttack: L('вскрытое нападение', 'discovered attack'), defensiveMove: L('защита', 'defence'), intermezzo: L('промежуточный ход', 'in-between move'), mateIn1: L('мат в 1', 'mate in 1'), mateIn2: L('мат в 2', 'mate in 2'), exposedKing: L('атака на короля', 'exposed king'), capturingDefender: L('уничтожение защитника', 'removing the defender'), quietMove: L('тихий ход', 'quiet move'), endgame: L('эндшпиль', 'endgame'), crushing: L('реализация перевеса', 'converting an advantage'), short: L('быстрая тактика', 'quick tactic'), advantage: L('выигрыш позиции', 'gaining the advantage') });
// The moves you MISSED in your own games, by motif -> lichess puzzle themes. Counted from your positions,
// so the daily puzzles drill exactly the patterns you keep missing.
const MOTIF_THEME = { fork: 'fork', capture: 'hangingPiece', mate1: 'mateIn1', mate: 'mateIn2', save: 'defensiveMove', check: 'exposedKing', attack: 'discoveredAttack', recapture: 'capturingDefender', quiet: 'quietMove' };
function dailyThemes() {
  const cnt = {};
  for (const e of lessonEvents(true)) {
    let m = null; try { m = info(e).motif; } catch (err) {}
    const th = MOTIF_THEME[m]; if (th) cnt[th] = (cnt[th] || 0) + 1;
    if (e.cat === 'hang' || e.cat === 'threat' || e.cat === 'tactic') cnt.defensiveMove = (cnt.defensiveMove || 0) + 0.5;
  }
  const top = Object.entries(cnt).filter(([, n]) => n >= 1).sort((x, y) => y[1] - x[1]).slice(0, 4).map(([theme, n]) => ({ theme, n: Math.round(n), themes: [theme] }));
  return top.length ? top : [{ theme: 'fork', n: 0, themes: ['fork'] }, { theme: 'hangingPiece', n: 0, themes: ['hangingPiece'] }];
}
const PZ_LEVELS = [['easiest', -600], ['easier', -300], ['normal', 0], ['harder', 300], ['hardest', 600]];
function pzTarget() {
  const v = S.pzRating;
  if (v && v !== 'auto') return +v;
  const e = myElo() || 1500;
  return Math.max(1400, Math.min(2400, Math.round((e + 150) / 50) * 50));
}
function myElo() {
  // rating in the time control the player uses most (blitz and rapid ratings can differ a lot)
  const gs = Object.values(S.games).filter(x => x.pgn);
  const cnt = {}; for (const x of gs) cnt[x.tc] = (cnt[x.tc] || 0) + 1;
  const tc = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0];
  const g = gs.filter(x => x.tc === tc).sort((a, b) => (b.end || 0) - (a.end || 0))[0];
  if (!g) return null;
  const p = C.parseGame({ pgn: g.pgn, url: g.url, time_class: g.tc, end_time: g.end / 1000 }, S.user);
  return p && p.myElo;
}
// lichess levels are relative to ~1500 for a guest: pick the closest level
const pzLevel = target => PZ_LEVELS.slice().sort((x, y) => Math.abs(1500 + x[1] - target) - Math.abs(1500 + y[1] - target))[0][0];
// a lichess puzzle (game moves up to the puzzle + solution) as the board needs it, or null if the moves don't parse
function pzFrom(id, pgn, solution, rating, themes, theme) {
  const ch = new Chess(); let last = null;
  try { for (const san of pgn.split(/\s+/).filter(Boolean)) { const mv = ch.move(san); last = mv.from + mv.to + (mv.promotion || ''); } } catch (e) { return null; }
  return { id, fen: ch.fen(), prev: last, prevSan: pgn.split(/\s+/).pop(), solution, rating: +rating || null, themes, theme };
}
// ---- database puzzles: history per account, never the same puzzle twice while new ones are left ----
// S.pzh[id] = { d: first shown, st: 's' shown | 'w' missed, to review | 'k' solved, box, due, last, sh: shard }.
// Signed in, every entry also goes to Firestore (users/{uid}.pos, key = hash of 'L:'+id), so another device knows it.
// Missed puzzles come back after 1, 3, 7, 21 days (same boxes as your own positions); solved ones never.
function pzRec(id) { return (S.pzh || {})[id]; }
function pzUsed(id) { return !!pzRec(id) || (S.seenPz || []).includes(id); }
function pushPz(id) {
  const r = pzRec(id); if (!r || !window.RHA || !window.RHA.markPos) return;
  window.RHA.markPos('L:' + id, r.d, r.st, [r.box || 0, r.due || '', r.last || '', r.sh || '', id]);
}
function markPzShown(pz) {
  S.pzh = S.pzh || {};
  if (S.pzh[pz.id]) return;
  S.pzh[pz.id] = { d: today(), st: 's', box: 0, due: '', last: '', sh: pz.sh || '' };
  pushPz(pz.id); save();
}
function answerPz(pz, first) {
  S.pzh = S.pzh || {}; S.pzData = S.pzData || {};
  const r = S.pzh[pz.id] || (S.pzh[pz.id] = { d: today(), st: 's', box: 0, sh: pz.sh || '' });
  if (r.last === today()) return; // a second try the same day is practice
  answerCard(r, first);
  r.st = r.done ? 'k' : 'w';
  if (r.done) delete S.pzData[pz.id];
  else S.pzData[pz.id] = { id: pz.id, fen: pz.fen, prev: pz.prev, prevSan: pz.prevSan, solution: pz.solution, rating: pz.rating, themes: pz.themes, theme: pz.theme, sh: pz.sh || '' };
  pushPz(pz.id); save();
}
// the history this account wrote on another device
function mergeRemotePz(map) {
  let ch = false; S.pzh = S.pzh || {};
  for (const v of Object.values(map || {})) {
    const r = parsePosVal(v); if (!r.lid) continue;
    const l = S.pzh[r.lid];
    if (!l || (r.last && (l.last || '') < r.last)) { S.pzh[r.lid] = { d: (l && l.d && l.d < r.d) ? l.d : r.d, st: r.st, box: r.box, due: r.due, last: r.last, sh: r.sh }; ch = true; }
  }
  return ch;
}
// puzzle shards: a sample of the lichess puzzle database (CC0) in /pz/<theme>/<band>.json, built by tools/pzdb.py.
// About 150 puzzles per theme for every 100 rating points, so there are thousands of new puzzles near any rating.
const PZSH = {};
function pzShard(theme, band) {
  const k = theme + '/' + band;
  if (!PZSH[k]) PZSH[k] = fetch('/pz/' + k + '.json').then(r => r.ok ? r.json() : []).catch(() => { delete PZSH[k]; return []; });
  return PZSH[k];
}
function pzFromRow(row, theme, sh) {
  const [id, fen, moves, rating, themes] = row;
  const mv = String(moves).split(' ');
  let m = null; const ch = new Chess();
  try { ch.load(fen); m = ch.move({ from: mv[0].slice(0, 2), to: mv[0].slice(2, 4), promotion: mv[0][4] || undefined }); } catch (e) { return null; }
  if (!m || mv.length < 2) return null;
  return { id, fen: ch.fen(), prev: mv[0], prevSan: m.san, solution: mv.slice(1), rating: +rating || null, themes: String(themes || '').split(' ').filter(Boolean), theme, sh };
}
// n new puzzles of a theme near the target rating: the closest band first, then the bands around it
async function pickDb(theme, target, n, exclude, ok) {
  const out = [], base = Math.floor(target / 100) * 100;
  for (const off of [0, 100, -100, 200, -200, 300, -300, 400, -400]) {
    const b = base + off; if (b < 600 || b > 2800) continue;
    const rows = await pzShard(theme, b);
    const cand = shuffle(rows.filter(r => !pzUsed(r[0]) && !exclude.has(r[0])));
    for (const r of cand) {
      const pz = pzFromRow(r, theme, theme + '/' + b);
      if (!pz || (ok && !ok(pz))) continue;
      out.push(pz); exclude.add(pz.id);
      if (out.length >= n) return out;
    }
  }
  return out;
}
// missed puzzles due for review today (from this device, or from the shard another device named)
async function duePz(n) {
  const t = today(), out = [];
  const due = Object.entries(S.pzh || {}).filter(([, r]) => r.st === 'w' && (r.due || '') <= t && (r.last || '') < t).sort((a, b) => (a[1].due || '') < (b[1].due || '') ? -1 : 1);
  for (const [id, r] of due) {
    if (out.length >= n) break;
    let pz = (S.pzData || {})[id];
    if (!pz && r.sh) { const [th, b] = r.sh.split('/'); const row = (await pzShard(th, +b)).find(x => x[0] === id); if (row) pz = pzFromRow(row, th, r.sh); }
    if (pz) out.push(Object.assign({}, pz, { review: true }));
  }
  return out;
}
async function fetchPuzzle(theme, target, skip, tries) {
  // pick the closest level, then keep puzzles near the target rating
  const lv = pzLevel(target);
  let best = null;
  const n = tries || 7;
  for (let k = 0; k < n; k++) {
    const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 15000);
    let j;
    try {
      const r = await fetch(`https://lichess.org/api/puzzle/next?angle=${encodeURIComponent(theme)}&difficulty=${lv}`, { headers: { Accept: 'application/json' }, signal: ac.signal });
      if (r.status === 429) { await sleep(1500); continue; }
      if (!r.ok) throw new Error('puzzles' + r.status);
      j = await r.json();
    } catch (err) { if (k >= Math.min(2, n - 1) && !best) throw err; continue; } finally { clearTimeout(tm); }
    if (pzUsed(j.puzzle.id) || (skip || []).includes(j.puzzle.id)) continue;
    const pz = pzFrom(j.puzzle.id, j.game.pgn, j.puzzle.solution, j.puzzle.rating, j.puzzle.themes, theme);
    if (!pz) continue;
    const d = Math.abs((pz.rating || 1500) - target);
    if (!best || d < best.d) best = { pz, d };
    if (d <= 150) break;
  }
  return best && best.pz;
}
async function dailyPuzzles(more) {
  const t = today();
  if (!more && S.daily && S.daily.date === t && S.daily.items.length && !S.daily.finished) { S.mode = 'daily'; return dailyCard(); }
  loadingScreen(); setLoad(0.3, L('Подбираю задачи…', 'Picking puzzles…'), L(`Рейтинг ~${pzTarget()}, темы твоих ошибок.`, `Rating ~${pzTarget()}, your mistake themes.`));
  try {
    syncPos();
    const plan = dailyThemes(), target = pzTarget();
    // 1) up to 2 puzzles you missed earlier, due today; 2) new ones on your themes, never one you have seen
    const items = await duePz(2).catch(() => []);
    const ex = new Set(items.map(x => x.id));
    const want = [0, 1, 0, 2, 1].map(k => plan[k % plan.length] || plan[0]).slice(0, 5 - items.length);
    await Promise.all([...new Set(want.map(p => p.theme))].map(th => pzShard(th, Math.floor(target / 100) * 100)));
    let done = 0;
    for (let k = 0; k < want.length; k++) {
      const p = want[k];
      let pz = (await pickDb(p.theme, target + (k === 4 ? 100 : 0), 1, ex))[0];
      if (!pz) pz = await fetchPuzzle(p.theme, target, [...ex]).catch(() => null); // the shards are missing: lichess directly
      setLoad(0.3 + 0.13 * (++done));
      if (pz && !items.some(x => x.id === pz.id)) { ex.add(pz.id); items.push(Object.assign(pz, { cat: p.theme, n: p.n })); }
    }
    if (!items.length) throw new Error('nopuzzles');
    S.daily = { date: t, items, ids: items.map(x => x.id), idx: 0, first: 0, finished: false, isDaily: true };
    S.mode = 'daily'; save();
    dailyCard();
  } catch (e) { home(L('Не получилось загрузить новые задачи. Проверь интернет и попробуй ещё раз.', 'Could not load new puzzles. Check your internet and try again.')); }
}
function dailyCard() {
  const D = S.daily; const pz = D.items[D.idx];
  if (!pz) return finish();
  markPzShown(pz); // shown once = never new again, solved or not
  const flip = new Chess(pz.fen).turn() === 'b';
  const steps = Math.ceil(pz.solution.length / 2);
  runPuzzle({
    key: pz.id, fen: pz.fen, flip, prev: pz.prev, solution: pz.solution, steps, total: D.items.length, idx: D.idx,
    pills: `<span class="pill">${esc((THEME_NAME()[pz.theme] || pz.theme))}${pz.n ? L(` · ты упустил ${pz.n} ${C.plural(pz.n, 'раз', 'раза', 'раз')}`, ` · you missed it ${pz.n}×`) : ''}</span><span class="pill soft">${pz.rating || ''}</span>${pz.review ? `<span class="pill soft">${L('Повторение', 'Review')}</span>` : ''}`,
    sub: L(`Соперник сыграл <b>${esc(SN(pz.prevSan))}</b>.`, `Opponent played <b>${esc(pz.prevSan)}</b>.`),
    extraHtml: () => `<p class="muted small">${L('Задача из открытой базы lichess.org (CC0).', 'Puzzle from the open lichess.org database (CC0).')} <a href="https://lichess.org/training/${encodeURIComponent(pz.id)}" target="_blank" rel="noopener">lichess.org/training/${esc(pz.id)}</a></p>`,
    onDone: (ok, first) => { if (first) D.first++; answerPz(pz, first); return first ? '' : L('Эта задача вернётся завтра.', 'This puzzle comes back tomorrow.'); },
    nextLabel: D.idx + 1 < D.items.length ? L('Дальше', 'Next') : L('Готово', 'Done'),
    onNext: () => { D.idx++; save(); D.idx < D.items.length ? dailyCard() : finish(); },
  });
}

// ---------------- puzzles while the first analysis runs ----------------
// The first analysis takes a few minutes (Stockfish runs in the browser). Instead of a ring to stare at,
// the player solves lichess puzzles near their rating, and a strip on top shows the real progress.
// These puzzles never use the engine, so the analysis runs exactly as before: same results, no slowdown.
const WAIT_THEMES = ['fork', 'hangingPiece', 'pin', 'mateIn2', 'discoveredAttack', 'skewer', 'mateIn1', 'capturingDefender'];
const PZ_SECONDS = 40; // about how long one puzzle takes
function waitStart(user) {
  const W = WAIT = { q: [], seen: [], solved: 0, ti: 0, fails: 0, long: 0, done: false, tok: null, auto: false, t0: Date.now(), target: 1500, left: null, gi: 0, gn: 0, p: 0, busy: false, painted: 0 };
  (async () => {
    if (user) {
      const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 2500);
      try {
        const r = await fetch(`https://api.chess.com/pub/player/${encodeURIComponent(user.toLowerCase())}/stats`, { signal: ac.signal });
        if (r.ok) {
          const j = await r.json();
          const e = ['chess_rapid', 'chess_blitz', 'chess_daily', 'chess_bullet'].map(k => j[k] && j[k].last && j[k].last.rating).find(Boolean);
          if (e) W.target = Math.max(900, Math.min(2400, Math.round((e + 150) / 50) * 50));
        }
      } catch (e) {} finally { clearTimeout(tm); }
    }
    waitFill();
  })();
}
// Short puzzles come in one batch per level from our own /api/pz (cached for everyone, see api/pz.js):
// one quick request, and no lichess request limit for the player. Straight lichess requests are the backup.
const PZ_POOL = {};
function pzPool(lv) {
  if (!PZ_POOL[lv]) PZ_POOL[lv] = (async () => {
    const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 6000);
    try {
      const r = await fetch('/api/pz?d=' + lv, { signal: ac.signal });
      if (!r.ok) throw new Error('pz' + r.status);
      const j = await r.json();
      return (j.puzzles || []).map(x => pzFrom(x.id, x.pgn, x.solution, x.rating, x.themes, (x.themes || []).find(t => THEME_NAME()[t] && t !== 'short') || 'short')).filter(Boolean);
    } catch (e) { PZ_POOL[lv] = null; return []; } finally { clearTimeout(tm); }
  })();
  return PZ_POOL[lv];
}
async function poolPuzzle(W) {
  // the database shards first: new short puzzles near the rating, never one this account has seen
  const th = WAIT_THEMES[W.ti % WAIT_THEMES.length];
  const db = (await pickDb(th, W.target, 1, new Set(W.seen), p => p.solution.length <= 5).catch(() => []))[0];
  if (db) return db;
  const seen = new Set([...(S.seenPz || []), ...Object.keys(S.pzh || {}), ...W.seen]);
  const all = (await pzPool(pzLevel(W.target))).filter(p => !seen.has(p.id) && Math.ceil(p.solution.length / 2) <= 3);
  if (!all.length) return null;
  // closest to the player's rating, with a little variety among the closest few
  all.sort((a, b) => Math.abs((a.rating || 1500) - W.target) - Math.abs((b.rating || 1500) - W.target));
  return all[Math.floor(Math.random() * Math.min(4, all.length))];
}
async function waitFill() {
  const W = WAIT; if (!W || W.busy || W.done) return;
  W.busy = true;
  try {
    while (WAIT === W && !W.done && W.q.length < 2 && W.fails < 5) {
      const th = WAIT_THEMES[W.ti++ % WAIT_THEMES.length];
      let pz = null; try { pz = await poolPuzzle(W); } catch (e) {}
      if (!pz) try { pz = await fetchPuzzle(th, W.target, W.seen, 2); } catch (e) {}
      if (WAIT !== W) return;
      if (pz && !W.seen.includes(pz.id)) {
        W.seen.push(pz.id);
        if (Math.ceil(pz.solution.length / 2) > 3 && W.long++ < 2) continue; // short puzzles fit a short wait
        W.q.push(pz); waitArrived();
      } else W.fails++;
    }
  } finally { W.busy = false; }
}
function waitArrived() {
  const W = WAIT; if (!W || W.done) return;
  // the first puzzle opens by itself (after a moment on the loading card); later the button on the card does it
  if (!W.auto && $('.loadcard')) { W.auto = true; return void setTimeout(() => { if (WAIT === W && !W.done && $('.loadcard')) waitCard(); }, Math.max(0, 2000 - (Date.now() - W.t0))); }
  waitPaint(true);
}
function waitBarHTML() {
  const W = WAIT; if (!W) return '';
  if (W.done) return `<button class="btn wdone" id="wdone">✓ ${L('Партии разобраны. Смотреть мои ошибки', 'Games analysed. See my mistakes')} →</button>`;
  const n = W.left == null ? null : Math.max(1, Math.round(W.left / PZ_SECONDS));
  const more = W.solved ? L('ещё ', '') : '';
  const head = n == null ? L('Реши задачи, пока я разбираю твои партии', 'Solve puzzles while I analyse your games')
    : L(`Реши ${more}${n} ${C.plural(n, 'задачу', 'задачи', 'задач')}, пока я разбираю твои партии`, `Solve ${W.solved ? n + ' more' : n} ${n === 1 ? 'puzzle' : 'puzzles'} while I analyse your games`);
  const sub = W.gn ? L(`Партия ${W.gi} из ${W.gn}`, `Game ${W.gi} of ${W.gn}`) : W.gi ? L(`Партия ${W.gi} · ещё скачиваю старые`, `Game ${W.gi} · still downloading older ones`) : L('Скачиваю партии…', 'Downloading games…');
  const tm = W.left == null ? '' : ' · ' + (W.left > 75 ? L(`~${Math.round(W.left / 60)} мин`, `~${Math.round(W.left / 60)} min`) : L(`~${W.left} сек`, `~${W.left} s`));
  const sv = W.solved ? ' · ' + L(`решено ${W.solved}`, `${W.solved} solved`) : '';
  return `<b class="wh">🧩 ${head}</b><span class="wtrack"><span class="wfill" style="width:${Math.round(W.p * 100)}%"></span></span><small class="ws">${sub}${tm}${sv}</small>`;
}
function waitPaint(now) {
  const W = WAIT; if (!W) return;
  const t = Date.now(); if (!now && t - W.painted < 300) return; W.painted = t; // progress ticks come fast; 3 repaints a second are enough
  const b = $('#wbar'); if (b) { b.innerHTML = waitBarHTML(); if ($('#wdone')) $('#wdone').onclick = () => waitEnd(true); }
  if (W.done && W.tok === cardToken && $('#next')) $('#next').textContent = L('Смотреть мои ошибки →', 'See my mistakes →');
  const g = $('#wgo');
  if (g && !W.done && W.q.length && !$('#wgob')) { g.innerHTML = `<button class="btn big" id="wgob">🧩 ${L('Решать задачи, пока жду', 'Solve puzzles while I wait')}</button>`; $('#wgob').onclick = waitCard; }
}
function waitEnd(goHome) { WAIT = null; if (goHome) home(); }
function waitCard() {
  const W = WAIT; if (!W) return home();
  if (W.done) return waitEnd(true);
  const pz = W.q.shift();
  if (!pz) { loadingScreen(); setLoad(...lastLoad); waitFill(); return; }
  waitFill();
  markPzShown(pz);
  const flip = new Chess(pz.fen).turn() === 'b';
  const mt = (pz.themes || []).map(t => /^mateIn(\d)$/.exec(t)).find(Boolean);
  runPuzzle({
    key: pz.id, fen: pz.fen, flip, prev: pz.prev, solution: pz.solution, steps: Math.ceil(pz.solution.length / 2), total: 1, idx: 0,
    noEngine: true, mateIn: mt ? +mt[1] : null,
    topHtml: () => `<div id="wbar" class="wbar" role="status">${waitBarHTML()}</div>`,
    pills: `<span class="pill">${esc((THEME_NAME()[pz.theme] || pz.theme))}</span>${pz.rating ? `<span class="pill soft">${pz.rating}</span>` : ''}`,
    sub: L(`Соперник сыграл <b>${esc(SN(pz.prevSan))}</b>.`, `Opponent played <b>${esc(pz.prevSan)}</b>.`),
    extraHtml: () => `<p class="muted small">${L('Задача из открытой базы lichess.org (CC0).', 'Puzzle from the open lichess.org database (CC0).')} <a href="https://lichess.org/training/${encodeURIComponent(pz.id)}" target="_blank" rel="noopener">lichess.org/training/${esc(pz.id)}</a></p>`,
    onDone: (ok, first) => { if (WAIT === W) { W.solved++; waitPaint(true); } answerPz(pz, first); return ''; },
    get nextLabel() { return !WAIT || WAIT.done ? L('Смотреть мои ошибки →', 'See my mistakes →') : L('Следующая задача', 'Next puzzle'); },
    onNext: () => (!WAIT || WAIT.done ? waitEnd(true) : waitCard()),
    onBack: () => { if (!WAIT || WAIT.done) return waitEnd(true); loadingScreen(); setLoad(...lastLoad); waitPaint(true); },
  });
  W.tok = cardToken;
  waitPaint(true);
}

// ---------------- streak (days in a row with any practice) ----------------
function bumpStreak() {
  const t = today(); const s = S.streak || { last: null, n: 0, best: 0 };
  if (s.last === t) return;
  s.n = s.last && daysBetween(s.last, t) === 1 ? s.n + 1 : 1; s.last = t; s.best = Math.max(s.best || 0, s.n);
  S.streak = s; save();
}
function streakNow() { if (window.RHA) return window.RHA.streakNow(); const s = S.streak; if (!s || !s.last) return 0; const d = daysBetween(s.last, today()); return d <= 1 ? s.n : 0; }

function finish() {
  const day = sess(); day.finished = true;
  tdMark(day);
  if (window.RHA) window.RHA.track({ finished: true });
  if (day.isDaily || day.isBC) { save(); return finishView(); }
  if (day.extra) S.log = (S.log || []).concat([{ date: day.date, total: day.ids.length, first: day.first, x: 1 }]);
  else S.log = (S.log || []).filter(x => x.date !== day.date || x.x).concat([{ date: day.date, total: day.ids.length, first: day.first }]);
  save();
  finishView();
}
function finishView() {
  const day = sess();
  const top = C.buildDNA(summaries()).ranked[0];
  const unseen = unseenCount();
  const td = S.td && S.td.date === today() && S.td.mark ? S.td : null;
  const tp = td ? tdParts(td.n, topThree()) : [], next = tp.find(x => !td.done[x.k]), fin = td && !next;
  const kick = day.isBC ? L('Проверка пройдена', 'Blunder check done') : day.isDaily ? L('Новые задачи решены', 'New puzzles done') : day.extra ? L('Задачи решены', 'Puzzles done') : L('Урок дня пройден', 'Today\'s lesson is done');
  // the rule the lesson itself showed (most common among its positions), not the overall top mistake
  const sessRule = () => { const all = allEvents(), n = {}; day.ids.forEach(id => { const e = all.find(x => x.id === id); if (e) { const r = ruleOf(e); n[r] = (n[r] || 0) + 1; } }); const k = Object.keys(n).sort((a, b) => n[b] - n[a])[0]; return k || null; };
  const rule = day.isBC ? L('Перед ходом: что атакует его ход и что он возьмёт после моего?', 'Before moving: what does their move attack, and what can they take after mine?') : (!day.isDaily && sessRule()) || (top ? C.CATS[top.cat].rule : C.CATS.missed.rule);
  shell(`<section class="band done"><div class="card focus">
    <p class="kicker">${kick}${streakNow() ? ' · ' + L(`серия ${streakNow()} ${C.plural(streakNow(), 'день', 'дня', 'дней')}`, `${streakNow()}-day streak`) : ''}</p>
    <h2>${day.isBC ? L(`${day.first} из ${day.ids.length} — без зевка`, `${day.first} of ${day.ids.length} without a blunder`) : L(`${day.first} из ${day.ids.length} — с первой попытки`, `${day.first} of ${day.ids.length} on the first try`)}</h2>
    <p class="rule">${esc(rule)}</p>
    ${next ? `<button class="btn big" id="nxs">${L(`Дальше: ${tp.indexOf(next) + 1} из ${tp.length} — ${esc(next.t.toLowerCase())}`, `Next: ${tp.indexOf(next) + 1} of ${tp.length}, ${esc(next.t.toLowerCase())}`)}</button>`
      : `${fin ? `<p><b>${L('Тренировка дня пройдена ✓', "Today's training is done ✓")}</b> ${td.n < 7 ? L(`Завтра — день ${td.n + 1}.`, `Tomorrow: day ${td.n + 1}.`) : L('Неделя пройдена ✓', 'Week done ✓')}</p>` : ''}
    <button class="btn big ghost" id="more">${day.isDaily || !unseen ? L('Ещё 5 задач из базы', '5 more puzzles from the database') : L('Ещё из моих партий', 'More from my games')}</button>`}
    <button class="btn big ghost" id="h">${L('На главную', 'Home')}</button></div></section>`, () => finishView());
  $('#h').onclick = () => toTab('home');
  if ($('#nxs')) $('#nxs').onclick = () => tdStart();
  if ($('#more')) $('#more').onclick = () => (day.isDaily || !unseen ? free(dailyPuzzles)(true) : free(extraLesson)());
  if (window.RHA) window.RHA.nudge($('.done .card'));
}

// ---------------- openings section ----------------
// Opening names and lines come from lichess-org/chess-openings (CC0). The tree is built from them:
// every position on a known line, the book moves from it, and the name of the opening there.
let OT = null;
const pkey = fen => fen.split(' ').slice(0, 4).join(' ');
const famOf = name => name.split(':')[0].trim();
function openingTree() { return OT; }
// Build the book tree once. Positions reached by a shared prefix are computed only once,
// and the work is split into slices so the page stays responsive on phones.
async function buildOpeningTree(onProgress) {
  if (OT) return OT;
  const nodes = new Map(); const named = new Map(); const fam = new Map(); const lines = [];
  const node = k => { let n = nodes.get(k); if (!n) { n = { next: new Map() }; nodes.set(k, n); } return n; };
  const start = new Chess().fen();
  const pre = new Map([['', { fen: start, k: pkey(start) }]]);
  const src = window.OPENINGS || [];
  const ch = new Chess();
  let t0 = performance.now();
  for (let li = 0; li < src.length; li++) {
    const [eco, name, u, custom] = src[li];
    const moves = u.split(' ');
    let prefix = '', cur = pre.get(''), ok = true;
    for (const m of moves) {
      const np = prefix ? prefix + ' ' + m : m;
      let nx = pre.get(np);
      if (!nx) {
        ch.load(cur.fen);
        let mv; try { mv = ch.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] || undefined }); } catch (e) { mv = null; }
        if (!mv) { ok = false; break; }
        const f = ch.fen(); nx = { fen: f, k: pkey(f), san: mv.san }; pre.set(np, nx);
      }
      const n = node(cur.k);
      const c = n.next.get(m) || { san: nx.san, lines: 0 }; c.lines++; n.next.set(m, c);
      prefix = np; cur = nx;
    }
    if (!ok) continue;
    node(cur.k);
    const L0 = { eco, name, moves, custom: !!custom };
    const was = named.get(cur.k);
    if (!was || was.moves.length > moves.length) named.set(cur.k, L0);
    const f = famOf(name);
    const fe = fam.get(f) || { name: f, eco, root: null, rootName: null, lines: [] };
    fe.lines.push(L0);
    // the family's starting line: the line named exactly like the family, else the shortest one
    if (!fe.root || (name === f && fe.rootName !== f) || (fe.rootName !== f && moves.length < fe.root.length)) { fe.root = moves; fe.rootName = name; }
    fam.set(f, fe);
    lines.push(L0);
    if (performance.now() - t0 > 40) { onProgress && onProgress(li / src.length); await new Promise(r => setTimeout(r, 0)); t0 = performance.now(); }
  }
  OT = { nodes, named, fam, lines };
  return OT;
}
// Walk one game through the book. The name is the last named position seen in the first 30 plies
// (so transpositions are named correctly); "out" is the first move played from a book position
// that is not a book move.
function bookWalk(uci) {
  const T = openingTree();
  const ch = new Chess(); let name = null, eco = null, out = null, namedPly = 0;
  for (let i = 0; i < uci.length && i < 30; i++) {
    const k = pkey(ch.fen());
    const n = T.nodes.get(k);
    const m = uci[i];
    if (!out && n && n.next.size && !n.next.has(m)) out = { ply: i, fen: ch.fen(), played: m, book: [...n.next.entries()].sort((a, b) => b[1].lines - a[1].lines).slice(0, 4).map(([u, c]) => ({ u, san: c.san })) };
    try { ch.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] || undefined }); } catch (e) { break; }
    const nm = T.named.get(pkey(ch.fen())); if (nm) { name = nm.name; eco = nm.eco; namedPly = i + 1; }
  }
  if (out) out.playedSan = C.uciToSan(out.fen, out.played);
  return { name, eco, out, line: uci.slice(0, namedPly) };
}
let OSTAT = null; // in-memory cache of the opening stats (not saved)
function openingStats() {
  const sig = LANG + '|' + S.user + '|' + Object.keys(S.games).length + '|' + Math.max(0, ...Object.values(S.games).map(g => g.end || 0));
  if (OSTAT && OSTAT.sig === sig) return OSTAT.v;
  const rows = [];
  for (const [id, g] of Object.entries(S.games)) {
    if (!g.pgn) continue;
    const p = C.parseGame({ pgn: g.pgn, url: g.url, time_class: g.tc, end_time: g.end / 1000 }, S.user);
    if (!p) continue;
    delete g._ow; // older versions saved this; it is recomputed in memory now
    const w = bookWalk(p.uci);
    // how much the user's first own non-book move cost, in winning chances
    let cost = null;
    if (w.out && g.ev && g.ev[w.out.ply] && g.ev[w.out.ply + 1]) cost = Math.round(C.wpFor(g.ev[w.out.ply], p.color) - C.wpFor(g.ev[w.out.ply + 1], p.color));
    const early = g.sum ? g.sum.events.filter(e => e.i < 24).length : 0;
    rows.push({ id, url: g.url, color: p.color, score: p.score, name: w.name || L('Без названия', 'Unnamed'), fam: w.name ? famOf(w.name) : L('Без названия', 'Unnamed'), line: w.line.join(' '), out: w.out, cost, early, date: p.date, opponent: p.opponent });
  }
  const group = (list, keyf) => { const m = new Map(); for (const r of list) { const k = keyf(r); const e = m.get(k) || { key: k, n: 0, pts: 0, w: 0, d: 0, l: 0, early: 0, rows: [] }; e.n++; e.pts += r.score; e.early += r.early; e[r.score === 1 ? 'w' : r.score === 0.5 ? 'd' : 'l']++; e.rows.push(r); m.set(k, e); } return [...m.values()].sort((a, b) => b.n - a.n); };
  // the line you reach most often inside each opening (the trainer starts there)
  const topLine = e => { const c = {}; for (const r of e.rows) if (r.line) c[r.line] = (c[r.line] || 0) + 1; return Object.keys(c).sort((a, b) => c[b] - c[a] || b.length - a.length)[0] || ''; };
  const v0 = { white: group(rows.filter(r => r.color === 'w'), r => r.fam), black: group(rows.filter(r => r.color === 'b'), r => r.fam) };
  for (const e of [...v0.white, ...v0.black]) e.line = topLine(e);
  const v = { rows, white: v0.white, black: v0.black };
  OSTAT = { sig, v };
  return v;
}
let OQUERY = '';
function openingsHome() {
  const T = openingTree();
  const st = openingStats();
  const UN = L('Без названия', 'Unnamed');
  const pct = e => Math.round((e.pts / e.n) * 100);
  const wdl = e => `${e.w}–${e.d}–${e.l}`;
  const row = (e, color) => `<button class="orow" data-fam="${esc(e.key)}" data-color="${color}" data-uci="${esc(e.line || '')}"><span class="oname"><b>${esc(e.key)}</b><small>${e.n} ${L(C.plural(e.n, 'партия', 'партии', 'партий'), e.n === 1 ? 'game' : 'games')} · ${wdl(e)}${e.early ? ' · ' + L(`ошибок до 12 хода: ${e.early}`, `early mistakes: ${e.early}`) : ''}</small></span><span class="obar"><i style="width:${pct(e)}%"></i></span><span class="opct ${pct(e) < 40 ? 'bad' : pct(e) >= 60 ? 'ok' : ''}" title="${L('очков набрано', 'score')}">${pct(e)}%</span></button>`;
  const list = (arr, color) => arr.length ? arr.slice(0, 6).map(e => row(e, color)).join('') : `<p class="muted">${L('Пока нет партий этим цветом.', 'No games with this colour yet.')}</p>`;
  // weakest openings: only with at least 3 games, so one bad day does not decide it
  const weak = [...st.white.map(e => ({ ...e, color: 'w' })), ...st.black.map(e => ({ ...e, color: 'b' }))].filter(e => e.n >= 3 && e.pts / e.n < 0.5 && e.key !== UN).sort((a, b) => a.pts / a.n - b.pts / b.n || b.n - a.n).slice(0, 3);
  // where you leave the book with your own move AND it costs you (Stockfish: at least 8% winning chances)
  const dev = new Map();
  for (const r of st.rows) {
    if (!r.out || r.cost == null || r.cost < 8) continue;
    const mine = (r.out.ply % 2 === 0) === (r.color === 'w');
    if (!mine) continue;
    const k = r.out.fen + '|' + r.out.played;
    const e = dev.get(k) || { ...r.out, n: 0, cost: 0, fam: r.fam, color: r.color, moveNo: Math.floor(r.out.ply / 2) + 1 }; e.n++; e.cost = Math.max(e.cost, r.cost); dev.set(k, e);
  }
  const devs = [...dev.values()].sort((a, b) => b.n * b.cost - a.n * a.cost).slice(0, 4);
  const fams = [...T.fam.values()].sort((a, b) => b.lines.length - a.lines.length);
  shell(`
  ${navHTML('open')}
  <section class="band"><div class="card focus">
    <p class="kicker">${L('Дебюты', 'Openings')}</p>
    <h2>${L('Твои дебюты', 'Your openings')}</h2>
    <p class="muted small">${L(`${st.rows.length} партий · % = твои очки · нажми, чтобы тренировать`, `${st.rows.length} games · % = your score · tap to practise`)}</p>
    <input id="ofind" placeholder="${L('Найти любой дебют: sicilian najdorf, kings indian, B90, alien…', 'Find any opening: sicilian najdorf, kings indian, B90, alien…')}" autocomplete="off" value="${esc(OQUERY)}">
    <div class="olist" id="oall"></div>
  </div></section>
  <section class="band" id="repc"></section>
  <section class="band"><h2 class="h">${L('Чаще всего играешь белыми', 'Most played as White')}</h2><div class="olist">${list(st.white, 'w')}</div></section>
  <section class="band"><h2 class="h">${L('Чаще всего играешь чёрными', 'Most played as Black')}</h2><div class="olist">${list(st.black, 'b')}</div></section>
  ${weak.length ? `<section class="band"><h2 class="h">${L('Где ты чаще проигрываешь', 'Where you lose most')}</h2><div class="olist">${weak.map(e => row(e, e.color)).join('')}</div></section>` : ''}
  <section class="band"><h2 class="h">${L('Где теряешь вне книги', 'Where leaving the book costs you')}</h2>
  ${devs.length ? devs.map(d => `<div class="dev card"><div class="ex">${boardHTML(d.fen, { small: true, flip: d.color === 'b', hl: { [d.played.slice(0, 2)]: 'from', [d.played.slice(2, 4)]: 'bad' } })}<div>
      <p class="exh">${esc(d.fam)} · ${L(`ход ${d.moveNo}`, `move ${d.moveNo}`)} · ${d.n}×</p>
      <p>${L(`Ты играешь <b>${esc(d.playedSan)}</b>, и по Stockfish это стоит тебе около ${d.cost} пунктов шансов на победу (из 100). Названные линии продолжаются так:`, `You play <b>${esc(d.playedSan)}</b>, and Stockfish says it costs you about ${d.cost} points of winning chances (out of 100). Named lines continue with`)} <b>${d.book.map(b => esc(b.san)).join(', ')}</b>.</p>
      <button class="btn ghost small" data-fen="${esc(d.fen)}" data-color="${d.color}" data-fam="${esc(d.fam)}">${L('Разобрать эту позицию', 'Study this position')}</button></div></div></div>`).join('')
    : `<p class="muted small">${L('Всё хорошо: выход из книги почти ничего не стоит.', 'All good: leaving the book costs you almost nothing.')}</p>`}
  </section>
  <p class="band muted small">${L(`В базе ${T.lines.length} вариантов в ${T.fam.size} дебютах. Названия и ходы: lichess-org/chess-openings (CC0).`, `${T.lines.length} variations in ${T.fam.size} openings. Names and moves: lichess-org/chess-openings (CC0).`)}</p>`, () => openingsHome());
  navWire();
  const fill = q => {
    OQUERY = q;
    const ql = norm(q); const words = ql.split(' ').filter(Boolean);
    if (!ql) { $('#oall').innerHTML = ''; return; }
    const hitF = f => words.every(w => norm(f.name).includes(w)) || f.eco.toLowerCase() === ql;
    const arr = fams.filter(hitF).slice(0, 8);
    // a search also finds single variations, e.g. "alien" -> Caro-Kann Defense: Alien Gambit
    const vars = ql.length >= 3 ? T.lines.map((l, i) => ({ l, i })).filter(x => (x.l.name.includes(':') || x.l.eco.toLowerCase() === ql) && (words.every(w => norm(x.l.name).includes(w)) || x.l.eco.toLowerCase() === ql) && !arr.some(f => f.name === x.l.name)).slice(0, 12) : [];
    $('#oall').innerHTML = arr.map(famRow).join('')
      + vars.map(x => `<button class="orow" data-fam="${esc(famOf(x.l.name))}" data-line="${x.i}"><span class="oname"><b>${esc(x.l.name)}</b><small>${esc(x.l.eco)} · ${esc(lineSan(x.l.moves))}</small></span></button>`).join('')
      || `<p class="muted">${L('Ничего не нашлось.', 'Nothing found.')}</p>`;
  };
  const famRow = f => `<button class="orow" data-fam="${esc(f.name)}"><span class="oname"><b>${esc(f.name)}</b><small>${esc(f.eco)} · ${f.lines.length} ${L(C.plural(f.lines.length, 'вариант', 'варианта', 'вариантов'), f.lines.length === 1 ? 'variation' : 'variations')}</small></span></button>`;
  fill(OQUERY);
  repCoursesFill();
  $('#ofind').oninput = e => fill(e.target.value);
  app.onclick = e => {
    const b = e.target.closest('[data-fam]'); if (!b || !$('#ofind')) return;
    const fam = b.dataset.fam; if (!T.fam.get(fam)) return;
    const line = b.dataset.line != null ? T.lines[+b.dataset.line] : null;
    // your own opening: start from the line you actually reach in your games
    const mine = !line && b.dataset.uci ? b.dataset.uci.split(' ') : null;
    const color = b.dataset.color || sideOf(line ? line.name : fam);
    if (b.dataset.fen) return go(() => trainer(fam, color, b.dataset.fen, null)); // a position from your games: free board
    const start = (line ? line.moves : mine || T.fam.get(fam).root || []).slice();
    go(() => rep(fam, color, start)); // v50: an opening opens as a course (like Chessable), the free board is one tap away
  };
}

// Interactive trainer: explore (move both sides, the book tells you what comes next),
// drill (the site plays book moves for the other side, you answer from the book), and watch any variation.
// which side an opening "belongs" to, judged by its name: White's attacks and gambits, Black's defences
function sideOf(name) {
  const v = name.includes(':') ? name.split(':')[1] : name;
  if (/Countergambit|Declined|Defen[cs]e|Refusal/i.test(v)) return 'b';
  if (/Gambit|Attack|Opening|Game|System/i.test(v)) return 'w';
  return /Defen[cs]e|Counter/i.test(name) ? 'b' : 'w';
}
function lineSan(moves) { const ch = new Chess(); const out = []; for (let i = 0; i < moves.length; i++) { const m = moves[i]; const mv = ch.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] || undefined }); out.push((i % 2 ? '' : (i / 2 + 1) + '.') + mv.san); } return out.join(' '); }
// lower-case, no accents/apostrophes/punctuation: "King's Indian" -> "kings indian"
const norm = t => String(t).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
// Drag-and-drop on a board: press a piece, drag it, release on a square.
let DRAG = null;
function dragBoard(bd, o) {
  if (!bd) return;
  bd.onpointerdown = e => {
    if (e.button && e.button !== 0) return;
    const sq = e.target.closest('[data-sq]'); if (!sq || !o.canDrag(sq.dataset.sq)) return;
    const pc = sq.querySelector('.pc'); if (!pc) return;
    DRAG = { bd, o, from: sq.dataset.sq, x: e.clientX, y: e.clientY, pc, ghost: null };
  };
}
window.addEventListener('pointermove', e => {
  const d = DRAG; if (!d) return;
  if (!d.ghost) {
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 6) return;
    const r = d.pc.getBoundingClientRect(); d.w = r.width; d.h = r.height;
    d.ghost = d.pc.cloneNode(true);
    Object.assign(d.ghost.style, { position: 'fixed', width: r.width + 'px', height: r.height + 'px', pointerEvents: 'none', zIndex: 60, transform: 'scale(1.15)', margin: 0 });
    document.body.appendChild(d.ghost); d.pc.style.opacity = '.25';
  }
  d.ghost.style.left = (e.clientX - d.w / 2) + 'px'; d.ghost.style.top = (e.clientY - d.h / 2) + 'px';
  e.preventDefault();
}, { passive: false });
const endDrag = e => {
  const d = DRAG; DRAG = null; if (!d || !d.ghost) return;
  d.ghost.remove(); d.pc.style.opacity = '';
  d.bd._dragged = Date.now();
  const el = e && document.elementFromPoint(e.clientX, e.clientY);
  const t = el && el.closest && el.closest('[data-sq]');
  if (t && d.bd.contains(t) && t.dataset.sq !== d.from) d.o.drop(d.from, t.dataset.sq);
};
window.addEventListener('pointerup', endDrag);
window.addEventListener('pointercancel', () => endDrag(null));

let trainerTok = null;
// Stockfish's opinion of each book move (centipawns for the side that plays it), cached per position.
const BOOKEVAL = new Map();
const BOOKWAIT = new Map(); // searches in flight, so the same position is never searched twice at once
function bookEvals(fen, book, isAlive) {
  const k = pkey(fen);
  if (BOOKEVAL.has(k)) return Promise.resolve(BOOKEVAL.get(k));
  if (BOOKWAIT.has(k)) return BOOKWAIT.get(k);
  const p = (async () => {
    const eng = getEngine(); await eng.ready;
    const out = {};
    for (const b of book.slice(0, 7)) {
      if (isAlive && !isAlive()) return null; // the trainer was closed: stop, cache nothing
      const ch = new Chess(fen); ch.move({ from: b.u.slice(0, 2), to: b.u.slice(2, 4), promotion: b.u[4] || undefined });
      if (ch.isGameOver()) { out[b.u] = ch.isCheckmate() ? 10000 : 0; continue; }
      const r = await eng.analyse(ch.fen(), { nodes: 70000, multipv: 1, ms: 1500 });
      if (r.failed) return null;
      const l = r.lines[0]; if (!l) continue;
      out[b.u] = l.mate != null ? (l.mate > 0 ? -10000 : 10000) : -l.cp; // the reply's score is from the opponent's side
    }
    BOOKEVAL.set(k, out);
    return out;
  })().finally(() => BOOKWAIT.delete(k));
  BOOKWAIT.set(k, p);
  return p;
}
// Tag each book move: main (as good as the best one), ok (a bit worse), dub (Stockfish says it loses material/position).
function tagBook(book, ev) {
  if (!ev) return book;
  const known = book.filter(b => ev[b.u] != null);
  if (!known.length) return book;
  const best = Math.max(...known.map(b => ev[b.u]));
  return book.map(b => {
    const v = ev[b.u]; if (v == null) return { ...b, tag: 'ok' };
    const d = best - v;
    // quick searches are noisy: only call a move dubious when it is clearly worse AND clearly bad
    return { ...b, cp: v, tag: d <= 40 ? 'main' : ((d >= 120 && v <= -100) || d >= 250) ? 'dub' : 'ok' };
  }).sort((x, y) => ((x.tag === 'dub') - (y.tag === 'dub')) || (y.lines - x.lines)); // most popular first, dubious last
}
const pawns = cp => (Math.abs(cp) >= 10000 ? (cp > 0 ? '+M' : '−M') : (cp > 0 ? '+' : cp < 0 ? '−' : '') + Math.abs(cp / 100).toFixed(1));
// book scores are for the side to move; show them from White's view, like every chess site (+ = White is better)
const wpawns = (cp, fen) => pawns(fen.split(' ')[1] === 'w' ? cp : -cp);

function trainer(famName, color, startFen, startLine) {
  app.onclick = null;
  const TT = (trainerTok = {});
  const alive = () => trainerTok === TT && TT.sc === screenTok;
  const T = openingTree(); const F = T.fam.get(famName) || { name: famName, root: startLine || [], lines: [] };
  const st = { mode: 'explore', color, hist: [], fen: null, last: null, drillOk: 0, drillBad: 0, busy: false, watch: null, dtok: null };
  const rootMoves = startLine || F.root || [];
  st.base = startFen || new Chess().fen();
  const mk = (ch, u) => ch.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] || undefined });
  const replay = () => { const ch = new Chess(st.base); for (const h of st.hist) mk(ch, h.u); st.fen = ch.fen(); st.last = st.hist.length ? st.hist[st.hist.length - 1].u : null; return ch; };
  const START0 = startFen;
  const reset = () => {
    st.busy = false; st.dtok = null; st.watch = null; st.sel = null;
    startFen = START0; st.base = START0 || new Chess().fen(); // Restart goes back to where this trainer began
    const ch = new Chess(st.base); st.hist = [];
    if (!startFen) for (const m of rootMoves) { const mv = mk(ch, m); st.hist.push({ u: m, san: mv.san }); }
    st.fen = ch.fen(); st.last = st.hist.length ? st.hist[st.hist.length - 1].u : null;
  };
  reset();
  // book moves: the named lines (lichess chess-openings) + the Performance book, which goes much deeper; order = how often it is played
  const RB = new Map();
  const rawBook = fen => {
    const k = pkey(fen); if (RB.has(k)) return RB.get(k);
    const n = T.nodes.get(k); const named = n ? [...n.next.entries()].sort((a, b) => b[1].lines - a[1].lines).map(([u, c]) => ({ u, san: c.san, lines: c.lines })) : [];
    const pg = pgMoves(fen).filter(b => b.sh >= 0.02);
    let out = named;
    if (pg.length) {
      const ch = new Chess(fen);
      out = pg.map(b => { const x = named.find(y => y.u === b.u); let san = x && x.san; if (!san) { const m = mkU(ch, b.u); san = m.san; ch.undo(); } return { u: b.u, san, lines: Math.max(1, Math.round(b.sh * 100)) }; });
      for (const x of named) if (!out.some(o => o.u === x.u)) out.push({ u: x.u, san: x.san, lines: 1 });
    }
    RB.set(k, out); return out;
  };
  const bookAt = fen => tagBook(rawBook(fen), BOOKEVAL.get(pkey(fen)));
  const nameAt = () => { const ch = new Chess(st.base); let nm = null; for (const h of st.hist) { mk(ch, h.u); const x = T.named.get(pkey(ch.fen())); if (x) nm = x; } return nm; };
  // what each book move leads to: the first named position down that branch
  const leadsTo = (fen, u) => { const ch = new Chess(fen); mk(ch, u); for (let d = 0; d < 6; d++) { const nm = T.named.get(pkey(ch.fen())); if (nm) return nm.name; const b = rawBook(ch.fen()); if (!b.length) return null; mk(ch, b[0].u); } return null; };
  // variations grouped by ECO code, then shortest first
  const variations = F.lines.slice().sort((a, b) => a.eco.localeCompare(b.eco) || a.moves.length - b.moves.length);
  const names = list => list.map(x => '<b>' + esc(x.san) + '</b>').join(', ');
  const goodBook = book => { const g = book.filter(b => b.tag !== 'dub'); return g.length ? g : book; };

  function chipsHTML(book, myTurn) {
    if (st.mode === 'drill' && myTurn) return `<span class="muted small">${L('Найди ход сам. Подсказка — по кнопке.', 'Find it yourself. Use the hint if stuck.')}</span>`;
    return book.slice(0, 7).map(b => {
      const to = leadsTo(st.fen, b.u);
      const tag = b.tag === 'dub' ? `<em class="dub">?! ${L('сомнительно', 'dubious')}</em>` : '';
      return `<button class="chip2 ${b.tag === 'main' ? 'main' : ''} ${b.tag === 'dub' ? 'dubc' : ''}" data-u="${b.u}">${esc(b.san)}${b.cp != null ? ` <i class="ev">${wpawns(b.cp, st.fen)}</i>` : ''}${tag}${to ? `<small>${esc(to.replace(famName + ': ', ''))}</small>` : ''}</button>`;
    }).join('');
  }
  // ask Stockfish about the book moves here, then refresh the chips in place
  function evalChips() {
    const fen = st.fen; const book = rawBook(fen);
    if (!book.length || BOOKEVAL.has(pkey(fen))) return Promise.resolve();
    return bookEvals(fen, book, alive).then(r => {
      if (!r) return;
      if (!alive() || st.fen !== fen || !$('.chips')) return;
      const myTurn = new Chess(fen).turn() === st.color;
      $('.chips').innerHTML = chipsHTML(bookAt(fen), myTurn);
      wireChips();
      const b0 = bookAt(fen)[0];
      if (st.mode === 'explore' && b0 && !st.sel) mainArrow(b0);
    }).catch(() => {});
  }
  // explore: a green arrow shows the main book move (clearer than a lit square)
  function mainArrow(b) { const bd = $('#bd'); if (bd && b && st.mode === 'explore' && !st.watch) setArrows(bd, [{ uci: b.u, c: 'best' }], st.color === 'b'); }
  function wireChips() { for (const c of document.querySelectorAll('.chip2')) c.onclick = () => play(c.dataset.u); }

  function render(msg, cls) {
    const y = window.scrollY; const keep = !!$('#bd') && !!$('.tabs');
    const ch = new Chess(st.fen); const turn = ch.turn();
    const book = bookAt(st.fen);
    const nm = nameAt();
    const myTurn = turn === st.color;
    const hl = st.last ? { [st.last.slice(0, 2)]: 'last', [st.last.slice(2, 4)]: 'last' } : {};
    if (st.sel) { hl[st.sel] = 'sel'; for (const m of ch.moves({ square: st.sel, verbose: true })) hl[m.to] = (hl[m.to] ? hl[m.to] + ' ' : '') + (m.captured ? 'cap' : 'dot'); }
    const moves = st.hist.map((h, i) => (i % 2 === 0 ? `<b>${i / 2 + 1}.</b> ` : '') + esc(h.san)).join(' ');
    const custom = F.lines.some(l => l.custom) && /Alien/i.test((nm && nm.name) || (startLine ? 'Alien' : ''));
    shell(`
    <section class="band lesson">
      <div class="lesson-head"><button class="btn ghost" id="oback">← ${L('Назад', 'Back')}</button>
        ${startFen ? '' : `<button class="btn small" id="olearn">🎓 ${L('Учить отсюда', 'Learn from here')}</button>`}
        <button class="pill soft swc" id="swc" title="${L('Сменить цвет', 'Switch colour')}">${st.color === 'w' ? L('Белыми', 'White') : L('Чёрными', 'Black')} ⇄</button></div>
      <div class="tabs" role="tablist">
        <button class="tab ${st.mode === 'explore' ? 'on' : ''}" data-mode="explore">${L('Ходы', 'Moves')}</button>
        <button class="tab ${st.mode === 'drill' ? 'on' : ''}" data-mode="drill">${L('Тренировка', 'Drill')}</button>
        <button class="tab ${st.mode === 'watch' ? 'on' : ''}" data-mode="watch">${L('Варианты', 'Lines')}</button>
      </div>
      <h2 class="oh">${nm ? esc(nm.name) : esc(famName)} ${nm ? `<small class="muted">${esc(nm.eco)}</small>` : ''}</h2>
      ${custom ? `<p class="note small">${L('Ветки после 6.Nxf7 добавлены вручную. Гамбит некорректен: после 7...e6 или 7...c5 лучше у чёрных. Хорош в блице.', 'Lines after 6.Nxf7 added by hand. Unsound: after 7...e6 or 7...c5 Black is better. Fun in blitz.')}</p>` : ''}
      <p class="mvlist" id="tml">${moves || '&nbsp;'}</p>
      <div class="play"><div class="pcol"><div class="bwrap"><div id="bd">${boardHTML(st.fen, { flip: st.color === 'b', hl })}</div></div></div>
        <div class="side">
          <div id="msg" class="msg ${cls || ''}" role="status" aria-live="polite">${msg || defaultMsg(book, myTurn, turn)}</div>
          ${st.mode !== 'watch' && book.length ? `<div class="chips" style="margin-top:10px">${chipsHTML(book, myTurn)}</div><p class="muted small">${L('+ лучше белым · − лучше чёрным', '+ White better · − Black better')}</p>` : ''}
          ${st.mode === 'watch' ? `<input id="vfind" placeholder="${L('Найти вариант…', 'Find a variation…')}" autocomplete="off" value="${esc(st.vq || '')}"><div class="vlist" id="vlist"></div>` : ''}
          <div class="row">
            <button class="btn ghost" id="undo" ${st.hist.length ? '' : 'disabled'}>↶ ${L('Отменить', 'Undo')}</button>
            ${st.mode === 'drill' ? `<button class="btn ghost" id="ohint">${L('Подсказка', 'Hint')}</button>` : `<button class="btn ghost" id="onext" ${book.length ? '' : 'disabled'}>${L('Ход', 'Next')} ▶</button>`}
            <button class="btn ghost" id="oreset">⟲ ${L('Сначала', 'Restart')}</button>
          </div>
          ${st.mode === 'drill' ? `<p class="muted small">${L(`Верно: ${st.drillOk} · ошибок: ${st.drillBad}`, `Correct: ${st.drillOk} · mistakes: ${st.drillBad}`)}</p>` : ''}
        </div></div>
    </section>`, () => render());
    TT.sc = screenTok;
    if (keep) window.scrollTo(0, y);
    navWire();
    $('#oback').onclick = () => navBack();
    if ($('#olearn')) $('#olearn').onclick = () => { st.watch = null; st.dtok = null; const mv = st.hist.map(h => h.u), col = st.color; go(() => rep(famName, col, mv)); };
    const tml = $('#tml'); if (tml) tml.scrollLeft = tml.scrollWidth;
    if (st.mode === 'explore' && !st.sel && !st.watch && book[0]) mainArrow(book[0]);
    $('#swc').onclick = () => { st.color = st.color === 'w' ? 'b' : 'w'; st.sel = null; st.watch = null; if (st.mode === 'drill') { reset(); render(); drillStep(); } else render(); };
    for (const t of document.querySelectorAll('.tab')) t.onclick = () => {
      const from = st.mode; st.mode = t.dataset.mode; st.sel = null;
      // after watching a line, Explore continues from where it stopped
      if (from === 'watch' && st.mode === 'explore' && st.hist.length) { st.watch = null; st.busy = false; }
      else reset();
      render(); evalChips(); if (st.mode === 'drill') drillStep();
    };
    $('#undo').onclick = () => {
      const floor = startFen ? 0 : Math.min(rootMoves.length, (F.root || rootMoves).length); // never undo past the start of this opening
      if (st.hist.length <= floor) return;
      st.watch = null; st.dtok = null; st.busy = false; st.sel = null;
      st.hist.pop(); const ch = replay();
      if (st.mode === 'drill' && st.hist.length > floor && ch.turn() !== st.color) { st.hist.pop(); replay(); }
      render(); evalChips(); if (st.mode === 'drill') drillStep();
    };
    $('#oreset').onclick = () => { reset(); render(); evalChips(); if (st.mode === 'drill') drillStep(); };
    if ($('#onext')) $('#onext').onclick = () => { const b = bookAt(st.fen)[0]; if (b) play(b.u); };
    if ($('#ohint')) $('#ohint').onclick = () => { const b = goodBook(bookAt(st.fen)); if (!b.length) return; render(L(`Подсказка: хорошие ходы по теории здесь: ${names(b.slice(0, 3))}. Главный начинается с поля <b>${b[0].u.slice(0, 2)}</b>.`, `Hint: good book moves here are ${names(b.slice(0, 3))}. The main one starts on <b>${b[0].u.slice(0, 2)}</b>.`), 'mid'); };
    wireChips();
    if (st.mode === 'watch') {
      const fillV = q => {
        const words = norm(q).split(' ').filter(Boolean);
        $('#vlist').innerHTML = variations.filter(v => words.every(w => norm(v.name + ' ' + v.eco).includes(w))).slice(0, 60).map(v => `<button class="vrow" data-vi="${variations.indexOf(v)}"><b>${esc(v.name.replace(famName + ': ', '') || famName)}</b><small>${esc(v.eco)} · ${esc(lineSan(v.moves.slice(0, 10)))}${v.moves.length > 10 ? ' …' : ''} · ${Math.ceil(v.moves.length / 2)} ${L('ходов', 'moves')}</small></button>`).join('');
        for (const b of document.querySelectorAll('.vrow')) b.onclick = () => watchLine(variations[+b.dataset.vi]);
      };
      fillV(st.vq || ''); $('#vfind').oninput = e => { st.vq = e.target.value; fillV(st.vq); };
    }
    const bd = $('#bd');
    const tryMove = (from, to, slid) => {
      if (st.busy || st.mode === 'watch' || !alive()) return;
      const ch2 = new Chess(st.fen);
      const cands = ch2.moves({ square: from, verbose: true }).filter(m => m.to === to); st.sel = null;
      if (!cands.length) return render();
      const bookU = rawBook(st.fen).map(b => b.u).find(u => u.slice(0, 4) === from + to);
      play(bookU || (from + to + (cands[0].promotion ? 'q' : '')), slid);
    };
    const canMove = sq => { if (st.busy || st.mode === 'watch') return false; const ch2 = new Chess(st.fen); if (st.mode === 'drill' && ch2.turn() !== st.color) return false; const p = ch2.get(sq); return !!p && p.color === ch2.turn(); };
    dragBoard(bd, { canDrag: canMove, drop: (f, t) => tryMove(f, t, true) });
    bd.onclick = ev => {
      if (Date.now() - (bd._dragged || 0) < 350) return;
      const b = ev.target.closest('[data-sq]'); if (!b || st.busy || st.mode === 'watch') return;
      const sq = b.dataset.sq; const ch2 = new Chess(st.fen); const p = ch2.get(sq);
      if (st.mode === 'drill' && ch2.turn() !== st.color) return;
      if (p && p.color === ch2.turn()) { st.sel = sq; render(); return; }
      if (!st.sel) return;
      tryMove(st.sel, sq);
    };
  }
  function defaultMsg(book, myTurn, turn) {
    if (!book.length) return L(`Книга закончилась на ${Math.ceil(st.hist.length / 2)}-м ходу.`, `The book ends at move ${Math.ceil(st.hist.length / 2)}.`) + (startFen ? '' : L(' Кнопка «🎓 Учить отсюда» вверху сделает курс с этой позиции, дальше ходы Stockfish.', ' «🎓 Learn from here» at the top makes a course from this position, with Stockfish moves after the book.'));
    if (st.mode === 'drill') return myTurn ? L('Твой ход по теории.', 'Your book move.') : L('Соперник думает…', 'Opponent is thinking…');
    if (st.mode === 'watch') return L('Выбери вариант.', 'Pick a line.');
    return L(`Ход ${turn === 'w' ? 'белых' : 'чёрных'}. Стрелка — главный ход; можно любой из вариантов ниже.`, `${turn === 'w' ? 'White' : 'Black'} to move. Arrow: the main move; or pick one below.`);
  }
  async function play(u, slid) {
    if (st.busy || !alive()) return;
    const f0 = st.fen;
    const ch = new Chess(st.fen);
    if (!ch.moves({ verbose: true }).some(m => m.from + m.to === u.slice(0, 4))) return render();
    // judge drill moves with Stockfish's view of the book moves
    if (st.mode === 'drill') { st.busy = true; await evalChips(); st.busy = false; if (!alive() || st.fen !== f0) return; }
    const book = bookAt(st.fen); const hit = book.find(b => b.u === u); const inBook = !!hit;
    if (!slid) { st.busy = true; await slideMove(u, $('#bd'), 150); st.busy = false; if (!alive() || st.fen !== f0) return; }
    let mv; try { mv = mk(ch, u); } catch (e) { return render(); }
    const good = goodBook(book);
    if (st.mode === 'drill' && book.length && (!inBook || hit.tag === 'dub')) {
      st.drillBad++;
      return render(!inBook
        ? L(`<b>${esc(mv.san)}</b> — не по теории. Здесь хорошо: ${names(good.slice(0, 3))}.`, `<b>${esc(mv.san)}</b> is not a book move. Good moves here: ${names(good.slice(0, 3))}.`)
        : L(`<b>${esc(mv.san)}</b> есть в книге, но это ловушка или слабый ход: Stockfish даёт ${wpawns(hit.cp, f0)}. Лучше ${names(good.slice(0, 2))}.`, `<b>${esc(mv.san)}</b> is in the book, but it is a trap or a weak move: Stockfish gives ${wpawns(hit.cp, f0)}. Better is ${names(good.slice(0, 2))}.`), 'bad');
    }
    st.hist.push({ u, san: mv.san }); st.fen = ch.fen(); st.last = u;
    const nb = bookAt(st.fen); const nm = T.named.get(pkey(st.fen));
    const side = new Chess(st.fen).turn() === 'w' ? L('белых', 'White') : L('чёрных', 'Black');
    if (st.mode === 'drill') {
      st.drillOk++;
      const rare = hit && hit.tag === 'ok' && good[0] && good[0].u !== u;
      render(L(`<b>Верно: ${esc(mv.san)}.</b>${rare ? ` Играбельно, но главный ход здесь ${names(good.slice(0, 1))}.` : ''}${nm ? ' ' + esc(nm.name) + '.' : ''}`, `<b>Right: ${esc(mv.san)}.</b>${rare ? ` Playable, but the main move here is ${names(good.slice(0, 1))}.` : ''}${nm ? ' ' + esc(nm.name) + '.' : ''}`), 'ok');
      return drillStep();
    }
    let msg, mcls = 'ok';
    if (!inBook && book.length) { msg = L(`<b>${esc(mv.san)}</b> — этого хода нет в книге. Здесь обычно играют ${names(good.slice(0, 3))}. Нажми «↶ Отменить», чтобы вернуться.`, `<b>${esc(mv.san)}</b> is not in the book. Here people usually play ${names(good.slice(0, 3))}. Press Undo to go back.`); mcls = 'bad'; }
    else {
      const warn = hit && hit.tag === 'dub' ? L(` Осторожно: Stockfish считает этот ход слабым (${wpawns(hit.cp, f0)}).`, ` Careful: Stockfish rates this move as weak (${wpawns(hit.cp, f0)}).`) : '';
      if (warn) mcls = 'mid';
      msg = nb.length
        ? L(`${esc(mv.san)}${nm ? ` — это <b>${esc(nm.name)}</b>` : ''}.${warn} Дальше по теории за ${side}: ${names(nb.slice(0, 3))}.`, `${esc(mv.san)}${nm ? ` — this is <b>${esc(nm.name)}</b>` : ''}.${warn} Next in the book for ${side}: ${names(nb.slice(0, 3))}.`)
        : L(`${esc(mv.san)}${nm ? ` — <b>${esc(nm.name)}</b>` : ''}.${warn} Конец известной линии.`, `${esc(mv.san)}${nm ? ` — <b>${esc(nm.name)}</b>` : ''}.${warn} End of the known line.`);
    }
    render(msg, mcls);
    evalChips();
  }
  let FK = null;
  function famKeys() {
    if (FK) return FK;
    FK = new Set();
    for (const l of F.lines) { const c2 = new Chess(); try { for (const u of l.moves) { mk(c2, u); FK.add(pkey(c2.fen())); } } catch (e) {} }
    return FK;
  }
  async function drillStep() {
    const ch = new Chess(st.fen); const f0 = st.fen; const tok = (st.dtok = {});
    if (ch.turn() === st.color) { evalChips(); return; }
    const raw = rawBook(st.fen);
    if (!raw.length) return render(L(`<b>Линия пройдена!</b> Верно: ${st.drillOk}. Нажми «Сначала», чтобы получить другую ветку.`, `<b>Line complete!</b> Correct: ${st.drillOk}. Press Restart for another branch.`), 'ok');
    st.busy = true;
    const okNow = () => alive() && st.mode === 'drill' && st.fen === f0 && st.dtok === tok;
    await evalChips();
    if (!okNow()) { if (st.dtok === tok) st.busy = false; return; }
    // the opponent picks a sound book move, weighted by how many known lines follow it
    let book = goodBook(bookAt(st.fen));
    // stay inside this opening: prefer replies that keep following one of its lines
    const fk = famKeys();
    const inFam = book.filter(b => { const c2 = new Chess(st.fen); mk(c2, b.u); return fk.has(pkey(c2.fen())); });
    if (inFam.length) book = inFam;
    const tot = book.reduce((a, b) => a + b.lines, 0); let r = Math.random() * tot; let pick = book[0];
    for (const b of book) { r -= b.lines; if (r <= 0) { pick = b; break; } }
    await slideMove(pick.u, $('#bd'), 170);
    if (!okNow()) { if (st.dtok === tok) st.busy = false; return; }
    st.busy = false;
    const mv = mk(ch, pick.u);
    st.hist.push({ u: pick.u, san: mv.san }); st.fen = ch.fen(); st.last = pick.u;
    const nb = rawBook(st.fen); const nm = T.named.get(pkey(st.fen));
    render(nb.length ? L(`Соперник сыграл <b>${esc(mv.san)}</b>${nm ? ` (${esc(nm.name)})` : ''}. Твой ход.`, `Opponent played <b>${esc(mv.san)}</b>${nm ? ` (${esc(nm.name)})` : ''}. Your move.`)
      : L(`Соперник сыграл <b>${esc(mv.san)}</b>. <b>Линия пройдена!</b> Нажми «Сначала» для новой ветки.`, `Opponent played <b>${esc(mv.san)}</b>. <b>Line complete!</b> Press Restart for a new branch.`), nb.length ? '' : 'ok');
    if (nb.length) evalChips();
  }
  async function watchLine(v) {
    const token = (st.watch = {});
    st.base = new Chess().fen(); startFen = null;
    const ch = new Chess(); st.hist = []; st.fen = ch.fen(); st.last = null; render(L(`Показываю: <b>${esc(v.name)}</b>`, `Showing: <b>${esc(v.name)}</b>`), 'mid');
    const ok = () => alive() && st.watch === token && st.mode === 'watch';
    for (const m of v.moves) {
      await sleep(550); if (!ok()) return;
      await slideMove(m, $('#bd'), 200); if (!ok()) return;
      const mv = mk(ch, m);
      st.hist.push({ u: m, san: mv.san }); st.fen = ch.fen(); st.last = m;
      render(L(`Показываю: <b>${esc(v.name)}</b>`, `Showing: <b>${esc(v.name)}</b>`), 'mid');
    }
    st.watch = null;
    render(L(`<b>${esc(v.name)}</b> (${esc(v.eco)}). Открой «Ходы», чтобы продолжить отсюда, или выбери другой вариант.`, `<b>${esc(v.name)}</b> (${esc(v.eco)}). Switch to Explore to continue from here, or pick another variation.`), 'ok');
  }
  render();
  evalChips();
}

// ---------------- opening book: Performance.bin (Polyglot), loaded only for the openings section ----------------
// The lichess opening explorer now needs a login token, so the book ships with the site (book/rep.bin, ~480 KB):
// 781 Polyglot Zobrist keys, then the book entries (key, move, weight), sorted by key.
let PG = null, PGP = null;
function pgLoad() {
  if (PG) return Promise.resolve(PG);
  return PGP || (PGP = fetch('book/rep.bin').then(r => { if (!r.ok) throw new Error('book ' + r.status); return r.arrayBuffer(); }).then(b => {
    const dv = new DataView(b); const R = new Array(781);
    for (let i = 0; i < 781; i++) R[i] = dv.getBigUint64(i * 8);
    PG = { dv, off: 781 * 8, n: Math.floor((b.byteLength - 781 * 8) / 16), R };
    return PG;
  }).catch(e => { PGP = null; throw e; }));
}
const sqName = i => FILES[i & 7] + ((i >> 3) + 1);
function pgKey(fen) {
  const R = PG.R; const [pl, turn, cas, ep] = fen.split(' ');
  const grid = {}; let h = 0n, rank = 7, file = 0;
  for (const c of pl) {
    if (c === '/') { rank--; file = 0; continue; }
    if (c >= '1' && c <= '8') { file += +c; continue; }
    const t = 'pnbrqk'.indexOf(c.toLowerCase()), white = c !== c.toLowerCase();
    h ^= R[64 * (t * 2 + (white ? 1 : 0)) + 8 * rank + file]; grid[FILES[file] + (rank + 1)] = c; file++;
  }
  if (cas.includes('K')) h ^= R[768]; if (cas.includes('Q')) h ^= R[769];
  if (cas.includes('k')) h ^= R[770]; if (cas.includes('q')) h ^= R[771];
  if (ep && ep !== '-') { // only when a pawn of the side to move stands next to the passed pawn
    const f = ep.charCodeAt(0) - 97, pr = turn === 'w' ? 5 : 4, want = turn === 'w' ? 'P' : 'p';
    if ((f > 0 && grid[FILES[f - 1] + pr] === want) || (f < 7 && grid[FILES[f + 1] + pr] === want)) h ^= R[772 + f];
  }
  if (turn === 'w') h ^= R[780];
  return h;
}
const PGC = new Map();
// book moves here: [{u, w, sh}] (sh = share of the book's weight at this position), best first
function pgMoves(fen) {
  if (!PG) return [];
  const pk = pkey(fen); if (PGC.has(pk)) return PGC.get(pk);
  const h = pgKey(fen); const { dv, off, n } = PG;
  let lo = 0, hi = n;
  while (lo < hi) { const m = (lo + hi) >> 1; if (dv.getBigUint64(off + m * 16) < h) lo = m + 1; else hi = m; }
  const out = []; let ch = null, legal = null;
  for (let i = lo; i < n && dv.getBigUint64(off + i * 16) === h; i++) {
    if (!ch) { ch = new Chess(fen); legal = new Set(ch.moves({ verbose: true }).map(m => m.from + m.to + (m.promotion || ''))); }
    const mv = dv.getUint16(off + i * 16 + 8), w = dv.getUint16(off + i * 16 + 10);
    let u = sqName((mv >> 6) & 63) + sqName(mv & 63) + ((mv >> 12) & 7 ? ' nbrq'[(mv >> 12) & 7] : '');
    const pc = ch.get(u.slice(0, 2));
    if (pc && pc.type === 'k') u = { e1h1: 'e1g1', e1a1: 'e1c1', e8h8: 'e8g8', e8a8: 'e8c8' }[u] || u; // castling is stored as "king takes rook"
    if (legal.has(u) && w > 0) out.push({ u, w });
  }
  const tot = out.reduce((a, b) => a + b.w, 0) || 1;
  const res = out.sort((a, b) => b.w - a.w).map(x => ({ u: x.u, w: x.w, sh: x.w / tot }));
  PGC.set(pk, res);
  return res;
}

// ---------------- why a move is played: concrete facts read from the board (no general advice) ----------------
const PV = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 100 };
const cap1 = s => s.charAt(0).toUpperCase() + s.slice(1);
const GEN_RU = { p: 'пешки', n: 'коня', b: 'слона', r: 'ладьи', q: 'ферзя', k: 'короля' };
function whyMove(fen, u, prevU) {
  const B = new Chess(fen); const me = B.turn(), op = me === 'w' ? 'b' : 'w';
  const A = new Chess(fen); let mv;
  try { mv = A.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] || undefined }); } catch (e) { return []; }
  const nm = t => C.NAME_NOM[t], ac = t => C.NAME_ACC[t];
  const to = mv.to, pc = mv.piece;
  const first = [], more = [];
  const all = sqs => { const r = []; for (const f of FILES) for (let k = 1; k <= 8; k++) { const s = f + k; const p = A.get(s); if (p && sqs(p, s)) r.push([s, p]); } return r; };
  const hits = s => A.attackers(s, me).includes(to);
  if (mv.flags.includes('k') || mv.flags.includes('q')) {
    const r = me === 'w' ? '1' : '8';
    first.push(L(`Рокировка: король уходит на ${to}, ладья встаёт на ${(mv.flags.includes('k') ? 'f' : 'd') + r}.`, `Castles: king to ${to}, rook to ${(mv.flags.includes('k') ? 'f' : 'd') + r}.`));
  } else if (mv.captured) {
    first.push(prevU && prevU.slice(2, 4) === to ? L(`Отыгрывает ${ac(mv.captured)} на ${to}.`, `Takes back the ${nm(mv.captured)} on ${to}.`) : L(`Берёт ${ac(mv.captured)} ${to}.`, `Takes the ${nm(mv.captured)} on ${to}.`));
  }
  if (A.isCheck()) first.push(L('Шах.', 'Check.'));
  // a pin: the moved piece looks through an enemy piece at a bigger one behind it
  if ('brq'.includes(pc)) {
    const dirs = (pc === 'b' ? [[1, 1], [1, -1], [-1, 1], [-1, -1]] : pc === 'r' ? [[1, 0], [-1, 0], [0, 1], [0, -1]] : [[1, 1], [1, -1], [-1, 1], [-1, -1], [1, 0], [-1, 0], [0, 1], [0, -1]]);
    for (const [df, dr] of dirs) {
      let f = to.charCodeAt(0) - 97 + df, r = +to[1] + dr, x = null;
      while (f >= 0 && f < 8 && r >= 1 && r <= 8) {
        const s = FILES[f] + r, p = A.get(s);
        if (p) {
          if (!x) { if (p.color !== op || p.type === 'k' || p.type === 'p') break; x = [s, p]; }
          else { if (p.color === op && (p.type === 'k' || PV[p.type] > PV[x[1].type])) more.unshift(L(`Связывает ${ac(x[1].type)} ${x[0]}: за ${x[1].type === 'r' ? 'ней' : 'ним'} ${nm(p.type)}.`, `Pins the ${nm(x[1].type)} on ${x[0]} to the ${nm(p.type)}.`)); break; }
        }
        f += df; r += dr;
      }
    }
  }
  // a new attack on something bigger, or on something nobody defends
  const tg = all((p, s) => p.color === op && p.type !== 'k' && s !== to && hits(s) && !B.attackers(s, me).includes(mv.from) && (PV[p.type] > PV[pc] || !A.attackers(s, op).length || (pc === 'p' && p.type === 'p'))).sort((a, b) => PV[b[1].type] - PV[a[1].type]);
  if (tg.length) more.push(L(`Нападает на ${ac(tg[0][1].type)} ${tg[0][0]}.`, `Attacks the ${nm(tg[0][1].type)} on ${tg[0][0]}.`));
  // or presses a piece that holds another one: the knight that defends the pawn
  if (!tg.length) {
    for (const [s, p] of all((p, s) => p.color === op && p.type !== 'k' && s !== to && hits(s) && !B.attackers(s, me).includes(mv.from))) {
      const prot = all((q, t) => q.color === op && t !== s && A.attackers(t, op).includes(s) && A.attackers(t, me).length && A.attackers(t, op).length === 1);
      if (prot.length) { more.push(L(`Давит на ${ac(p.type)} ${s} — единственного защитника ${GEN_RU[prot[0][1].type]} ${prot[0][0]}.`, `Hits the ${nm(p.type)} on ${s}, the only defender of the ${nm(prot[0][1].type)} on ${prot[0][0]}.`)); break; }
    }
  }
  // the piece was hanging where it stood
  if (!mv.captured && pc !== 'p' && pc !== 'k') {
    const at = B.attackers(mv.from, op);
    if (at.length) { const lsq = at.slice().sort((a, b) => PV[B.get(a).type] - PV[B.get(b).type])[0], low = B.get(lsq).type; if (PV[low] < PV[pc] || B.attackers(mv.from, me).length === 0) more.push(L(`Уводит ${ac(pc)} с ${mv.from} из-под удара ${GEN_RU[low]} ${lsq}.`, `Moves the ${nm(pc)} away from ${mv.from}, where a ${nm(low)} attacked it.`)); }
  }
  // now defends a piece that is attacked and had no defender
  const df = all((p, s) => p.color === me && p.type !== 'k' && s !== to && A.attackers(s, op).length && hits(s) && !B.attackers(s, me).filter(x => x !== mv.from).length);
  if (df.length) more.push(L(`Защищает ${ac(df[0][1].type)} ${df[0][0]}.`, `Defends the ${nm(df[0][1].type)} on ${df[0][0]}.`));
  if (pc === 'p' && !mv.captured) {
    // a pawn move that opens a bishop or the queen
    let opened = null;
    try {
      const fl = A.fen().split(' '); fl[1] = me; fl[3] = '-'; const A2 = new Chess(fl.join(' '));
      for (const [s, p] of all((p) => p.color === me && (p.type === 'b' || p.type === 'q'))) { const d = A2.moves({ square: s }).length - B.moves({ square: s }).length; if (d >= 2 && (!opened || d > opened[2])) opened = [s, p.type, d]; }
    } catch (e) {}
    if (opened) more.push(L(`Открывает дорогу: ${nm(opened[1])} ${opened[0]}.`, `Opens the ${nm(opened[1])} on ${opened[0]}.`));
    const f = to.charCodeAt(0) - 97, r = +to[1] + (me === 'w' ? 1 : -1);
    const cs = [f - 1, f + 1].filter(x => x >= 2 && x <= 5 && r >= 3 && r <= 6).map(x => FILES[x] + r);
    const own = cs.filter(x => { const q = A.get(x); return q && q.color === me && q.type !== 'k'; }), free = cs.filter(x => !own.includes(x) && !(tg.length && tg[0][0] === x));
    if (own.length) more.push(L(`Пешка ${to} защищает ${own.map(x => ac(A.get(x).type) + ' ' + x).join(' и ')}.`, `The pawn on ${to} defends ${own.map(x => 'the ' + nm(A.get(x).type) + ' on ' + x).join(' and ')}.`));
    else if (free.length) more.push(L(`Пешка ${to} держит ${free.join(' и ')}.`, `The pawn on ${to} covers ${free.join(' and ')}.`));
  }
  if ((pc === 'n' || pc === 'b') && /[18]/.test(mv.from[1])) {
    const cs = ['e5', 'd5', 'e4', 'd4', 'c5', 'f5', 'c4', 'f4'].filter(s => s !== to && hits(s) && !(tg.length && tg[0][0] === s) && !(df.length && df[0][0] === s)).slice(0, 2);
    const en = cs.filter(x => { const q = A.get(x); return q && q.color === op; }), mn = cs.filter(x => { const q = A.get(x); return q && q.color === me; });
    if (en.length) more.push(L(`${cap1(nm(pc))} с ${to} давит на ${en.map(x => ac(A.get(x).type) + ' ' + x).join(' и ')}.`, `The ${nm(pc)} on ${to} presses ${en.map(x => 'the ' + nm(A.get(x).type) + ' on ' + x).join(' and ')}.`));
    else if (mn.length) more.push(L(`${cap1(nm(pc))} с ${to} защищает ${mn.map(x => ac(A.get(x).type) + ' ' + x).join(' и ')}.`, `The ${nm(pc)} on ${to} defends ${mn.map(x => 'the ' + nm(A.get(x).type) + ' on ' + x).join(' and ')}.`));
    else if (cs.length) more.push(L(`${cap1(nm(pc))} с ${to} держит ${cs.join(' и ')}.`, `The ${nm(pc)} on ${to} covers ${cs.join(' and ')}.`));
  }
  if ((pc === 'r' || pc === 'q') && !mv.captured && mv.from[0] !== to[0]) {
    let mine = 0, his = 0; for (let k = 1; k <= 8; k++) { const p = A.get(to[0] + k); if (p && p.type === 'p') p.color === me ? mine++ : his++; }
    if (!mine) more.push(!his ? L(`${cap1(nm(pc))} встаёт на открытую линию ${to[0]}.`, `The ${nm(pc)} takes the open ${to[0]}-file.`) : L(`${cap1(nm(pc))} встаёт на линию ${to[0]}, где нет твоих пешек.`, `The ${nm(pc)} takes the half-open ${to[0]}-file.`));
  }
  return first.concat(more).slice(0, 2);
}

// ---------------- opening courses: full lines + spaced repetition per move ----------------
// Built the way the paid trainers work:
//  • Chessable MoveTrainer: each of your moves has its own level: 4 h, 1 d, 3 d, 1 w, 2 w, 1 m, 3 m, 6 m;
//    a mistake sends that move back to 4 h. In a review the moves that are not due are played for you.
//  • Chessbook: prepare the replies you will meet; rare ones are left out.
// Lines run to the end of the book; "Continue the line" lets Stockfish play on.
const RPK = 'coach:rep';
const RLV = [0, 4 * 36e5, 864e5, 3 * 864e5, 7 * 864e5, 14 * 864e5, 30 * 864e5, 90 * 864e5, 180 * 864e5];
const REP_CAP = 12, REP_PMIN = 0.05, REP_SH = 0.12, REP_PLY = 34;
let REP = null, REPCLOUD = { op: {}, opc: {} };
function rep0() {
  if (REP) return REP;
  REP = LS.get(RPK, null) || {}; REP.courses = REP.courses || {}; REP.cards = REP.cards || {}; REP.ext = REP.ext || {};
  try { if (window.RHA && window.RHA.op) repMerge(window.RHA.op()); } catch (e) {}
  return REP;
}
const repSave = () => LS.set(RPK, REP);
const hk = k => (window.RHA && window.RHA.posKey ? window.RHA.posKey('o|' + k) : k);
const cardFmt = c => [c.lv, Math.round(c.due / 6e4), c.n, c.bad, Math.round(c.t / 6e4)].join('|');
const cardParse = s => { const a = String(s).split('|').map(Number); return a.length >= 5 && a.every(isFinite) ? { lv: a[0], due: a[1] * 6e4, n: a[2], bad: a[3], t: a[4] * 6e4 } : null; };
const opMark = (f, k, v) => { try { if (window.RHA && window.RHA.markOp) window.RHA.markOp(f, k, v); } catch (e) {} };
// the account's copy (another device): newer cards win; courses made elsewhere are added
function repMerge(d) {
  if (!d || !REP) { if (d) REPCLOUD = d; return; }
  REPCLOUD = { op: d.op || {}, opc: d.opc || {} };
  for (const [k, c] of Object.entries(REP.cards)) { const cl = cardParse(REPCLOUD.op[hk(k)]); if (cl && cl.t > (c.t || 0)) REP.cards[k] = cl; }
  for (const v of Object.values(REPCLOUD.opc)) { try { const o = JSON.parse(v); if (o && o.c && o.s != null && !REP.courses[o.c + ':' + o.s]) REP.courses[o.c + ':' + o.s] = { fam: o.f, color: o.c, start: o.s ? o.s.split(' ') : [], made: o.m || Date.now() }; } catch (e) {} }
  repSave();
}
window.addEventListener('rh:op', e => { if (REP) repMerge(e.detail); else REPCLOUD = e.detail || REPCLOUD; });
const cardKey = (color, fen, u) => color + '|' + pkey(fen) + '|' + u;
function cardGet(k) {
  const R = rep0(); if (R.cards[k]) return R.cards[k];
  const cl = cardParse(REPCLOUD.op[hk(k)]); if (cl) { R.cards[k] = cl; return cl; }
  return null;
}
function cardGrade(k, ok) {
  const c = Object.assign({ lv: 0, n: 0, bad: 0 }, cardGet(k) || {}); const now = Date.now();
  c.lv = ok ? Math.min(8, (c.lv || 0) + 1) : 1; c.due = now + RLV[c.lv]; c.n++; if (!ok) c.bad++; c.t = now;
  rep0().cards[k] = c; repSave(); opMark('op', hk(k), cardFmt(c));
  return c;
}
const mkU = (ch, u) => ch.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] || undefined });
function namedNext(fen) {
  const n = openingTree().nodes.get(pkey(fen)); if (!n) return [];
  const a = [...n.next.entries()].map(([u, c]) => ({ u, lines: c.lines })); const tot = a.reduce((s, x) => s + x.lines, 0) || 1;
  return a.sort((x, y) => y.lines - x.lines).map(x => ({ u: x.u, sh: x.lines / tot }));
}
// your move: the book's first choice, else the most common named line; replies: the ones you will meet
function repMine(fen) { const b = pgMoves(fen); if (b.length) return { u: b[0].u, sh: b[0].sh, src: 'book' }; const n = namedNext(fen); return n.length ? { u: n[0].u, sh: n[0].sh, src: 'name' } : null; }
function repReplies(fen) {
  const b = pgMoves(fen).filter(x => x.sh >= REP_SH).slice(0, 3);
  if (b.length) return b.map(x => ({ u: x.u, sh: x.sh, src: 'book' }));
  return namedNext(fen).filter(x => x.sh >= 0.15).slice(0, 2).map(x => ({ ...x, src: 'name' }));
}
const RTREE = new Map();
function repTree(color, start) {
  const ck = color + ':' + start.join(' ');
  if (RTREE.has(ck)) return RTREE.get(ck);
  const lines = []; const heap = [{ moves: start.slice(), src: start.map(() => 'start'), sh: start.map(() => 1), p: 1 }];
  while (heap.length && lines.length < REP_CAP) {
    heap.sort((a, b) => b.p - a.p); const cur = heap.shift();
    const ch = new Chess(); try { for (const u of cur.moves) mkU(ch, u); } catch (e) { continue; }
    let end = 'theory';
    for (;;) {
      if (cur.moves.length >= REP_PLY) { end = 'cap'; break; }
      if (ch.isGameOver()) { end = 'over'; break; }
      const fen = ch.fen();
      let pick;
      if (ch.turn() === color) { pick = repMine(fen); if (!pick) break; }
      else {
        const r = repReplies(fen); if (!r.length) break;
        for (const x of r.slice(1)) if (cur.p * x.sh >= REP_PMIN && lines.length + heap.length + 1 < REP_CAP) heap.push({ moves: [...cur.moves, x.u], src: [...cur.src, x.src], sh: [...cur.sh, x.sh], p: cur.p * x.sh });
        pick = r[0]; cur.p *= r[0].sh;
      }
      mkU(ch, pick.u); cur.moves.push(pick.u); cur.src.push(pick.src); cur.sh.push(pick.sh);
    }
    lines.push({ id: cur.moves.join(' '), base: cur.moves, src: cur.src, sh: cur.sh, p: cur.p, end });
  }
  // tree order for the list: lines that share a start stay together
  lines.sort((a, b) => (a.id < b.id ? -1 : 1));
  RTREE.set(ck, lines);
  return lines;
}
// a line with Stockfish's continuation (if any) appended
function repLine(ck, L0) {
  const ext = (rep0().ext[ck] || {})[L0.id] || '';
  if (!ext) return Object.assign({}, L0, { moves: L0.base, srcAll: L0.src, shAll: L0.sh });
  const e = ext.split(' ');
  return Object.assign({}, L0, { moves: L0.base.concat(e), srcAll: L0.src.concat(e.map(() => 'eng')), shAll: L0.sh.concat(e.map(() => 1)), end: 'eng' });
}
function cardsOf(color, moves) {
  const ch = new Chess(); const out = [];
  moves.forEach((u, i) => { const fen = ch.fen(); if (ch.turn() === color) out.push({ i, fen, u, k: cardKey(color, fen, u) }); mkU(ch, u); });
  return out;
}
function lineState(color, moves) {
  const now = Date.now(); let nw = 0, due = 0, lv = 9, next = Infinity; const cs = cardsOf(color, moves);
  for (const c of cs) { const v = cardGet(c.k); if (!v) nw++; else { if (v.due <= now) due++; else next = Math.min(next, v.due); lv = Math.min(lv, v.lv); } }
  return { total: cs.length, nw, due, lv: lv === 9 ? 0 : lv, next };
}
const REPTMP = {}; // an opened but not yet started course: shown, not saved, so «Мои курсы» holds only what you learn
function courseOf(ck) { const c = rep0().courses[ck] || REPTMP[ck]; if (!c) return null; const lines = repTree(c.color, c.start).map(l => repLine(ck, l)); return { ck, c, lines }; }
function courseName(c) { const T = openingTree(); const ch = new Chess(); let nm = null; try { for (const u of c.start) { mkU(ch, u); const x = T.named.get(pkey(ch.fen())); if (x) nm = x.name; } } catch (e) {} return nm || c.fam || L('Мой дебют', 'My opening'); }
function courseAdd(fam, color, start) {
  const R = rep0(); const ck = color + ':' + start.join(' ');
  if (!R.courses[ck]) { R.courses[ck] = { fam, color, start: start.slice(), made: Date.now() }; repSave(); }
  opMark('opc', hk('c|' + ck), JSON.stringify({ c: color, s: start.join(' '), f: fam, m: R.courses[ck].made }));
  return ck;
}
// lines learned with the older trainer (one main line, boxes 1-3-7-14-30 days) become a course with their moves learned
function repMigrate() {
  const R = rep0(); if (R.migrated) return; R.migrated = 1;
  const old = LS.get('coach:op', {}); const T = openingTree();
  for (const o of Object.values(old)) {
    if (!o || !o.moves || !o.color) continue;
    const F = T.fam.get(o.fam); const st = F && F.root && o.moves.join(' ').startsWith(F.root.join(' ')) ? F.root : o.moves.slice(0, 4);
    courseAdd(o.fam, o.color, st);
    for (const c of cardsOf(o.color, o.moves)) if (!R.cards[c.k]) { const lv = Math.min(8, Math.max(1, (o.box || 0) + 2)); R.cards[c.k] = { lv, due: (o.due || opDay()) * 864e5, n: o.n || 1, bad: 0, t: Date.now() - 864e5 }; }
  }
  repSave();
}
const opDay = () => Math.floor(Date.now() / 864e5);
const inWhen = ms => { const h = Math.max(1, Math.round((ms - Date.now()) / 36e5)); return h < 24 ? L(`через ${h} ч`, `in ${h} h`) : L(`через ${Math.round(h / 24)} дн`, `in ${Math.round(h / 24)} d`); };
function sanLine(moves, from, upto) {
  const ch = new Chess(); const out = [];
  moves.forEach((u, i) => { const m = mkU(ch, u); if (i >= from && i < (upto == null ? moves.length : upto)) out.push((i % 2 === 0 ? (i / 2 + 1) + '.' : (i === from ? (i + 1) / 2 + '…' : '')) + SN(m.san)); });
  return out.join(' ');
}

async function rep(fam, color, start) {
  app.onclick = null;
  const ck = color + ':' + start.join(' ');
  if (!PG) {
    shell(`${navHTML('open')}<section class="band"><div class="card"><p>${L('Загружаю книгу ходов…', 'Loading the move book…')}</p></div></section>`);
    navWire();
    const my = screenTok;
    try { await Promise.race([pgLoad(), sleep(12000)]); } catch (e) {}
    if (screenTok !== my) return;
  }
  if (!rep0().courses[ck]) REPTMP[ck] = { fam, color, start: start.slice(), made: Date.now() };
  repHome(ck);
}
const courseSaved = ck => !!rep0().courses[ck];
const courseKeep = ck => { if (!courseSaved(ck) && REPTMP[ck]) { const c = REPTMP[ck]; courseAdd(c.fam, c.color, c.start); } };
let REPDEL = null;
function repHome(ck) {
  app.onclick = null;
  const K = courseOf(ck); if (!K) return navBack();
  const { c, lines } = K;
  const name = courseName(c);
  const saved = courseSaved(ck);
  const flip = c.color === 'b';
  const sts = lines.map(l => lineState(c.color, l.moves));
  const nNew = sts.filter(s => s.nw).length, nDue = sts.reduce((a, s) => a + s.due, 0);
  const learned = sts.filter(s => !s.nw).length;
  const deep = lines.length ? Math.max(...lines.map(l => Math.ceil(l.moves.length / 2))) : 0;
  const myMoves = new Set(); for (const l of lines) for (const x of cardsOf(c.color, l.moves)) myMoves.add(x.k);
  const next = Math.min(Infinity, ...sts.map(s => s.next));
  const order = lines.map((l, i) => i).sort((a, b) => lines[b].p - lines[a].p);
  const firstNew = order.find(j => sts[j].nw);
  const ch0 = new Chess(); for (const u of c.start) mkU(ch0, u);
  const lastU = c.start[c.start.length - 1];
  const stTxt = s => s.nw ? `<span class="tag new">${L('новая', 'new')}</span>` : s.due ? `<span class="tag due">${L('пора повторить', 'due')}</span>` : `<span class="tag ok">✓ ${L(`уровень ${s.lv}`, `level ${s.lv}`)}</span>`;
  const pct = lines.length ? Math.round(learned / lines.length * 100) : 0;
  // one main action, like Chessable: review what is due, else learn the next line, else quiz
  const main = nDue ? `<button class="btn big" id="rrev">${L(`Повторить ${nDue} ${C.plural(nDue, 'ход', 'хода', 'ходов')}`, `Review ${nDue} move${nDue > 1 ? 's' : ''}`)}</button>`
    : nNew ? `<button class="btn big" id="rnew">${learned ? L('Учить следующую линию', 'Learn the next line') : L('Начать учить', 'Start learning')}</button>`
    : learned ? `<button class="btn big" id="rmix">${L('Проверить себя', 'Test yourself')}</button>` : `<p class="muted">${L('Для этой позиции в книге нет линий. Открой свободную доску.', 'No book lines from here. Open the free board.')}</p>`;
  shell(`${navHTML('open')}
  <section class="band"><div class="card focus course">
    <div class="lesson-head"><button class="btn ghost" id="rback">← ${L('Дебюты', 'Openings')}</button><button class="pill soft swc" id="rswc">${c.color === 'w' ? L('Белыми', 'White') : L('Чёрными', 'Black')} ⇄</button></div>
    <div class="chead"><div class="cbd">${boardHTML(ch0.fen(), { small: true, flip, hl: lastU ? { [lastU.slice(0, 2)]: 'last', [lastU.slice(2, 4)]: 'last' } : {} })}</div>
    <div><p class="kicker">${L('Курс дебюта', 'Opening course')}</p><h2>${esc(name)}</h2>
    <p class="muted small">${L(`${lines.length} ${C.plural(lines.length, 'линия', 'линии', 'линий')} · до ${deep}-го хода · ${myMoves.size} ${C.plural(myMoves.size, 'твой ход', 'твоих хода', 'твоих ходов')}`, `${lines.length} lines · to move ${deep} · ${myMoves.size} moves of yours`)}</p></div></div>
    <div class="cprog"><span>${L(`Выучено ${learned} из ${lines.length}`, `Learned ${learned} of ${lines.length}`)}</span><span class="wtrack"><span class="wfill" style="width:${pct}%"></span></span></div>
    ${main}
    <div class="row">
      ${nDue && nNew ? `<button class="btn ghost" id="rnew">${L('Учить новую линию', 'Learn a new line')}</button>` : ''}
      ${learned && (nDue || nNew) ? `<button class="btn ghost" id="rmix">${L('Проверить себя', 'Test yourself')}</button>` : ''}
      <button class="btn ghost" id="rfree">♟ ${L('Свободная доска', 'Free board')}</button>
    </div>
    <p class="muted small">${!nDue && !nNew && isFinite(next) ? L(`Всё выучено. Следующий повтор ${inWhen(next)}.`, `All learned. Next review ${inWhen(next)}.`) : L('Как учим: смотришь ход по стрелке → повторяешь → играешь по памяти. Потом повтор через 4 ч, 1, 3 и 7 дней.', 'How it works: watch the move (arrow) → copy it → play it from memory. Then reviews after 4 h, 1, 3 and 7 days.')}</p>
  </div></section>
  <section class="band"><h2 class="h">${L('Линии', 'Lines')}</h2><div class="olist">
    ${order.map(i => `<button class="orow rline" data-li="${i}"><span class="oname"><b>${esc(sanLine(lines[i].moves, c.start.length) || sanLine(lines[i].moves, 0))}</b><small>${stTxt(sts[i])} · ${L(`до ${Math.ceil(lines[i].moves.length / 2)}-го хода`, `to move ${Math.ceil(lines[i].moves.length / 2)}`)} · ${L(`встречается в ${Math.max(1, Math.round(lines[i].p * 100))}% партий`, `${Math.max(1, Math.round(lines[i].p * 100))}% of games`)}</small></span><span class="go">${sts[i].nw ? L('Учить', 'Learn') : L('Повторить', 'Review')} ›</span></button>`).join('')}
  </div>
  <p class="muted small">${L('В курсе ответы соперника, которые встречаются хотя бы в 12% партий книги. Дальше книги ходы Stockfish.', 'The course has the replies seen in at least 12% of book games. Past the book: Stockfish moves.')}</p>
  ${saved ? `<button class="btn ghost small" id="rdel">${REPDEL === ck ? L('Точно убрать? Нажми ещё раз', 'Sure? Press again') : L('Убрать курс из «Мои курсы»', 'Remove from My courses')}</button>` : ''}</section>`, () => repHome(ck));
  navWire();
  $('#rback').onclick = () => navBack();
  $('#rswc').onclick = () => { const col = c.color === 'w' ? 'b' : 'w'; const nk = col + ':' + c.start.join(' '); if (!rep0().courses[nk]) REPTMP[nk] = { fam: c.fam, color: col, start: c.start.slice(), made: Date.now() }; NAV.fns[NAV.d] = () => repHome(nk); repHome(nk); };
  const run = (q, m, all) => go(() => repRun(ck, q, m, all));
  if ($('#rnew')) $('#rnew').onclick = () => run([firstNew], 'learn');
  if ($('#rrev')) $('#rrev').onclick = () => run(order.filter(j => sts[j].due), 'review');
  if ($('#rmix')) $('#rmix').onclick = () => run(null, 'mix');
  $('#rfree').onclick = () => go(() => trainer(c.fam, c.color, null, c.start.slice()));
  if ($('#rdel')) $('#rdel').onclick = () => {
    if (REPDEL !== ck) { REPDEL = ck; return repHome(ck); }
    REPDEL = null; delete rep0().courses[ck]; repSave(); opMark('opc', hk('c|' + ck), '');
    REPTMP[ck] = { fam: c.fam, color: c.color, start: c.start.slice(), made: Date.now() };
    repHome(ck);
  };
  for (const b of document.querySelectorAll('.rline')) b.onclick = () => { const i = +b.dataset.li; run([i], sts[i].nw ? 'learn' : 'review', true); };
}

// keep the current move of a one-line move list in view (phone)
function mlScroll(ml) { const cur = ml.querySelector('.mv.fut, .mv:last-child'); const t = cur ? cur.offsetLeft - ml.clientWidth / 2 : ml.scrollWidth; ml.scrollLeft = Math.max(0, t); }
// one training screen: learn (watch + copy, then from memory), review (due moves only), mix (random learned lines)
function repRun(ck, queue, mode, all) {
  app.onclick = null;
  const K = courseOf(ck); if (!K) return navBack();
  courseKeep(ck); // learning starts: now the course goes to «Мои курсы»
  const { c } = K; const color = c.color, flip = color === 'b';
  const name = courseName(c);
  const learnedIdx = () => K.lines.map((l, i) => i).filter(i => !lineState(color, K.lines[i].moves).nw);
  const pickMix = () => { const a = learnedIdx(); if (!a.length) return null; const tot = a.reduce((s, i) => s + K.lines[i].p, 0); let r = Math.random() * tot; for (const i of a) { r -= K.lines[i].p; if (r <= 0) return i; } return a[0]; };
  const st = { q: mode === 'mix' ? [pickMix()] : queue.slice(), qi: 0, stage: mode === 'learn' ? 1 : 2, li: null, line: null, i: 0, fen: null, sel: null, busy: false, tok: {}, miss: 0, errs: 0, bad: new Set(), done: 0, wrongs: 0, redo: new Set(), from: 0, quiz: null, graded: new Set() };
  const mine = i => (i % 2 === 0) === (color === 'w');
  const say = (h, cl) => { const m = $('#msg'); if (m) { m.innerHTML = h; m.className = 'msg ' + (cl || ''); } };
  const row = h => { const r = $('#crow'); if (!r) return; r.innerHTML = h; requestAnimationFrame(() => {
    // phone: the buttons sit in a fixed bar; leave room under the text and scroll it above the bar
    const m = $('#msg'), ls = r.closest('.lesson'); if (!m || !ls || getComputedStyle(r).position !== 'fixed') return;
    ls.style.paddingBottom = h ? (r.offsetHeight + 24) + 'px' : '';
    const d = m.getBoundingClientRect().bottom - r.getBoundingClientRect().top + 8; if (h && d > 0) window.scrollBy({ top: d, behavior: 'smooth' });
  }); };
  const fenAt = i => { const ch = new Chess(); for (let k = 0; k < i; k++) mkU(ch, st.line.moves[k]); return ch.fen(); };
  const sanAt = i => { const ch = new Chess(fenAt(i)); return mkU(ch, st.line.moves[i]).san; };
  const keyAt = i => cardKey(color, fenAt(i), st.line.moves[i]);
  const isDue = i => { const v = cardGet(keyAt(i)); return !v || v.due <= Date.now(); };
  // which of your moves are asked: learn = all; review = the due ones (or all when a line was picked by hand); mix = all
  const asked = i => mine(i) && i >= st.from && (mode !== 'review' || all || isDue(i));
  const shareTxt = i => { const s = st.line.srcAll[i], sh = st.line.shAll[i]; return s === 'eng' ? L('ход Stockfish', 'Stockfish move') : s === 'book' && sh < 1 ? L(`${Math.round(sh * 100)}% партий книги`, `${Math.round(sh * 100)}% of book games`) : ''; };
  const whyAt = i => whyMove(fenAt(i), st.line.moves[i], i ? st.line.moves[i - 1] : null).join(' ');
  const moveList = () => st.line.moves.map((u, i) => { const show = st.stage === 1 || i < st.i; const cls = i < st.i ? (mine(i) ? 'mv me' : 'mv') : 'mv fut'; return `<span class="${cls}${st.bad.has(i) ? ' bad' : ''}">${i % 2 === 0 ? `<b>${i / 2 + 1}.</b>` : ''}${show ? esc(SN(sanAt(i))) : '…'}</span>`; }).join(' ');
  const paint = (arrows, last) => { const bd = $('#bd'); if (!bd) return; paintBoard(bd, st.fen, { flip, hl: Object.assign(last ? { [last.slice(0, 2)]: 'last', [last.slice(2, 4)]: 'last' } : {}, st.sel ? { [st.sel]: 'sel' } : {}) }); setArrows(bd, arrows, flip); const ml = $('#cml'); if (ml) { ml.innerHTML = moveList(); mlScroll(ml); } const k = $('#ckick'); if (k) k.textContent = title(); };
  const nMineAll = () => cardsOf(color, st.line.moves).filter(x => x.i >= st.from);
  const prog = () => { const a = nMineAll(); const d = a.filter(x => x.i < st.i).length; return `${L('ход', 'move')} ${Math.min(d + 1, a.length)}/${a.length}`; };
  const title = () => (mode === 'learn' ? (st.stage === 1 ? L('Шаг 1 · смотри и повторяй', 'Step 1 · watch and copy') : L('Шаг 2 · по памяти', 'Step 2 · from memory')) : mode === 'mix' ? L(`Проверка · линия ${st.done + 1}`, `Test · line ${st.done + 1}`) : L(`Повтор · линия ${Math.min(st.qi + 1, st.q.length)}/${st.q.length}`, `Review · line ${Math.min(st.qi + 1, st.q.length)}/${st.q.length}`)) + ' · ' + prog();
  function screen() {
    shell(`<section class="band lesson">
      <div class="lesson-head"><button class="btn ghost" id="cback">← ${L('Курс', 'Course')}</button><span class="ltitle" id="ckick">${title()}</span></div>
      <h2 class="oh">${esc(name)} <small class="muted">${color === 'w' ? L('белыми', 'White') : L('чёрными', 'Black')}</small></h2>
      <p class="mvlist" id="cml">${moveList()}</p>
      <div class="play"><div class="pcol"><div class="bwrap"><div id="bd">${boardHTML(st.fen, { flip })}</div></div></div>
        <div class="side"><div id="msg" class="msg" role="status" aria-live="polite"></div><div class="row" id="crow"></div></div></div>
    </section>`, () => screen());
    TOK = screenTok;
    $('#cback').onclick = () => navBack();
    wire(); paint(null, st.i ? st.line.moves[st.i - 1] : null); step();
  }
  let TOK = 0;
  const alive = tok => st.tok === tok && TOK === screenTok && $('#bd');
  async function startLine() {
    st.li = st.q[st.qi]; st.line = K.lines[st.li]; st.i = 0; st.miss = 0; st.errs = 0; st.bad = new Set(); st.sel = null;
    // the line stops before your move: Stockfish finds it, so every line ends with a move of yours
    if (st.line.moves.length && mine(st.line.moves.length) && st.line.end !== 'over') {
      shell(`<section class="band lesson"><div class="card"><p>${L('Stockfish дописывает последний ход линии…', 'Stockfish is adding the last move of the line…')}</p></div></section>`);
      const t0 = screenTok; await extendLine(1, true); if (screenTok !== t0) return;
    }
    st.from = mode === 'learn' && st.stage === 1 ? 0 : st.from; st.whole = false;
    st.fen = new Chess().fen();
    screen();
  }
  // Stockfish plays on from the end of the line (both sides), and the new moves become part of the line
  async function extendLine(plies, quiet) {
    const R = rep0(); const ch = new Chess(); for (const u of st.line.moves) mkU(ch, u);
    if (!quiet) { say(L('Stockfish продолжает линию…', 'Stockfish is continuing the line…'), 'mid'); row(''); }
    const add = [];
    try {
      const eng = getEngine(); await eng.ready;
      for (let k = 0; k < plies && !ch.isGameOver(); k++) {
        const r = await eng.analyse(ch.fen(), { nodes: 250000, multipv: 1, ms: 3000 });
        const l = r.lines && r.lines[0]; if (!l || !l.pv || !l.pv[0]) break;
        mkU(ch, l.pv[0]); add.push(l.pv[0]);
      }
    } catch (e) {}
    if (!add.length) return false;
    const ex = (R.ext[ck] = R.ext[ck] || {}); ex[st.line.id] = ((ex[st.line.id] ? ex[st.line.id] + ' ' : '') + add.join(' ')).trim(); repSave();
    K.lines[st.li] = repLine(ck, repTree(color, c.start).find(l => l.id === st.line.id)); st.line = K.lines[st.li];
    return true;
  }
  const apply = u => { const ch = new Chess(st.fen); mkU(ch, u); st.fen = ch.fen(); st.i++; };
  async function step() {
    const tok = (st.tok = {});
    // jump straight to where the asked part starts (learning a continuation)
    while (st.i < st.from) apply(st.line.moves[st.i]);
    if (st.i >= st.line.moves.length) { paint(null, st.i ? st.line.moves[st.i - 1] : null); return lineDone(); }
    const u = st.line.moves[st.i];
    if (!asked(st.i)) {
      st.busy = true;
      const opp = !mine(st.i);
      await sleep(opp ? (st.stage === 1 ? 600 : 300) : 160); if (!alive(tok)) return;
      await slideMove(u, $('#bd'), opp ? 300 : 160); if (!alive(tok)) return;
      const i0 = st.i; apply(u); st.busy = false; paint(null, u);
      if (opp) { const w = whyAt(i0), s = shareTxt(i0); st.oppMsg = `<small class="muted">${L('Соперник', 'Opponent')}: <b>${esc(SN(sanAt(i0)))}</b>${s ? ` · ${s}` : ''}${w ? `. ${esc(w)}` : ''}</small>`; say(st.oppMsg); }
      return step();
    }
    st.miss = 0;
    const san = SN(sanAt(st.i)), w = whyAt(st.i), s = shareTxt(st.i);
    if (st.stage === 1) { paint([{ uci: u, c: 'best' }], st.i ? st.line.moves[st.i - 1] : null); say(`${st.i && !mine(st.i - 1) && st.oppMsg ? st.oppMsg + '<br>' : ''}${L('Твой ход', 'Your move')}: <b>${esc(san)}</b>${s ? ` <small class="muted">· ${s}</small>` : ''}${w ? `<br>${esc(w)}` : ''}`); row(''); }
    else {
      const prev = $('#msg') && $('#msg').innerHTML;
      paint(null, st.i ? st.line.moves[st.i - 1] : null);
      const oppLine = st.i && !mine(st.i - 1) ? `${L('Соперник сыграл', 'Opponent played')} <b>${esc(SN(sanAt(st.i - 1)))}</b>. ` : '';
      say(`${oppLine}${L('Твой ход по курсу?', 'Your course move?')}`);
      row(`<button class="btn ghost" id="chint">${L('Не помню', "Can't recall")}</button>`);
      $('#chint').onclick = () => { miss(true); };
    }
  }
  function miss(forced) {
    const i = st.i, u = st.line.moves[i];
    st.miss = 2; st.errs++; st.bad.add(i);
    if (mode !== 'learn' && !st.graded.has(i)) { st.graded.add(i); cardGrade(keyAt(i), false); st.wrongs++; }
    paint([{ uci: u, c: 'best' }], i ? st.line.moves[i - 1] : null);
    const w = whyAt(i);
    say(`${forced ? '' : L('Не тот ход. ', 'Not that one. ')}${L('Нужен', 'It is')} <b>${esc(SN(sanAt(i)))}</b>${w ? `. ${esc(w)}` : '.'} ${L('Сыграй его.', 'Play it.')}`, 'bad');
    row('');
  }
  async function tryMove(from, to, slid) {
    if (st.busy || st.i >= st.line.moves.length || !asked(st.i)) return;
    const i = st.i, u = st.line.moves[i]; st.sel = null;
    const ch = new Chess(st.fen);
    const cand = ch.moves({ square: from, verbose: true }).find(m => m.to === to);
    if (!cand) return paint(st.stage === 1 || st.miss ? [{ uci: u, c: 'best' }] : null, i ? st.line.moves[i - 1] : null);
    if (from + to !== u.slice(0, 4)) {
      if (st.stage === 1) { paint([{ uci: u, c: 'best' }], i ? st.line.moves[i - 1] : null); return say(L(`Не тот. В курсе здесь <b>${esc(SN(sanAt(i)))}</b> — по стрелке.`, `Not that one. The course move is <b>${esc(SN(sanAt(i)))}</b> — follow the arrow.`), 'bad'); }
      // another good book move: not a mistake, but the course plays something else
      const alt = pgMoves(st.fen).find(b => b.u.slice(0, 4) === from + to && b.sh >= 0.2);
      if (alt && !st.miss) { paint(null, i ? st.line.moves[i - 1] : null); return say(L(`<b>${esc(SN(cand.san))}</b> тоже хороший ход (${Math.round(alt.sh * 100)}% партий), но в этом курсе другой. Вспомни его.`, `<b>${esc(cand.san)}</b> is fine too (${Math.round(alt.sh * 100)}% of games), but this course plays another move. Recall it.`), 'mid'); }
      if (st.miss >= 2) { paint([{ uci: u, c: 'best' }], i ? st.line.moves[i - 1] : null); return say(L(`Нужен <b>${esc(SN(sanAt(i)))}</b> — по стрелке.`, `It is <b>${esc(SN(sanAt(i)))}</b> — follow the arrow.`), 'bad'); }
      return miss(false);
    }
    st.busy = true;
    if (!slid) await slideMove(u, $('#bd'), 180);
    if (!$('#bd')) return;
    const clean = !st.bad.has(i);
    if (mode !== 'learn' && clean && !st.graded.has(i) && (mode === 'review' ? isDue(i) || all : isDue(i))) { st.graded.add(i); cardGrade(keyAt(i), true); }
    const w = st.stage === 1 ? '' : whyAt(i);
    apply(u); st.busy = false; paint(null, u);
    say(`${clean ? '✅' : '↪'} <b>${esc(SN(sanAt(i)))}</b>${w ? ` — ${esc(w)}` : ''}`, clean ? 'ok' : '');
    step();
  }
  function wire() {
    const bd = $('#bd');
    const can = sq => { if (st.busy || st.i >= st.line.moves.length || !asked(st.i)) return false; const p = new Chess(st.fen).get(sq); return !!p && p.color === color; };
    dragBoard(bd, { canDrag: can, drop: (f, t) => tryMove(f, t, true) });
    bd.onclick = ev => {
      if (Date.now() - (bd._dragged || 0) < 350) return;
      const b = ev.target.closest('[data-sq]'); if (!b) return;
      const sq = b.dataset.sq;
      if (can(sq)) { st.sel = sq; return paint(st.stage === 1 || st.miss >= 2 ? [{ uci: st.line.moves[st.i], c: 'best' }] : null, st.i ? st.line.moves[st.i - 1] : null); }
      if (st.sel) tryMove(st.sel, sq);
    };
  }
  function lineDone() {
    st.tok = {};
    const nMine = cardsOf(color, st.line.moves).filter(x => x.i >= st.from).length;
    const contBtn = st.line.end !== 'over' ? `<button class="btn ghost" id="ccont">${L('Дальше по линии ▶', 'Extend the line ▶')}</button>` : '';
    const endNote = st.line.end === 'eng' ? L('Дальше книги ходы Stockfish.', 'Past the book: Stockfish moves.') : st.line.end === 'theory' ? L(`Книга закончилась на ${Math.ceil(st.line.moves.length / 2)}-м ходу.`, `The book ends at move ${Math.ceil(st.line.moves.length / 2)}.`) : '';
    if (mode === 'learn' && st.stage === 1) {
      say(L(`<b>Линия пройдена: ${nMine} ${C.plural(nMine, 'твой ход', 'твоих хода', 'твоих ходов')}.</b> ${endNote}<br>Теперь то же самое по памяти.`, `<b>Line done: ${nMine} moves of yours.</b> ${endNote}<br>Now the same from memory.`), 'ok');
      row(`<button class="btn" id="cgo">${L('По памяти →', 'From memory →')}</button><button class="btn ghost" id="cagain">↺ ${L('Ещё раз', 'Again')}</button>${contBtn}`);
      $('#cgo').onclick = () => { st.stage = 2; if (st.whole) { st.from = 0; st.whole = false; } restartLine(); };
      $('#cagain').onclick = () => restartLine();
      wireCont();
      return;
    }
    if (mode === 'learn') {
      // learning ends: every move of the line gets its first level (back in 4 h); a move you missed comes back the same way
      for (const x of cardsOf(color, st.line.moves)) if (x.i >= st.from) { const v = cardGet(x.k); if (!v || !v.lv) cardGrade(x.k, true); else if (st.bad.has(x.i)) cardGrade(x.k, false); }
      if (st.errs) { say(L(`Ошибок: <b>${st.errs}</b>. Пройди по памяти ещё раз — так запоминается быстрее.`, `Mistakes: <b>${st.errs}</b>. Run it from memory once more — it sticks faster.`), 'mid'); row(`<button class="btn" id="cagain">↺ ${L('Ещё раз по памяти', 'Again from memory')}</button><button class="btn ghost" id="cnext">${L('К курсу', 'Course')}</button>`); $('#cagain').onclick = () => restartLine(); $('#cnext').onclick = () => navBack(); return; }
      say(L(`<b>🎯 Линия выучена.</b> ${endNote} Повтор через 4 часа, потом через 1, 3, 7 дней — пока без ошибок.`, `<b>🎯 Line learned.</b> ${endNote} Review in 4 hours, then 1, 3, 7 days — while you make no mistakes.`), 'ok');
      const nxt = K.lines.map((l, i) => i).sort((a, b) => K.lines[b].p - K.lines[a].p).find(i => lineState(color, K.lines[i].moves).nw);
      row(`${nxt != null ? `<button class="btn" id="cnl">${L('Следующая линия', 'Next line')}</button>` : `<button class="btn" id="cnext">${L('К курсу', 'Course')}</button>`}${contBtn}`);
      if ($('#cnl')) $('#cnl').onclick = () => { st.q = [nxt]; st.qi = 0; st.stage = 1; st.from = 0; startLine(); };
      if ($('#cnext')) $('#cnext').onclick = () => navBack();
      wireCont();
      return;
    }
    // review and mix: next line; a line with a mistake comes back once at the end of this session
    st.done++;
    if (st.errs && !st.redo.has(st.li) && mode === 'review') { st.redo.add(st.li); st.q.push(st.li); }
    if (mode === 'mix') {
      say(st.errs ? L(`Ошибок: <b>${st.errs}</b>. Эти ходы вернутся через 4 часа.`, `Mistakes: <b>${st.errs}</b>. Those moves come back in 4 hours.`) : L('✅ Линия без ошибок.', '✅ Clean line.'), st.errs ? 'mid' : 'ok');
      row(`<button class="btn" id="cmore">${L('Ещё линия', 'Another line')}</button><button class="btn ghost" id="cnext">${L('К курсу', 'Course')}</button>${contBtn}`);
      $('#cmore').onclick = () => { st.q = [pickMix()]; st.qi = 0; startLine(); };
      $('#cnext').onclick = () => navBack();
      wireCont();
      return;
    }
    st.qi++;
    if (st.qi < st.q.length) {
      say(st.errs ? L(`Ошибок: <b>${st.errs}</b>. Эту линию повторим ещё раз в конце.`, `Mistakes: <b>${st.errs}</b>. This line comes back at the end.`) : L('✅ Без ошибок.', '✅ Clean.'), st.errs ? 'mid' : 'ok');
      row(`<button class="btn" id="cnl">${L('Следующая линия →', 'Next line →')}</button>${contBtn}`);
      $('#cnl').onclick = () => startLine();
      wireCont();
      return;
    }
    const left = K.lines.map(l => lineState(color, l.moves)); const nx = Math.min(...left.map(s => s.next));
    say(L(`<b>Повторение готово.</b> Ошибок: ${st.wrongs}. ${isFinite(nx) ? `Следующий повтор ${inWhen(nx)}.` : ''}`, `<b>Review done.</b> Mistakes: ${st.wrongs}. ${isFinite(nx) ? `Next review ${inWhen(nx)}.` : ''}`), st.wrongs ? 'mid' : 'ok');
    row(`<button class="btn" id="cnext">${L('К курсу', 'Course')}</button>${contBtn}`);
    $('#cnext').onclick = () => navBack();
    wireCont();
  }
  function wireCont() {
    const b = $('#ccont'); if (!b) return;
    b.onclick = async () => {
      if (st.busy) return; st.busy = true; b.disabled = true;
      const old = st.line.moves.length, keep = mode === 'learn' && st.stage === 1; const ok = await extendLine(8);
      st.busy = false;
      if (!$('#bd')) return;
      if (!ok) { say(L('Stockfish сейчас недоступен. Попробуй ещё раз.', 'Stockfish is not available right now. Try again.'), 'bad'); b.disabled = false; return; }
      // watch just the new part; if the line was not learned yet, «по памяти» then asks the whole line
      mode = 'learn'; st.stage = 1; st.whole = keep; st.from = old; st.q = [st.li]; st.qi = 0; st.i = 0; st.errs = 0; st.bad = new Set(); st.fen = new Chess().fen(); screen();
    };
  }
  function restartLine() { st.i = 0; st.errs = 0; st.miss = 0; st.bad = new Set(); st.fen = new Chess().fen(); st.sel = null; screen(); }
  if (mode === 'mix' && st.q[0] == null) return navBack();
  startLine();
}
// the openings page: your courses with what is due
function repCoursesFill() {
  const el = $('#repc'); if (!el) return;
  const R = rep0(); repMigrate();
  const cks = Object.keys(R.courses).sort((a, b) => (R.courses[b].made || 0) - (R.courses[a].made || 0));
  if (!cks.length) { el.innerHTML = ''; return; }
  const rows = cks.map(ck => { const K = courseOf(ck); const sts = K.lines.map(l => lineState(K.c.color, l.moves)); return { ck, K, due: sts.reduce((a, s) => a + s.due, 0), nw: sts.filter(s => s.nw).length, n: sts.length, learned: sts.filter(s => !s.nw).length, next: Math.min(...sts.map(s => s.next)) }; });
  const due = rows.reduce((a, r) => a + r.due, 0);
  el.innerHTML = `<div class="card ${due ? 'focus' : ''}"><h2 class="h">${L('Мои курсы', 'My courses')}</h2>
    <p class="muted small">${due ? L(`На повторение: ${due} ${C.plural(due, 'ход', 'хода', 'ходов')}`, `Due: ${due} move${due > 1 ? 's' : ''}`) : L('Сейчас ничего не нужно повторять.', 'Nothing due right now.')}</p>
    <div class="olist">${rows.map(r => `<button class="orow" data-ck="${esc(r.ck)}"><span class="oname"><b>${esc(courseName(r.K.c))}</b><small>${r.K.c.color === 'w' ? L('белыми', 'White') : L('чёрными', 'Black')} · ${L(`выучено ${r.learned} из ${r.n}`, `learned ${r.learned} of ${r.n}`)} · ${r.due ? `<span class="tag due">${L(`повторить ${r.due}`, `${r.due} due`)}</span>` : r.learned && isFinite(r.next) ? L(`повтор ${inWhen(r.next)}`, `review ${inWhen(r.next)}`) : L('не начат', 'not started')}</small></span></button>`).join('')}</div></div>`;
  for (const b of el.querySelectorAll('[data-ck]')) b.onclick = () => { const ck = b.dataset.ck; go(() => repHome(ck)); };
}
function setArrows(el, arrows, flip) {
  const b = el.querySelector('.board'); if (!b) return;
  const old = b.querySelector('svg.arrows'); if (old) old.remove();
  if (arrows && arrows.length) b.insertAdjacentHTML('beforeend', arrowsSVG(arrows, flip));
}

// main menu, like Chess.com / Lichess: left column on computers, tab bar at the bottom on phones
const NI = {
  home: '<path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10"/><path d="M10 20v-6h4v6"/>',
  mist: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5"/>',
  pz: '<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>',
  open: '<path d="M4 5c3-1 6-1 8 1 2-2 5-2 8-1v14c-3-1-6-1-8 1-2-2-5-2-8-1z"/><path d="M12 6v14"/>',
};
function navHTML(active) {
  if (active === 'coach') active = 'home';
  const it = (k, t) => `<button class="snav${active === k ? ' on' : ''}" data-nav="${k}"${active === k ? ' aria-current="page"' : ''}><svg viewBox="0 0 24 24" aria-hidden="true">${NI[k]}</svg><span>${t}</span></button>`;
  return `<nav class="sidenav" aria-label="${L('Меню', 'Menu')}"><p class="brand snb"><i></i>rapidhomies</p>${it('home', L('Главная', 'Home'))}${it('mist', L('Мои ошибки', 'My mistakes'))}${it('pz', L('Задачи', 'Puzzles'))}${it('open', L('Дебюты', 'Openings'))}</nav>`;
}
const TABFN = { home: () => home(), mist: () => mistakes(), pz: () => puzzles(), open: () => openings() };
let LASTTAB = 'home';
// Home is the bottom of the history; every other tab is one step above it, so the phone's Back returns to Home.
function toTab(k) {
  app.onclick = null;
  if (S && S.td) S.td.cur = null;
  if (k === 'home') return NAV.d > 0 ? history.go(-NAV.d) : home();
  const fn = TABFN[k];
  if (NAV.d === 0) return go(fn);
  NAV.fns[1] = fn; NAV.fns.length = 2;
  if (NAV.d === 1) return fn();
  history.go(1 - NAV.d);
}
// leaving a lesson goes back to the tab it was started from
function backTab() { app.onclick = null; if (LASTTAB !== 'home') return TABFN[LASTTAB](); return NAV.d > 0 ? history.go(-NAV.d) : home(); }
function navWire() {
  for (const b of document.querySelectorAll('[data-nav]')) b.onclick = () => toTab(b.dataset.nav);
}
// v50: the phone's Back button goes one screen up inside the openings section (line -> course -> openings -> coach),
// instead of leaving the site. Each deeper screen is one history entry; its draw function is kept by depth.
const NAV = { d: 0, fns: [] };
function go(fn) { NAV.d++; NAV.fns[NAV.d] = fn; NAV.fns.length = NAV.d + 1; try { history.pushState({ rh: NAV.d }, ''); } catch (e) {} fn(); }
function navBack() { if (NAV.d > 0) history.back(); else { app.onclick = null; S ? home() : startScreen(); } }
window.addEventListener('popstate', e => {
  const d = (e.state && e.state.rh) || 0; const fn = NAV.fns[d];
  NAV.d = d; app.onclick = null;
  if (d > 0 && fn) return fn();
  NAV.d = 0; S ? home() : startScreen();
});
try { history.replaceState({ rh: 0 }, ''); } catch (e) {}


let openingsLoading = null;
function loadOpenings() {
  if (window.OPENINGS) return Promise.resolve();
  return openingsLoading || (openingsLoading = new Promise((res, rej) => { const sc = document.createElement('script'); sc.src = 'openings.js'; sc.onload = res; sc.onerror = () => { openingsLoading = null; rej(new Error('openings')); }; document.head.appendChild(sc); }));
}
async function openings() { LASTTAB = 'open'; if (await openingsLoad()) openingsHome(); }
async function openingsLoad() {
  if (OT && PG) return true; // already loaded once: open at once (also after the phone's Back)
  shell(`${navHTML('open')}<section class="band"><div class="card"><p id="oload">${L('Загружаю базу дебютов…', 'Loading the openings book…')}</p><span class="wtrack"><span class="wfill" id="olbar" style="width:3%"></span></span></div></section>`);
  navWire();
  const my = screenTok;
  const show = (t, f) => { if (screenTok !== my) return; const el = $('#oload'), b = $('#olbar'); if (el) el.textContent = t; if (b) b.style.width = Math.round(f * 100) + '%'; };
  try { await loadOpenings(); } catch (e) { if (screenTok === my) home(L('Не получилось загрузить базу дебютов. Проверь интернет.', 'Could not load the openings book. Check your connection.')); return false; }
  if (screenTok !== my) return false;
  await buildOpeningTree(f => show(L(`Готовлю дебюты… ${Math.round(f * 85)}%`, `Preparing openings… ${Math.round(f * 85)}%`), 0.05 + f * 0.8));
  if (screenTok !== my) return false;
  if (!PG) {
    show(L('Загружаю книгу ходов… 90%', 'Loading the move book… 90%'), 0.9);
    // the deep book is a bonus: without it the named lines still work; never wait for it more than 12 s
    try { await Promise.race([pgLoad(), sleep(12000)]); } catch (e) {}
  }
  return screenTok === my;
}

// ---------------- boot ----------------
for (const b of document.querySelectorAll('.langbar [data-l]')) b.onclick = () => setLang(b.dataset.l, true);
setLang(LS.get('coach:lang', null) || (/^ru|^uk|^be|^kk|^az/i.test(navigator.language || '') ? 'ru' : 'en'));
const last = LS.get('coach:last', '');
if (last && LS.get(key(last), null)) { S = load(last); if (window.RHA) window.RHA.seed(S.streak, (S.log || []).reduce((a, x) => a + x.total, 0)); home(); } else startScreen();
}
