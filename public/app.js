'use strict';
/* global Chess */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const GLYPH = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' };
const glyph = (p) => GLYPH[p.toLowerCase()] + '︎';
const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const COLOR_AR = { w: 'الأبيض', b: 'الأسود' };
const COLOR_EN = { w: 'White', b: 'Black' };
const LS = {
  get: (k, d) => { try { const v = localStorage.getItem('llmchess.' + k); return v === null ? d : JSON.parse(v); } catch (_) { return d; } },
  set: (k, v) => localStorage.setItem('llmchess.' + k, JSON.stringify(v)),
};

// ---------------- State ----------------
const game = new Chess.Game();
let players = LS.get('players', { w: { type: 'human', model: '' }, b: { type: 'ollama', model: '' } });
let flipped = LS.get('flipped', false);
let selected = null;
let paused = false;
let started = false; // models wait until the user presses Start (or a human moves)
let aiBusy = false;
let token = 0;              // bumps on any interruption (new game, undo...) to discard stale AI replies
let abortCtl = null;
let resigned = null;        // color that resigned
let ollamaModels = [];
let orModels = [];
let serverCfg = { ollamaEnabled: true };
const settings = Object.assign({ temp: 0.3, retries: 3, delay: 700, giveLegal: true, giveBoard: true, randomFallback: true, timeoutSec: 90, maxTokens: 4096, reasoning: 'default' }, LS.get('settings', {}));

// ---------------- Helpers ----------------
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtSize = (b) => (b > 1e9 ? (b / 1e9).toFixed(1) + ' GB' : (b / 1e6).toFixed(0) + ' MB');
function playerName(c) {
  const p = players[c];
  if (p.type === 'human') return 'لاعب بشري';
  return (p.type === 'ollama' ? '🦙 ' : '🌐 ') + (p.model || '(لم يُختر نموذج)');
}
const isHuman = (c) => players[c].type === 'human';
const savePlayers = () => LS.set('players', players);

// ---------------- Board rendering ----------------
function renderBoard() {
  const el = $('#board');
  el.innerHTML = '';
  const b = game.board;
  const last = game.history[game.history.length - 1];
  const st = currentStatus();
  const checkSq = !st.over || st.reason === 'checkmate' ? (game.inCheck() ? b.indexOf(game.turn === 'w' ? 'K' : 'k') : -1) : -1;
  const targets = selected !== null ? game.legal().filter((m) => m.from === selected) : [];
  const canMove = !st.over && isHuman(game.turn) && !aiBusy;

  for (let i = 0; i < 64; i++) {
    const sq = flipped ? 63 - i : i;
    const r = sq >> 3, f = sq & 7;
    const d = document.createElement('div');
    d.className = 'sq ' + ((r + f) % 2 ? 'd' : 'l');
    d.dataset.sq = sq;
    if (last && (last.move.from === sq || last.move.to === sq)) d.classList.add('last');
    if (sq === selected) d.classList.add('sel');
    if (sq === checkSq) d.classList.add('check');
    const t = targets.find((m) => m.to === sq);
    if (t) { d.classList.add('target'); if (t.captured) d.classList.add('cap'); }
    const p = b[sq];
    if (p) {
      const s = document.createElement('span');
      const c = Chess.colorOf(p);
      s.className = 'pc ' + c;
      s.textContent = glyph(p);
      if (canMove && c === game.turn) {
        s.classList.add('movable');
        s.draggable = true;
        s.addEventListener('dragstart', (e) => { selected = sq; e.dataTransfer.setData('text/plain', String(sq)); e.dataTransfer.effectAllowed = 'move'; setTimeout(renderBoard, 0); });
      }
      d.appendChild(s);
    }
    // coordinates
    if (i % 8 === 0) { const c = document.createElement('span'); c.className = 'coord r'; c.textContent = 8 - r; d.appendChild(c); }
    if (i >= 56) { const c = document.createElement('span'); c.className = 'coord f'; c.textContent = 'abcdefgh'[f]; d.appendChild(c); }
    d.addEventListener('click', () => onSquare(sq));
    d.addEventListener('dragover', (e) => { if (selected !== null) { e.preventDefault(); d.classList.add('over'); } });
    d.addEventListener('dragleave', () => d.classList.remove('over'));
    d.addEventListener('drop', (e) => { e.preventDefault(); d.classList.remove('over'); const from = +e.dataTransfer.getData('text/plain'); tryHumanMove(from, sq); });
    el.appendChild(d);
  }
}

function renderBars() {
  const bottom = flipped ? 'b' : 'w', top = flipped ? 'w' : 'b';
  // material
  const counts = { w: {}, b: {} };
  for (const p of game.board) if (p) { const c = Chess.colorOf(p), t = p.toLowerCase(); counts[c][t] = (counts[c][t] || 0) + 1; }
  const full = { p: 8, n: 2, b: 2, r: 2, q: 1 };
  const capturedBy = (c) => { // pieces of the opponent that c has captured
    const o = c === 'w' ? 'b' : 'w';
    let s = '';
    for (const t of ['q', 'r', 'b', 'n', 'p']) s += glyph(t).repeat(Math.max(0, full[t] - (counts[o][t] || 0)));
    return s;
  };
  const mat = (c) => Object.entries(counts[c]).reduce((a, [t, n]) => a + VALUE[t] * n, 0);
  const diff = mat('w') - mat('b');
  const st = currentStatus();
  for (const [id, c] of [['#barBottom', bottom], ['#barTop', top]]) {
    const adv = (c === 'w' && diff > 0) || (c === 'b' && diff < 0) ? `<span class="adv">+${Math.abs(diff)}</span>` : '';
    $(id).innerHTML = `<div class="name"><span class="chip ${c === 'w' ? 'white' : 'black'}"></span>${esc(playerName(c))}</div><div class="caps">${capturedBy(c)}${adv}</div>`;
    $(id).classList.toggle('active', !st.over && game.turn === c);
  }
}

function renderMoves() {
  const el = $('#moves');
  el.innerHTML = '';
  const h = game.history;
  const startFull = Chess.parseFEN(game.startFen).full;
  let i = 0, n = startFull;
  while (i < h.length) {
    const num = document.createElement('div'); num.className = 'n'; num.textContent = n + '.'; el.appendChild(num);
    for (const c of ['w', 'b']) {
      const cell = document.createElement('div'); cell.className = 'm';
      if (h[i] && h[i].color === c) {
        cell.textContent = h[i].san;
        if (h[i].fallback) { cell.classList.add('fb'); cell.title = 'نقلة عشوائية — فشل النموذج'; }
        if (i === h.length - 1) cell.classList.add('cur');
        i++;
      } else cell.textContent = c === 'w' ? '…' : '';
      el.appendChild(cell);
    }
    n++;
  }
  el.scrollTop = el.scrollHeight;
}

function currentStatus() {
  if (resigned) return { over: true, result: resigned === 'w' ? '0-1' : '1-0', reason: 'resign', winner: resigned === 'w' ? 'b' : 'w' };
  return game.status();
}

function renderStatus() {
  const st = currentStatus();
  const el = $('#status');
  el.className = 'status';
  if (st.over) {
    const R = { checkmate: 'كش مات!', resign: 'استسلام!', stalemate: 'تعادل — لا توجد نقلات قانونية (Stalemate)', fifty: 'تعادل — قاعدة الخمسين نقلة', material: 'تعادل — القطع غير كافية للفوز', repetition: 'تعادل — تكرار الموقف ثلاث مرات' };
    if (st.winner) { el.textContent = `${R[st.reason]} فاز ${COLOR_AR[st.winner]} (${st.result})`; el.classList.add('win'); }
    else { el.textContent = R[st.reason] + ` (${st.result})`; el.classList.add('draw'); }
  } else {
    el.textContent = `دور ${COLOR_AR[game.turn]}` + (st.check ? ' — كِش!' : '') + (!started && !isHuman(game.turn) ? ' — اضغط ▶ بدء المباراة' : paused && !isHuman(game.turn) ? ' (متوقف مؤقتاً)' : '');
  }
  $('#pauseBtn').textContent = paused ? '▶ استئناف' : '⏸ إيقاف';
  const hasAI = !isHuman('w') || !isHuman('b');
  $('#startBtn').classList.toggle('hidden', started || !hasAI || st.over);
  $('#pauseBtn').disabled = !started;
  $('#undoBtn').disabled = game.history.length === 0;
  $('#resignBtn').disabled = st.over || (isHuman('w') === false && isHuman('b') === false);
}

function render() { renderBoard(); renderBars(); renderMoves(); renderStatus(); }

// ---------------- Human input ----------------
function onSquare(sq) {
  const st = currentStatus();
  if (st.over || aiBusy || !isHuman(game.turn)) return;
  const p = game.board[sq];
  if (selected !== null && selected !== sq) {
    if (game.legal().some((m) => m.from === selected && m.to === sq)) return tryHumanMove(selected, sq);
  }
  if (p && Chess.colorOf(p) === game.turn && selected !== sq) selected = sq;
  else selected = null;
  renderBoard();
}

async function tryHumanMove(from, to) {
  if (aiBusy || !isHuman(game.turn) || currentStatus().over) return;
  const cands = game.legal().filter((m) => m.from === from && m.to === to);
  if (!cands.length) { selected = null; return renderBoard(); }
  let m = cands[0];
  if (cands.length > 1) {
    const pr = await askPromotion(game.turn);
    if (!pr) { selected = null; return renderBoard(); }
    m = cands.find((x) => x.promo === pr);
  }
  selected = null;
  playMove(m);
}

function askPromotion(color) {
  return new Promise((resolve) => {
    const modal = $('#promo'), box = $('.promo-choices', modal);
    box.innerHTML = '';
    for (const t of ['q', 'r', 'b', 'n']) {
      const b = document.createElement('button');
      b.innerHTML = `<span class="pc ${color}">${glyph(t)}</span>`;
      b.onclick = () => { modal.classList.add('hidden'); resolve(t); };
      box.appendChild(b);
    }
    modal.onclick = (e) => { if (e.target === modal) { modal.classList.add('hidden'); resolve(null); } };
    modal.classList.remove('hidden');
  });
}

function playMove(m, extra) {
  const rec = game.move(m);
  if (!rec) return null;
  started = true; // a human move also starts the match
  if (extra) Object.assign(rec, extra);
  render();
  const st = currentStatus();
  if (st.over) onGameOver(st);
  else scheduleNext();
  return rec;
}

function onGameOver(st) {
  aiBusy = false;
  showThinking(null);
  setTimeout(() => toast($('#status').textContent, 4000), 50);
  void st;
}

// ---------------- AI turn ----------------
function scheduleNext() {
  const c = game.turn;
  if (!started || isHuman(c) || paused || aiBusy || currentStatus().over) return;
  const both = !isHuman('w') && !isHuman('b');
  const my = token;
  setTimeout(() => { if (my === token) aiTurn(); }, both ? +settings.delay : 150);
}

function showThinking(text) {
  const el = $('#thinking');
  if (!text) return el.classList.add('hidden');
  $('span', el).textContent = text;
  el.classList.remove('hidden');
}

async function aiTurn() {
  const color = game.turn;
  const p = players[color];
  if (!started || isHuman(color) || aiBusy || paused || currentStatus().over) return;
  if (!p.model) {
    paused = true;
    renderStatus();
    toast(`اختر نموذجاً لـ${COLOR_AR[color]} ثم اضغط استئناف`);
    return;
  }
  aiBusy = true;
  const my = token;
  render();
  try {
    const res = await askModelForMove(color, p, my);
    if (my !== token) return;
    aiBusy = false;
    if (!res) { paused = true; render(); return; }
    playMove(res.move, { fallback: res.fallback });
  } catch (e) {
    if (my !== token) return;
    aiBusy = false;
    if (e.name !== 'AbortError') {
      addLog({ color, p, error: e.message });
      paused = true;
      toast('خطأ: ' + e.message, 5000);
    }
    render();
  } finally {
    if (my === token) showThinking(null);
  }
}

function buildPrompt(color) {
  const h = game.history;
  const lines = [];
  lines.push(`You are playing as ${COLOR_EN[color]}.`);
  lines.push(h.length ? `Moves so far: ${game.movesText()}` : 'No moves have been played yet.');
  if (h.length) lines.push(`Your opponent's last move: ${h[h.length - 1].san}`);
  lines.push(`Current position (FEN): ${game.fen()}`);
  if (settings.giveBoard) lines.push('Board (uppercase = White, lowercase = Black, rank 8 at top):\n' + game.ascii());
  if (game.inCheck()) lines.push('Your king is in CHECK. You must get out of check.');
  if (settings.giveLegal) lines.push(`Your legal moves: ${game.legal().map((m) => m.san).join(', ')}`);
  lines.push(`It is your turn (${COLOR_EN[color]}). Pick the best move. Keep your reasoning short, then finish with exactly one final line:\nMOVE: <your move in SAN>`);
  return lines.join('\n\n');
}

const SYSTEM = (color) =>
  `You are a world-class chess grandmaster playing a serious game as ${COLOR_EN[color]}. ` +
  'You receive the current position and must choose one legal move. ' +
  'Use standard algebraic notation (SAN) such as e4, Nf3, exd5, O-O, e8=Q. ' +
  'Your reply MUST end with a line of the form "MOVE: <move>", e.g. "MOVE: Nf3".';

function stripThinking(t) {
  return String(t || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<\/?think>/gi, '').trim();
}

function parseMove(raw) {
  const t = stripThinking(raw).replace(/\*\*|__|`/g, '');
  const tryTokens = (str) => {
    for (const tok of str.split(/[\s,;"'()[\]{}]+/)) {
      if (!tok) continue;
      const m = game.findMove(tok);
      if (m) return { m, tok };
    }
    return null;
  };
  // 1) "MOVE: xxx" (last occurrence wins)
  const tags = [...t.matchAll(/MOVE\s*[:：=\-]\s*([^\n]+)/gi)];
  for (let i = tags.length - 1; i >= 0; i--) {
    const r = tryTokens(tags[i][1]);
    if (r) return { move: r.m, token: r.tok };
  }
  // 2) JSON style {"move": "e4"}
  const js = t.match(/"move"\s*:\s*"([^"]+)"/i);
  if (js) { const m = game.findMove(js[1]); if (m) return { move: m, token: js[1] }; }
  // 3) whole reply is just a move
  const whole = game.findMove(t);
  if (whole) return { move: whole, token: t };
  // 4) last legal-looking token anywhere in the reply
  const toks = t.split(/[\s,;"'()[\]{}]+/).filter(Boolean);
  for (let i = toks.length - 1; i >= 0; i--) {
    if (!/[a-h][1-8]|O-O|0-0/i.test(toks[i])) continue;
    const m = game.findMove(toks[i]);
    if (m) return { move: m, token: toks[i], loose: true };
  }
  const claimed = tags.length ? tags[tags.length - 1][1].trim().split(/\s+/)[0] : null;
  return { move: null, token: claimed };
}

async function callModel(p, messages) {
  abortCtl = new AbortController();
  const url = p.type === 'ollama' ? '/api/ollama/chat' : '/api/openrouter/chat';
  const headers = { 'Content-Type': 'application/json' };
  const key = LS.get('orKey', '');
  if (p.type === 'openrouter' && key) headers['x-openrouter-key'] = key;
  const r = await fetch(url, { method: 'POST', headers, signal: abortCtl.signal, body: JSON.stringify({ model: p.model, messages, temperature: +settings.temp, maxTokens: +settings.maxTokens || 0, reasoning: settings.reasoning, timeoutSec: +settings.timeoutSec || 90 }) });
  const data = await r.json().catch(() => ({ error: 'رد غير صالح من الخادم' }));
  if (!r.ok || data.error) { const err = new Error(data.error || 'HTTP ' + r.status); err.timeout = !!data.timeout; throw err; }
  return data;
}

async function askModelForMove(color, p, my) {
  const messages = [{ role: 'system', content: SYSTEM(color) }, { role: 'user', content: buildPrompt(color) }];
  const maxAttempts = 1 + Math.max(0, +settings.retries);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    showThinking(`${playerName(color)} يفكّر…` + (attempt > 1 ? ` (محاولة ${attempt}/${maxAttempts})` : ''));
    const t0 = performance.now();
    let data;
    try {
      data = await callModel(p, messages);
    } catch (e) {
      if (!e.timeout || my !== token) throw e;
      addLog({ color, p, attempt, ms: Math.round(performance.now() - t0), error: e.message });
      continue;
    }
    if (my !== token) return null;
    const ms = Math.round(performance.now() - t0);
    const parsed = parseMove(data.content);
    const cut = !parsed.move && data.finish === 'length';
    addLog({ color, p, attempt, ms, reply: data.content, thinking: data.thinking, parsed,
      warn: cut ? (stripThinking(data.content) ? 'انقطع الرد عند حد max_tokens قبل سطر MOVE.' : 'استهلك التفكير كل max_tokens وما بقى شي للجواب — ارفع max_tokens أو خفّض مستوى التفكير.') : undefined });
    if (parsed.move) return { move: parsed.move, fallback: false };
    messages.push({ role: 'assistant', content: stripThinking(data.content).slice(-1500) || '(empty)' });
    messages.push({
      role: 'user',
      content: (parsed.token ? `"${parsed.token}" is not a legal move in this position.` : 'I could not find a valid move in your reply.') +
        ` Legal moves are: ${game.legal().map((m) => m.san).join(', ')}.\nReply with exactly one line: MOVE: <move>`,
    });
  }
  if (settings.randomFallback) {
    const legal = game.legal();
    const m = legal[Math.floor(Math.random() * legal.length)];
    addLog({ color, p, warn: `فشل النموذج في إعطاء نقلة قانونية بعد ${maxAttempts} محاولات — تم لعب نقلة عشوائية: ${m.san}` });
    return { move: m, fallback: true };
  }
  addLog({ color, p, error: `فشل النموذج في إعطاء نقلة قانونية بعد ${maxAttempts} محاولات. تم إيقاف المباراة — يمكنك تغيير النموذج والاستئناف.` });
  return null;
}

function addLog({ color, p, attempt, ms, reply, thinking, parsed, error, warn }) {
  const el = document.createElement('div');
  el.className = 'entry' + (error ? ' err' : warn ? ' warn' : '');
  const ply = game.history.length + 1;
  const num = Math.ceil(ply / 2);
  let head = `<div class="head"><span>${num}${color === 'w' ? '.' : '...'} ${esc(p.model || '')}</span>`;
  if (parsed) head += parsed.move ? `<b>${esc(parsed.move.san)}</b>` : `<span style="color:var(--bad)">✗ ${esc(parsed.token || '?')}</span>`;
  head += '</div>';
  let body = '';
  if (ms != null) body += `<div class="muted small">${(ms / 1000).toFixed(1)} ث${attempt > 1 ? ` · محاولة ${attempt}` : ''}</div>`;
  if (error) body += `<div style="color:var(--bad)">${esc(error)}</div>`;
  if (warn) body += `<div style="color:var(--accent)">${esc(warn)}</div>`;
  if (thinking) body += `<details><summary class="muted small">التفكير</summary><pre>${esc(thinking)}</pre></details>`;
  if (reply != null) body += `<details><summary class="muted small">الرد الكامل</summary><pre>${esc(reply || '(فارغ)')}</pre></details>`;
  el.innerHTML = head + body;
  const log = $('#log');
  log.prepend(el);
  while (log.children.length > 80) log.lastChild.remove();
}

// ---------------- Game controls ----------------
function interrupt() {
  token++;
  if (abortCtl) abortCtl.abort();
  aiBusy = false;
  showThinking(null);
}

function startMatch() {
  if (started || currentStatus().over) return;
  started = true;
  paused = false;
  render();
  scheduleNext();
}

function newGame() {
  interrupt();
  game.reset();
  selected = null;
  resigned = null;
  paused = false;
  started = false;
  $('#log').innerHTML = '';
  render();
  scheduleNext();
}

function undo() {
  if (!game.history.length) return;
  interrupt();
  resigned = null;
  game.undo();
  if (isHuman('w') || isHuman('b')) {
    while (game.history.length && !isHuman(game.turn)) game.undo();
  } else paused = true;
  selected = null;
  render();
  scheduleNext();
}

function resign() {
  const st = currentStatus();
  if (st.over) return;
  let c = game.turn;
  if (!isHuman(c)) c = c === 'w' ? 'b' : 'w';
  if (!isHuman(c)) return;
  if (!confirm(`هل تريد أن يستسلم ${COLOR_AR[c]}؟`)) return;
  interrupt();
  resigned = c;
  render();
  onGameOver(currentStatus());
}

function copy(text, label) {
  navigator.clipboard.writeText(text).then(() => toast(`تم نسخ ${label}`), () => { prompt(label, text); });
}

// ---------------- Setup panel ----------------
function renderSides() {
  for (const el of $$('.side')) {
    const c = el.dataset.side;
    const p = players[c];
    $('.ptype', el).value = p.type;
    const slot = $('.model-slot', el);
    slot.innerHTML = '';
    if (p.type === 'ollama') {
      const s = document.createElement('select');
      s.dir = 'ltr';
      const names = ollamaModels.map((m) => m.name);
      if (p.model && !names.includes(p.model)) names.unshift(p.model);
      if (!names.length) s.innerHTML = '<option value="">— لا توجد نماذج محلية —</option>';
      for (const n of names) {
        const info = ollamaModels.find((m) => m.name === n);
        const o = document.createElement('option');
        o.value = n;
        o.textContent = n + (info ? `  (${info.params || fmtSize(info.size)})` : '  (غير مثبت)');
        s.appendChild(o);
      }
      if (!p.model && names.length) { p.model = names[0]; savePlayers(); }
      s.value = p.model;
      s.onchange = () => { p.model = s.value; savePlayers(); renderBars(); };
      slot.appendChild(s);
      if (!ollamaModels.length) slot.insertAdjacentHTML('beforeend', '<div class="hint">حمّل نموذجاً من قسم Ollama بالأسفل.</div>');
    } else if (p.type === 'openrouter') {
      const i = document.createElement('input');
      i.dir = 'ltr';
      i.setAttribute('list', 'orModels');
      i.placeholder = 'openai/gpt-4o-mini';
      i.value = p.model || '';
      i.onchange = () => { p.model = i.value.trim(); savePlayers(); renderBars(); };
      slot.appendChild(i);
      slot.insertAdjacentHTML('beforeend', `<div class="hint">اكتب أو اختر معرّف النموذج من OpenRouter${orModels.length ? '' : ' (اضغط "جلب قائمة النماذج")'}.</div>`);
    }
  }
}

function onPlayersChanged() {
  savePlayers();
  renderSides();
  render();
  if (!aiBusy) scheduleNext();
}

function applyPreset(name) {
  const firstOllama = (ollamaModels[0] && ollamaModels[0].name) || '';
  const keep = (c, type) => (players[c].type === type && players[c].model ? players[c].model : '');
  const orDefault = (c) => keep(c, 'openrouter') || LS.get('lastOrModel', 'openai/gpt-4o-mini');
  if (name === 'pvp') players = { w: { type: 'human', model: '' }, b: { type: 'human', model: '' } };
  if (name === 'ollama') players = { w: { type: 'human', model: '' }, b: { type: 'ollama', model: keep('b', 'ollama') || firstOllama } };
  if (name === 'openrouter') players = { w: { type: 'human', model: '' }, b: { type: 'openrouter', model: orDefault('b') } };
  if (name === 'aivai' && !serverCfg.ollamaEnabled) players = { w: { type: 'openrouter', model: orDefault('w') }, b: { type: 'openrouter', model: orDefault('b') } };
  else if (name === 'aivai') players = { w: { type: 'ollama', model: keep('w', 'ollama') || firstOllama }, b: { type: hasOrKey() ? 'openrouter' : 'ollama', model: hasOrKey() ? orDefault('b') : firstOllama } };
  if (flipped) { flipped = false; LS.set('flipped', false); }
  savePlayers();
  renderSides();
  newGame();
}

const hasOrKey = () => !!LS.get('orKey', '');

// ---------------- Ollama ----------------
async function loadOllama() {
  const list = $('#ollamaList');
  try {
    const r = await fetch('/api/ollama/tags');
    const d = await r.json();
    if (!r.ok) throw new Error(d.error);
    ollamaModels = d.models;
    $('#ollamaDot').className = 'dot ok';
    $('#ollamaCount').textContent = `${ollamaModels.length} نموذج`;
    list.innerHTML = ollamaModels.length ? '' : '<li class="empty">لا توجد نماذج مثبتة بعد.</li>';
    for (const m of ollamaModels) {
      const li = document.createElement('li');
      li.innerHTML = `<span>${esc(m.name)} <span class="meta">${esc(m.params || '')} · ${fmtSize(m.size)}</span></span>`;
      const del = document.createElement('button');
      del.textContent = '🗑';
      del.title = 'حذف النموذج من الجهاز';
      del.onclick = async () => {
        if (!confirm(`حذف النموذج ${m.name} من الجهاز نهائياً؟`)) return;
        const r2 = await fetch('/api/ollama/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: m.name }) });
        const d2 = await r2.json();
        if (!r2.ok) return toast('فشل الحذف: ' + d2.error);
        toast('تم حذف ' + m.name);
        loadOllama();
      };
      li.appendChild(del);
      list.appendChild(li);
    }
  } catch (e) {
    ollamaModels = [];
    $('#ollamaDot').className = 'dot err';
    $('#ollamaCount').textContent = '';
    list.innerHTML = `<li class="empty">${esc(e.message || 'Ollama غير متصل')}</li>`;
  }
  renderSides();
}

async function pullModel() {
  const name = $('#pullName').value.trim();
  if (!name) return toast('اكتب اسم النموذج أولاً');
  const btn = $('#pullBtn'), box = $('#pullProgress'), bar = $('.bar', box), txt = $('.ptext', box);
  btn.disabled = true;
  box.classList.remove('hidden');
  bar.style.width = '0%';
  txt.textContent = 'بدء التحميل…';
  try {
    const r = await fetch('/api/ollama/pull', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
    if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error || 'HTTP ' + r.status); }
    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = '', ok = false;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let o; try { o = JSON.parse(line); } catch (_) { continue; }
        if (o.error) throw new Error(o.error);
        if (o.total && o.completed != null) {
          const pct = (o.completed / o.total) * 100;
          bar.style.width = pct.toFixed(1) + '%';
          txt.textContent = `${o.status.replace(/^pulling /, '').slice(0, 18)} — ${pct.toFixed(1)}% (${fmtSize(o.completed)} / ${fmtSize(o.total)})`;
        } else if (o.status) txt.textContent = o.status;
        if (o.status === 'success') ok = true;
      }
    }
    if (!ok) throw new Error('انتهى التحميل بدون تأكيد');
    bar.style.width = '100%';
    txt.textContent = '✓ تم تحميل ' + name;
    toast('تم تحميل النموذج ' + name);
    $('#pullName').value = '';
    await loadOllama();
  } catch (e) {
    txt.textContent = '✗ ' + e.message;
    toast('فشل التحميل: ' + e.message, 5000);
  } finally {
    btn.disabled = false;
  }
}

// ---------------- OpenRouter ----------------
async function loadOrModels() {
  $('#orCount').textContent = 'جارٍ التحميل…';
  try {
    const r = await fetch('/api/openrouter/models');
    const d = await r.json();
    if (!r.ok) throw new Error(d.error);
    orModels = d.models;
    fillOrDatalist();
  } catch (e) {
    $('#orCount').textContent = '✗ ' + e.message;
  }
  updateOrDot();
  renderSides();
}

function fillOrDatalist() {
  const freeOnly = $('#orFreeOnly').checked;
  const list = orModels.filter((m) => !freeOnly || m.free);
  $('#orModels').innerHTML = list.map((m) => `<option value="${esc(m.id)}">${esc(m.name)}${m.free ? ' — مجاني' : m.promptPrice != null ? ` — $${m.promptPrice.toFixed(2)}/$${m.completionPrice.toFixed(2)} لكل مليون` : ''}</option>`).join('');
  $('#orCount').textContent = `${list.length} نموذج متاح${freeOnly ? ' (مجاني)' : ''}`;
}

function updateOrDot() {
  $('#orDot').className = 'dot ' + (hasOrKey() ? 'ok' : '');
  $('#orKeyNote').textContent = hasOrKey() ? '' : 'ضع مفتاحك من openrouter.ai/keys — يُحفظ في متصفحك فقط ولا يُخزَّن على الخادم.';
}

// ---------------- Init ----------------
function bindSettings() {
  const bind = (id, key, prop = 'value', cast = (v) => v) => {
    const el = $('#' + id);
    el[prop] = settings[key];
    el.addEventListener('change', () => { settings[key] = cast(el[prop]); LS.set('settings', settings); });
  };
  bind('retries', 'retries', 'value', Number);
  bind('delay', 'delay', 'value', Number);
  bind('timeoutSec', 'timeoutSec', 'value', Number);
  bind('maxTokens', 'maxTokens', 'value', Number);
  bind('reasoning', 'reasoning');
  bind('giveLegal', 'giveLegal', 'checked');
  bind('giveBoard', 'giveBoard', 'checked');
  bind('randomFallback', 'randomFallback', 'checked');
  const t = $('#temp');
  t.value = settings.temp;
  $('#tempVal').textContent = settings.temp;
  t.addEventListener('input', () => { settings.temp = +t.value; $('#tempVal').textContent = t.value; LS.set('settings', settings); });
}

async function init() {
  bindSettings();
  for (const el of $$('.side')) {
    $('.ptype', el).addEventListener('change', (e) => {
      const c = el.dataset.side;
      players[c] = { type: e.target.value, model: '' };
      if (e.target.value === 'openrouter') players[c].model = LS.get('lastOrModel', 'openai/gpt-4o-mini');
      onPlayersChanged();
    });
  }
  $('.side[data-side="w"]').addEventListener('change', (e) => { if (e.target.tagName === 'INPUT') { LS.set('lastOrModel', e.target.value); onPlayersChanged(); } else if (e.target.tagName === 'SELECT' && !e.target.classList.contains('ptype')) onPlayersChanged(); });
  $('.side[data-side="b"]').addEventListener('change', (e) => { if (e.target.tagName === 'INPUT') { LS.set('lastOrModel', e.target.value); onPlayersChanged(); } else if (e.target.tagName === 'SELECT' && !e.target.classList.contains('ptype')) onPlayersChanged(); });
  $$('.presets button').forEach((b) => b.addEventListener('click', () => applyPreset(b.dataset.preset)));
  $('#newGame').onclick = newGame;
  $('#startBtn').onclick = startMatch;
  $('#undoBtn').onclick = undo;
  $('#flipBtn').onclick = () => { flipped = !flipped; LS.set('flipped', flipped); render(); };
  $('#pauseBtn').onclick = () => {
    paused = !paused;
    if (paused) { interrupt(); toast('تم إيقاف النماذج مؤقتاً'); }
    render();
    if (!paused) scheduleNext();
  };
  $('#resignBtn').onclick = resign;
  $('#pgnBtn').onclick = () => copy(game.pgn({ White: playerName('w').replace(/^\S+ /, ''), Black: playerName('b').replace(/^\S+ /, '') }), 'PGN');
  $('#fenBtn').onclick = () => copy(game.fen(), 'FEN');
  $('#ollamaRefresh').onclick = loadOllama;
  $('#pullBtn').onclick = pullModel;
  $('#pullName').addEventListener('keydown', (e) => { if (e.key === 'Enter') pullModel(); });
  const key = $('#orKey');
  key.value = LS.get('orKey', '');
  key.addEventListener('change', () => { LS.set('orKey', key.value.trim()); updateOrDot(); });
  $('#orKeyToggle').onclick = () => { key.type = key.type === 'password' ? 'text' : 'password'; };
  $('#orLoad').onclick = loadOrModels;
  $('#orFreeOnly').onchange = fillOrDatalist;
  document.addEventListener('keydown', (e) => {
    if (e.target.matches('input, select, textarea')) return;
    if (e.key === 'f') $('#flipBtn').click();
    if (e.key === 'ArrowLeft' && (e.ctrlKey || e.metaKey)) undo();
  });

  try { serverCfg = await (await fetch('/api/config')).json(); } catch (_) {}
  if (!serverCfg.ollamaEnabled) disableOllamaUI();
  updateOrDot();
  renderSides();
  render();
  if (serverCfg.ollamaEnabled) await loadOllama();
  loadOrModels();
  scheduleNext();
}

// Hosted version: Ollama only works when the project runs on the user's own machine.
function disableOllamaUI() {
  $$('.ollama-only').forEach((el) => el.remove());
  $$('option[value="ollama"]').forEach((el) => el.remove());
  const box = $('#ollamaBox');
  if (box) box.innerHTML = '<summary>🦙 Ollama — النماذج المحلية</summary><div class="hint">Ollama غير متاح في النسخة الأونلاين حتى لا يُثقل الخادم. لاستخدام النماذج المحلية نزّل المشروع من GitHub وشغّله على جهازك (<code>node server.js</code>).</div>';
  for (const c of ['w', 'b']) if (players[c].type === 'ollama') players[c] = { type: 'human', model: '' };
  savePlayers();
}

init();
