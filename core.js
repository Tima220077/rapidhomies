/* Coach core: pure analysis logic. Works in browser (window.Coach) and Node (module.exports).
   Facts come only from Stockfish evaluations and chess rules (chess.js). Nothing is guessed. */
(function (root) {
  'use strict';
  const Chess = (root.ChessLib || (typeof require !== 'undefined' && require('./chess.js') && globalThis.ChessLib)).Chess;

  const VERSION = 'c8';            // classifier version: bump when rules change, cached games get re-classified
  const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
  let LANG = 'ru';
  const tr = (ru, en) => (LANG === 'en' ? en : ru);
  const N_RU_ACC = { p: 'пешку', n: 'коня', b: 'слона', r: 'ладью', q: 'ферзя', k: 'короля' };
  const N_RU_NOM = { p: 'пешка', n: 'конь', b: 'слон', r: 'ладья', q: 'ферзь', k: 'король' };
  const N_EN = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
  const NAME_ACC = {}, NAME_NOM = {};

  // ---------- win probability (Lichess model, cp from the player's point of view) ----------
  function wpFromCp(cp) { return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1); }
  // s: {c: cp (white POV) | null, m: mate (white POV, >0 white mates) | null}
  function wpWhite(s) {
    if (!s) return 50;
    if (s.m != null) return s.m > 0 ? 100 : 0;
    return wpFromCp(Math.max(-2000, Math.min(2000, s.c)));
  }
  function wpFor(s, color) { const w = wpWhite(s); return color === 'w' ? w : 100 - w; }
  function mateFor(s, color) { // positive = this color mates in n
    if (!s || s.m == null) return null;
    return color === 'w' ? s.m : -s.m;
  }

  // ---------- material helpers ----------
  function material(chess, color) {
    let t = 0;
    for (const row of chess.board()) for (const p of row) if (p && p.color === color) t += VAL[p.type];
    return t;
  }
  function matDiff(chess, color) { return material(chess, color) - material(chess, color === 'w' ? 'b' : 'w'); }
  function nonPawnTotal(chess) {
    let t = 0;
    for (const row of chess.board()) for (const p of row) if (p && p.type !== 'p' && p.type !== 'k') t += VAL[p.type];
    return t;
  }
  const opp = c => (c === 'w' ? 'b' : 'w');

  // Pieces of `color` (value >= minVal) that are attacked and either undefended or attacked by a cheaper piece.
  function enPrise(chess, color, minVal) {
    const out = [];
    const board = chess.board();
    for (const row of board) for (const p of row) {
      if (!p || p.color !== color || p.type === 'k' || VAL[p.type] < (minVal || 1)) continue;
      let att = chess.attackers(p.square, opp(color));
      if (!att.length) continue;
      const def = chess.attackers(p.square, color);
      // a king cannot take a defended piece
      if (def.length) att = att.filter(sq => chess.get(sq).type !== 'k');
      if (!att.length) continue;
      const minAtt = Math.min(...att.map(sq => VAL[chess.get(sq).type] || 0.5));
      if (!def.length || minAtt < VAL[p.type]) out.push({ sq: p.square, type: p.type });
    }
    return out;
  }

  // Play an engine line (uci list) and measure material change for `color`.
  // Extends past maxPlies while captures continue, so exchanges are counted to the end.
  function playLine(fen, pv, color, maxPlies) {
    const ch = new Chess(fen);
    const start = matDiff(ch, color);
    const san = [];
    const captured = []; // pieces of `color` that got captured: {sq,type}
    const won = [];      // opponent pieces captured by `color`
    let n = 0;
    for (const u of pv || []) {
      if (n >= (maxPlies || 6) && n >= 2) {
        const last = san[san.length - 1] || '';
        if (!last.includes('x') && !last.includes('+')) break;
      }
      if (n >= 12) break;
      let mv;
      try { mv = ch.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] || undefined }); } catch (e) { break; }
      if (!mv) break;
      san.push(mv.san);
      if (mv.captured) (mv.color === color ? won : captured).push({ sq: mv.to, type: mv.captured, ply: n });
      n++;
    }
    // the engine line may stop in the middle of an exchange: take back with the cheapest piece while it pays
    for (let x = 0; x < 4; x++) {
      const h = ch.history({ verbose: true }); const last = h[h.length - 1];
      if (!last || !last.captured) break;
      const caps = ch.moves({ verbose: true }).filter(m => m.to === last.to && m.captured);
      if (!caps.length) break;
      caps.sort((a, b) => VAL[a.piece] - VAL[b.piece]);
      const c = caps[0];
      const defended = (() => { const t = new Chess(ch.fen()); t.move(c.san); return t.moves({ verbose: true }).some(m => m.to === c.to && m.captured); })();
      if (defended && VAL[c.piece] > VAL[c.captured]) break; // taking would lose more than it wins
      const mv = ch.move(c.san); san.push(mv.san);
      (mv.color === color ? won : captured).push({ sq: mv.to, type: mv.captured, ply: n }); n++;
    }
    return { swing: matDiff(ch, color) - start, san, captured, won, endFen: ch.fen() };
  }

  function uciToSan(fen, uci) {
    try { const ch = new Chess(fen); const mv = ch.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined }); return mv ? mv.san : uci; } catch (e) { return uci; }
  }

  // ---------- PGN parsing ----------
  function parseClock(t) { const m = t.split(':').map(Number); return m.length === 3 ? m[0] * 3600 + m[1] * 60 + m[2] : m[0] * 60 + (m[1] || 0); }

  // g: {pgn, url?, time_class?, end_time?} ; username: case-insensitive
  function parseGame(g, username) {
    const ch = new Chess();
    try { ch.loadPgn(g.pgn); } catch (e) { return null; }
    const h = ch.getHeaders();
    const variant = (h.Variant || '').toLowerCase();
    if (variant && variant !== 'standard') return null;
    if (h.SetUp === '1' || h.FEN) return null; // custom starting positions (chess960 etc.)
    const u = username.toLowerCase();
    let color = null;
    if ((h.White || '').toLowerCase() === u) color = 'w';
    else if ((h.Black || '').toLowerCase() === u) color = 'b';
    if (!color) return null;
    const hist = ch.history({ verbose: true });
    if (hist.length < 10) return null; // too short to say anything
    const clocks = [];
    const re = /\[%clk\s+([0-9:.]+)\]/g; let m;
    while ((m = re.exec(g.pgn))) clocks.push(parseClock(m[1]));
    const tc = h.TimeControl || '';
    const initial = /^\d+/.test(tc) && !tc.includes('/') ? parseInt(tc, 10) : null; // daily games: "1/259200"
    const res = h.Result;
    const score = res === '1/2-1/2' ? 0.5 : (res === '1-0') === (color === 'w') ? 1 : 0;
    let date = g.end_time ? g.end_time * 1000 : Date.parse(((h.UTCDate || h.Date || '').replace(/\./g, '-')) + 'T' + (h.UTCTime || '12:00:00') + 'Z');
    if (!isFinite(date)) date = 0;
    const fens = [hist.length ? hist[0].before : ch.fen()];
    for (const mv of hist) fens.push(mv.after);
    return {
      id: g.url || h.Link || (h.White + h.Black + h.UTCDate + h.UTCTime),
      url: g.url || h.Link || '',
      date, color, score,
      opponent: color === 'w' ? h.Black : h.White,
      oppElo: +(color === 'w' ? h.BlackElo : h.WhiteElo) || null,
      myElo: +(color === 'w' ? h.WhiteElo : h.BlackElo) || null,
      timeClass: (initial == null ? (g.time_class || 'daily') : initial < 180 ? 'bullet' : initial < 600 ? 'blitz' : 'rapid'),
      initial,
      inc: /^\d+\+(\d+)/.test(tc) ? parseInt(tc.split('+')[1], 10) : 0,
      san: hist.map(x => x.san),
      uci: hist.map(x => x.from + x.to + (x.promotion || '')),
      fens,
      clocks: clocks.length === hist.length ? clocks : null,
    };
  }

  // Split a multi-game PGN file into single games.
  function splitPgn(text) {
    const parts = text.replace(/\r/g, '').split(/\n(?=\[Event )/);
    return parts.map(p => p.trim()).filter(p => p.startsWith('['));
  }

  // ---------- engine analysis of a game ----------
  // analyse(fen, {nodes, multipv}) -> Promise<{lines:[{cp|null, mate|null, pv:[uci]}]}> (side-to-move POV)
  async function analyseGame(game, analyse, opts) {
    const nodes = (opts && opts.nodes) || 40000;
    const out = [];
    for (let i = 0; i < game.fens.length; i++) {
      const fen = game.fens[i];
      const ch = new Chess(fen);
      const turn = ch.turn();
      if (ch.isCheckmate()) { out.push({ c: null, m: turn === 'w' ? -1 : 1, b: null, p: [] }); continue; }
      if (ch.isStalemate() || ch.isInsufficientMaterial()) { out.push({ c: 0, m: null, b: null, p: [] }); continue; }
      const r = await analyse(fen, { nodes, multipv: 1 });
      const L = r.lines[0] || { cp: 0, mate: null, pv: [] };
      const sgn = turn === 'w' ? 1 : -1;
      out.push({ c: L.mate != null ? null : sgn * L.cp, m: L.mate != null ? sgn * L.mate : null, b: L.pv[0] || null, p: L.pv.slice(0, 12) });
      if (opts && opts.onPosition) opts.onPosition(i, game.fens.length);
    }
    return out;
  }

  // Second pass: every move flagged as a mistake is re-checked with a 7x deeper search (before and after the move).
  // Measured on 240 mistakes of 29 players: 10% of the fast-pass mistakes did not hold up at depth.
  async function verifyGame(game, ev, analyse, opts) {
    const nodes = (opts && opts.nodes) || 200000;
    const out = ev.slice();
    const idx = new Set();
    for (const e of classifyGame(game, out).events) { idx.add(e.i); idx.add(e.i + 1); }
    for (const i of idx) {
      const fen = game.fens[i]; if (fen == null) continue;
      const ch = new Chess(fen); if (ch.isGameOver()) continue;
      const r = await analyse(fen, { nodes, multipv: 1 });
      const L = r.lines[0]; if (!L) continue;
      const sgn = ch.turn() === 'w' ? 1 : -1;
      out[i] = { c: L.mate != null ? null : sgn * L.cp, m: L.mate != null ? sgn * L.mate : null, b: L.pv[0] || null, p: L.pv.slice(0, 12) };
    }
    return out;
  }

  // ---------- classification ----------
  const CATS_RU = {
    hang:    { title: 'Оставляешь фигуры без защиты', short: 'Фигуры без защиты',
               rule: 'Перед ходом: кто бьёт поле, куда я иду? Кого эта фигура перестаёт защищать?',
               what: 'После твоего хода фигура стояла под боем без защиты, и соперник её забирал.' },
    tactic:  { title: 'Пропускаешь тактику соперника', short: 'Тактика соперника',
               rule: 'Перед ходом: все шахи и взятия соперника после него. Есть удар по двум фигурам сразу? Связка?',
               what: 'После твоего хода у соперника был удар (вилка, связка, шах с выигрышем), и он выигрывал материал.' },
    threat:  { title: 'Не видишь угрозу соперника', short: 'Угрозы соперника',
               rule: 'После хода соперника: что он теперь бьёт и что хочет взять следующим ходом? Потом свой план.',
               what: 'Твоя фигура уже была под боем, ты сыграл другое, и её забрали.' },
    missed:  { title: 'Упускаешь выигрыш', short: 'Упущенный выигрыш',
               rule: 'Перед ходом: мои шахи, взятия и угрозы. Что у соперника стоит без защиты?',
               what: 'Был ход с матом или выигрышем материала, а ты сыграл другой.' },
    king:    { title: 'Пропускаешь мат своему королю', short: 'Мат своему королю',
               rule: 'Перед ходом: все шахи соперника. Есть ли у короля форточка? Прикрыта ли последняя горизонталь?',
               what: 'После твоего хода у соперника был форсированный мат.' },
    convert: { title: 'Не дожимаешь выигранные партии', short: 'Выигранные партии',
               rule: 'Впереди: меняй фигуры, а не пешки. Каждый ход: шахи и взятия соперника.',
               what: 'Позиция была почти выиграна, а партия закончилась ничьей или поражением.' },
    time:    { title: 'Ошибаешься в цейтноте', short: 'Цейтнот',
               rule: 'В дебюте ходи быстрее, время трать в середине партии. В цейтноте сначала проверь, что ничего не висит.',
               what: 'Когда на часах оставалось мало времени, ошибок было заметно больше.' },
  };
  const CATS_EN = {
    hang:    { title: 'You leave pieces undefended', short: 'Undefended pieces',
               rule: 'Before you move: what attacks the square I go to? What does this piece stop defending?',
               what: 'After your move a piece stood attacked and undefended, and the opponent took it.' },
    tactic:  { title: 'You miss opponent tactics', short: 'Opponent tactics',
               rule: 'Before you move: every opponent check and capture after it. A double attack? A pin?',
               what: 'After your move the opponent had a tactic (a fork, a pin, a check that wins) and won material.' },
    threat:  { title: 'You miss the opponent\'s threat', short: 'Opponent threats',
               rule: 'After every opponent move: what does it attack now, what does the opponent want to take next? Then your plan.',
               what: 'One of your pieces was already attacked, you played something else, and it was taken.' },
    missed:  { title: 'You miss winning moves', short: 'Missed wins',
               rule: 'Before you move: my checks, captures and threats. What of theirs is undefended?',
               what: 'There was a move that mated or won material, and you played another one.' },
    king:    { title: 'You miss mates against you', short: 'Mates against you',
               rule: 'Before you move: every opponent check. Does your king have luft? Is the back rank covered?',
               what: 'After your move the opponent had a forced mate.' },
    convert: { title: 'You don\'t finish won games', short: 'Won games',
               rule: 'When ahead: trade pieces, not pawns. Every move: the opponent\'s checks and captures.',
               what: 'You had an almost winning position, but the game ended in a draw or a loss.' },
    time:    { title: 'You blunder in time trouble', short: 'Time trouble',
               rule: 'Play the opening faster and spend your time in the middlegame. In time trouble, first check that nothing hangs.',
               what: 'When your clock was low, you made noticeably more mistakes.' },
  };
  const CATS = {};
  function setLang(l) {
    LANG = l === 'en' ? 'en' : 'ru';
    const src = LANG === 'en' ? CATS_EN : CATS_RU;
    for (const c of Object.keys(CATS_RU)) CATS[c] = Object.assign(CATS[c] || {}, src[c]);
    Object.assign(NAME_ACC, LANG === 'en' ? N_EN : N_RU_ACC);
    Object.assign(NAME_NOM, LANG === 'en' ? N_EN : N_RU_NOM);
  }
  setLang('ru');
  const PRIMARY_ORDER = ['king', 'missed', 'threat', 'tactic', 'hang'];

  // The biggest piece the opponent takes in the first 6 plies, and the line shown up to that capture.
  function lossFacts(line) {
    if (!line) return { replyLine: [], lostPiece: null };
    // name the piece that matches the net loss (so a queen trade is not reported as "lost the queen")
    const early = line.won.filter(x => x.ply < 6 && VAL[x.type] <= line.swing + 1).sort((a, b) => VAL[b.type] - VAL[a.type] || a.ply - b.ply);
    if (!early.length) return { replyLine: line.san.slice(0, 3), lostPiece: null };
    return { replyLine: line.san.slice(0, early[0].ply + 1), lostPiece: early[0].type };
  }
  function lineUntilLastWin(line) {
    const last = line.won.filter(x => x.ply < 8).map(x => x.ply).pop();
    return line.san.slice(0, last != null ? last + 1 : Math.min(3, line.san.length));
  }

  // Returns per-game summary used for DNA, lessons and progress.
  function classifyGame(game, ev) {
    const me = game.color, them = opp(me);
    const res = { id: game.id, date: game.date, color: me, score: game.score, timeClass: game.timeClass,
                  moves: 0, errors: 0, phase: { op: [0, 0], mid: [0, 0], end: [0, 0] },
                  opp: { hang: 0, tactic: 0, threat: 0, missed: 0, king: 0, convert: 0, time: 0 },
                  ev: { hang: 0, tactic: 0, threat: 0, missed: 0, king: 0, convert: 0, time: 0 },
                  cost: { hang: 0, tactic: 0, threat: 0, missed: 0, king: 0, convert: 0, time: 0 },
                  normal: [0, 0], events: [], v: VERSION };
    let peak = 0;
    // seconds spent on each of my moves (live games with clocks only)
    const thinkAt = i => {
      if (!game.clocks || game.clocks[i] == null) return null;
      const before = i >= 2 ? game.clocks[i - 2] : game.initial;
      return before == null ? null : Math.max(0, Math.round((before - game.clocks[i] + (game.inc || 0)) * 10) / 10);
    };
    const myThinks = [];
    for (let i = 16; i < game.uci.length; i++) if ((i % 2 === 0) === (me === 'w')) { const t = thinkAt(i); if (t != null) myThinks.push(t); }
    myThinks.sort((a, b) => a - b);
    const medThink = myThinks.length >= 6 ? myThinks[Math.floor(myThinks.length / 2)] : null;
    res.medThink = medThink;
    res.why = {}; for (const f of WHY_KEYS) res.why[f] = [0, 0];
    res.whyAll = [0, 0];
    for (let i = 0; i < game.uci.length; i++) {
      const fen = game.fens[i];
      const ch = new Chess(fen);
      if (ch.turn() !== me) continue;
      const sB = ev[i], sA = ev[i + 1];
      if (!sB || !sA) continue;
      const wpB = wpFor(sB, me), wpA = wpFor(sA, me);
      if (i >= 10) peak = Math.max(peak, wpB);
      const drop = wpB - wpA;
      const played = game.uci[i];
      const isBest = sB.b && played === sB.b;
      const err = !isBest && drop >= 20 && wpA < 90;
      res.moves++;
      const ph = i < 20 ? 'op' : nonPawnTotal(ch) <= 13 ? 'end' : 'mid';
      res.phase[ph][0]++;
      if (err) { res.errors++; res.phase[ph][1]++; }

      const live = wpB > 8 && wpB < 97; // position not already decided
      // --- threats existing before the move
      const threatened = enPrise(ch, me, 3);
      // --- what the opponent's best line does after our move
      const oppLine = sA.p && sA.p.length ? playLine(game.fens[i + 1], sA.p, them, 6) : null;
      // our net material loss, counted from BEFORE our move (so an even trade we started is not a "loss")
      const lostMat = oppLine ? matDiff(ch, me) - matDiff(new Chess(oppLine.endFen), me) : 0;
      // --- what our best line would have done (relative to material before opponent's last move)
      let bestGain = 0, bestLine = null;
      if (sB.p && sB.p.length) {
        bestLine = playLine(fen, sB.p, me, 6);
        const ref = i > 0 ? matDiff(new Chess(game.fens[i - 1]), me) : matDiff(ch, me);
        bestGain = matDiff(new Chess(bestLine.endFen), me) - ref;
      }
      const myMate = mateFor(sB, me);
      const theirMateAfter = mateFor(sA, them);
      const theirMateBefore = mateFor(sB, them);

      const labels = [];
      // the situation of this move: used to find WHEN the player makes mistakes (not only what kind)
      const think = thinkAt(i);
      const prevSan = i > 0 ? game.san[i - 1] : '';
      const sit = {
        fast: i >= 16 && medThink != null && think != null && medThink >= 3 && think <= Math.max(1.5, medThink * 0.35),
        slow: i >= 16 && medThink != null && think != null && think >= Math.max(medThink * 2.2, medThink + 6),
        afterCap: prevSan.includes('x'),
        afterCheck: /[+#]/.test(prevSan),
        grab: game.san[i].includes('x'),
        // a STABLE advantage/deficit (also before the opponent's last move): a fresh gift from the opponent is not "being ahead"
        ahead: wpB >= 75 && i >= 2 && !!ev[i - 2] && wpFor(ev[i - 2], me) >= 75,
        behind: wpB <= 25 && i >= 2 && !!ev[i - 2] && wpFor(ev[i - 2], me) <= 25,
      };
      if (live) {
        res.whyAll[0]++; if (err) res.whyAll[1]++;
        for (const f of WHY_KEYS) if (sit[f]) { res.why[f][0]++; if (err) res.why[f][1]++; }
        // king: after our move opponent has forced mate (and it was not already forced before)
        res.opp.king++;
        if (err && theirMateAfter != null && theirMateAfter > 0 && theirMateAfter <= 6 && !(theirMateBefore > 0)) labels.push('king');
        // missed: a winning shot existed (mate or +2 material that is not a mere recapture)
        const shot = (myMate != null && myMate > 0 && myMate <= 6) || bestGain >= 2;
        if (shot) { res.opp.missed++; if (err) labels.push('missed'); }
        // threat vs hang (both need a real material loss in the opponent's line)
        const lostSquares = oppLine ? oppLine.won.map(x => x.sq) : [];
        // a plain "hanging piece": the opponent's first move simply takes a piece that was left en prise;
        // anything else that loses material (fork, pin, double attack, quiet move first) is a tactic
        const chA = new Chess(game.fens[i + 1]);
        const looseAfter = new Set(enPrise(chA, me, 1).map(x => x.sq));
        const first = sA.p && sA.p[0];
        const simpleTake = !!(first && looseAfter.has(first.slice(2, 4)) && chA.get(first.slice(2, 4)));
        const lossKind = simpleTake ? 'hang' : 'tactic';
        res.opp.tactic++;
        if (threatened.length) {
          res.opp.threat++;
          const stillThere = threatened.filter(t => t.sq !== played.slice(0, 2));
          if (err && lostMat >= 2 && stillThere.some(t => lostSquares.includes(t.sq))) labels.push('threat');
          else if (err && lostMat >= 2) { labels.push(lossKind); }
        } else if (err && lostMat >= 2) labels.push(lossKind);
        res.opp.hang++;
      }
      // time pressure (live clocks only)
      if (game.clocks && game.initial) {
        const clk = game.clocks[i];
        const low = clk != null && clk < Math.max(15, game.initial * 0.1);
        if (low) { res.opp.time++; if (err) { res.ev.time++; res.cost.time += drop; } }
        else { res.normal[0]++; if (err) res.normal[1]++; }
      }
      for (const l of labels) { res.ev[l]++; res.cost[l] += drop; }
      if (err) {
        const primary = PRIMARY_ORDER.find(c => labels.includes(c)) || 'other';
        const lowClock = !!(game.clocks && game.initial && game.clocks[i] < Math.max(15, game.initial * 0.1));
        res.events.push({
          i, cat: primary, labels, drop: Math.round(drop), fen, played, playedSan: game.san[i],
          best: sB.b, bestSan: sB.b ? uciToSan(fen, sB.b) : null, pv: (sB.p || []).slice(0, 8),
          bestLine: bestLine ? lineUntilLastWin(bestLine) : [], bestGain, myMate,
          reply: sA.b ? uciToSan(game.fens[i + 1], sA.b) : null, replyUci: sA.b || null,
          think, medThink, sit, ...rootFacts(ch, me, played, game.fens[i + 1], sA, oppLine, theirMateAfter, fen),
          ...lossFacts(oppLine),
          lostMat, theirMate: theirMateAfter,
          threatened: threatened.map(t => t.type + t.sq),
          moveNo: Math.floor(i / 2) + 1, lowClock, clock: game.clocks ? game.clocks[i] : null,
          prev: i > 0 ? game.uci[i - 1] : null, prevSan: i > 0 ? game.san[i - 1] : null,
          gameId: game.id, url: game.url, date: game.date, opponent: game.opponent, color: me,
        });
      }
    }
    // conversion: reached a clearly winning position (≥ 85% win chance) after move 5
    if (peak >= 85) { res.opp.convert = 1; if (game.score < 1) { res.ev.convert = 1; res.cost.convert = (1 - game.score) * 100; } }
    return res;
  }

  // ---------- moves in plain words (most hobby players do not read notation) ----------
  const PN = { K: 'k', Q: 'q', R: 'r', B: 'b', N: 'n', P: 'p' };
  const RU_INS = { q: 'ферзя', r: 'ладью', b: 'слона', n: 'коня' };
  function words(san) {
    if (!san) return '';
    const mate = /#/.test(san), check = !mate && /\+/.test(san);
    const s0 = san.replace(/[+#!?]/g, '');
    let t;
    if (/^O-O-O/.test(s0)) t = tr('длинная рокировка', 'castles long');
    else if (/^O-O/.test(s0)) t = tr('рокировка', 'castles');
    else {
      const m = s0.match(/^([KQRBN])?[a-h]?[1-8]?(x)?([a-h][1-8])(?:=([QRBN]))?$/); if (!m) return san;
      const p = PN[m[1] || 'P'], to = m[3];
      t = m[2] ? tr(`${N_RU_NOM[p]} бьёт на ${to}`, `${N_EN[p]} takes on ${to}`) : tr(`${N_RU_NOM[p]} идёт на ${to}`, `${N_EN[p]} to ${to}`);
      if (m[4]) t += tr(` и превращается в ${RU_INS[PN[m[4]]]}`, ` and promotes to a ${N_EN[PN[m[4]]]}`);
    }
    if (check) t += tr(' с шахом', ' with check'); if (mate) t += tr(' — мат', ' — checkmate');
    return t;
  }
  // a short line with who plays each move: "соперник: ферзь бьёт на e2 → ты: ладья бьёт на e2 → …"
  function lineWords(sans, firstIsMe, max) {
    const n = Math.min(sans.length, max || 4);
    const out = sans.slice(0, n).map((x, i) => ((i % 2 === 0) === !!firstIsMe ? tr('ты: ', 'you: ') : tr('соперник: ', 'opponent: ')) + words(x));
    return out.join(' → ') + (sans.length > n ? ' → …' : '');
  }
  function chance(wp) { return wp >= 85 ? tr('ты выигрываешь', 'you are winning') : wp >= 62 ? tr('у тебя лучше', 'you are better') : wp >= 38 ? tr('примерно равно', 'about equal') : wp >= 15 ? tr('у тебя хуже', 'you are worse') : tr('ты проигрываешь', 'you are losing'); }
  function gainWords(n) { return n >= 8 ? tr('ферзя', 'a queen') : n >= 5 ? tr('ладью', 'a rook') : n >= 3 ? tr('фигуру', 'a piece') : n === 2 ? tr('две пешки', 'two pawns') : tr('пешку', 'a pawn'); }

  // ---------- concrete board facts for the teaching text (every fact is checked with chess.js) ----------
  const RU_L = { K: 'Кр', Q: 'Ф', R: 'Л', B: 'С', N: 'К' };
  // short notation: Russian piece letters in RU (Кf5, Сxe5, 0-0), plain SAN in EN
  function nSan(san) {
    if (!san) return '';
    if (LANG === 'en') return san;
    return san.replace(/^O-O-O/, '0-0-0').replace(/^O-O/, '0-0').replace(/^[KQRBN]/, c => RU_L[c]).replace(/=([QRBN])/, (x, c) => '=' + RU_L[c]);
  }
  const seqN = a => a.map(nSan).join(' ');
  const N_RU_GEN = { p: 'пешки', n: 'коня', b: 'слона', r: 'ладьи', q: 'ферзя', k: 'короля' };
  const N_RU_INS = { p: 'пешкой', n: 'конём', b: 'слоном', r: 'ладьёй', q: 'ферзём', k: 'королём' };
  const FEM = t => t === 'r' || t === 'p';
  const pAcc = (t, sq) => tr(`${N_RU_ACC[t]}${sq ? ' ' + sq : ''}`, `the ${N_EN[t]}${sq ? ' on ' + sq : ''}`);
  const pNom = (t, sq) => tr(`${N_RU_NOM[t]}${sq ? ' ' + sq : ''}`, `the ${N_EN[t]}${sq ? ' on ' + sq : ''}`);
  const pGen = (t, sq) => tr(`${N_RU_GEN[t]}${sq ? ' ' + sq : ''}`, `the ${N_EN[t]}${sq ? ' on ' + sq : ''}`);
  const pIns = (t, sq) => tr(`${t === 'b' ? 'со' : 'с'} ${N_RU_INS[t]}${sq ? ' ' + sq : ''}`, `to the ${N_EN[t]}${sq ? ' on ' + sq : ''}`);
  const andJ = a => a.length < 2 ? (a[0] || '') : a.slice(0, -1).join(', ') + tr(' и ', ' and ') + a[a.length - 1];
  const val = t => (t === 'k' ? 99 : VAL[t]);
  const sqOk = s => typeof s === 'string' && /^[a-h][1-8]$/.test(s);
  function tryUci(ch, u) { if (!u || u.length < 4) return null; try { return ch.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] || undefined }) || null; } catch (e) { return null; } }
  function trySan(ch, s) { if (!s) return null; try { return ch.move(s) || null; } catch (e) { return null; } }
  function sansOf(fen, pv, n) { const r = []; try { const c = new Chess(fen); for (const u of (pv || []).slice(0, n)) { const m = tryUci(c, u); if (!m) break; r.push(m.san); } } catch (e) {} return r; }
  function piecesOf(ch, color) { const out = []; for (const row of ch.board()) for (const p of row) if (p && p.color === color) out.push(p); return out; }
  // enemy pieces that the piece of `color` standing on `from` attacks, most valuable first
  function hitsFrom(ch, from, color) {
    return piecesOf(ch, opp(color)).filter(p => ch.attackers(p.square, color).includes(from)).sort((a, b) => val(b.type) - val(a.type));
  }
  const guarded = (ch, sq, owner) => ch.attackers(sq, owner).length > 0;
  // real targets of a piece that just moved to m.to: the king, an undefended piece, or a piece worth more than the attacker
  function targetsOf(ch, m) {
    return hitsFrom(ch, m.to, m.color).filter(p => p.type === 'k' || (p.type !== 'p' && (!guarded(ch, p.square, p.color) || VAL[p.type] > VAL[m.piece])));
  }
  function between(a, b) {
    const f1 = a.charCodeAt(0), r1 = +a[1], f2 = b.charCodeAt(0), r2 = +b[1];
    const df = Math.sign(f2 - f1), dr = Math.sign(r2 - r1);
    if (!(f1 === f2 || r1 === r2 || Math.abs(f2 - f1) === Math.abs(r2 - r1))) return [];
    const out = []; let f = f1 + df, r = r1 + dr;
    while (f !== f2 || r !== r2) { out.push(String.fromCharCode(f) + r); f += df; r += dr; }
    return out;
  }
  // pins and skewers by the long-range pieces of `color`
  const DIRS = { b: [[1, 1], [1, -1], [-1, 1], [-1, -1]], r: [[1, 0], [-1, 0], [0, 1], [0, -1]] };
  function raysOf(ch, color) {
    const out = [];
    for (const s of piecesOf(ch, color)) {
      if (!'brq'.includes(s.type)) continue;
      for (const [df, dr] of s.type === 'q' ? DIRS.b.concat(DIRS.r) : DIRS[s.type]) {
        let f = s.square.charCodeAt(0) - 97, r = +s.square[1]; const hit = [];
        for (;;) {
          f += df; r += dr; if (f < 0 || f > 7 || r < 1 || r > 8) break;
          const sq = String.fromCharCode(97 + f) + r, p = ch.get(sq); if (!p) continue;
          hit.push({ type: p.type, color: p.color, square: sq }); if (hit.length === 2 || p.color === color) break;
        }
        if (hit.length < 2 || hit[0].color === color || hit[1].color === color) continue;
        const [a, b] = hit;
        if (a.type !== 'k' && val(b.type) > val(a.type) && (b.type === 'k' || VAL[s.type] < VAL[b.type] || !guarded(ch, b.square, b.color))) out.push({ kind: 'pin', by: s, a, b });
        else if ((a.type === 'k' || a.type === 'q') && val(a.type) > val(b.type) && VAL[b.type] >= 3) out.push({ kind: 'skewer', by: s, a, b });
      }
    }
    return out;
  }
  function newRays(before, after, color) {
    const k = x => x.kind + x.a.square + x.b.square;
    const old = new Set(raysOf(before, color).map(k));
    return raysOf(after, color).filter(x => !old.has(k(x)));
  }
  // a line opened by the moved piece: another long-range piece now hits a target
  function discovered(before, after, m) {
    const out = [];
    for (const s of piecesOf(after, m.color)) {
      if (s.square === m.to || !'brq'.includes(s.type)) continue;
      for (const t of hitsFrom(after, s.square, m.color)) {
        if (t.type !== 'k' && (VAL[t.type] < 3 || (guarded(after, t.square, t.color) && VAL[t.type] <= VAL[s.type]))) continue;
        if (between(s.square, t.square).includes(m.from)) out.push({ by: s, t });
      }
    }
    return out;
  }
  function mateIn1(ch) { // chess.js marks a mating move with '#' in its SAN
    return ch.moves().find(x => x.endsWith('#')) || null;
  }
  // the same position with the other side to move (to ask "what does he threaten?")
  function nullMove(ch) {
    if (ch.inCheck()) return null;
    const f = ch.fen().split(' '); f[1] = f[1] === 'w' ? 'b' : 'w'; f[3] = '-';
    try { return new Chess(f.join(' ')); } catch (e) { return null; }
  }
  // a mate given on the defender's first rank by a rook or queen
  function backRankMate(ch) {
    if (!ch.isCheckmate()) return false;
    const h = ch.history({ verbose: true }); const last = h[h.length - 1]; if (!last || !'rq'.includes(last.piece)) return false;
    const k = piecesOf(ch, ch.turn()).find(p => p.type === 'k'); if (!k) return false;
    const home = ch.turn() === 'w' ? '1' : '8';
    return k.square[1] === home && last.to[1] === home;
  }
  // pawns, pieces and kings in figures from the point of view of `color`
  function evText(s, color) {
    if (!s) return '';
    if (s.m != null) { const n = Math.abs(s.m); const mine = (s.m > 0) === (color === 'w'); return mine ? tr(`ты ставишь мат за ${n}`, `you mate in ${n}`) : tr(`тебе мат за ${n}`, `you get mated in ${n}`); }
    if (s.c == null) return '';
    const v = (color === 'w' ? s.c : -s.c) / 100, a = Math.abs(v) < 0.05 ? '0' : (v > 0 ? '+' : '−') + Math.abs(v).toFixed(1);
    return LANG === 'en' ? a : a.replace('.', ',');
  }

  // Facts about one move m (already played on `after`), each one checked on the board.
  // Returns [{k, t (a full short sentence), c (a short clause for one-line stories)}], strongest first.
  function moveFacts(fen, pv, mate, o) {
    o = o || {};
    const out = [];
    let before, after, m;
    try { before = new Chess(fen); after = new Chess(fen); m = tryUci(after, pv && pv[0]); } catch (e) { return out; }
    if (!m) return out;
    const me = m.color, them = opp(me), S = nSan(m.san);
    const OV = !!o.oppView;
    const youWin = x => OV ? tr(`соперник выигрывает ${x}`, `the opponent wins ${x}`) : tr(`ты выигрываешь ${x}`, `you win ${x}`);
    // 1) mate
    if (mate != null && mate > 0) {
      if (mate === 1 || after.isCheckmate()) {
        const br = backRankMate(after);
        out.push({ k: 'mate', t: br ? tr(`${S} — мат по последней горизонтали: король заперт своими пешками.`, `${S} is a back-rank mate: the king is boxed in by its own pawns.`) : tr(`${S} — мат: королю некуда уйти.`, `${S} is mate: the king has no square.`), c: tr('мат', 'mate') });
      } else {
        const sans = sansOf(fen, pv, mate * 2 - 1);
        let fin = null; try { const c = new Chess(fen); for (const s of sans) c.move(s); fin = c; } catch (e) {}
        const full = sans.length === mate * 2 - 1 && fin && fin.isCheckmate();
        const br = full && backRankMate(fin);
        out.push({ k: 'mate', t: full && sans.length <= 7 ? tr(`Мат в ${mate}: ${seqN(sans)}${br ? ' — по последней горизонтали' : ''}.`, `Mate in ${mate}: ${sans.join(' ')}${br ? ' (back rank)' : ''}.`)
          : m.promotion ? tr(`${S}: новый ферзь, дальше мат в ${mate} ${plural(mate, 'ход', 'хода', 'ходов')}.`, `${S}: a new queen, then mate in ${mate}.`)
          : tr(`${S} ведёт к мату в ${mate} ${plural(mate, 'ход', 'хода', 'ходов')}, защиты нет.`, `${S} forces mate in ${mate}; there is no defence.`), c: tr(`мат в ${mate}`, `mate in ${mate}`) });
      }
      return out;
    }
    if (mate != null && mate < 0) out.push({ k: 'lost', t: tr(`Мат уже не спасти (через ${-mate}), но ${S} держится дольше всего.`, `Mate can no longer be stopped (in ${-mate}), but ${S} lasts longest.`), c: tr('держится дольше всего', 'lasts longest') });
    // 2) the material balance of the engine line
    const line = playLine(fen, pv, me, 6);
    const recap = !!(o.prevFen && m.captured && o.prev && o.prev.slice(2, 4) === m.to);
    if (recap) { try { line.swing = matDiff(new Chess(line.endFen), me) - matDiff(new Chess(o.prevFen), me); } catch (e) {} }
    const big = line.won.filter(x => x.ply < 8 && VAL[x.type] <= line.swing + 1).sort((a, b) => VAL[b.type] - VAL[a.type])[0];
    const RU_POSS = { p: 'твою пешку', n: 'твоего коня', b: 'твоего слона', r: 'твою ладью', q: 'твоего ферзя', k: 'короля' };
    const gainTxt = big ? (OV ? tr(RU_POSS[big.type], `your ${N_EN[big.type]}`) : pAcc(big.type)) : gainWords(line.swing);
    // 3) what the move itself does
    const targets = targetsOf(after, m);
    if (targets.length >= 2 && (line.swing >= 2 || targets.some(t => t.type === 'k'))) {
      const tt = targets.slice(0, 2).map(t => pAcc(t.type, t.square));
      out.push({ k: 'fork', t: tr(`${S} нападает сразу на две фигуры: ${andJ(tt)}.`, `${S} attacks two pieces at once: ${andJ(tt)}.`), c: tr(`вилка, бьёт сразу ${andJ(tt)}`, `a fork on ${andJ(tt)}`) });
    }
    if (m.captured) {
      const free = !guarded(before, m.to, them);
      // my piece that hangs anyway (before and after): taking first is the point
      const stuck = enPrise(before, me, 3).filter(t => t.sq !== m.from && enPrise(after, me, 3).some(x => x.sq === t.sq)).sort((a, b) => VAL[b.type] - VAL[a.type])[0];
      if (stuck && VAL[m.captured] >= VAL[stuck.type]) out.push({ k: 'take', t: tr(`${S}: ${pNom(stuck.type, stuck.sq)} всё равно под боем, поэтому сначала забираешь ${pAcc(m.captured, m.to)}.`, `${S}: ${pAcc(stuck.type, stuck.sq)} is lost anyway, so you take ${pAcc(m.captured, m.to)} first.`), c: tr(`забирает ${pAcc(m.captured, m.to)}`, `takes ${pAcc(m.captured, m.to)}`) });
      else if (recap) {
        const lost = (() => { try { const p = new Chess(o.prevFen).get(m.to); return p && p.color === me ? p.type : null; } catch (e) { return null; } })();
        if (lost) out.push({ k: 'recap', t: tr(`${S} забирает обратно: иначе ты просто без ${N_RU_GEN[lost]}.`, `${S} takes back: otherwise you are simply a ${N_EN[lost]} down.`), c: tr(`берёшь ${pAcc(m.captured, m.to)} обратно`, `takes back on ${m.to}`) });
        else out.push({ k: 'take', t: tr(`${S} забирает ${pAcc(m.captured, m.to)}.`, `${S} takes ${pAcc(m.captured, m.to)}.`), c: tr(`забирает ${pAcc(m.captured, m.to)}`, `takes ${pAcc(m.captured, m.to)}`) });
      }
      else if (free) out.push({ k: 'take', t: tr(`${S} забирает ${FEM(m.captured) ? 'незащищённую' : 'незащищённого'} ${pAcc(m.captured, m.to)}.`, `${S} takes ${pAcc(m.captured, m.to)}, which nothing defends.`), c: tr(`забирает ${FEM(m.captured) ? 'незащищённую' : 'незащищённого'} ${pAcc(m.captured, m.to)}`, `wins ${pAcc(m.captured, m.to)} for free`) });
      else if (VAL[m.captured] > VAL[m.piece]) out.push({ k: 'take', t: tr(`${S}: ${N_RU_NOM[m.piece]} бьёт ${pAcc(m.captured, m.to)}, размен в твою пользу.`, `${S}: the ${N_EN[m.piece]} takes ${pAcc(m.captured, m.to)}, a trade in your favour.`), c: tr(`${N_RU_NOM[m.piece]} бьёт ${pAcc(m.captured, m.to)}`, `takes ${pAcc(m.captured, m.to)}`) });
    }
    for (const x of newRays(before, after, me).filter(x => x.by.square === m.to || between(x.by.square, x.a.square).includes(m.from)).slice(0, 1)) {
      if (x.kind === 'pin') out.push({ k: 'pin', t: tr(`${S} связывает ${pAcc(x.a.type, x.a.square)} ${pIns(x.b.type, x.b.square)}${x.b.type === 'k' ? ': ходить им нельзя' : ''}.`, `${S} pins ${pAcc(x.a.type, x.a.square)} ${pIns(x.b.type, x.b.square)}.`), c: tr(`связка: ${pAcc(x.a.type, x.a.square)} ${pIns(x.b.type)}`, `a pin on ${pAcc(x.a.type, x.a.square)}`) });
      else out.push({ k: 'skewer', t: x.a.type === 'k' ? tr(`${S} — шах, а за королём ${x.a.square} стоит ${pNom(x.b.type, x.b.square)}: король уйдёт, и ${FEM(x.b.type) ? 'она достанется' : 'он достанется'} тебе.`, `${S} is check, with ${pAcc(x.b.type, x.b.square)} behind the king: when the king moves, it falls.`) : tr(`${S} бьёт ${pAcc(x.a.type, x.a.square)} насквозь: за ${FEM(x.a.type) ? 'ней' : 'ним'} стоит ${pNom(x.b.type, x.b.square)}.`, `${S} skewers ${pAcc(x.a.type, x.a.square)}: when it moves, you take ${pAcc(x.b.type, x.b.square)}.`), c: tr(`удар насквозь: за ${N_RU_INS[x.a.type]} ${N_RU_NOM[x.b.type]} ${x.b.square}`, `a skewer, winning ${pAcc(x.b.type, x.b.square)}`) });
    }
    const disc = discovered(before, after, m)[0];
    if (disc) out.push({ k: 'disc', t: disc.t.type === 'k' ? tr(`${S} открывает линию: вскрытый шах ${N_RU_INS[disc.by.type]} ${disc.by.square}.`, `${S} opens a line: a discovered check from ${pAcc(disc.by.type, disc.by.square)}.`)
      : tr(`${S} открывает линию: ${N_RU_NOM[disc.by.type]} ${disc.by.square} теперь бьёт ${pAcc(disc.t.type, disc.t.square)}.`, `${S} opens a line: ${pAcc(disc.by.type, disc.by.square)} now hits ${pAcc(disc.t.type, disc.t.square)}.`), c: tr('вскрытое нападение', 'a discovered attack') });
    // a mate threat (only if the move is not a check: then the opponent must answer it first anyway)
    if (!after.inCheck()) {
      const n = nullMove(after); const thr = n && mateIn1(n);
      if (thr) out.push({ k: 'threat', t: tr(`${S} угрожает матом: ${nSan(thr)}.`, `${S} threatens mate: ${thr}.`), c: tr(`угроза мата ${nSan(thr)}`, `threatens ${thr} mate`) });
    }
    // a new attack on one piece
    if (!out.some(x => x.k === 'fork') && targets.length === 1 && targets[0].type !== 'k' && !m.captured) {
      const t = targets[0];
      out.push({ k: 'attack', t: tr(`${S} нападает на ${N_RU_ACC[t.type]} соперника на ${t.square}${!guarded(after, t.square, t.color) ? ', а защиты у него нет' : ''}.`, `${S} attacks the opponent's ${N_EN[t.type]} on ${t.square}${!guarded(after, t.square, t.color) ? ', and nothing defends it' : ''}.`), c: tr(`нападает на ${pAcc(t.type, t.square)}`, `attacks ${pAcc(t.type, t.square)}`) });
    }
    // 4) defence: what the opponent threatened before the move, and whether it is gone
    {
      const n0 = nullMove(before);
      const thr = n0 && mateIn1(n0);
      if (thr && !mateIn1(new Chess(after.fen()))) {
        const luft = m.piece === 'p' && Math.abs(m.from.charCodeAt(0) - (piecesOf(before, me).find(p => p.type === 'k') || { square: 'a1' }).square.charCodeAt(0)) <= 1;
        out.push({ k: 'parry', t: luft ? tr(`${S} делает королю форточку: мата ${nSan(thr)} больше нет.`, `${S} makes luft for the king: ${thr} is no longer mate.`) : tr(`${S} закрывает угрозу мата ${nSan(thr)}.`, `${S} stops the mate threat ${thr}.`), c: tr(`убирает угрозу мата ${nSan(thr)}`, `stops ${thr} mate`) });
      }
      const loose0 = enPrise(before, me, 3), loose1 = new Set(enPrise(after, me, 3).map(x => x.type + x.sq));
      for (const t of loose0.sort((a, b) => VAL[b.type] - VAL[a.type]).slice(0, 1)) {
        const att = before.attackers(t.sq, them).map(s => before.get(s).type).sort((a, b) => VAL[a] - VAL[b])[0];
        const by = att ? tr(` ${N_RU_GEN[att]}`, ` of the ${N_EN[att]}`) : '';
        if (t.sq === m.from && !loose1.has(t.type + m.to)) out.push({ k: 'save', t: tr(`${S} уводит ${N_RU_ACC[t.type]} из-под удара${by}.`, `${S} moves your attacked ${N_EN[t.type]} to safety.`), c: tr(`уводит ${N_RU_ACC[t.type]} из-под удара`, `saves the ${N_EN[t.type]}`) });
        else if (t.sq !== m.from && !loose1.has(t.type + t.sq) && !(m.captured && line.swing >= 2)) out.push({ k: 'save', t: tr(`${S} защищает ${N_RU_ACC[t.type]} на ${t.sq}, ${FEM(t.type) ? 'которая была' : 'который был'} под ударом${by}.`, `${S} protects your ${N_EN[t.type]} on ${t.sq}, which was under attack.`), c: tr(`защищает ${pAcc(t.type, t.sq)}`, `protects ${pAcc(t.type, t.sq)}`) });
      }
    }
    // 5) where the line ends (a gain is claimed only if it is not given back at the end of the line)
    const shown = lineUntilLastWin(line);
    const solid = (() => {
      if (line.swing < 1) return false;
      if (line.swing === 1 && line.captured.length) return false;
      try { const z = new Chess(line.endFen); if (z.turn() !== me) { const l = enPrise(z, me, 1).map(x => VAL[x.type]); if (l.length && Math.max(...l) >= line.swing) return false; } } catch (e) {}
      return true;
    })();
    if (solid && !recap) {
      const onlyTake = shown.length <= 1 && out.some(x => x.k === 'take');
      if (!onlyTake) out.push({ k: 'win', t: shown.length > 1 ? tr(`${seqN(shown)} — ${youWin(gainTxt)}.`, `${shown.join(' ')}: ${youWin(gainTxt)}.`) : tr(`Итог: ${youWin(gainTxt)}.`, `Result: ${youWin(gainTxt)}.`), c: tr(`выигрывает ${gainTxt}`, `wins ${gainTxt}`), gain: line.swing });
    } else if (line.swing <= -1 && !recap && !(mate != null && mate < 0)) {
      const firstLoss = line.captured.find(x => x.ply <= 3);
      const wasAttacked = firstLoss && enPrise(before, me, 1).some(t => t.sq === firstLoss.sq);
      if (firstLoss && !wasAttacked && line.swing === -1 && o.cp != null && o.cp >= 0) out.push({ k: 'gambit', t: tr(`${S} отдаёт пешку за активную игру: оценка всё равно не хуже равной.`, `${S} gives a pawn for activity; the eval stays at least equal.`), c: tr('пешка за активность', 'a pawn for activity') });
      else if (firstLoss) out.push({ k: 'least', t: tr(`${S} тоже отдаёт материал (${line.swing}), но по Stockfish остальные ходы ещё хуже.`, `${S} also gives up material (${line.swing}), but Stockfish rates every other move as worse.`), c: tr('меньшее из зол', 'the lesser evil') });
    }
    // a check that drives the king: name what it costs the opponent
    if (!out.length && after.inCheck()) {
      const rep = after.moves({ verbose: true });
      const kingOnly = rep.length && rep.every(x => x.piece === 'k');
      const castle = (before.fen().split(' ')[2] || '').match(them === 'w' ? /[KQ]/ : /[kq]/);
      if (kingOnly && castle) out.push({ k: 'check', t: tr(`${S} — шах: король соперника должен ходить и теряет рокировку.`, `${S} is check: the king must move and loses castling.`), c: tr('шах, король теряет рокировку', 'check, and the king loses castling') });
      else if (kingOnly) out.push({ k: 'check', t: tr(`${S} — шах: закрыться нечем, король должен уйти.`, `${S} is check: nothing can block, the king must move.`), c: tr('шах, королю приходится уходить', 'check, the king must move') });
    }
    // 6) quiet moves: the concrete positional point
    if (!out.length && !m.captured && !after.inCheck()) {
      const P = positional(before, after, m);
      if (P) out.push(P);
    }
    return out;
  }
  // one positional fact about a quiet move (castling, open file, development, passed pawn, pressure)
  function positional(before, after, m) {
    const S = nSan(m.san), me = m.color, home = me === 'w' ? '1' : '8';
    if (m.flags && /[kq]/.test(m.flags)) return { k: 'pos', t: tr(`${S}: король уходит из центра, ладья входит в игру.`, `${S}: the king leaves the centre and the rook joins the game.`), c: tr('король в безопасности', 'king to safety') };
    const pawnsOn = (file, color) => piecesOf(after, color).some(p => p.type === 'p' && p.square[0] === file);
    if ((m.piece === 'r' || m.piece === 'q') && m.from[0] !== m.to[0] && !pawnsOn(m.to[0], me)) {
      const open = !pawnsOn(m.to[0], opp(me));
      return { k: 'pos', t: open ? tr(`${S}: ${m.piece === 'r' ? 'ладья' : 'ферзь'} занимает открытую линию «${m.to[0]}».`, `${S}: the ${N_EN[m.piece]} takes the open ${m.to[0]}-file.`) : tr(`${S}: ${m.piece === 'r' ? 'ладья' : 'ферзь'} давит по полуоткрытой линии «${m.to[0]}».`, `${S}: the ${N_EN[m.piece]} presses on the half-open ${m.to[0]}-file.`), c: tr(`открытая линия «${m.to[0]}»`, `the ${m.to[0]}-file`) };
    }
    const K = piecesOf(before, me).find(p => p.type === 'k');
    const heavy = piecesOf(before, opp(me)).some(p => p.type === 'r' || p.type === 'q');
    const kRank2 = ch => ch ? ch.moves({ square: K.square, verbose: true }).filter(x => x.to[1] !== home).length : 0;
    if (m.piece === 'p' && K && heavy && K.square[1] === home && !'de'.includes(K.square[0]) && m.from[1] === (me === 'w' ? '2' : '7') && Math.abs(m.from.charCodeAt(0) - K.square.charCodeAt(0)) <= 1
        && kRank2(before) === 0 && !after.attackers(m.from, opp(me)).length)
      return { k: 'pos', t: tr(`${S} даёт королю форточку ${m.from}: мат по последней горизонтали больше не грозит.`, `${S} gives the king luft on ${m.from}: no more back-rank mates.`), c: tr(`форточка ${m.from} для короля`, `luft on ${m.from}`) };
    if (m.piece === 'p') {
      const dir = me === 'w' ? 1 : -1, f = m.to.charCodeAt(0);
      let passed = true;
      for (const p of piecesOf(after, opp(me))) if (p.type === 'p' && Math.abs(p.square.charCodeAt(0) - f) <= 1 && (+p.square[1] - +m.to[1]) * dir > 0) passed = false;
      if (passed) { const left = me === 'w' ? 8 - +m.to[1] : +m.to[1] - 1; return { k: 'pos', t: tr(`${S}: проходная пешка, до поля превращения ${left} ${plural(left, 'ход', 'хода', 'ходов')}.`, `${S}: a passed pawn, ${left} ${left === 1 ? 'step' : 'steps'} from promotion.`), c: tr('проходная пешка идёт вперёд', 'the passed pawn advances') }; }
    }
    if ('nb'.includes(m.piece) && m.from[1] === home && (+before.fen().split(' ')[5]) <= 14) return { k: 'pos', t: tr(`${S}: ${N_RU_NOM[m.piece]} уходит с ${m.from} и включается в игру.`, `${S}: the ${N_EN[m.piece]} leaves ${m.from} and joins the game.`), c: tr(`развивает ${N_RU_ACC[m.piece]}`, `develops the ${N_EN[m.piece]}`) };
    // pressure: an enemy pawn or piece the moved piece now attacks (maybe with a stronger piece behind it)
    const hit = hitsFrom(after, m.to, me).filter(p => p.type !== 'k')[0];
    if (hit) {
      const x = raysOf(after, me).find(r => r.by.square === m.to && r.a.square === hit.square);
      return { k: 'pos', t: x ? tr(`${S} давит на ${pAcc(hit.type, hit.square)}: за ${FEM(hit.type) ? 'ней' : 'ним'} стоит ${pNom(x.b.type, x.b.square)}.`, `${S} hits ${pAcc(hit.type, hit.square)} with ${pAcc(x.b.type, x.b.square)} behind it.`)
        : tr(`${S} давит на ${pAcc(hit.type, hit.square)}.`, `${S} puts pressure on ${pAcc(hit.type, hit.square)}.`), c: tr(`давит на ${pAcc(hit.type, hit.square)}`, `pressure on ${pAcc(hit.type, hit.square)}`) };
    }
    // mobility: the moved piece controls many more squares
    const mob = (ch, sq) => ch.moves({ square: sq, verbose: true }).length;
    let m0 = 0, m1 = 0;
    try { m0 = mob(before, m.from); const n = nullMove(after); m1 = n ? mob(n, m.to) : 0; } catch (e) {}
    if (m.piece !== 'k' && m.piece !== 'p' && m1 >= m0 + 3) return { k: 'pos', t: tr(`${S}: ${N_RU_NOM[m.piece]} на ${m.to} держит ${m1} ${plural(m1, 'поле', 'поля', 'полей')}, на ${m.from} было ${m0}.`, `${S}: the ${N_EN[m.piece]} controls ${m1} squares on ${m.to}, it had ${m0} on ${m.from}.`), c: tr(`${N_RU_NOM[m.piece]} становится активнее`, `a more active ${N_EN[m.piece]}`) };
    return null;
  }

  // What punished the move: the opponent's reply and the concrete reason it works.
  function lossInfo(e) {
    let ch0, ch1, m;
    try { ch0 = new Chess(e.fen); ch1 = new Chess(e.fen); m = tryUci(ch1, e.played); } catch (e2) { return null; }
    if (!m) return null;
    const me = m.color, them = opp(me);
    const R = { m, ch0, ch1, me, them, line: [], lostSq: null, lostType: e.lostPiece || null, cap: null };
    const c = new Chess(ch1.fen());
    const sans = e.replyLine && e.replyLine.length ? e.replyLine : e.reply ? [e.reply] : [];
    for (const s of sans.slice(0, 6)) {
      const x = trySan(c, s); if (!x) break; R.line.push(x);
      if (!R.cap && x.color === them && x.captured && (!R.lostType || x.captured === R.lostType)) { R.cap = x; R.lostSq = x.to; R.lostType = x.captured; }
    }
    R.reply = R.line[0] || null;
    R.end = c;
    return R;
  }
  // The board reason of a mistake, as one short sentence. noPunish: the reply was already shown, name the cause.
  function causeText(e, noPunish) { const r = causeRaw(e, noPunish); return r && typeof r === 'object' ? r : r ? { t: r, k: 'other' } : null; }
  function causeRaw(e, noPunish) {
    const R = lossInfo(e); if (!R) return null;
    const { m, ch0, ch1, me, them } = R;
    const P = nSan(e.playedSan || m.san), Rp = R.reply ? nSan(R.reply.san) : (e.reply ? nSan(e.reply) : '');
    const lossy = e.lostMat >= 2 || e.theirMate > 0;
    if (lossy && e.theirMate > 0) {
      const n = e.theirMate, mv = tr(`мат за ${n}`, `mate in ${n}`);
      if ('rq'.includes(m.piece) && m.from[1] === (me === 'w' ? '1' : '8') && m.to[1] !== m.from[1] && R.reply && /\+/.test(R.reply.san) && R.reply.to[1] === m.from[1])
        return tr(`${cap(N_RU_NOM[m.piece])} ${FEM(m.piece) ? 'ушла' : 'ушёл'} с последней горизонтали: ${Rp} — и ${mv}.`, `Your ${N_EN[m.piece]} left the back rank: ${Rp} and ${mv}.`);
      if (m.captured) return tr(`Ты взял ${pAcc(m.captured, m.to)} и не проверил шахи: ${Rp} — ${mv}.`, `You took ${pAcc(m.captured, m.to)} without checking the checks: ${Rp}, ${mv}.`);
      return Rp ? tr(`Перед ходом надо было проверить ${Rp}: после ${P} это ${mv}.`, `Before moving, check ${Rp}: after ${P} it is ${mv}.`) : null;
    }
    if (lossy && R.lostSq) {
      const lt = R.lostType, sq = R.lostSq;
      // 1) the moved piece itself was left en prise
      if (sq === m.to) {
        const att = ch1.attackers(m.to, them).map(s => ({ s, t: ch1.get(s).type })).sort((a, b) => VAL[a.t] - VAL[b.t]);
        const def = ch1.attackers(m.to, me).length;
        if (att.length) {
          const who = andJ(att.slice(0, 2).map(a => pNom(a.t, a.s)));
          const why = !def ? tr('защиты нет', 'nothing defends it') : VAL[att[0].t] < VAL[m.piece] ? tr(`${N_RU_NOM[att[0].t]} дешевле ${N_RU_GEN[m.piece]}`, `a ${N_EN[att[0].t]} is cheaper than a ${N_EN[m.piece]}`) : tr('нападающих больше, чем защитников', 'more attackers than defenders');
          return { k: 'hang', t: tr(`На ${m.to} ${N_RU_ACC[m.piece]} ${att.length > 1 ? 'бьют' : 'бьёт'} ${who}: ${why}.`, `On ${m.to} your ${N_EN[m.piece]} is hit by ${who}: ${why}.`) };
        }
      }
      // 2) the moved piece was the defender
      const was = ch0.get(sq);
      if (was && was.color === me && sq !== m.from && ch0.attackers(sq, me).includes(m.from) && !ch1.attackers(sq, me).length)
        return { k: 'defender', t: tr(`После ${P} ${pNom(was.type, sq)} без защиты: ${N_RU_NOM[m.piece]} ${FEM(m.piece) ? 'ушла' : 'ушёл'} с ${m.from}.`, `After ${P} ${pNom(was.type, sq)} is undefended: your ${N_EN[m.piece]} left ${m.from}.`) };
      // 3) the piece was already attacked and the move did nothing about it
      if (was && was.color === me && sq !== m.from && VAL[was.type] >= 2) {
        const att = ch0.attackers(sq, them).map(s => ({ s, t: ch0.get(s).type })).sort((a, b) => VAL[a.t] - VAL[b.t])[0];
        if (att && enPrise(ch0, me, 1).some(x => x.sq === sq)) return { k: 'stuck', t: tr(`${cap(pNom(was.type, sq))} уже ${FEM(was.type) ? 'была' : 'был'} под боем ${pGen(att.t, att.s)}, а ${P} это не исправил.`, `${cap(pNom(was.type, sq))} was already attacked by ${pAcc(att.t, att.s)}, and ${P} did nothing about it.`) };
      }
    }
    if (lossy && e.lostMat >= 2) {
      // 3b) one of my pieces was already attacked, still is after the move, and it is worth what I lost
      const stuck = enPrise(ch0, me, 3).filter(t => t.sq !== m.from && enPrise(ch1, me, 3).some(x => x.sq === t.sq) && VAL[t.type] <= e.lostMat + 1).sort((a, b) => VAL[b.type] - VAL[a.type])[0];
      if (stuck) {
        const att = ch0.attackers(stuck.sq, them).map(s => ({ s, t: ch0.get(s).type })).sort((a, b) => VAL[a.t] - VAL[b.t])[0];
        if (att) return { k: 'stuck', t: tr(`${cap(pNom(stuck.type, stuck.sq))} ${FEM(stuck.type) ? 'была' : 'был'} под боем ${pGen(att.t, att.s)}, и ${P} ${FEM(stuck.type) ? 'её' : 'его'} не спас.`, `${cap(pNom(stuck.type, stuck.sq))} was attacked by ${pAcc(att.t, att.s)}, and ${P} did not save it.`) };
      }
    }
    if (lossy && R.reply) {
      // 4) the reply is a tactic: fork, pin, skewer, discovered attack, check with a follow-up
      const a = new Chess(ch1.fen()); const r = trySan(a, R.reply.san);
      if (r) {
        const tg = targetsOf(a, r);
        if (tg.length >= 2) { const tt = andJ(tg.slice(0, 2).map(t => pAcc(t.type, t.square))); return noPunish ? tr(`Ты не проверил ${Rp}: удар сразу по двум целям — ${tt}.`, `You did not check ${Rp}: it hits ${tt} at once.`) : tr(`${Rp} — вилка: бьёт сразу ${tt}.`, `${Rp} is a fork: it hits ${tt} at once.`); }
        const x = newRays(ch1, a, them).filter(x => x.by.square === r.to)[0];
        if (x && x.kind === 'pin') return tr(`${Rp} связывает ${pAcc(x.a.type, x.a.square)} ${pIns(x.b.type, x.b.square)}, и ${FEM(x.a.type) ? 'она теряется' : 'он теряется'}.`, `${Rp} pins ${pAcc(x.a.type, x.a.square)} ${pIns(x.b.type, x.b.square)}, and it is lost.`);
        if (x && x.kind === 'skewer') return tr(`${Rp} бьёт насквозь: ${pAcc(x.a.type, x.a.square)}, а за ${FEM(x.a.type) ? 'ней' : 'ним'} ${pNom(x.b.type, x.b.square)}.`, `${Rp} is a skewer: ${pAcc(x.a.type, x.a.square)} with ${pAcc(x.b.type, x.b.square)} behind it.`);
        const d = discovered(ch1, a, r)[0];
        if (d) return tr(`${Rp} открывает линию ${N_RU_GEN[d.by.type]} ${d.by.square} на ${pAcc(d.t.type, d.t.square)}.`, `${Rp} opens the line of ${pAcc(d.by.type, d.by.square)} onto ${pAcc(d.t.type, d.t.square)}.`);
        if (/\+/.test(r.san) && R.cap && R.cap !== R.reply) return tr(`Шах ${Rp} выигрывает темп, затем ${nSan(R.cap.san)} забирает ${pAcc(R.cap.captured, R.cap.to)}.`, `The check ${Rp} gains a tempo, then ${R.cap.san} wins ${pAcc(R.cap.captured, R.cap.to)}.`);
      }
      if (R.cap) return tr(`Ты не проверил ответ ${Rp}: в итоге теряешь ${pAcc(R.cap.captured, R.cap.to)}.`, `You did not check the reply ${Rp}: it ends with the loss of ${pAcc(R.cap.captured, R.cap.to)}.`);
    }
    // a missed win
    if (!lossy && e.labels && e.labels.includes('missed') && e.best) {
      const bm = (() => { try { return tryUci(new Chess(e.fen), e.best); } catch (x) { return null; } })();
      if (bm && bm.captured && e.prev && e.prev.slice(2, 4) === bm.to && !guarded(ch0, bm.to, them))
        return tr(`Соперник последним ходом подставил ${pAcc(bm.captured, bm.to)}, а ты не взял (${nSan(bm.san)}).`, `The opponent's last move left ${pAcc(bm.captured, bm.to)} hanging, and you did not take it (${bm.san}).`);
      const f = moveFacts(e.fen, e.pv && e.pv.length ? e.pv : [e.best], e.myMate)[0];
      if (f && bm) return tr(`Ты упустил ${nSan(bm.san)}: ${f.c}.`, `You missed ${bm.san}: ${f.c}.`);
    }
    return null;
  }
  // One extra reason from the situation (clock, last move) or the kind of move that was missed.
  function contextText(e, causeKind) {
    const s = e.sit || {};
    if (s.fast && e.think != null) return tr(`Ход сделан за ${sec(e.think)} сек, обычно ты думаешь ${sec(e.medThink)}.`, `Played in ${sec(e.think)} s; you usually take ${sec(e.medThink)}.`);
    if (s.slow && e.think != null) return tr(`Ты думал ${sec(e.think)} сек (обычно ${sec(e.medThink)}), но ответ соперника не проверил.`, `You thought ${sec(e.think)} s (usually ${sec(e.medThink)}) but skipped the opponent's reply.`);
    if (s.afterCheck && e.prevSan) return tr(`Это ответ на шах ${nSan(e.prevSan)}: после шаха ищи второй удар.`, `This answered the check ${e.prevSan}: after a check, look for the second blow.`);
    const u = unseenOf(e);
    // the kind of move you did not see matters only when that move IS the blow (not a side move in a longer line)
    const blind = u && !(causeKind === 'hang' || causeKind === 'stuck' || causeKind === 'defender') && (!u.theirs || /[x+#]/.test(u.san) || e.theirMate > 0);
    if (blind) {
      const kinds = [u.b_back && tr('ход назад', 'a backward move'), u.b_knight && tr('ход конём', 'a knight move'), u.b_long && tr('дальний ход', 'a long-range move'), !u.b_knight && !u.b_long && !u.b_back && u.b_quiet && tr('тихий ход, без шаха и взятия', 'a quiet move, no check or capture')].filter(Boolean);
      if (kinds.length) return tr(`${nSan(u.san)} — ${kinds.join(' и ')}: такие ходы пропускают чаще всего.`, `${u.san} is ${kinds.join(' and ')}: the kind of move most often missed.`);
    }
    if (s.afterCap && e.prevSan) return tr(`Это ход сразу после взятия ${nSan(e.prevSan)}: сначала проверь, что изменилось.`, `This came right after the capture ${e.prevSan}: first check what changed.`);
    if (s.ahead) return tr('В этот момент ты выигрывал: при перевесе проверяй каждый ответ соперника.', 'You were winning here: when ahead, check every reply.');
    return null;
  }

  // One mistake as a short story with arrows: what you played, how it is punished, what was right, why.
  // Each line is one concrete clause, in notation.
  function story(e) {
    const lines = [], arrows = [];
    e = e || {};
    const lossy = !!(e.replyUci && (e.lostMat >= 2 || e.theirMate > 0));
    if (e.played) arrows.push({ uci: e.played, c: 'bad' });
    lines.push({ c: 'bad', t: tr(`Ты сыграл ${nSan(e.playedSan)}.`, `You played ${e.playedSan || ''}.`) });
    if (lossy) {
      arrows.push({ uci: e.replyUci, c: 'opp' });
      lines.push({ c: 'opp', t: punishText(e) });
    }
    if (e.best && e.bestSan) {
      arrows.push({ uci: e.best, c: 'best' });
      lines.push({ c: 'best', t: tr(`Надо было ${nSan(e.bestSan)}: ${bestClause(e, lossy)}.`, `Right was ${e.bestSan}: ${bestClause(e, lossy)}.`) });
    }
    const w = explainWhy(e, { noPunish: true });
    if (w.length) lines.push({ c: 'why', t: w[0] });
    return { lines, arrows };
  }
  // "Ответ Сxf7+ — мат за 2." / "Ответ: Фxg2 Кg5 Фxh1+ — ты теряешь ладью h1."
  function punishText(e) {
    const R = lossInfo(e);
    const reply = R && R.reply ? R.reply.san : e.reply;
    if (!reply) return tr('Соперник выигрывает материал.', 'The opponent wins material.');
    if (e.theirMate > 0) {
      const sans = R ? R.line.map(x => x.san) : [reply];
      const full = R && R.end && R.end.isCheckmate() && sans.length <= 5;
      return full ? tr(`Ответ: ${seqN(sans)} — мат.`, `Reply: ${sans.join(' ')}, mate.`) : tr(`Ответ ${nSan(reply)} — и мат за ${e.theirMate} ${plural(e.theirMate, 'ход', 'хода', 'ходов')}.`, `Reply ${reply}, and mate in ${e.theirMate}.`);
    }
    let sans = [reply], lost = e.lostPiece ? pAcc(e.lostPiece) : null;
    if (R && R.cap) { sans = R.line.slice(0, R.line.indexOf(R.cap) + 1).map(x => x.san); lost = pAcc(R.cap.captured, R.cap.to); }
    let tag = '';
    if (R && R.reply) {
      const a = new Chess(R.ch1.fen()); const r = trySan(a, R.reply.san);
      if (r && targetsOf(a, r).length >= 2) tag = tr(' (вилка)', ' (a fork)');
      else if (r && newRays(R.ch1, a, R.them).some(x => x.by.square === r.to && x.kind === 'pin')) tag = tr(' (связка)', ' (a pin)');
    }
    const shown = sans.length > 5 ? sans.slice(0, 5) : sans;
    return lost ? tr(`Ответ: ${seqN(shown)}${tag} — ты теряешь ${lost}.`, `Reply: ${shown.join(' ')}${tag}, and you lose ${lost}.`)
      : tr(`Ответ: ${seqN(shown)}${tag} — ты теряешь материал (${e.lostMat}).`, `Reply: ${shown.join(' ')}${tag}, and you lose material (${e.lostMat}).`);
  }
  // what the right move achieves, as one clause; when the game move lost something, say what the right one keeps
  function bestClause(e, lossy) {
    const pv = e.pv && e.pv.length && e.pv[0] === e.best ? e.pv : [e.best];
    const f = moveFacts(e.fen, pv, e.myMate)[0];
    let keep = '';
    if (lossy && !(e.myMate > 0) && !(f && (f.k === 'win' || f.k === 'fork'))) {
      if (e.theirMate > 0) keep = tr('мата нет', 'no mate');
      else { const l = playLine(e.fen, pv, e.color || new Chess(e.fen).turn(), 6); if (l.swing >= 0 && pv.length >= 2) keep = tr('ничего не теряешь', 'you lose nothing'); }
    }
    if (f && keep && f.k !== 'pos') return `${f.c}, ${keep}`;
    if (keep) return keep;
    if (f) return f.c;
    return tr('позиция держится', 'the position holds');
  }

  // ---------- WHY: the situations and board habits behind the mistakes ----------
  const WHY_KEYS = ['fast', 'slow', 'afterCap', 'afterCheck', 'grab', 'ahead'];
  // Norms from 29 real Chess.com players (rating 280 to 2400+, ~80 games each, same engine settings incl. the deep re-check), 2026-12-11.
  // LIFT: error rate in the situation / error rate elsewhere, median player. SHARE: median share among losses / missed wins.
  // A reason is shown only when the player is clearly WORSE than this norm: then it is personal, not "chess is hard".
  const POP_LIFT = { fast: 0.65, slow: 2.01, afterCap: 0.87, afterCheck: 1.08, grab: 0.93, ahead: 1.15 };
  const POP_SHARE = { movedDefender: 0.08, p_fork: 0.12, p_mate: 0.13, p_check: 0.07, m_free: 0.16, m_mate: 0.05,
    b_back: 0.12, b_long: 0.21, b_quiet: 0.19, b_knight: 0.18 };
  const P_MAX = 0.005, P_COMMON = 0.002; // one-sided binomial test; tuned so random data gives a false reason to under 5% of players
  const LF = [0]; function lfact(n) { for (let i = LF.length; i <= n; i++) LF[i] = LF[i - 1] + Math.log(i); return LF[n]; }
  function binomTail(k, n, p) { // P(X >= k), X ~ Bin(n, p)
    if (k <= 0) return 1; if (p <= 0) return 0; if (p >= 1) return 1;
    let s = 0; for (let j = k; j <= n; j++) s += Math.exp(lfact(n) - lfact(j) - lfact(n - j) + j * Math.log(p) + (n - j) * Math.log(1 - p));
    return Math.min(1, s);
  }
  // Board facts of one mistake: did the moved piece guard what was lost? how did the opponent punish it?
  function rootFacts(ch, me, played, fenAfter, sA, oppLine, theirMate, fen) {
    const out = { movedDefender: null, punish: null, punisher: null };
    const from = played.slice(0, 2), to = played.slice(2, 4);
    const moved = ch.get(from);
    if (moved && oppLine && oppLine.won.length) {
      for (const w of oppLine.won.filter(x => x.ply < 4)) {
        const p = ch.get(w.sq);
        if (!p || p.color !== me || w.sq === to || w.sq === from || p.type === 'p') continue;
        if (ch.attackers(w.sq, me).includes(from)) { out.movedDefender = { piece: moved.type, from, sq: w.sq, lost: p.type }; break; }
      }
    }
    if (sA && sA.p && sA.p.length) {
      try {
        const pi = puzzleInfo(fenAfter, sA.p, theirMate > 0 ? theirMate : null, fen, played);
        out.punish = pi.motif;
        const q = new Chess(fenAfter).get(sA.p[0].slice(0, 2)); out.punisher = q ? q.type : null;
      } catch (e) {}
    }
    return out;
  }
  // The move the player did not see: the opponent's punishing reply (material/mate loss) or his own best move (missed win).
  function unseenOf(e) {
    const loss = e.lostMat >= 2 || e.theirMate > 0;
    const uci = loss ? e.replyUci : e.labels && e.labels.includes('missed') ? e.best : null;
    const san = loss ? e.reply : e.bestSan; if (!uci || !san) return null;
    const color = loss ? opp(e.color) : e.color;
    const piece = /^[NBRQK]/.test(san) ? san[0] : 'P';
    const fwd = color === 'w' ? +uci[3] - +uci[1] : +uci[1] - +uci[3];
    const dist = Math.max(Math.abs(uci.charCodeAt(2) - uci.charCodeAt(0)), Math.abs(+uci[3] - +uci[1]));
    return { san, theirs: loss, b_back: fwd < 0 && piece !== 'K', b_long: dist >= 4, b_quiet: !/[x+#]/.test(san), b_knight: piece === 'N' };
  }
  const median = a => { const b = a.filter(x => x != null).sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : null; };
  const pct = x => Math.round(x * 100) + '%';
  const sec = x => (x == null ? '?' : x < 10 ? String(Math.round(x * 10) / 10).replace('.', LANG === 'en' ? '.' : ',') : String(Math.round(x)));

  // Ranked reasons WHY the player errs. Situations are compared with the player's own base rate
  // (error rate in that situation vs in all other moves), so a reason is shown only when it really stands out.
  function buildWhy(summaries, events) {
    let N = 0, K = 0; const agg = {};
    for (const f of WHY_KEYS) agg[f] = { n: 0, k: 0, g: 0 };
    for (const g of summaries) {
      if (!g.why) continue;
      N += g.whyAll[0]; K += g.whyAll[1];
      for (const f of WHY_KEYS) { agg[f].n += g.why[f][0]; agg[f].k += g.why[f][1]; if (g.why[f][1]) agg[f].g++; }
    }
    const out = [];
    for (const f of WHY_KEYS) {
      const a = agg[f]; if (a.n < 8 || a.k < 3 || a.g < 2) continue;
      const rate = a.k / a.n, rest = (K - a.k) / Math.max(1, N - a.n);
      const lift = rest > 0 ? rate / rest : 9;
      const p0 = Math.min(0.9, Math.max(rest, 0.002) * POP_LIFT[f]); // what a typical player would show here
      // tier 'own': worse than a typical player (personal); tier 'common': clearly worse than the player's own other moves
      const own = a.k >= 4 && rate >= p0 * 1.5 && binomTail(a.k, a.n, p0) <= P_MAX;
      const common = !own && a.k >= 4 && lift >= 1.5 && binomTail(a.k, a.n, Math.max(rest, 0.002)) <= P_COMMON;
      if (!own && !common) continue;
      const o = { id: f, k: a.k, n: a.n, K, rate, rest, lift, g: a.g, pop: POP_LIFT[f], vsPop: rate / p0, tier: own ? 'own' : 'common' };
      const mine = events.filter(e => e.sit && e.sit[f]);
      o.kMiss = mine.filter(e => e.labels && e.labels.includes('missed')).length; o.kLost = mine.length - o.kMiss;
      o.ex = mine.slice().sort((x, y) => y.drop - x.drop)[0] || null;
      if (f === 'fast' || f === 'slow') { o.tErr = median(events.filter(e => e.sit && e.sit[f]).map(e => e.think)); o.tMed = median(summaries.map(s => s.medThink)); }
      out.push(o);
    }
    const loss = events.filter(e => e.lostMat >= 2 || e.theirMate > 0);
    const gamesOf = l => new Set(l.map(e => e.gameId)).size;
    const md = loss.filter(e => e.movedDefender);
    const habitOk = (id, l, of) => l.length >= 3 && gamesOf(l) >= 2 && binomTail(l.length, of, POP_SHARE[id]) <= P_MAX && l.length / of >= POP_SHARE[id] * 1.5;
    if (habitOk('movedDefender', md, loss.length)) out.push({ tier: 'own', id: 'movedDefender', k: md.length, K: loss.length, ex: md.sort((a, b) => b.drop - a.drop)[0] });
    const byM = {};
    for (const e of loss) if (['fork', 'mate', 'mate1', 'check'].includes(e.punish)) { const m = e.punish === 'mate1' ? 'mate' : e.punish; (byM[m] = byM[m] || []).push(e); }
    for (const [m, l] of Object.entries(byM)) if (habitOk('p_' + m, l, loss.length)) {
      const pc = {}; for (const e of l) if (e.punisher) pc[e.punisher] = (pc[e.punisher] || 0) + 1;
      const top = Object.entries(pc).sort((a, b) => b[1] - a[1])[0];
      out.push({ tier: 'own', id: 'p_' + m, k: l.length, K: loss.length, piece: top && top[1] >= 2 ? top[0] : null, pieceK: top ? top[1] : 0 });
    }
    // missed wins: what kind of chance was missed
    const miss = events.filter(e => e.labels && e.labels.includes('missed'));
    const free = miss.filter(e => !(e.myMate > 0) && e.bestSan && e.bestSan.includes('x') && e.prev && e.best && e.best.slice(2, 4) === e.prev.slice(2, 4));
    const mates = miss.filter(e => e.myMate > 0);
    const top = l => l.slice().sort((x, y) => y.drop - x.drop)[0] || null;
    if (habitOk('m_free', free, miss.length)) out.push({ tier: 'own', id: 'm_free', k: free.length, K: miss.length, ex: top(free) });
    if (habitOk('m_mate', mates, miss.length)) out.push({ tier: 'own', id: 'm_mate', k: mates.length, K: miss.length, ex: top(mates) });
    // blind spots: what kind of move the player tends not to see
    const un = events.map(e => [e, unseenOf(e)]).filter(x => x[1]);
    for (const id of ['b_back', 'b_quiet', 'b_knight', 'b_long']) {
      const l = un.filter(x => x[1][id]).map(x => x[0]);
      if (habitOk(id, l, un.length)) out.push({ tier: 'own', id, k: l.length, K: un.length, ex: l.sort((a, b) => b.drop - a.drop)[0] });
    }
    // nothing proven yet: offer the clearest blind spot as a labelled hypothesis (never shown as a fact)
    if (!out.length) {
      const cand = [];
      for (const id of ['b_back', 'b_quiet', 'b_knight', 'b_long']) { const l = un.filter(x => x[1][id]).map(x => x[0]); if (l.length >= 5 && gamesOf(l) >= 3) cand.push({ id, l, K: un.length, r: (l.length / un.length) / POP_SHARE[id] }); }
      for (const [id, l] of [['movedDefender', md], ['p_fork', byM.fork || []], ['p_mate', byM.mate || []]]) if (l.length >= 5 && gamesOf(l) >= 3) cand.push({ id, l, K: loss.length, r: (l.length / loss.length) / POP_SHARE[id] });
      const best = cand.sort((a, b) => b.r - a.r)[0];
      if (best && best.r >= 1.25) {
        const o = { tier: 'hint', id: best.id, k: best.l.length, K: best.K, ex: best.l.sort((a, b) => b.drop - a.drop)[0] };
        if (best.id === 'p_fork') { const pc = {}; for (const e of best.l) if (e.punisher) pc[e.punisher] = (pc[e.punisher] || 0) + 1; const t = Object.entries(pc).sort((a, b) => b[1] - a[1])[0]; o.piece = t && t[1] >= 2 ? t[0] : null; o.pieceK = t ? t[1] : 0; }
        out.push(o);
      }
    }
    // how many mistakes the reason explains beyond the player's normal rate
    // rank by how many mistakes are explained beyond what a typical player would make
    for (const o of out) o.score = (o.tier === 'own' ? 100 : 0) + (o.tier === 'common' ? o.k * (1 - 1 / o.lift) : o.vsPop ? o.k * (1 - 1 / o.vsPop) : o.k * (1 - Math.min(0.9, POP_SHARE[o.id] * o.K / o.k)));
    out.sort((a, b) => b.score - a.score);
    for (const o of out) Object.assign(o, whyText(o));
    return out;
  }
  function whyText(o) {
    const x = Math.round(o.lift * 10) / 10, lx = String(x).replace('.', LANG === 'en' ? '.' : ',');
    const per = r => Math.max(1, Math.round(1 / Math.max(r, 0.001)));
    const px = Math.round((o.vsPop || 1) * 10) / 10, ppx = String(px).replace('.', LANG === 'en' ? '.' : ',');
    const of = tr(`${o.k} из ${o.K}`, `${o.k} of ${o.K}`);
    const errs = n => tr(`${n} ${plural(n, 'ошибка', 'ошибки', 'ошибок')}`, `${n} ${n === 1 ? 'mistake' : 'mistakes'}`);
    const games = n => tr(`${n} ${plural(n, 'партии', 'партиях', 'партиях')}`, `${n} ${n === 1 ? 'game' : 'games'}`);
    const ex = e => e && e.playedSan ? tr(` Пример: ход ${e.moveNo}, ${nSan(e.playedSan)}${e.opponent ? ' против ' + e.opponent : ''}.`, ` Example: move ${e.moveNo}, ${e.playedSan}${e.opponent ? ' vs ' + e.opponent : ''}.`) : '';
    // how the situation compares: with the player's other moves, and with a typical player
    const cmp = () => o.tier === 'common' ? tr(` Это в ${lx} раза чаще, чем на остальных твоих ходах.`, ` That is ${lx}× your rate on other moves.`)
      : tr(` Это в ${ppx} раза чаще, чем у типичного игрока в той же ситуации.`, ` That is ${ppx}× what a typical player shows here.`);
    const vs = () => tr(`Здесь у тебя 1 серьёзная ошибка на ${per(o.rate)} ходов, в остальное время 1 на ${per(o.rest)} (${errs(o.k)} в ${games(o.g)}).`,
                        `Here you make 1 serious mistake per ${per(o.rate)} moves, otherwise 1 per ${per(o.rest)} (${errs(o.k)} in ${games(o.g)}).`) + cmp();
    const FORK_BY = { n: ['конём', 'knight'], q: ['ферзём', 'queen'], p: ['пешкой', 'pawn'], b: ['слоном', 'bishop'], r: ['ладьёй', 'rook'], k: ['королём', 'king'] };
    switch (o.id) {
      case 'fast': return {
        title: tr('Ошибки на быстрых ходах', 'Mistakes on quick moves'),
        why: tr(`${of} серьёзных ошибок — ходы примерно за ${sec(o.tErr)} сек, а обычно ты думаешь ${sec(o.tMed)} сек.`, `${of} serious mistakes were moves of about ${sec(o.tErr)} s; you usually take ${sec(o.tMed)} s.`) + cmp() + ex(o.ex),
        rule: tr('Ход кажется очевидным? 3 секунды: какие шахи и взятия будут у соперника после него?', 'A move looks obvious? Take 3 seconds: what checks and captures will the opponent have after it?') };
      case 'slow': return {
        title: tr('Ошибки после долгого раздумья', 'Mistakes after long thinks'),
        why: tr(`${of} серьёзных ошибок — после раздумья около ${sec(o.tErr)} сек (обычно ${sec(o.tMed)} сек). Долго считаешь свой вариант, а простой ответ соперника не проверяешь.`, `${of} serious mistakes came after thinking about ${sec(o.tErr)} s (usually ${sec(o.tMed)} s). You calculate your own line and skip the simple reply.`) + cmp() + ex(o.ex),
        rule: tr('Долго считал? Последний шаг перед ходом: шахи и взятия соперника в конечной позиции.', 'Long think? Last step before moving: the opponent\'s checks and captures in the final position.') };
      case 'm_free': return {
        title: tr('Не берёшь подставленные фигуры', 'You leave free pieces on the board'),
        why: tr(`В ${of} упущенных выигрышей соперник своим ходом подставил фигуру, а ты её не взял.`, `In ${of} missed wins the opponent's last move hung a piece and you did not take it.`) + ex(o.ex),
        rule: tr('После хода соперника: куда он пошёл? Эта фигура защищена? Что она перестала защищать?', 'After every opponent move: where did it go, is it protected, what did it stop protecting?') };
      case 'm_mate': return {
        title: tr('Не видишь свой мат', 'You miss your own mates'),
        why: tr(`В ${of} упущенных выигрышей у тебя был мат, а ты сыграл другой ход.`, `In ${of} missed wins you had mate and played something else.`) + ex(o.ex),
        rule: tr('Король соперника рядом с твоими фигурами? Переберёшь все свои шахи до конца, прежде чем ходить.', 'Enemy king near your pieces? Go through all your checks to the end before you move.') };
      case 'afterCap': return {
        title: tr('Ошибки сразу после взятия', 'Mistakes right after a capture'),
        why: vs() + ex(o.ex),
        rule: tr('Соперник взял: 1) чем бить обратно? 2) нет ли хода сильнее? 3) что он угрожает после размена?', 'Opponent captured: 1) how do I take back? 2) is there something stronger? 3) what do they threaten after the trade?') };
      case 'afterCheck': return {
        title: tr('Ошибки после шаха', 'Mistakes after a check'),
        why: vs() + ex(o.ex),
        rule: tr('Ушёл от шаха — проверь: какая фигура осталась без защиты и какой следующий ход соперника?', 'After escaping a check: which piece is now unprotected, and what is the opponent\'s next move?') };
      case 'grab': return {
        title: tr('Ошибки при взятии материала', 'Mistakes when grabbing material'),
        why: vs() + ex(o.ex),
        rule: tr('Перед взятием: почему это отдают? Какие шахи и взятия у соперника после него?', 'Before you capture: why is it offered? What checks and captures does the opponent have after it?') };
      case 'ahead': return {
        title: tr('Расслабляешься при перевесе', 'You relax when ahead'),
        why: vs() + (o.kMiss >= 2 ? tr(` Из них ${o.kMiss} — упущенное добивание, ${o.kLost} — свой зевок.`, ` Of these, ${o.kMiss} were missed finishing blows and ${o.kLost} your own blunders.`) : '') + ex(o.ex),
        rule: tr('Ты впереди: меняй фигуры, убери короля, каждый ход проверяй шахи и взятия соперника.', 'When ahead: trade pieces, tuck the king away, check the opponent\'s checks and captures every move.') };
      case 'movedDefender': { const e = o.ex && o.ex.movedDefender; return {
        title: tr('Уводишь защитника', 'You move a defender away'),
        why: tr(`В ${of} потерь материала ты ходил фигурой, которая защищала другую.`, `In ${of} material losses you moved a piece that was guarding another.`) + (e ? tr(` Пример: ${N_RU_NOM[e.piece]} ушёл с ${e.from}, и ${N_RU_NOM[e.lost]} ${e.sq} остал${FEM(e.lost) ? 'ась' : 'ся'} без защиты (${nSan(o.ex.playedSan)}, ход ${o.ex.moveNo}).`, ` Example: your ${N_EN[e.piece]} left ${e.from} and the ${N_EN[e.lost]} on ${e.sq} was left unguarded (${o.ex.playedSan}, move ${o.ex.moveNo}).`) : ''),
        rule: tr('Перед ходом фигурой: кого она сейчас защищает? Кто останется без защиты, когда она уйдёт?', 'Before moving a piece: what is it guarding now? What is left unguarded when it leaves?') }; }
      case 'b_back': case 'b_quiet': case 'b_knight': case 'b_long': {
        const share = pct(o.k / o.K), norm = pct(POP_SHARE[o.id]);
        const u = o.ex && unseenOf(o.ex);
        const exs = u ? tr(` Пример: ${u.theirs ? 'ответ соперника' : 'твой выигрывающий ход'} ${nSan(u.san)}${o.ex.opponent ? ' против ' + o.ex.opponent : ''}, ход ${o.ex.moveNo}.`, ` Example: ${u.theirs ? "the opponent's reply" : 'your winning move'} ${u.san}${o.ex.opponent ? ' vs ' + o.ex.opponent : ''}, move ${o.ex.moveNo}.`) : '';
        const what = { b_back: tr('ходы назад', 'backward moves'), b_quiet: tr('тихие ходы с угрозой (не шах и не взятие)', 'quiet moves with a threat (no check, no capture)'), b_knight: tr('ходы конём', 'knight moves'), b_long: tr('дальние ходы слона, ладьи или ферзя', 'long moves by a bishop, rook or queen') }[o.id];
        const why = tr(`${of} ходов, которые ты не увидел (удары соперника и свои выигрыши), — ${what}: ${share}, у типичного игрока ${norm}.`, `${of} moves you did not see (opponent blows and your own wins) were ${what}: ${share}, vs ${norm} for a typical player.`)
          + (o.tier === 'hint' ? tr(' Пока это гипотеза, проверю на новых партиях.', ' A hypothesis for now; new games will tell.') : '') + exs;
        return {
          b_back: { title: tr('Не видишь ходы назад', 'You miss backward moves'), why,
            rule: tr('Ищешь ходы соперника — смотри и назад: слон, ферзь и конь бьют, отступая.', 'Scan the opponent\'s moves backwards too: bishops, queens and knights strike while retreating.') },
          b_quiet: { title: tr('Не видишь тихие ходы', 'You miss quiet moves'), why,
            rule: tr('После шахов и взятий спроси: какой спокойный ход соперника создаёт угрозу?', 'After checks and captures, ask: which calm opponent move creates a threat?') },
          b_knight: { title: tr('Не видишь ходы коня', 'You miss knight moves'), why,
            rule: tr('Перед ходом найди все поля коня соперника: кого он бьёт оттуда?', 'Before moving, find every square of the enemy knight: what does it hit from there?') },
          b_long: { title: tr('Не видишь дальние ходы', 'You miss long-range moves'), why,
            rule: tr('Проведи каждую линию и диагональ ладей, слонов и ферзя соперника до края доски.', 'Run along every line and diagonal of the enemy rooks, bishops and queen to the edge.') },
        }[o.id]; }
      case 'p_fork': return {
        title: o.piece && FORK_BY[o.piece] ? tr(`Пропускаешь вилки ${FORK_BY[o.piece][0]}`, `You walk into ${FORK_BY[o.piece][1]} forks`) : tr('Пропускаешь вилки', 'You walk into forks'),
        why: tr(`${of} потерь материала — вилка: одна фигура соперника била сразу две твои.`, `${of} material losses were forks: one enemy piece hit two of yours.`) + (o.piece ? tr(` ${o.pieceK} из них ставил ${N_RU_NOM[o.piece]}.`, ` ${o.pieceK} of them by the ${N_EN[o.piece]}.`) : ''),
        rule: o.piece === 'n' ? tr('После хода: не стоят ли две твои фигуры (или фигура и король) на одном прыжке коня соперника?', 'After your move: are two of your pieces (or a piece and the king) one enemy knight jump apart?')
          : tr('После хода: есть ли у соперника ход, который бьёт сразу две твои фигуры или короля и фигуру?', 'After your move: does the opponent have a move that hits two of your pieces, or king and piece?') };
      case 'p_mate': return {
        title: tr('Пропускаешь мат своему королю', 'You miss mates against you'),
        why: tr(`${of} самых дорогих ошибок: после твоего хода у соперника был форсированный мат.`, `${of} of your costliest mistakes: after your move the opponent had a forced mate.`),
        rule: tr('Перед ходом: все шахи соперника. Есть ли у короля форточка? Прикрыта ли последняя горизонталь?', 'Before moving: every opponent check. Does your king have luft? Is the back rank covered?') };
      case 'p_check': return {
        title: tr('Пропускаешь шах с выигрышем', 'You miss checks that win material'),
        why: tr(`${of} потерь материала начинались с шаха: шах выигрывает темп, следующим ходом соперник забирает фигуру.`, `${of} material losses began with a check: it gains a tempo, then a piece falls.`),
        rule: tr('После хода: все шахи соперника. Какой из них одновременно бьёт твою фигуру?', 'After your move: every opponent check. Which one also hits a piece of yours?') };
    }
    return { title: o.id, why: '', rule: '' };
  }
  // The reasons behind ONE mistake: at most 2 short sentences (the board cause, then the situation).
  function explainWhy(e, o) {
    const out = [];
    if (!e || !e.fen) return out;
    let c = null; try { c = causeText(e, !!(o && o.noPunish)); } catch (err) { c = null; }
    if (c) out.push(c.t);
    let x = null; try { x = contextText(e, c ? c.k : null); } catch (err) { x = null; }
    if (x && !out.some(y => y === x)) out.push(x);
    return out.slice(0, 2);
  }
  const cap = x => x ? x[0].toUpperCase() + x.slice(1) : x;

  // ---------- statistics ----------
  function wilson(k, n, z) {
    z = z || 1.96; if (!n) return [0, 1];
    const p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d;
    const h = (z / d) * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
    return [Math.max(0, c - h), Math.min(1, c + h)];
  }
  function sumCats(list) {
    const k = {}, n = {}, cost = {};
    for (const c of Object.keys(CATS)) { k[c] = 0; n[c] = 0; cost[c] = 0; }
    let normal = [0, 0];
    for (const g of list) {
      for (const c of Object.keys(CATS)) { k[c] += g.ev[c] || 0; n[c] += g.opp[c] || 0; cost[c] += g.cost[c] || 0; }
      normal[0] += g.normal[0]; normal[1] += g.normal[1];
    }
    return { k, n, cost, normal };
  }

  // Chess DNA: ranked weaknesses with evidence. Only categories with enough evidence are ranked.
  function buildDNA(summaries) {
    const games = summaries.length;
    const S = sumCats(summaries);
    const items = [];
    for (const c of Object.keys(CATS)) {
      const k = S.k[c], n = S.n[c];
      // in how many different games it happened: one bad game should not decide the main weakness
      const gk = summaries.filter(g => (g.ev && g.ev[c]) > 0).length;
      let enough = k >= 3 && n >= 8 && gk >= 2;
      if (c === 'convert') enough = k >= 2 && n >= 3;
      if (c === 'time') {
        const nr = S.normal[1] / Math.max(1, S.normal[0]);
        const lr = k / Math.max(1, n);
        // time pressure counts only if mistakes are clearly more frequent than with normal time
        enough = gk >= 2 && k >= 3 && n >= 10 && S.normal[0] >= 100 && lr > nr * 1.8 && wilson(k, n, 1.28)[0] > nr;
      }
      const perGame = S.cost[c] / Math.max(1, games);
      items.push({ cat: c, k, n, gk, rate: n ? k / n : 0, ci: wilson(k, n), perGame, enough,
                   per10: Math.round((k / Math.max(1, games)) * 10 * 10) / 10 });
    }
    // Priority: average win-chance lost per game, shrunk toward zero when evidence is thin.
    for (const it of items) it.priority = it.enough ? it.perGame * (it.gk / (it.gk + 2)) : 0;
    // "time" overlaps with the other categories; rank it below the board-pattern categories it overlaps.
    const ranked = items.filter(i => i.enough).sort((a, b) => b.priority - a.priority);
    const tIdx = ranked.findIndex(r => r.cat === 'time');
    if (tIdx === 0 && ranked.length > 1) ranked.push(ranked.splice(0, 1)[0]);

    // facts for the profile
    const ph = { op: [0, 0], mid: [0, 0], end: [0, 0] };
    let w = 0, d = 0, l = 0; const byColor = { w: [0, 0], b: [0, 0] };
    for (const g of summaries) {
      for (const p of ['op', 'mid', 'end']) { ph[p][0] += g.phase[p][0]; ph[p][1] += g.phase[p][1]; }
      if (g.score === 1) w++; else if (g.score === 0.5) d++; else l++;
      byColor[g.color][0]++; byColor[g.color][1] += g.score;
    }
    return { games, items, ranked, phases: ph, record: { w, d, l }, byColor, normal: S.normal };
  }

  // Progress: compare earlier games vs later games, rate per opportunity, two-proportion z-test.
  function compare(older, newer) {
    const A = sumCats(older), B = sumCats(newer);
    const out = {};
    for (const c of Object.keys(CATS)) {
      const k1 = A.k[c], n1 = A.n[c], k2 = B.k[c], n2 = B.n[c];
      const minN = c === 'convert' ? 3 : 8;
      let status = 'few';
      if (n1 >= minN && n2 >= minN) {
        const p1 = k1 / n1, p2 = k2 / n2, p = (k1 + k2) / (n1 + n2);
        const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
        const z = se > 0 ? (p2 - p1) / se : 0;
        const gk1 = older.filter(g => (g.ev && g.ev[c]) > 0).length, gk2 = newer.filter(g => (g.ev && g.ev[c]) > 0).length;
        status = k1 + k2 < 6 ? 'few' : z <= -1.96 && gk1 >= 2 ? 'better' : z >= 1.96 && gk2 >= 2 ? 'worse' : 'same';
      }
      out[c] = { k1, n1, k2, n2, r1: n1 ? k1 / n1 : null, r2: n2 ? k2 / n2 : null, status,
                 g1: older.length, g2: newer.length };
    }
    return out;
  }

  // Plain-language explanation of one event. Every sentence is backed by engine output or rules.
  function explain(e, o) {
    const parts = [];
    const mvw = n => tr(plural(n, 'ход', 'хода', 'ходов'), n === 1 ? 'move' : 'moves');
    const rl = (e.replyLine || []).map(nSan).join(' ');
    if (e.theirMate > 0 && e.reply) parts.push(tr(`После ${nSan(e.playedSan)} у соперника мат в ${e.theirMate} ${mvw(e.theirMate)}: ${rl || nSan(e.reply)}.`, `After ${e.playedSan} the opponent has mate in ${e.theirMate}: ${rl || e.reply}.`));
    else if (e.reply && e.lostMat >= 2) parts.push(tr(`После ${nSan(e.playedSan)}: ${rl || nSan(e.reply)} — ты теряешь ${e.lostPiece ? NAME_ACC[e.lostPiece] : 'материал'}.`, `After ${e.playedSan}: ${rl || e.reply}, and you lose ${e.lostPiece ? 'the ' + N_EN[e.lostPiece] : 'material'}.`));
    else if (e.reply) parts.push(tr(`Сильнейший ответ на ${nSan(e.playedSan)}: ${nSan(e.reply)}.`, `The strongest reply to ${e.playedSan}: ${e.reply}.`));
    if (e.cat === 'threat' && e.threatened && e.threatened.length) {
      const t = e.threatened[0];
      parts.unshift(tr(`${cap(N_RU_NOM[t[0]])} ${t.slice(1)} уже ${FEM(t[0]) ? 'была' : 'был'} под ударом.`, `Your ${N_EN[t[0]]} on ${t.slice(1)} was already attacked.`));
    }
    if (e.bestSan && !(o && o.noBest)) {
      if (e.myMate > 0) parts.push(tr(`Лучше ${nSan(e.bestSan)}: мат в ${e.myMate} ${mvw(e.myMate)}.`, `Better: ${e.bestSan}, mate in ${e.myMate}.`));
      else if (e.bestGain >= 2 && e.bestLine && e.bestLine.length) parts.push(tr(`Лучше ${nSan(e.bestSan)}: ${seqN(e.bestLine)} (+${e.bestGain}).`, `Better: ${e.bestSan}: ${e.bestLine.join(' ')} (+${e.bestGain}).`));
      else parts.push(tr(`Лучше ${nSan(e.bestSan)}.`, `Better: ${e.bestSan}.`));
    }
    return parts.join(' ');
  }

  // ---------- puzzle difficulty and motif (board facts only) ----------
  // Returns {motif, score, tier} for the best move `uci` in `fen`, with `pv` the engine line and
  // `mate` (moves to mate for the side to move, if any).
  function puzzleInfo(fen, pv, mate, prevFen, prev) {
    const ch0 = new Chess(fen); const me = ch0.turn(), them = opp(me);
    const best = pv && pv[0]; if (!best) return { motif: 'quiet', score: 3, tier: 'hard' };
    const ch1 = new Chess(fen);
    let mv; try { mv = ch1.move({ from: best.slice(0, 2), to: best.slice(2, 4), promotion: best[4] || undefined }); } catch (e) { mv = null; }
    if (!mv) return { motif: 'quiet', score: 3, tier: 'hard' };
    const line = playLine(fen, pv, me, 6);
    // a recapture: the opponent's last move captured on the square we now take on
    const recap = !!(prevFen && prev && mv.captured && prev.slice(2, 4) === mv.to && (() => { try { return !!new Chess(prevFen).get(mv.to); } catch (e) { return false; } })());
    if (recap) { try { line.swing = matDiff(new Chess(line.endFen), me) - matDiff(new Chess(prevFen), me); } catch (e) {} }
    // mate: given by the engine, or the line itself ends in checkmate
    if (mate == null) { const c = new Chess(fen); for (let k = 0; k < Math.min(pv.length, 9); k++) { try { c.move({ from: pv[k].slice(0, 2), to: pv[k].slice(2, 4), promotion: pv[k][4] || undefined }); } catch (e) { break; } if (c.isCheckmate()) { if (k % 2 === 0) mate = k / 2 + 1; break; } } }
    // forcing: every one of my moves in the line is a check, a capture or a promotion
    const forcing = (() => { const c = new Chess(fen); let ok = true; for (let k = 0; k < Math.min(pv.length, 6); k++) { let m; try { m = c.move({ from: pv[k].slice(0, 2), to: pv[k].slice(2, 4), promotion: pv[k][4] || undefined }); } catch (e) { break; } if (k % 2 === 0 && !(m.captured || m.promotion || /[+#]/.test(m.san))) { ok = false; break; } } return ok; })();
    const winPly = line.won.filter(x => x.ply < 8).map(x => x.ply).pop();
    const lineLen = winPly != null ? winPly + 1 : 1;
    const oldAtt = new Set(enPrise(ch0, them, 3).map(x => x.sq));
    const hits = enPrise(ch1, them, 3).filter(x => !oldAtt.has(x.sq) && x.sq !== mv.to && ch1.attackers(x.sq, me).includes(mv.to)).length;
    const fork = hits >= 2 || (hits >= 1 && ch1.inCheck()); // a check plus an attack on a piece is a (royal) fork
    const saved = enPrise(ch0, me, 3).some(t => t.sq === mv.from);
    let motif = 'quiet';
    if (mate != null && mate > 0) motif = mate === 1 ? 'mate1' : 'mate';
    else if (fork) motif = 'fork';
    else if (mv.captured && line.swing >= 2) motif = 'capture';
    else if (recap && line.swing > -1) motif = 'recapture';
    else if (/[+#]/.test(mv.san)) motif = 'check';
    else if (saved) motif = 'save';
    else if (line.swing >= 2) motif = 'attack';
    let score = { mate1: 0, recapture: 0.3, capture: 0.5, save: 0.8, check: 1.5, fork: 1.8, attack: 2.2, mate: 2, quiet: 3 }[motif];
    score += Math.max(0, lineLen - 1) * 0.5;
    if (motif === 'mate') score += Math.min(3, mate - 2) * 0.8;
    const tier = score < 1.2 ? 'easy' : score < 2.6 ? 'medium' : 'hard';
    return { motif, score: Math.round(score * 10) / 10, tier, lineLen, forcing, swing: line.swing };
  }
  function motifName(m) {
    return {
      mate1: tr('мат в 1 ход', 'mate in 1'), mate: tr('матовая атака', 'mating attack'), fork: tr('вилка', 'fork'),
      capture: tr('забрать фигуру', 'win a piece'), recapture: tr('забрать обратно', 'take back'), save: tr('спасти фигуру', 'save your piece'), check: tr('шах', 'check'),
      attack: tr('атака с выигрышем материала', 'attack that wins material'), quiet: tr('тихий сильный ход', 'quiet strong move'),
    }[m] || m;
  }

  // Why the engine's best move is best: at most 3 short sentences, each one checked on the board
  // (chess.js) or taken from the Stockfish line. lines: engine lines for `fen` (side-to-move POV),
  // lines[0] = best, lines[1] = second best (optional). ctx: {playedSan, wpPlayed, evPlayed, color, prev, prevFen, oppView}
  function whyBest(fen, lines, ctx) {
    const out = [];
    const L = lines && lines[0]; if (!L || !L.pv || !L.pv[0]) return out;
    ctx = ctx || {};
    const OV = !!ctx.oppView; // the side to move is the OPPONENT (lesson step "see it through his eyes")
    let ch0; try { ch0 = new Chess(fen); } catch (e) { return out; }
    const me = ch0.turn();
    const ch1 = new Chess(fen); const mv = tryUci(ch1, L.pv[0]); if (!mv) return out;
    let facts = [];
    try { facts = moveFacts(fen, L.pv, L.mate, { prev: ctx.prev, prevFen: ctx.prevFen, cp: L.mate == null ? L.cp : null, oppView: OV }); } catch (e) { facts = []; }
    // keep the two most telling facts; a material line is worth showing next to the idea that wins it
    const pick = [];
    const first = facts[0]; if (first) pick.push(first);
    const second = ['win', 'parry', 'save', 'threat', 'pin', 'disc', 'skewer', 'least'].map(k => facts.find(f => f !== first && f.k === k)).find(Boolean);
    if (second && !(first && first.k === 'mate')) pick.push(second);
    for (const f of pick) out.push(f.t);
    // the numbers: eval after the best move, and after the game move (player's point of view)
    const pov = ctx.color || (OV ? opp(me) : me);
    const sgn = me === 'w' ? 1 : -1;
    const sBest = L.mate != null ? { c: null, m: sgn * L.mate } : { c: sgn * (L.cp || 0), m: null };
    const wpB = Math.round(wpFor(sBest, pov));
    let res = tr(`После этого хода: ${evText(sBest, pov)} (${chance(wpB)})`, `After this move: ${evText(sBest, pov)} (${chance(wpB)})`);
    if (!OV && ctx.playedSan && ctx.playedSan !== mv.san) {
      if (ctx.evPlayed) res += tr(`; после ${nSan(ctx.playedSan)} в партии: ${evText(ctx.evPlayed, pov)}`, `; after ${ctx.playedSan} in the game: ${evText(ctx.evPlayed, pov)}`);
      else if (ctx.wpPlayed != null) res += tr(`; после ${nSan(ctx.playedSan)} в партии ${chance(ctx.wpPlayed)}`, `; after ${ctx.playedSan} in the game ${chance(ctx.wpPlayed)}`);
    }
    out.push(res + '.');
    return out.slice(0, 3);
  }
  function plural(n, one, few, many) { if (LANG === 'en') return n === 1 ? one : many; const a = n % 10, b = n % 100; return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 10 || b >= 20) ? few : many; }

  const api = { VERSION, verifyGame, words, lineWords, story, buildWhy, explainWhy, WHY_KEYS, POP_LIFT, unseenOf, CATS, setLang, whyBest, lineUntilLastWin, puzzleInfo, motifName, tr: (a, b) => tr(a, b), parseGame, splitPgn, analyseGame, classifyGame, buildDNA, compare, explain,
                wilson, wpFor, wpWhite, uciToSan, enPrise, playLine, plural, NAME_ACC, NAME_NOM };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Coach = api;
})(typeof window !== 'undefined' ? window : globalThis);
