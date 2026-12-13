// Личная читалка ранобэ: библиотека, импорт .txt, прогресс чтения. Один владелец, вход по паролю.
// Без зависимостей (Node 22.13+, node:sqlite).
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { randomBytes, scryptSync, timingSafeEqual } = require('node:crypto');

const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const PASSWORD = process.env.OWNER_PASSWORD || '';
const SALT = randomBytes(16);
const PASS_HASH = scryptSync(PASSWORD, SALT, 32);

const db = new DatabaseSync(process.env.DB_PATH || path.join(__dirname, 'library.db'));
db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS novels (id INTEGER PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL DEFAULT '',
    genre TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', progress INTEGER,
    created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS chapters (id INTEGER PRIMARY KEY, novel_id INTEGER NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
    num INTEGER NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL);
`);

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const need = (cond, status, msg) => { if (!cond) throw new HttpError(status, msg); };
const str = (v, min, max) => typeof v === 'string' && v.trim().length >= min && v.trim().length <= max;
const opt = (v, max) => (v === undefined || v === '' ? '' : (need(str(v, 0, max), 400, 'field'), v.trim()));

// Делит текст книги на главы по строкам-заголовкам («Глава 3», «Chapter 3», «Пролог», «Эпилог»).
const HEADING = /^\s*((глава|chapter|часть|том)\s*[\dIVXLC]+(?!\p{L}).*|(пролог|эпилог|prologue|epilogue)(?!\p{L}).*)$/iu;
function splitChapters(text) {
  const out = [];
  let cur = null;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (line.trim().length <= 120 && HEADING.test(line)) { cur = { title: line.trim(), lines: [] }; out.push(cur); continue; }
    if (!cur) { cur = { title: 'Начало', lines: [] }; out.push(cur); }
    cur.lines.push(line);
  }
  return out.map((c) => ({ title: c.title, text: c.lines.join('\n').trim() })).filter((c) => c.text);
}

function addChapters(novelId, list) {
  db.exec('BEGIN');
  try {
    let num = db.prepare('SELECT COALESCE(MAX(num), 0) AS n FROM chapters WHERE novel_id = ?').get(novelId).n;
    const ins = db.prepare('INSERT INTO chapters (novel_id, num, title, text) VALUES (?, ?, ?, ?)');
    for (const c of list) ins.run(novelId, ++num, c.title, c.text);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// Защита от подбора пароля: не больше 10 неудачных попыток за 15 минут с одного адреса.
const failures = new Map(); // ip -> [времена неудач]
function tooManyFailures(ip) {
  const recent = (failures.get(ip) || []).filter((t) => Date.now() - t < 15 * 60e3);
  failures.set(ip, recent);
  return recent.length >= 10;
}

const sid = (req) => /(?:^|;\s*)sid=([0-9a-f]{64})/.exec(req.headers.cookie || '')?.[1];
const authed = (req) => { const s = sid(req); return !!s && !!db.prepare('SELECT 1 FROM sessions WHERE token = ?').get(s); };
const cookie = (value, maxAge) => `sid=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${process.env.HTTPS ? '; Secure' : ''}`;

const novelById = (id) => { const n = db.prepare('SELECT * FROM novels WHERE id = ?').get(id); need(n, 404, 'not found'); return n; };

const routes = [
  ['POST', /^\/api\/login$/, (p, b, req, res) => {
    const ip = req.socket.remoteAddress;
    need(!tooManyFailures(ip), 429, 'too many attempts');
    const ok = typeof b.password === 'string' && timingSafeEqual(scryptSync(b.password, SALT, 32), PASS_HASH);
    if (!ok) { failures.get(ip).push(Date.now()); throw new HttpError(401, 'bad password'); }
    const token = randomBytes(32).toString('hex');
    db.prepare('INSERT INTO sessions (token) VALUES (?)').run(token);
    res.setHeader('set-cookie', cookie(token, 31536000));
    return { ok: true };
  }, { public: true }],

  ['POST', /^\/api\/logout$/, (p, b, req, res) => {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(sid(req));
    res.setHeader('set-cookie', cookie('', 0));
    return { ok: true };
  }],

  ['GET', /^\/api\/novels$/, () => db.prepare(`
    SELECT n.id, n.title, n.author, n.genre, n.description, COUNT(c.id) AS chapters, p.id AS progressId, p.num AS progressNum
    FROM novels n LEFT JOIN chapters c ON c.novel_id = n.id LEFT JOIN chapters p ON p.id = n.progress
    GROUP BY n.id ORDER BY n.id DESC`).all()],

  ['POST', /^\/api\/novels$/, (p, b) => {
    need(str(b.title, 1, 200), 400, 'title');
    const { lastInsertRowid } = db.prepare('INSERT INTO novels (title, author, genre, description) VALUES (?, ?, ?, ?)')
      .run(b.title.trim(), opt(b.author, 120), opt(b.genre, 60), opt(b.description, 5000));
    return { id: Number(lastInsertRowid) };
  }],

  ['GET', /^\/api\/novels\/(\d+)$/, ([id]) => ({
    ...novelById(id), chapters: db.prepare('SELECT id, num, title FROM chapters WHERE novel_id = ? ORDER BY num').all(id),
  })],

  ['DELETE', /^\/api\/novels\/(\d+)$/, ([id]) => {
    novelById(id);
    db.prepare('DELETE FROM novels WHERE id = ?').run(id);
    return { ok: true };
  }],

  ['POST', /^\/api\/novels\/(\d+)\/chapters$/, ([id], b) => {
    novelById(id);
    need(str(b.title, 1, 200) && str(b.text, 1, 1e6), 400, 'fields');
    addChapters(id, [{ title: b.title.trim(), text: b.text.trim() }]);
    return { ok: true };
  }],

  ['POST', /^\/api\/novels\/(\d+)\/import$/, ([id], b) => {
    novelById(id);
    need(typeof b.text === 'string' && b.text.length <= 2e7, 400, 'text');
    const list = splitChapters(b.text);
    need(list.length, 400, 'empty');
    addChapters(id, list);
    return { added: list.length };
  }],

  ['GET', /^\/api\/chapters\/(\d+)$/, ([id]) => {
    const c = db.prepare('SELECT c.*, n.title AS novel_title FROM chapters c JOIN novels n ON n.id = c.novel_id WHERE c.id = ?').get(id);
    need(c, 404, 'not found');
    db.prepare('UPDATE novels SET progress = ? WHERE id = ?').run(c.id, c.novel_id); // открыл главу — запомнили место
    const nav = (op, dir) => db.prepare(`SELECT id FROM chapters WHERE novel_id = ? AND num ${op} ? ORDER BY num ${dir} LIMIT 1`).get(c.novel_id, c.num)?.id ?? null;
    return { id: c.id, num: c.num, title: c.title, text: c.text, novelId: c.novel_id, novelTitle: c.novel_title, prev: nav('<', 'DESC'), next: nav('>', 'ASC') };
  }],

  ['DELETE', /^\/api\/chapters\/(\d+)$/, ([id]) => {
    need(db.prepare('SELECT 1 FROM chapters WHERE id = ?').get(id), 404, 'not found');
    db.prepare('UPDATE novels SET progress = NULL WHERE progress = ?').run(id);
    db.prepare('DELETE FROM chapters WHERE id = ?').run(id);
    return { ok: true };
  }],
];

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 3e7) req.destroy(); });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new HttpError(400, 'bad json')); } });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (req.method === 'GET' && !pathname.startsWith('/api/')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(INDEX);
  }
  try {
    for (const [method, re, fn, flags] of routes) {
      const m = req.method === method && re.exec(pathname);
      if (!m) continue;
      need(flags?.public || authed(req), 401, 'login required');
      const body = method === 'POST' ? await readJson(req) : {};
      const out = fn(m.slice(1).map(Number), body, req, res);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(out));
    }
    throw new HttpError(404, 'not found');
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    res.writeHead(e.status || 500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: e.status ? e.message : 'server error' }));
  }
});

if (require.main === module) {
  if (PASSWORD.length < 8) { console.error('Задайте OWNER_PASSWORD (не короче 8 символов)'); process.exit(1); }
  const port = process.env.PORT || 3000;
  server.listen(port, () => console.log(`http://localhost:${port}`));
}

module.exports = { server, db, splitChapters, addChapters };
