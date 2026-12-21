/* Explorer: a free analysis board with live Stockfish.
   Explorer.mount(el, { fen, flip, line, at, lastMove, me, lang, onClose }) -> { destroy, setPosition }
   Needs chess.js (window.ChessLib.Chess), pieces.css, explore.css and engine/stockfish-18-lite-single.{js,wasm}. */
(function () {
  'use strict';
  let Chess = null;
  const FILES = 'abcdefgh';
  const CAP = 22;          // max search depth (battery)
  const ROOT_DEPTH = 14;   // quick search of the start position, for the verdict line
  const T = {
    ru: { first: 'В начало', back: 'Назад', fwd: 'Вперёд', last: 'В конец', flip: 'Перевернуть доску', arrow: 'Стрелка лучшего хода',
      best: 'лучший ход', close: 'Закрыть', depth: 'глубина', noEng: 'движок недоступен', loading: 'движок загружается…',
      better: 'Лучше, чем в начале', worse: 'Хуже, чем в начале', same: 'Примерно как в начале', was: 'было',
      won: 'Мат — ты выиграл', lost: 'Мат — ты проиграл', mate: 'Мат', draw: 'Ничья', hint: 'Двигай фигуры за обе стороны',
      thinking: 'считаю…', board: 'Доска для анализа', promo: 'Превращение пешки', retry: 'перезапустить' },
    en: { first: 'Start', back: 'Back', fwd: 'Forward', last: 'End', flip: 'Flip board', arrow: 'Best-move arrow',
      best: 'best move', close: 'Close', depth: 'depth', noEng: 'engine unavailable', loading: 'loading engine…',
      better: 'Better than at the start', worse: 'Worse than at the start', same: 'About the same as at the start', was: 'was',
      won: 'Checkmate — you won', lost: 'Checkmate — you lost', mate: 'Checkmate', draw: 'Draw', hint: 'Move pieces for both sides',
      thinking: 'thinking…', board: 'Analysis board', promo: 'Promotion', retry: 'restart' }
  };

  // ---------- engine (own worker; the 7 MB wasm is downloaded once and shared as a blob URL) ----------
  // v72: the wasm comes from app.js when it is there (one download for every engine on the page), and a stalled
  // download gives up after 20 s (it used to leave "loading engine…" on screen for good).
  let wasmP = null;
  function wasmURL() {
    if (typeof window.rhWasm === 'function') return window.rhWasm();
    if (!wasmP) wasmP = (async () => {
      try {
        const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 20000);
        const r = await fetch(Explorer.engineDir + 'stockfish-18-lite-single.wasm', { signal: ac.signal }).finally(() => clearTimeout(tm));
        if (r.ok) return URL.createObjectURL(new Blob([await r.arrayBuffer()], { type: 'application/wasm' }));
      } catch (e) {}
      wasmP = null; return null; // the worker then loads it itself; the next board tries the download again
    })();
    return wasmP;
  }
  // One search at a time. States: boot -> idle <-> run -> stop -> idle. A new search while one runs:
  // send `stop`, wait for its `bestmove`, then start the newest wanted search (older wanted ones are dropped).
  // v72: one engine for every board (it used to be a new worker, a new compile and a new "loading engine…"
  // for every puzzle), a watchdog for a search that stops talking, and a check when the page comes back.
  class Eng {
    constructor() {
      this.st = 'boot'; this.job = null; this.next = null; this.onFail = null; this.seen = Date.now();
      this.tick = setInterval(() => {
        if (this.dead) return clearInterval(this.tick);
        if (document.hidden) { this.seen = Date.now(); return; } // a hidden page may be frozen: judge only while it is on screen
        if (this.st === 'run' && Date.now() - this.seen > 12000) this.fail(); // Stockfish prints a line at least every few seconds
      }, 2000);
      this.boot();
    }
    async boot() {
      try {
        const u = await Promise.race([wasmURL(), new Promise(r => setTimeout(() => r(null), 25000))]);
        // v78: the script as a blob from the page (app.js), so the worker makes no request of its own
        const js = typeof window.rhJs === 'function' ? await Promise.race([window.rhJs(), new Promise(r => setTimeout(() => r(null), 16000))]) : null;
        if (this.dead) return;
        this.w = new Worker((js || Explorer.engineDir + 'stockfish-18-lite-single.js') + (u ? '#' + encodeURIComponent(u) : ''));
        this.w.onmessage = e => this.on(String(e.data));
        this.w.onerror = () => this.fail();
        this.dog = setTimeout(() => this.fail(), 45000);
        // v77: a worker that says nothing within 20 s never starts (a broken cached copy): drop the copy, start again
        this.mute = setTimeout(() => { if (!this.heard && !this.dead) { if (window.rhDropEngineCache) window.rhDropEngineCache('board engine silent'); this.fail(); } }, 20000);
        ['uci', 'setoption name Hash value 32', 'setoption name MultiPV value 3', 'isready'].forEach(c => this.send(c));
      } catch (e) { this.fail(); }
    }
    send(c) { try { this.w.postMessage(c); } catch (e) { this.fail(); } }
    on(l) {
      if (this.dead) return;
      this.seen = Date.now(); if (!this.heard) { this.heard = true; clearTimeout(this.mute); }
      if (l === 'readyok') {
        if (this.probeT) { clearTimeout(this.probeT); this.probeT = null; }
        if (this.st === 'boot') { clearTimeout(this.dog); this.st = 'idle'; this.pump(); }
        return;
      }
      if (l.startsWith('bestmove')) {
        clearTimeout(this.dog);
        const j = this.job, natural = this.st === 'run';
        this.job = null; this.st = 'idle';
        if (j && natural && j.done) j.done();
        this.pump(); return;
      }
      if (this.st === 'run' && this.job && l.startsWith('info') && l.indexOf(' pv ') > 0) this.job.info(l);
    }
    // the page came back: a phone may have killed the worker meanwhile, without an error. `isready` is answered
    // at once (even during a search); no answer = dead, start a new one.
    probe() {
      if (this.dead || this.st === 'boot' || this.probeT || !this.w) return;
      this.seen = Date.now();
      this.probeT = setTimeout(() => { this.probeT = null; this.fail(); }, 4000);
      this.send('isready');
    }
    search(job) {
      if (this.dead) return;
      this.next = job;
      if (this.st === 'run') { this.st = 'stop'; this.send('stop'); this.dog = setTimeout(() => this.fail(), 6000); }
      else if (this.st === 'idle') this.pump();
    }
    halt() { this.next = null; if (this.st === 'run') { this.st = 'stop'; this.send('stop'); this.dog = setTimeout(() => this.fail(), 6000); } }
    pump() {
      const j = this.next; if (!j || this.st !== 'idle') return;
      this.next = null; this.job = j; this.st = 'run'; this.seen = Date.now();
      this.send('position fen ' + j.fen); this.send('go depth ' + j.depth);
    }
    busy() { return this.st === 'run' && !!this.job && !this.job.bg; }
    fail() { if (this.dead) return; this.kill(); if (this.onFail) this.onFail(); }
    kill() { this.dead = true; clearTimeout(this.dog); clearTimeout(this.mute); clearTimeout(this.probeT); clearInterval(this.tick); if (shared === this) shared = null; try { if (this.w) { this.w.postMessage('quit'); this.w.terminate(); } } catch (e) {} }
  }
  let shared = null;
  function sharedEng(onFail) {
    if (!shared || shared.dead) shared = new Eng();
    shared.onFail = onFail;
    return shared;
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && shared) shared.probe(); });
  window.addEventListener('pageshow', e => { if (e.persisted && shared) shared.probe(); });
  function parseInfo(l) {
    const g = (re, d) => { const m = l.match(re); return m ? +m[1] : d; };
    return { mp: g(/ multipv (\d+)/, 1), d: g(/ depth (\d+)/, 0), cp: g(/ score cp (-?\d+)/, null), mate: g(/ score mate (-?\d+)/, null),
      bound: / (lower|upper)bound/.test(l), pv: l.split(' pv ')[1].trim().split(/\s+/) };
  }

  // ---------- scores: ev = { w: cp from White's side } | { m: mate in n, + = White mates } | { over: 'w'|'b'|'draw' } ----------
  function toWhite(fen, inf) { const s = fen.split(' ')[1] === 'b' ? -1 : 1; return inf.mate != null ? { m: inf.mate * s } : { w: inf.cp * s }; }
  function wp(ev, side) { // win chance 0..100 for `side`
    if (!ev) return 50;
    let v;
    if (ev.over) v = ev.over === 'draw' ? 50 : ev.over === 'w' ? 100 : 0;
    else if (ev.m != null) v = ev.m > 0 ? 100 : ev.m < 0 ? 0 : 50;
    else v = 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * ev.w)) - 1);
    return side === 'b' ? 100 - v : v;
  }
  function fmt(ev, side) {
    if (!ev) return '…';
    const s = side === 'b' ? -1 : 1;
    if (ev.over) return ev.over === 'draw' ? '½' : (ev.over === side ? '+#' : '−#');
    if (ev.m != null) { const m = ev.m * s; return (m > 0 ? '+' : '−') + 'M' + Math.abs(m); }
    const v = Math.round(ev.w * s / 10) / 10;
    return v === 0 ? '0.0' : (v > 0 ? '+' : '−') + Math.abs(v).toFixed(1);
  }
  const tone = (ev, side) => { const p = wp(ev, side); return p >= 60 ? 'up' : p <= 40 ? 'dn' : 'eq'; };
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  // "12." before a white move, "12…" before a black one
  const num = (fen, force) => { const p = fen.split(' '); return p[1] === 'w' ? p[5] + '.' : force ? p[5] + '…' : ''; };

  function mount(el, opts) {
    Chess = Chess || (window.ChessLib || {}).Chess;
    if (!Chess) throw new Error('Explorer: chess.js not loaded');
    const o = Object.assign({ lang: 'ru' }, opts || {});
    const t = T[o.lang] || T.ru;
    const me = o.me === 'b' ? 'b' : 'w';
    let flip = !!o.flip, arrowOn = true, nid = 0, byId = new Map(), root, cur, sel = null, alive = true;
    let eng = null, engState = 'loading', paintT = null, animT = null, drag = null, promo = null, hold = false;

    el.innerHTML = `<div class="xp" tabindex="-1">
      <div class="xp-top"><div class="xp-bar" aria-hidden="true"><i></i><b></b></div>
        <div class="xp-bwrap"><div class="board xp-board" role="grid" aria-label="${t.board}"></div></div></div>
      <div class="xp-status" aria-live="polite"></div>
      <div class="xp-ctl">
        <button data-a="first" title="${t.first}" aria-label="${t.first}">⏮</button><button data-a="back" title="${t.back}" aria-label="${t.back}">◀</button>
        <button data-a="fwd" title="${t.fwd}" aria-label="${t.fwd}">▶</button><button data-a="last" title="${t.last}" aria-label="${t.last}">⏭</button>
        <button data-a="flip" title="${t.flip}" aria-label="${t.flip}">⇅</button><button data-a="arrow" title="${t.arrow}" aria-label="${t.arrow}" aria-pressed="true">➚</button>
        <button data-a="best" class="xp-best">▶ ${t.best}</button>
        ${o.onClose ? `<button data-a="close" class="xp-x" title="${t.close}" aria-label="${t.close}">×</button>` : ''}
      </div>
      <div class="xp-eng"><div class="xp-dep"></div><div class="xp-lines"></div></div>
      <div class="xp-moves"></div></div>`;
    const $ = s => el.querySelector(s);
    const X = $('.xp'), B = $('.xp-board'), BAR = $('.xp-bar'), ST = $('.xp-status'), DEP = $('.xp-dep'), LN = $('.xp-lines'), MV = $('.xp-moves');
    const SQ = {};

    // ---------- tree ----------
    function node(fen, parent, uci, san) {
      const n = { id: ++nid, fen, parent, uci, san, kids: [], lines: [], depth: 0, ev: null };
      const ch = new Chess(fen);
      if (ch.isCheckmate()) n.ev = { over: ch.turn() === 'w' ? 'b' : 'w' };
      else if (ch.isDraw()) n.ev = { over: 'draw' };
      n.check = ch.inCheck(); n.end = !!n.ev;
      byId.set(n.id, n); return n;
    }
    function child(n, uci, add) {
      const k = n.kids.find(c => c.uci === uci); if (k) return k;
      const ch = new Chess(n.fen); let m;
      try { m = ch.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined }); } catch (e) { return null; }
      if (!m) return null;
      const c = node(ch.fen(), n, m.from + m.to + (m.promotion || ''), m.san);
      if (add !== false) n.kids.push(c);
      return c;
    }
    function reset(fen, p) {
      byId.clear(); nid = 0; sel = null;
      root = node(fen, null, (p && p.lastMove) || null, null);
      let n = root; const line = (p && p.line) || [];
      for (const u of line) { const c = child(n, u); if (!c) break; n = c; }
      const at = Math.max(0, Math.min(+(p && p.at) || 0, line.length));
      cur = root; for (let i = 0; i < at && cur.kids[0]; i++) cur = cur.kids[0];
    }

    // ---------- board ----------
    function build() {
      let h = '';
      for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
        const file = flip ? 7 - f : f, rank = flip ? r + 1 : 8 - r, sq = FILES[file] + rank;
        h += `<button class="sq${(file + rank) % 2 ? ' d' : ''}" data-sq="${sq}" tabindex="-1" aria-label="${sq}">` +
          (r === 7 ? `<i class="cf">${FILES[file]}</i>` : '') + (f === 0 ? `<i class="cr">${rank}</i>` : '') + '</button>';
      }
      B.innerHTML = h; B.dataset.flip = flip;
      B.querySelectorAll('.sq').forEach(b => { SQ[b.dataset.sq] = b; });
      BAR.classList.toggle('flip', flip);
    }
    function targets(from) {
      if (!from) return [];
      try { return new Chess(cur.fen).moves({ square: from, verbose: true }); } catch (e) { return []; }
    }
    function paint() {
      clearTimeout(animT); animT = null;
      const ch = new Chess(cur.fen), lm = cur.uci, tg = targets(sel), tgs = {};
      tg.forEach(m => { tgs[m.to] = m.captured ? 'cap' : 'dot'; });
      let kingSq = null;
      if (cur.check) for (const sq in SQ) { const p = ch.get(sq); if (p && p.type === 'k' && p.color === ch.turn()) kingSq = sq; }
      for (const sq in SQ) {
        const b = SQ[sq], p = ch.get(sq);
        let c = 'sq' + (b.classList.contains('d') ? ' d' : '');
        if (lm && (sq === lm.slice(0, 2) || sq === lm.slice(2, 4))) c += ' last';
        if (sq === sel) c += ' sel';
        if (sq === kingSq) c += ' chk';
        if (tgs[sq]) c += ' ' + tgs[sq];
        if (b.className !== c) b.className = c;
        const want = p ? 'pc ' + p.color + p.type : null, pc = b.querySelector('.pc');
        if (pc && pc.className === want) { if (pc.getAttribute('style')) pc.removeAttribute('style'); continue; }
        if (pc) pc.remove();
        if (want) { const s = document.createElement('span'); s.className = want; b.appendChild(s); }
        b.setAttribute('aria-label', sq + (p ? ' ' + p.color + p.type : ''));
      }
      B._ar = undefined; arrow();
    }
    function arrow() {
      const L = cur.lines[1], u = arrowOn && L && L.pv[0] && !cur.end ? L.pv[0] + flip : null;
      if (u === B._ar) return;
      B._ar = u; const old = B.querySelector('svg.xp-arrow'); if (old) old.remove();
      if (u) B.insertAdjacentHTML('beforeend', arrowSVG(L.pv[0]));
    }
    function arrowSVG(u) {
      const xy = sq => { const f = sq.charCodeAt(0) - 97, r = +sq[1]; return [(flip ? 7 - f : f) + 0.5, (flip ? r - 1 : 8 - r) + 0.5]; };
      const [x1, y1] = xy(u.slice(0, 2)), [x2, y2] = xy(u.slice(2, 4));
      const len = Math.hypot(x2 - x1, y2 - y1) || 1, k = (len - 0.3) / len;
      return `<svg class="xp-arrow" viewBox="0 0 8 8" aria-hidden="true"><defs><marker id="xpah" viewBox="0 0 4 4" refX="2" refY="2" markerWidth="2.2" markerHeight="2.2" orient="auto"><path d="M0,0 L4,2 L0,4 z" fill="#15924f"/></marker></defs>` +
        `<line x1="${x1}" y1="${y1}" x2="${x1 + (x2 - x1) * k}" y2="${y1 + (y2 - y1) * k}" stroke="#15924f" stroke-width="0.18" stroke-linecap="round" opacity="0.85" marker-end="url(#xpah)"/></svg>`;
    }
    // slide one piece (forward: from->to; back: to->from), then redraw
    function slide(from, to) {
      const reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
      const a = SQ[from], b = SQ[to], pc = a && a.querySelector('.pc');
      if (reduce || !pc || !b) return paint();
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      a.style.zIndex = 6; pc.style.transition = 'transform 180ms cubic-bezier(.3,.7,.4,1)';
      void pc.offsetWidth;
      pc.style.transform = `translate(${rb.left - ra.left}px,${rb.top - ra.top}px)`;
      clearTimeout(animT);
      animT = setTimeout(() => { a.style.zIndex = ''; paint(); }, 185);
    }

    // ---------- navigation ----------
    function go(n, how) {
      if (!n || n === cur) return;
      const prev = cur; cur = n; sel = null; closePromo();
      for (const sq in SQ) if (SQ[sq].style.zIndex) SQ[sq].style.zIndex = '';
      if (how === 'slide' && n.parent === prev && n.uci) { paint0(prev); slide(n.uci.slice(0, 2), n.uci.slice(2, 4)); }
      else if (how === 'slide' && prev.parent === n && prev.uci) { paint0(prev); slide(prev.uci.slice(2, 4), prev.uci.slice(0, 2)); }
      else paint();
      update(); analyse();
    }
    // the board still shows `n` (cancel a running slide first so the piece we move is in place)
    function paint0(n) { if (animT) { const c = cur; cur = n; paint(); cur = c; } }
    function play(uci, how) { const c = child(cur, uci); if (c) go(c, how); return c; }
    const act = {
      first: () => go(root, 'jump'), back: () => go(cur.parent, 'slide'), fwd: () => go(cur.kids[0], 'slide'),
      last: () => { let n = cur; while (n.kids[0]) n = n.kids[0]; go(n, n.parent === cur ? 'slide' : 'jump'); },
      flip: () => { flip = !flip; build(); paint(); setBar(); },
      arrow: () => { arrowOn = !arrowOn; $('[data-a=arrow]').setAttribute('aria-pressed', arrowOn); paint(); },
      best: () => { const L = cur.lines[1]; if (L && L.pv[0] && !cur.end) play(L.pv[0], 'slide'); },
      close: () => { if (o.onClose) o.onClose(); },
      retry: () => { fails = 0; startEng(); }
    };

    // ---------- engine ----------
    function analyse() {
      if (!eng || eng.dead) return;
      const n = cur;
      if (n.end || n.depth >= CAP) { eng.halt(); afterDone(); return; }
      eng.search({ fen: n.fen, depth: CAP, info: l => onInfo(n, l), done: () => { n.depth = Math.max(n.depth, CAP); afterDone(); } });
      update();
    }
    function onInfo(n, l) {
      const f = parseInfo(l);
      if (f.bound && n.lines[f.mp] && n.lines[f.mp].d >= f.d - 1) return; // keep the exact line with its full PV
      if (f.cp == null && f.mate == null) return;
      n.lines[f.mp] = { d: f.d, ev: toWhite(n.fen, f), pv: f.pv };
      if (f.mp === 1) { n.depth = Math.max(n.depth, f.d - 1); if (!n.evD || f.d >= n.evD) { n.ev = n.lines[1].ev; n.evD = f.d; } }
      if (!paintT) paintT = setTimeout(() => { paintT = null; if (alive) update(); }, 250);
    }
    // once the current position is done, make sure the start position has an eval (for the verdict)
    function afterDone() {
      update();
      if ((root.ev && root.evD >= 10) || root.end || !eng || eng.dead || root === cur) return;
      eng.search({ fen: root.fen, depth: ROOT_DEPTH, bg: true, info: l => {
        const f = parseInfo(l); if (f.mp !== 1 || f.bound || (f.cp == null && f.mate == null)) return;
        root.ev = toWhite(root.fen, f); root.evD = f.d;
      }, done: () => update() });
    }

    // ---------- UI updates ----------
    function setBar() {
      const ev = cur.ev, bottom = flip ? 'b' : 'w';
      BAR.querySelector('i').style.height = Math.max(3, Math.min(97, wp(ev, bottom))) + '%';
      const b = BAR.querySelector('b'); b.textContent = ev ? fmt(ev, me) : '';
      b.className = wp(ev, bottom) >= 50 ? 'lo' : 'hi';
    }
    function sanLine(fen, pv, max) {
      const ch = new Chess(fen), out = [];
      for (let i = 0; i < pv.length && out.length < max; i++) {
        const f = ch.fen(); let m;
        try { m = ch.move({ from: pv[i].slice(0, 2), to: pv[i].slice(2, 4), promotion: pv[i][4] || undefined }); } catch (e) { break; }
        if (!m) break;
        out.push({ n: num(f, i === 0), san: m.san });
      }
      return out;
    }
    function update() {
      if (!alive) return;
      setBar(); if (!animT) arrow();
      // status: verdict vs the start
      let s = '', cls = 'eq';
      if (cur.end) { s = cur.ev.over === 'draw' ? t.draw : cur.ev.over === me ? t.won : t.lost; cls = cur.ev.over === 'draw' ? 'eq' : cur.ev.over === me ? 'up' : 'dn'; }
      else if (cur === root) s = root.kids.length ? '' : t.hint;
      else if (cur.ev && root.ev && (cur.evD || 0) >= 10 && (root.evD || 0) >= 10) {
        const d = wp(cur.ev, me) - wp(root.ev, me);
        s = (d >= 6 ? t.better : d <= -6 ? t.worse : t.same) + ` · ${fmt(cur.ev, me)} (${t.was} ${fmt(root.ev, me)})`;
        cls = d >= 6 ? 'up' : d <= -6 ? 'dn' : 'eq';
      } else s = t.thinking;
      ST.textContent = s; ST.className = 'xp-status ' + cls;
      // engine panel
      $('.xp-eng').hidden = !!cur.end;
      if (engState === 'dead') { DEP.innerHTML = `<button class="xp-retry" data-a="retry">${t.noEng} · ↻ ${t.retry}</button>`; LN.innerHTML = LN._h = ''; }
      else if (cur.end) { DEP.textContent = ''; LN.innerHTML = LN._h = ''; }
      else {
        const run = eng && eng.busy() && eng.job && eng.job.fen === cur.fen;
        const d = cur.lines[1] ? cur.lines[1].d : 0;
        DEP.innerHTML = engState === 'loading' && !d ? t.loading : `${t.depth} ${d}/${CAP}${run ? ' <span class="xp-spin"></span>' : ''}`;
        let h = '';
        for (let k = 1; k <= 3; k++) {
          const L = cur.lines[k]; if (!L) continue;
          const mv = sanLine(cur.fen, L.pv, 6);
          h += `<div class="xp-line" data-k="${k}"><button class="xp-chip ${tone(L.ev, me)}" data-k="${k}" data-i="0">${fmt(L.ev, me)}</button><span class="xp-pv">` +
            mv.map((m, i) => `<button data-k="${k}" data-i="${i}">${m.n ? `<small>${m.n}</small>` : ''}${esc(m.san)}</button>`).join('') + '</span></div>';
        }
        if (!hold && LN._h !== h) { LN.innerHTML = h; LN._h = h; }
      }
      // move list
      const mh = moveList(); if (MV._h !== mh) { MV.innerHTML = mh; MV._h = mh; }
      const c = MV.querySelector('.on');
      if (c) { const r = c.getBoundingClientRect(), R = MV.getBoundingClientRect(); if (r.top < R.top || r.bottom > R.bottom) MV.scrollTop += r.top - R.top - 40; }
      // buttons
      $('[data-a=first]').disabled = $('[data-a=back]').disabled = !cur.parent;
      $('[data-a=fwd]').disabled = $('[data-a=last]').disabled = !cur.kids.length;
      $('[data-a=best]').disabled = cur.end || !cur.lines[1];
    }
    function moveList() {
      const tok = (n, force) => `<button data-id="${n.id}" class="${n === cur ? 'on' : ''}">${num(n.parent.fen, force) ? `<small>${num(n.parent.fen, force)}</small>` : ''}${esc(n.san)}</button>`;
      const walk = (n, force) => {
        let h = '';
        while (n.kids.length) {
          const [m, ...alts] = n.kids;
          h += tok(m, force); force = false;
          for (const a of alts) { h += `<span class="xp-var">(${tok(a, true)}${walk(a, false)})</span>`; force = true; }
          n = m;
        }
        return h;
      };
      return walk(root, true);
    }

    // ---------- input: click, drag, promotion ----------
    function tryMove(from, to, how) {
      const ms = targets(from).filter(m => m.to === to);
      if (!ms.length) return false;
      if (ms.some(m => m.promotion)) { openPromo(from, to); return true; }
      sel = null; play(from + to, how); return true;
    }
    function openPromo(from, to) {
      closePromo(); const c = new Chess(cur.fen).turn();
      promo = document.createElement('div'); promo.className = 'xp-promo'; promo.setAttribute('aria-label', t.promo);
      promo.innerHTML = '<div>' + 'qrbn'.split('').map(p => `<button data-p="${p}" aria-label="${p}"><span class="pc ${c}${p}"></span></button>`).join('') + '</div>';
      promo.onpointerdown = e => {
        e.stopPropagation();
        const b = e.target.closest('[data-p]'); const u = from + to + (b ? b.dataset.p : '');
        closePromo(); if (b) { sel = null; play(u, 'jump'); } else { sel = null; paint(); }
      };
      $('.xp-bwrap').appendChild(promo);
    }
    function closePromo() { if (promo) { promo.remove(); promo = null; } }
    const mine = sq => { const p = new Chess(cur.fen).get(sq); return p && p.color === cur.fen.split(' ')[1]; };
    B.addEventListener('pointerdown', e => {
      if (e.button) return;
      const b = e.target.closest('[data-sq]'); if (!b) return;
      const sq = b.dataset.sq;
      if (animT) paint();
      if (sel && sel !== sq && tryMove(sel, sq, 'slide')) return;
      if (mine(sq)) {
        const was = sel === sq; sel = sq; paint();
        const pc = b.querySelector('.pc');
        drag = { from: sq, x: e.clientX, y: e.clientY, pc, ghost: null, was };
        try { B.setPointerCapture(e.pointerId); } catch (err) {}
        e.preventDefault();
      } else if (sel) { sel = null; paint(); }
    });
    B.addEventListener('pointermove', e => {
      const d = drag; if (!d || !d.pc) return;
      if (!d.ghost) {
        if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) return;
        const r = d.pc.getBoundingClientRect(); d.w = r.width; d.h = r.height;
        d.ghost = d.pc.cloneNode(true); d.ghost.className += ' xp-ghost';
        Object.assign(d.ghost.style, { width: r.width + 'px', height: r.height + 'px' });
        document.body.appendChild(d.ghost); d.pc.style.opacity = '.3';
      }
      d.ghost.style.transform = `translate(${e.clientX - d.w / 2}px,${e.clientY - d.h / 2}px) scale(1.15)`;
      const over = document.elementFromPoint(e.clientX, e.clientY), t2 = over && over.closest && over.closest('.xp-board [data-sq]');
      B.querySelectorAll('.hov').forEach(x => x.classList.remove('hov')); if (t2) t2.classList.add('hov');
    });
    const endDrag = (e, cancel) => {
      const d = drag; drag = null; if (!d) return;
      B.querySelectorAll('.hov').forEach(x => x.classList.remove('hov'));
      if (!d.ghost) { if (d.was && !cancel) { sel = null; paint(); } return; }
      d.ghost.remove(); if (d.pc) d.pc.style.opacity = '';
      const over = !cancel && document.elementFromPoint(e.clientX, e.clientY), t2 = over && over.closest && over.closest('.xp-board [data-sq]');
      if (!(t2 && t2.dataset.sq !== d.from && tryMove(d.from, t2.dataset.sq, 'jump'))) paint();
    };
    B.addEventListener('pointerup', e => endDrag(e, false));
    B.addEventListener('pointercancel', e => endDrag(e, true));
    B.addEventListener('contextmenu', e => e.preventDefault());

    X.addEventListener('click', e => {
      const a = e.target.closest('[data-a]'); if (a && !a.disabled) return act[a.dataset.a]();
      const m = e.target.closest('.xp-moves [data-id]'); if (m) return go(byId.get(+m.dataset.id), 'slide');
      const l = e.target.closest('.xp-lines [data-k]');
      if (l) { // play the line up to the clicked move
        const L = cur.lines[+l.dataset.k]; if (!L) return;
        const upto = +(l.dataset.i || 0); let n = cur;
        for (let i = 0; i <= upto && i < L.pv.length; i++) { const c = child(n, L.pv[i]); if (!c) break; n = c; }
        go(n, n.parent === cur ? 'slide' : 'jump');
      }
    });
    // don't redraw the engine lines under a finger/mouse that is pressing one
    LN.addEventListener('pointerdown', () => { hold = true; });
    const unhold = () => { if (hold) { hold = false; setTimeout(update, 0); } };
    window.addEventListener('pointerup', unhold); window.addEventListener('pointercancel', unhold);
    const onKey = e => {
      if (!alive || !X.isConnected || !X.offsetParent || e.altKey || e.ctrlKey || e.metaKey) return;
      const ae = document.activeElement;
      if (ae && (/^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) || ae.isContentEditable)) return;
      const k = { ArrowLeft: 'back', ArrowRight: 'fwd', Home: 'first', End: 'last' }[e.key];
      if (k) { e.preventDefault(); act[k](); }
    };
    document.addEventListener('keydown', onKey);

    // ---------- start ----------
    reset(o.fen, o); build(); paint(); update();
    // v72: a crashed engine is replaced (3 times in a row at most), instead of "engine unavailable" for good
    let fails = 0;
    function startEng() {
      try {
        engState = 'loading';
        eng = sharedEng(() => {
          if (!alive) return;
          if (++fails <= 3) return startEng();
          engState = 'dead'; update();
        });
        if (eng.st !== 'boot') engState = 'ok';
        else { const iv = setInterval(() => { if (!alive || !eng || eng.dead) return clearInterval(iv); if (eng.st !== 'boot') { engState = 'ok'; fails = 0; clearInterval(iv); update(); } }, 200); }
        update(); analyse();
      } catch (e) { engState = 'dead'; update(); }
    }
    startEng();

    return {
      destroy() {
        alive = false; clearTimeout(paintT); clearTimeout(animT);
        document.removeEventListener('keydown', onKey);
        window.removeEventListener('pointerup', unhold); window.removeEventListener('pointercancel', unhold);
        if (drag && drag.ghost) drag.ghost.remove(); drag = null;
        if (eng) { eng.onFail = null; eng.halt(); } eng = null; // the engine stays up for the next board
        el.innerHTML = '';
      },
      setPosition(fen, p) {
        p = p || {};
        if (p.flip != null) flip = !!p.flip;
        reset(fen, p); build(); paint(); update(); analyse();
      }
    };
  }

  const Explorer = { mount, engineDir: 'engine/' };
  window.Explorer = Explorer;
})();
