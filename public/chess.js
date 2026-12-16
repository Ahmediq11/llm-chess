// Minimal, complete chess rules engine (legal moves, SAN, FEN, PGN, draw rules).
(function (global) {
  'use strict';
  const FILES = 'abcdefgh';
  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const sqName = (s) => FILES[s & 7] + (8 - (s >> 3));
  const nameSq = (n) => (8 - parseInt(n[1], 10)) * 8 + FILES.indexOf(n[0]);
  const colorOf = (p) => (p ? (p === p.toUpperCase() ? 'w' : 'b') : null);
  const typeOf = (p) => (p ? p.toLowerCase() : null);
  const opp = (c) => (c === 'w' ? 'b' : 'w');
  const inB = (r, f) => r >= 0 && r < 8 && f >= 0 && f < 8;
  const N_OFF = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
  const K_OFF = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
  const R_DIR = [[-1, 0], [1, 0], [0, -1], [0, 1]];
  const B_DIR = [[-1, -1], [-1, 1], [1, -1], [1, 1]];

  function parseFEN(fen) {
    const parts = fen.trim().split(/\s+/);
    const board = new Array(64).fill(null);
    let i = 0;
    for (const ch of parts[0]) {
      if (ch === '/') continue;
      if (/\d/.test(ch)) i += +ch;
      else board[i++] = ch;
    }
    if (i !== 64) throw new Error('Invalid FEN');
    return {
      board,
      turn: parts[1] === 'b' ? 'b' : 'w',
      castle: parts[2] && parts[2] !== '-' ? parts[2] : '',
      ep: parts[3] && parts[3] !== '-' ? nameSq(parts[3]) : -1,
      half: +(parts[4] || 0),
      full: +(parts[5] || 1),
    };
  }

  function toFEN(s) {
    let out = '';
    for (let r = 0; r < 8; r++) {
      let e = 0;
      for (let f = 0; f < 8; f++) {
        const p = s.board[r * 8 + f];
        if (!p) e++;
        else { if (e) { out += e; e = 0; } out += p; }
      }
      if (e) out += e;
      if (r < 7) out += '/';
    }
    return `${out} ${s.turn} ${s.castle || '-'} ${s.ep >= 0 ? sqName(s.ep) : '-'} ${s.half} ${s.full}`;
  }

  function attacked(b, sq, by) {
    const r = sq >> 3, f = sq & 7;
    const pr = by === 'w' ? r + 1 : r - 1;
    const pp = by === 'w' ? 'P' : 'p';
    for (const df of [-1, 1]) if (inB(pr, f + df) && b[pr * 8 + f + df] === pp) return true;
    const nn = by === 'w' ? 'N' : 'n', kk = by === 'w' ? 'K' : 'k';
    for (const [dr, df] of N_OFF) { const rr = r + dr, ff = f + df; if (inB(rr, ff) && b[rr * 8 + ff] === nn) return true; }
    for (const [dr, df] of K_OFF) { const rr = r + dr, ff = f + df; if (inB(rr, ff) && b[rr * 8 + ff] === kk) return true; }
    const rq = by === 'w' ? 'RQ' : 'rq', bq = by === 'w' ? 'BQ' : 'bq';
    for (const [dirs, set] of [[R_DIR, rq], [B_DIR, bq]]) {
      for (const [dr, df] of dirs) {
        let rr = r + dr, ff = f + df;
        while (inB(rr, ff)) {
          const p = b[rr * 8 + ff];
          if (p) { if (set.includes(p)) return true; break; }
          rr += dr; ff += df;
        }
      }
    }
    return false;
  }

  const kingSq = (b, c) => b.indexOf(c === 'w' ? 'K' : 'k');
  const inCheck = (s) => { const k = kingSq(s.board, s.turn); return k >= 0 && attacked(s.board, k, opp(s.turn)); };

  function pseudo(s) {
    const b = s.board, us = s.turn, them = opp(us), mv = [];
    const push = (from, to, extra) => mv.push(Object.assign({ from, to, piece: b[from], captured: b[to] }, extra));
    for (let sq = 0; sq < 64; sq++) {
      const p = b[sq];
      if (!p || colorOf(p) !== us) continue;
      const t = typeOf(p), r = sq >> 3, f = sq & 7;
      if (t === 'p') {
        const dir = us === 'w' ? -1 : 1, start = us === 'w' ? 6 : 1, last = us === 'w' ? 0 : 7;
        const pawnPush = (to, extra) => {
          if ((to >> 3) === last) for (const pr of ['q', 'r', 'b', 'n']) push(sq, to, Object.assign({ promo: pr }, extra));
          else push(sq, to, extra);
        };
        const one = r + dir;
        if (inB(one, f) && !b[one * 8 + f]) {
          pawnPush(one * 8 + f);
          const two = r + 2 * dir;
          if (r === start && !b[two * 8 + f]) push(sq, two * 8 + f, { flag: 'double' });
        }
        for (const df of [-1, 1]) {
          if (!inB(one, f + df)) continue;
          const to = one * 8 + f + df;
          if (b[to] && colorOf(b[to]) === them) pawnPush(to);
          else if (to === s.ep) push(sq, to, { flag: 'ep', captured: us === 'w' ? 'p' : 'P' });
        }
      } else if (t === 'n' || t === 'k') {
        for (const [dr, df] of t === 'n' ? N_OFF : K_OFF) {
          const rr = r + dr, ff = f + df;
          if (!inB(rr, ff)) continue;
          const to = rr * 8 + ff;
          if (!b[to] || colorOf(b[to]) === them) push(sq, to);
        }
        if (t === 'k') {
          const c = s.castle;
          if (us === 'w' && sq === 60) {
            if (c.includes('K') && !b[61] && !b[62] && b[63] === 'R' && !attacked(b, 60, 'b') && !attacked(b, 61, 'b') && !attacked(b, 62, 'b')) push(60, 62, { flag: 'K' });
            if (c.includes('Q') && !b[59] && !b[58] && !b[57] && b[56] === 'R' && !attacked(b, 60, 'b') && !attacked(b, 59, 'b') && !attacked(b, 58, 'b')) push(60, 58, { flag: 'Q' });
          } else if (us === 'b' && sq === 4) {
            if (c.includes('k') && !b[5] && !b[6] && b[7] === 'r' && !attacked(b, 4, 'w') && !attacked(b, 5, 'w') && !attacked(b, 6, 'w')) push(4, 6, { flag: 'K' });
            if (c.includes('q') && !b[3] && !b[2] && !b[1] && b[0] === 'r' && !attacked(b, 4, 'w') && !attacked(b, 3, 'w') && !attacked(b, 2, 'w')) push(4, 2, { flag: 'Q' });
          }
        }
      } else {
        const dirs = t === 'r' ? R_DIR : t === 'b' ? B_DIR : R_DIR.concat(B_DIR);
        for (const [dr, df] of dirs) {
          let rr = r + dr, ff = f + df;
          while (inB(rr, ff)) {
            const to = rr * 8 + ff;
            if (!b[to]) push(sq, to);
            else { if (colorOf(b[to]) === them) push(sq, to); break; }
            rr += dr; ff += df;
          }
        }
      }
    }
    return mv;
  }

  function apply(s, m) {
    const b = s.board.slice(), us = s.turn, p = b[m.from];
    b[m.to] = m.promo ? (us === 'w' ? m.promo.toUpperCase() : m.promo) : p;
    b[m.from] = null;
    if (m.flag === 'ep') b[m.to + (us === 'w' ? 8 : -8)] = null;
    if (m.flag === 'K') { const [a, z] = us === 'w' ? [63, 61] : [7, 5]; b[z] = b[a]; b[a] = null; }
    if (m.flag === 'Q') { const [a, z] = us === 'w' ? [56, 59] : [0, 3]; b[z] = b[a]; b[a] = null; }
    let c = s.castle;
    if (p === 'K') c = c.replace(/[KQ]/g, '');
    if (p === 'k') c = c.replace(/[kq]/g, '');
    const rm = { 63: 'K', 56: 'Q', 7: 'k', 0: 'q' };
    for (const sq of [m.from, m.to]) if (rm[sq]) c = c.replace(rm[sq], '');
    return {
      board: b,
      turn: opp(us),
      castle: c,
      ep: m.flag === 'double' ? (m.from + m.to) / 2 : -1,
      half: typeOf(p) === 'p' || m.captured ? 0 : s.half + 1,
      full: us === 'b' ? s.full + 1 : s.full,
    };
  }

  const isLegal = (s, m) => { const n = apply(s, m); return !attacked(n.board, kingSq(n.board, s.turn), n.turn); };
  const hasLegal = (s) => pseudo(s).some((m) => isLegal(s, m));

  function legalMoves(s) {
    const legal = pseudo(s).filter((m) => isLegal(s, m));
    for (const m of legal) {
      m.uci = sqName(m.from) + sqName(m.to) + (m.promo || '');
      m.san = san(s, m, legal);
    }
    return legal;
  }

  function san(s, m, legal) {
    let out;
    if (m.flag === 'K') out = 'O-O';
    else if (m.flag === 'Q') out = 'O-O-O';
    else {
      const t = typeOf(m.piece);
      if (t === 'p') {
        out = (m.captured ? FILES[m.from & 7] + 'x' : '') + sqName(m.to) + (m.promo ? '=' + m.promo.toUpperCase() : '');
      } else {
        const others = legal.filter((o) => o.to === m.to && o.piece === m.piece && o.from !== m.from);
        let dis = '';
        if (others.length) {
          const sameFile = others.some((o) => (o.from & 7) === (m.from & 7));
          const sameRank = others.some((o) => (o.from >> 3) === (m.from >> 3));
          if (!sameFile) dis = FILES[m.from & 7];
          else if (!sameRank) dis = String(8 - (m.from >> 3));
          else dis = sqName(m.from);
        }
        out = t.toUpperCase() + dis + (m.captured ? 'x' : '') + sqName(m.to);
      }
    }
    const n = apply(s, m);
    if (inCheck(n)) out += hasLegal(n) ? '+' : '#';
    return out;
  }

  const posKey = (s) => toFEN(s).split(' ').slice(0, 4).join(' ');

  function insufficient(b) {
    const rest = [];
    for (let i = 0; i < 64; i++) if (b[i] && typeOf(b[i]) !== 'k') rest.push([b[i], i]);
    if (rest.length === 0) return true;
    if (rest.length === 1 && 'nb'.includes(typeOf(rest[0][0]))) return true;
    if (rest.every(([p]) => typeOf(p) === 'b')) {
      const shade = (i) => ((i >> 3) + (i & 7)) % 2;
      return rest.every(([, i]) => shade(i) === shade(rest[0][1]));
    }
    return false;
  }

  const clean = (x) => x.replace(/[+#!?]/g, '');

  class Game {
    constructor(fen) { this.reset(fen || START_FEN); }
    reset(fen) {
      this.startFen = fen || START_FEN;
      this.state = parseFEN(this.startFen);
      this.history = [];
      this.positions = [posKey(this.state)];
      this._legal = null;
    }
    get turn() { return this.state.turn; }
    get board() { return this.state.board; }
    fen() { return toFEN(this.state); }
    legal() { if (!this._legal) this._legal = legalMoves(this.state); return this._legal; }
    inCheck() { return inCheck(this.state); }

    // Accepts a move object (from legal()), SAN, UCI or long algebraic notation.
    findMove(input) {
      const legal = this.legal();
      if (input && typeof input === 'object') return legal.find((m) => m.from === input.from && m.to === input.to && (m.promo || '') === (input.promo || '')) || null;
      let t = String(input || '').trim();
      t = t.replace(/^\d+\.(\.\.)?\s*/, '').replace(/e\.p\.?$/i, '').replace(/[.,;:)\]]+$/, '').replace(/^[(\[]+/, '');
      t = t.replace(/0-0-0/g, 'O-O-O').replace(/0-0/g, 'O-O').replace(/o-o-o/g, 'O-O-O').replace(/o-o/g, 'O-O');
      t = clean(t);
      if (!t) return null;
      // e8Q -> e8=Q
      t = t.replace(/^([a-h](?:x[a-h])?[18])([QRBNqrbn])$/, (_, a, p) => a + '=' + p.toUpperCase());
      let m = legal.find((x) => clean(x.san) === t);
      if (m) return m;
      // UCI / long algebraic (e2e4, e2-e4, Ng1-f3, e7e8q)
      const la = t.match(/^[KQRBNP]?([a-h][1-8])[-x]?([a-h][1-8])=?([QRBNqrbn])?$/);
      if (la) {
        const from = nameSq(la[1]), to = nameSq(la[2]);
        const cands = legal.filter((x) => x.from === from && x.to === to);
        if (cands.length) {
          const pr = la[3] ? la[3].toLowerCase() : 'q';
          return cands.find((x) => !x.promo || x.promo === pr) || cands[0];
        }
      }
      // case-insensitive SAN, only if unambiguous
      const ci = legal.filter((x) => clean(x.san).toLowerCase() === t.toLowerCase());
      if (ci.length === 1) return ci[0];
      return null;
    }

    move(input) {
      const m = this.findMove(input);
      if (!m) return null;
      const before = this.state;
      this.state = apply(before, m);
      this._legal = null;
      this.positions.push(posKey(this.state));
      const rec = { move: m, san: m.san, uci: m.uci, color: before.turn, before };
      this.history.push(rec);
      return rec;
    }

    undo() {
      const rec = this.history.pop();
      if (!rec) return null;
      this.state = rec.before;
      this.positions.pop();
      this._legal = null;
      return rec;
    }

    status() {
      const legal = this.legal();
      if (legal.length === 0) {
        if (this.inCheck()) return { over: true, result: this.turn === 'w' ? '0-1' : '1-0', reason: 'checkmate', winner: opp(this.turn) };
        return { over: true, result: '1/2-1/2', reason: 'stalemate' };
      }
      if (this.state.half >= 100) return { over: true, result: '1/2-1/2', reason: 'fifty' };
      if (insufficient(this.state.board)) return { over: true, result: '1/2-1/2', reason: 'material' };
      const key = this.positions[this.positions.length - 1];
      if (this.positions.filter((k) => k === key).length >= 3) return { over: true, result: '1/2-1/2', reason: 'repetition' };
      return { over: false, check: this.inCheck() };
    }

    movesText() {
      const startTurn = parseFEN(this.startFen);
      let n = startTurn.full, out = [], white = startTurn.turn === 'w';
      this.history.forEach((h, i) => {
        if (h.color === 'w') out.push(`${n}. ${h.san}`);
        else { out.push(i === 0 ? `${n}... ${h.san}` : h.san); n++; }
      });
      void white;
      return out.join(' ');
    }

    pgn(tags) {
      const st = this.status();
      const t = Object.assign({ Event: 'LLM Chess', Date: new Date().toISOString().slice(0, 10).replace(/-/g, '.'), Result: st.over ? st.result : '*' }, tags || {});
      if (this.startFen !== START_FEN) { t.SetUp = '1'; t.FEN = this.startFen; }
      const head = Object.entries(t).map(([k, v]) => `[${k} "${String(v).replace(/"/g, "'")}"]`).join('\n');
      return `${head}\n\n${this.movesText()} ${t.Result}`.trim();
    }

    ascii() {
      const rows = [];
      for (let r = 0; r < 8; r++) {
        let line = `${8 - r} `;
        for (let f = 0; f < 8; f++) line += ' ' + (this.state.board[r * 8 + f] || '.');
        rows.push(line);
      }
      rows.push('   a b c d e f g h');
      return rows.join('\n');
    }
  }

  global.Chess = { Game, START_FEN, sqName, nameSq, colorOf, typeOf, parseFEN, toFEN };
  if (typeof module !== 'undefined') module.exports = global.Chess;
})(typeof window !== 'undefined' ? window : globalThis);
