// LLM Chess server: serves the UI and proxies requests to Ollama (local only) and OpenRouter (user's own key).
// No dependencies. Requires Node 18+.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

// Load a simple .env file (KEY=VALUE) if present.
(function loadEnv() {
  const p = path.join(__dirname, '.env');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
})();

const PORT = +process.env.PORT || 8787;
let OLLAMA = (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, '');
if (!/^https?:\/\//.test(OLLAMA)) OLLAMA = 'http://' + OLLAMA;
if (/\/\/0\.0\.0\.0/.test(OLLAMA)) OLLAMA = OLLAMA.replace('0.0.0.0', '127.0.0.1');
if (!/:\d+$/.test(OLLAMA)) OLLAMA += ':11434';
const OR_BASE = 'https://openrouter.ai/api/v1';
// Hosted mode (Render sets RENDER=true): Ollama is disabled to keep load off the server;
// it only works when the project is downloaded and run locally.
const HOSTED = !!process.env.RENDER || process.env.HOSTED === '1';
const OLLAMA_ENABLED = !HOSTED && process.env.DISABLE_OLLAMA !== '1';
const HOST = process.env.HOST || (HOSTED ? '0.0.0.0' : '127.0.0.1');
const PUB = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };

const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
const timeoutSecs = (body) => Math.min(1800, Math.max(5, +body.timeoutSec || 90));
const isTimeout = (e) => e && (e.name === 'TimeoutError' || (e.cause && e.cause.name === 'TimeoutError'));
const timeoutReply = (res, secs) => json(res, 504, { error: `انتهت المهلة (${secs} ث) قبل ما يرد النموذج`, timeout: true });
const readBody = (req) => new Promise((ok, bad) => {
  let d = '';
  req.on('data', (c) => { d += c; if (d.length > 5e6) req.destroy(); });
  req.on('end', () => { try { ok(d ? JSON.parse(d) : {}); } catch (e) { bad(new Error('Invalid JSON body')); } });
  req.on('error', bad);
});

const OLLAMA_DOWN = `تعذر الاتصال بـ Ollama على ${OLLAMA}. تأكد أن Ollama يعمل (ollama serve).`;

let orModelsCache = null, orModelsAt = 0;

async function api(req, res, url) {
  const p = url.pathname;

  if (p === '/api/config' && req.method === 'GET') {
    return json(res, 200, { ollamaEnabled: OLLAMA_ENABLED, ollamaHost: OLLAMA_ENABLED ? OLLAMA : null });
  }

  if (p.startsWith('/api/ollama/') && !OLLAMA_ENABLED) {
    return json(res, 403, { error: 'Ollama متاح فقط عند تشغيل المشروع على جهازك. نزّل المشروع من GitHub وشغّله محلياً.', ollamaDisabled: true });
  }

  // ---------- Ollama ----------
  if (p === '/api/ollama/tags' && req.method === 'GET') {
    try {
      const r = await fetch(OLLAMA + '/api/tags');
      const data = await r.json();
      const models = (data.models || []).map((m) => ({ name: m.name, size: m.size, params: m.details && m.details.parameter_size, family: m.details && m.details.family, quant: m.details && m.details.quantization_level }));
      models.sort((a, b) => a.name.localeCompare(b.name));
      return json(res, 200, { models });
    } catch (e) {
      return json(res, 502, { error: OLLAMA_DOWN });
    }
  }

  if (p === '/api/ollama/chat' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.model) return json(res, 400, { error: 'لم يتم اختيار نموذج' });
    const secs = timeoutSecs(body);
    const signal = AbortSignal.timeout(secs * 1000);
    const options = { temperature: body.temperature ?? 0.3 };
    if (+body.maxTokens > 0) options.num_predict = +body.maxTokens;
    let r;
    try {
      r = await fetch(OLLAMA + '/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({ model: body.model, messages: body.messages, stream: true, options }),
      });
    } catch (e) {
      if (isTimeout(e)) return timeoutReply(res, secs);
      return json(res, 502, { error: OLLAMA_DOWN });
    }
    if (!r.ok) {
      let msg = await r.text();
      try { msg = JSON.parse(msg).error || msg; } catch (_) {}
      return json(res, 502, { error: `Ollama: ${msg}` });
    }
    // Stream internally so long generations don't hit header timeouts; return the full text.
    let content = '', thinking = '', buf = '', err = null, finish = null;
    const dec = new TextDecoder();
    try {
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          const o = JSON.parse(line);
          if (o.error) err = o.error;
          if (o.done_reason) finish = o.done_reason;
          if (o.message) { content += o.message.content || ''; thinking += o.message.thinking || ''; }
        } catch (_) {}
      }
    }
    } catch (e) {
      if (isTimeout(e)) return timeoutReply(res, secs);
      return json(res, 502, { error: 'Ollama: ' + e.message });
    }
    if (err) return json(res, 502, { error: `Ollama: ${err}` });
    return json(res, 200, { content, thinking, finish });
  }

  if (p === '/api/ollama/pull' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.name) return json(res, 400, { error: 'اكتب اسم النموذج' });
    let r;
    try {
      r = await fetch(OLLAMA + '/api/pull', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: body.name, stream: true }) });
    } catch (e) {
      return json(res, 502, { error: OLLAMA_DOWN });
    }
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache' });
    try { for await (const chunk of r.body) res.write(chunk); } catch (e) { res.write(JSON.stringify({ error: e.message }) + '\n'); }
    return res.end();
  }

  if (p === '/api/ollama/delete' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      const r = await fetch(OLLAMA + '/api/delete', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: body.name }) });
      if (!r.ok) return json(res, 502, { error: await r.text() });
      return json(res, 200, { ok: true });
    } catch (e) {
      return json(res, 502, { error: OLLAMA_DOWN });
    }
  }

  // ---------- OpenRouter ----------
  if (p === '/api/openrouter/models' && req.method === 'GET') {
    try {
      if (!orModelsCache || Date.now() - orModelsAt > 10 * 60 * 1000) {
        const r = await fetch(OR_BASE + '/models');
        const data = await r.json();
        orModelsCache = (data.data || []).map((m) => ({
          id: m.id,
          name: m.name,
          ctx: m.context_length,
          free: !!m.pricing && +m.pricing.prompt === 0 && +m.pricing.completion === 0,
          promptPrice: m.pricing ? +m.pricing.prompt * 1e6 : null,
          completionPrice: m.pricing ? +m.pricing.completion * 1e6 : null,
        })).sort((a, b) => a.id.localeCompare(b.id));
        orModelsAt = Date.now();
      }
      return json(res, 200, { models: orModelsCache });
    } catch (e) {
      return json(res, 502, { error: 'تعذر جلب قائمة نماذج OpenRouter: ' + e.message });
    }
  }

  if (p === '/api/openrouter/chat' && req.method === 'POST') {
    const body = await readBody(req);
    const key = req.headers['x-openrouter-key'];
    if (!key) return json(res, 400, { error: 'ضع مفتاح OpenRouter API الخاص بك في قسم OpenRouter' });
    if (!body.model) return json(res, 400, { error: 'لم يتم اختيار نموذج' });
    try {
      const payload = { model: body.model, messages: body.messages, temperature: body.temperature ?? 0.3 };
      if (+body.maxTokens > 0) payload.max_tokens = +body.maxTokens;
      if (body.reasoning === 'none') payload.reasoning = { enabled: false };
      else if (['minimal', 'low', 'medium', 'high'].includes(body.reasoning)) payload.reasoning = { effort: body.reasoning };
      const r = await fetch(OR_BASE + '/chat/completions', {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutSecs(body) * 1000),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key, 'HTTP-Referer': process.env.RENDER_EXTERNAL_URL || 'http://localhost', 'X-Title': 'LLM Chess Arena' },
        body: JSON.stringify(payload),
      });
      const text = await r.text();
      let data;
      try { data = JSON.parse(text); } catch (_) { return json(res, 502, { error: `OpenRouter (${r.status}): ${text.slice(0, 300)}` }); }
      if (data.error) return json(res, 502, { error: `OpenRouter: ${data.error.message || JSON.stringify(data.error)}` });
      const msg = (data.choices && data.choices[0] && data.choices[0].message) || {};
      return json(res, 200, { content: msg.content || '', thinking: msg.reasoning || '', usage: data.usage, finish: data.choices && data.choices[0] && data.choices[0].finish_reason });
    } catch (e) {
      if (isTimeout(e)) return timeoutReply(res, timeoutSecs(body));
      return json(res, 502, { error: 'تعذر الاتصال بـ OpenRouter: ' + e.message });
    }
  }

  return json(res, 404, { error: 'Not found' });
}

function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUB, rel));
  if (!file.startsWith(PUB)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    serveStatic(req, res, url);
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: e.message });
    else res.end();
  }
}).listen(PORT, HOST, () => {
  console.log(`\n  ♞  LLM Chess running at  http://localhost:${PORT}`);
  console.log(`     Ollama:      ${OLLAMA_ENABLED ? OLLAMA : 'disabled (hosted mode)'}`);
  console.log(`     OpenRouter:  each user enters their own API key in the UI\n`);
});
