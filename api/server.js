import express from 'express';
import http from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import { randomBytes } from 'crypto';

// ----- App / IO -----
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

// CORS (prod: ALLOWED_ORIGINS="http://ip,https://domaine")
const origins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
app.use(cors(origins.length ? { origin: origins } : { origin: '*' }));

app.use(express.json());

// Log simple
app.use((req, _res, next) => {
  console.log(`${req.method} ${req.url}`);
  next();
});

//  Mémoire
/** code état partie */
const games = new Map();
/** token { code, name } */
const tokens = new Map();
/** file d’ordres IoT : (deviceId::code) -> [{action,durationMs,code}, ...] */
const deviceCmds = new Map();

const keyFor = (deviceId, code) => `${deviceId}::${code}`;
function enqueueCmd(deviceId, code, cmd) {
  const k = keyFor(deviceId, code);
  const q = deviceCmds.get(k) || [];
  q.push(cmd);
  deviceCmds.set(k, q);
}
function takeNextCmd(deviceId, code) {
  const k = keyFor(deviceId, code);
  const q = deviceCmds.get(k) || [];
  const cmd = q.shift();
  deviceCmds.set(k, q);
  return cmd || null;
}

//  Utils 
function codeGen() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 5; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return s;
}
const tokenGen = () => randomBytes(16).toString('hex');

function stateOf(g) {
  return {
    code: g.code,
    endsAt: g.endsAt,
    status: g.status,
    step: g.step,
    progresses: g.progresses,
    attempts: g.attempts,
  };
}
function nextStep(g) {
  const order = ['cipher', 'grid', 'badge', 'charade', 'quiz', 'final'];
  for (const s of order) if (!g.progresses[s]) return s;
  return 'done';
}

// Config 
const PORT = Number(process.env.PORT || 3000);
const QUIZ_MINUTES = Number(process.env.QUIZ_MINUTES || 19);
const ESP_LOCKC_IP   = process.env.ESP_LOCKC_IP || '';   //  192.168.1.187
const ESP_TOKEN      = process.env.ESP_TOKEN || '';      
const ESP_TIMEOUT_MS = Number(process.env.ESP_TIMEOUT_MS || 2500);

//  Diag HTTP (vers ESP) 
function logj(level, msg, extra = {}) {
  const entry = { ts: new Date().toISOString(), level, msg, ...extra };
  const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  fn(JSON.stringify(entry));
}

async function httpPostJson(url, payload, timeoutMs = ESP_TIMEOUT_MS) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort('timeout'), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ac.signal
    });
    const text = await res.text().catch(() => '');
    const ms = Date.now() - started;
    return { ok: res.ok, status: res.status, statusText: res.statusText, text, ms };
  } catch (e) {
    const ms = Date.now() - started;
    return { ok: false, error: (e.name === 'AbortError' ? 'timeout' : e.message), ms };
  } finally {
    clearTimeout(t);
  }
}

async function httpGet(url, timeoutMs = ESP_TIMEOUT_MS) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort('timeout'), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, { signal: ac.signal });
    const text = await res.text().catch(() => '');
    const ms = Date.now() - started;
    return { ok: res.ok, status: res.status, text, ms };
  } catch (e) {
    const ms = Date.now() - started;
    return { ok: false, error: (e.name === 'AbortError' ? 'timeout' : e.message), ms };
  } finally {
    clearTimeout(t);
  }
}

// Routine diag complète
async function espUnlockWithDiagnostics(ip, token) {
  if (!ip)    return { ok: false, phase: 'config', reason: 'missing-ip' };
  if (!token) return { ok: false, phase: 'config', reason: 'missing-token' };
  if (token.length < 32) return { ok: false, phase: 'config', reason: 'token-too-short', len: token.length };

  const health = await httpGet(`http://${ip}/health`);
  logj(health.ok ? 'log' : 'warn', 'ESP health', { ip, ...health });
  if (!health.ok) return { ok: false, phase: 'health', detail: health };

  let last = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await httpPostJson(`http://${ip}/unlock_from_server`, { token });
    logj(r.ok ? 'log' : 'warn', 'ESP unlock attempt', { ip, attempt, ...r });
    if (r.ok) return { ok: true, phase: 'unlock', detail: r };
    last = r;
    await new Promise(s => setTimeout(s, 200));
  }
  return { ok: false, phase: 'unlock', detail: last };
}

// Routes API 

// Créer une partie 35 min par défaut
app.post('/api/games', (req, res) => {
  const code = codeGen();
  const now = Date.now();
  const durationMin = Number(req.body?.durationMin || 35);
  const g = {
    code,
    createdAt: now,
    endsAt: now + durationMin * 60 * 1000, // écrasé par /quiz-start 19:00
    status: 'running',
    step: 'cipher',
    // Boîte B autonome => badge:true
    progresses: { cipher: false, grid: false, badge: true, charade: false, quiz: false, final: false },
    attempts: 3,
  };
  games.set(code, g);
  res.json({ code, endsAt: g.endsAt });
});

// État (utilisé par front et qr.html)
app.get('/api/state', (req, res) => {
  const code = String(req.query?.code || '').toUpperCase();
  const g = games.get(code);
  if (!g) return res.status(404).json({ error: 'unknown game' });
  res.json(stateOf(g));
});

// Rejoindre : token
app.post('/api/join', (req, res) => {
  const code = String(req.body?.code || '').toUpperCase();
  const name = String(req.body?.name || 'Salle').slice(0, 24);
  const g = games.get(code);
  if (!g) return res.status(404).json({ error: 'unknown game' });
  const token = tokenGen();
  tokens.set(token, { code, name });
  res.json({ token, code, endsAt: g.endsAt, state: stateOf(g) });
});

// Auth Bearer
function auth(req, res, next) {
  const tok = (req.headers.authorization || '').split(' ')[1];
  const tk = tokens.get(tok);
  if (!tk) return res.status(401).json({ error: 'invalid token' });
  req.user = tk;
  next();
}

// Démarrer le quiz fixe endsAt
app.post('/api/quiz-start', auth, (req, res) => {
  const g = games.get(req.user.code);
  if (!g) return res.status(404).json({ error: 'unknown game' });
  g.endsAt = Date.now() + QUIZ_MINUTES * 60 * 1000;
  res.json({ endsAt: g.endsAt });
});

// Soumissions : quiz, final, cipher/grid/charade
app.post('/api/submit', auth, async (req, res) => {
  const g = games.get(req.user.code);
  if (!g || g.status !== 'running') return res.status(400).json({ error: 'not running' });

  const { step, payload } = req.body || {};
  let ok = false;

  if (step === 'quiz') {
    const score = Number(payload?.score || 0);
    const need = Number(payload?.need || 999);
    ok = score >= need;
    if (ok) g.progresses.quiz = true;

  } else if (step === 'final') {
    // Interdire si le quiz n'est pas terminé
    if (!g.progresses.quiz) return res.status(403).json({ error: 'quiz pas terminé' });

    const ans = String(payload?.answer || '');
    ok = (ans === 'LaJoconde'); // respecter les majuscules, sans espace

    let diag = { ok: false };
    if (ok) {
      g.progresses.final = true;
      // voie "poll" si utilisée
      enqueueCmd('lockC', g.code, { action: 'OPEN', durationMs: 1500, code: g.code });
      // push direct + diag
      diag = await espUnlockWithDiagnostics(ESP_LOCKC_IP, ESP_TOKEN);
      logj(diag.ok ? 'log' : 'error', 'ESP lockC result', { ip: ESP_LOCKC_IP, game: g.code, ...diag });
    }
    const ns2 = nextStep(g);
    if (ns2 === 'done') g.status = 'finished'; else g.step = ns2;
    return res.json({ ok, pushed: diag.ok, diag, state: stateOf(g) });

  } else if (step === 'cipher') {
    ok = String(payload?.key || '').toUpperCase() === 'VIGENERE';
    if (ok) g.progresses.cipher = true;

  } else if (step === 'grid') {
    ok = String(payload?.cell || '') === 'A5';
    if (ok) g.progresses.grid = true;

  } else if (step === 'charade') {
    ok = String(payload?.answer || '') === 'LaJoconde';
    if (ok) g.progresses.charade = true;
  }

  const ns = nextStep(g);
  if (ns === 'done') g.status = 'finished';
  else g.step = ns;

  res.json({ ok, state: stateOf(g) });
});

// Boîte B autonome
app.post('/api/iot/unlock', (req, res) => {
  const code = String(req.body?.code || '').toUpperCase();
  const stepKey = String(req.body?.stepKey || '');
  const g = games.get(code);
  if (!g) return res.status(404).json({ error: 'unknown game' });

  if (stepKey === 'badge') {
    g.progresses.badge = true;
    const ns = nextStep(g);
    if (ns === 'done') g.status = 'finished';
    else g.step = ns;
    return res.json({ action: 'OPEN', durationMs: 1500, code: g.code });
  }
  res.json({ action: 'NONE' });
});

// Boîte C : microcontrôleur “poll”
app.get('/api/iot/poll', (req, res) => {
  const code = String(req.query?.code || '').toUpperCase();
  const deviceId = String(req.query?.deviceId || '');
  const g = games.get(code);
  if (!g) return res.status(404).json({ action: 'NONE' });
  const cmd = takeNextCmd(deviceId, code);
  if (!cmd) return res.json({ action: 'NONE' });
  res.json(cmd);
});

// Santé
app.get('/api/health', (_req, res) => res.json({ ok: true, time: Date.now() }));

// Diag direct ESP 
app.get('/api/diag/esp', async (_req, res) => {
  const d = await espUnlockWithDiagnostics(ESP_LOCKC_IP, ESP_TOKEN);
  res.json(d);
});

// Socket.IO (optionnel) 
io.on('connection', (socket) => {
  socket.on('join', ({ code }) => {
    if (typeof code === 'string') socket.join(code.toUpperCase());
  });
});

// Start
server.listen(PORT, () => {
  console.log(`API on http://localhost:${PORT}`);
});
