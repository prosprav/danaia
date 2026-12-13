// Онлайн-сурдоперевод: очередь, сигнализация WebRTC, журнал звонков. Без зависимостей.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, timingSafeEqual, createHmac } = require('node:crypto');

const KEY = process.env.INTERPRETER_KEY;
const { TURN_HOST, TURN_TLS_HOST, TURN_SECRET } = process.env;
const LOG = process.env.CALLS_LOG || path.join(__dirname, 'calls.jsonl');
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

const clients = new Map(); // id -> { id, role, name, res, peer, start }
const queue = []; // id пользователей, ждущих переводчика
const ready = new Set(); // id свободных переводчиков

const send = (c, msg) => c && c.res.write(`data: ${JSON.stringify(msg)}\n\n`);
const keyOk = (k) => typeof k === 'string' && k.length === KEY.length && timingSafeEqual(Buffer.from(k), Buffer.from(KEY));

function match() {
  while (queue.length && ready.size) {
    const u = clients.get(queue.shift());
    const i = clients.get(ready.values().next().value);
    ready.delete(i.id);
    u.peer = i.id; i.peer = u.id;
    u.start = i.start = Date.now();
    send(i, { type: 'matched', peerName: u.name, initiator: true });
    send(u, { type: 'matched', peerName: i.name, initiator: false });
  }
  queue.forEach((id, n) => send(clients.get(id), { type: 'queued', position: n + 1 }));
}

function hangup(c) {
  const p = clients.get(c.peer);
  if (!p) return;
  const [user, interp] = c.role === 'user' ? [c, p] : [p, c];
  const end = Date.now();
  // Журнал — основа для отчёта о возмещении; пишем синхронно, чтобы не потерять запись.
  fs.appendFileSync(LOG, JSON.stringify({
    start: new Date(c.start).toISOString(), end: new Date(end).toISOString(),
    seconds: Math.round((end - c.start) / 1000), user: user.name, interpreter: interp.name,
  }) + '\n');
  c.peer = p.peer = null;
  send(p, { type: 'ended' });
  send(c, { type: 'ended' });
}

function drop(c) {
  hangup(c);
  const q = queue.indexOf(c.id);
  if (q >= 0) queue.splice(q, 1);
  ready.delete(c.id);
  clients.delete(c.id);
  match();
}

// Временные учётные данные coturn (use-auth-secret): живут сутки, привязаны к сессии.
function iceServers(id) {
  if (!TURN_HOST || !TURN_SECRET) return [{ urls: 'stun:stun.l.google.com:19302' }];
  const username = `${Math.floor(Date.now() / 1000) + 86400}:${id}`;
  const credential = createHmac('sha1', TURN_SECRET).update(username).digest('base64');
  return [
    { urls: `stun:${TURN_HOST}:3478` },
    { urls: [`turn:${TURN_HOST}:3478?transport=udp`, `turn:${TURN_HOST}:3478?transport=tcp`,
      // TURN по TLS на 443 — для сетей, где открыт только HTTPS
      ...(TURN_TLS_HOST ? [`turns:${TURN_TLS_HOST}:443?transport=tcp`] : [])], username, credential },
  ];
}

function csv() {
  const rows = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
  const esc = (v) => `"${String(v).replace(/"/g, '""')}"`;
  return ['start,end,seconds,user,interpreter', ...rows.map((r) =>
    [r.start, r.end, r.seconds, r.user, r.interpreter].map(esc).join(','))].join('\n') + '\n';
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 65536) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const q = url.searchParams;

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(INDEX);
  }

  if (req.method === 'GET' && url.pathname === '/events') {
    const role = q.get('role');
    const name = (q.get('name') || '').trim().slice(0, 80);
    if (!['user', 'interpreter'].includes(role) || !name) { res.writeHead(400); return res.end('role and name required'); }
    if (role === 'interpreter' && !keyOk(q.get('key'))) { res.writeHead(403); return res.end('bad key'); }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const c = { id: randomUUID(), role, name, res, peer: null };
    clients.set(c.id, c);
    send(c, { type: 'hello', id: c.id });
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(ping); drop(c); });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/ice') {
    if (!clients.has(q.get('id'))) { res.writeHead(404); return res.end('no session'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(iceServers(q.get('id'))));
  }

  if (req.method === 'GET' && url.pathname === '/calls.csv') {
    if (!keyOk(q.get('key'))) { res.writeHead(403); return res.end('bad key'); }
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="calls.csv"' });
    return res.end(csv());
  }

  if (req.method === 'POST' && ['/call', '/ready', '/signal', '/hangup'].includes(url.pathname)) {
    let body;
    try { body = await readJson(req); } catch { res.writeHead(400); return res.end('bad json'); }
    const c = clients.get(body.id); // id сессии случаен и известен только владельцу
    if (!c) { res.writeHead(404); return res.end('no session'); }
    if (url.pathname === '/call' && c.role === 'user' && !c.peer && !queue.includes(c.id)) { queue.push(c.id); match(); }
    if (url.pathname === '/ready' && c.role === 'interpreter' && !c.peer) { ready.add(c.id); match(); }
    if (url.pathname === '/signal') send(clients.get(c.peer), { type: 'signal', data: body.data });
    if (url.pathname === '/hangup') hangup(c);
    res.writeHead(204);
    return res.end();
  }

  res.writeHead(404);
  res.end();
});

if (require.main === module) {
  if (!KEY) { console.error('Set INTERPRETER_KEY'); process.exit(1); }
  const port = process.env.PORT || 3000;
  server.listen(port, () => console.log(`http://localhost:${port}`));
}

module.exports = server;
