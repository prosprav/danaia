// Платформа веб-новелл: каталог, читалка, кабинет автора, платные главы. Без зависимостей (Node 22+, node:sqlite).
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { randomBytes, scryptSync, timingSafeEqual } = require('node:crypto');

const AUTHOR_SHARE = 0.8; // автору 80% цены главы, платформе 20%
const DEMO_PAYMENTS = process.env.DEMO_PAYMENTS === '1';
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

const db = new DatabaseSync(process.env.DB_PATH || path.join(__dirname, 'ranobe.db'));
db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
    pass TEXT NOT NULL, balance INTEGER NOT NULL DEFAULT 0, earnings INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id));
  CREATE TABLE IF NOT EXISTS novels (id INTEGER PRIMARY KEY, author_id INTEGER NOT NULL REFERENCES users(id),
    title TEXT NOT NULL, description TEXT NOT NULL, genre TEXT NOT NULL, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS chapters (id INTEGER PRIMARY KEY, novel_id INTEGER NOT NULL REFERENCES novels(id),
    num INTEGER NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL, price INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS purchases (user_id INTEGER NOT NULL REFERENCES users(id),
    chapter_id INTEGER NOT NULL REFERENCES chapters(id), price INTEGER NOT NULL, PRIMARY KEY (user_id, chapter_id));
`);

const hash = (pw, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
const verify = (pw, stored) => {
  const [salt, h] = stored.split(':');
  return timingSafeEqual(Buffer.from(h, 'hex'), scryptSync(pw, salt, 32));
};

function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const need = (cond, status, msg) => { if (!cond) throw new HttpError(status, msg); };
const str = (v, min, max) => typeof v === 'string' && v.trim().length >= min && v.trim().length <= max;

function login(res, userId) {
  const token = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id) VALUES (?, ?)').run(token, userId);
  res.setHeader('set-cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000${process.env.HTTPS ? '; Secure' : ''}`);
}

function currentUser(req) {
  const sid = /(?:^|;\s*)sid=([0-9a-f]{64})/.exec(req.headers.cookie || '')?.[1];
  return sid ? db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?').get(sid) : undefined;
}

const owned = (user, ch) => ch.price === 0 || (user && (user.id === ch.author_id ||
  !!db.prepare('SELECT 1 FROM purchases WHERE user_id = ? AND chapter_id = ?').get(user.id, ch.id)));

const CHAPTER = 'SELECT c.*, n.author_id, n.title AS novel_title FROM chapters c JOIN novels n ON n.id = c.novel_id WHERE c.id = ?';

// Маршруты: [метод, шаблон, обработчик(params, body, user, req, res)]
const routes = [
  ['GET', /^\/api\/me$/, (p, b, user) => user ? {
    id: user.id, name: user.name, balance: user.balance, earnings: user.earnings, demoPayments: DEMO_PAYMENTS,
    novels: db.prepare('SELECT id, title FROM novels WHERE author_id = ? ORDER BY id DESC').all(user.id),
  } : null],

  ['POST', /^\/api\/register$/, (p, b, u, req, res) => {
    need(str(b.email, 3, 200) && /^[^@\s]+@[^@\s]+$/.test(b.email.trim()), 400, 'email');
    need(str(b.name, 1, 60), 400, 'name');
    need(typeof b.password === 'string' && b.password.length >= 8 && b.password.length <= 200, 400, 'password');
    const email = b.email.trim().toLowerCase();
    need(!db.prepare('SELECT 1 FROM users WHERE email = ?').get(email), 409, 'email taken');
    const { lastInsertRowid } = db.prepare('INSERT INTO users (email, name, pass) VALUES (?, ?, ?)').run(email, b.name.trim(), hash(b.password));
    login(res, lastInsertRowid);
    return { ok: true };
  }],

  ['POST', /^\/api\/login$/, (p, b, u, req, res) => {
    const user = typeof b.email === 'string' && db.prepare('SELECT * FROM users WHERE email = ?').get(b.email.trim().toLowerCase());
    need(user && typeof b.password === 'string' && verify(b.password, user.pass), 401, 'bad login');
    login(res, user.id);
    return { ok: true };
  }],

  ['POST', /^\/api\/logout$/, (p, b, user, req, res) => {
    const sid = /(?:^|;\s*)sid=([0-9a-f]{64})/.exec(req.headers.cookie || '')?.[1];
    if (sid) db.prepare('DELETE FROM sessions WHERE token = ?').run(sid);
    res.setHeader('set-cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    return { ok: true };
  }],

  ['GET', /^\/api\/novels$/, () => db.prepare(`
    SELECT n.id, n.title, n.genre, n.description, u.name AS author, COUNT(c.id) AS chapters
    FROM novels n JOIN users u ON u.id = n.author_id LEFT JOIN chapters c ON c.novel_id = n.id
    GROUP BY n.id ORDER BY n.id DESC`).all()],

  ['GET', /^\/api\/novels\/(\d+)$/, ([id], b, user) => {
    const novel = db.prepare('SELECT n.*, u.name AS author FROM novels n JOIN users u ON u.id = n.author_id WHERE n.id = ?').get(id);
    need(novel, 404, 'not found');
    const chapters = db.prepare('SELECT id, num, title, price FROM chapters WHERE novel_id = ? ORDER BY num').all(id)
      .map((c) => ({ ...c, owned: owned(user, { ...c, author_id: novel.author_id }) }));
    return { ...novel, mine: user?.id === novel.author_id, chapters };
  }],

  ['POST', /^\/api\/novels$/, (p, b, user) => {
    need(user, 401, 'login required');
    need(str(b.title, 1, 120) && str(b.description, 1, 2000) && str(b.genre, 1, 40), 400, 'fields');
    const { lastInsertRowid } = db.prepare('INSERT INTO novels (author_id, title, description, genre) VALUES (?, ?, ?, ?)')
      .run(user.id, b.title.trim(), b.description.trim(), b.genre.trim());
    return { id: Number(lastInsertRowid) };
  }],

  ['POST', /^\/api\/novels\/(\d+)\/chapters$/, ([id], b, user) => {
    need(user, 401, 'login required');
    const novel = db.prepare('SELECT * FROM novels WHERE id = ?').get(id);
    need(novel, 404, 'not found');
    need(novel.author_id === user.id, 403, 'not your novel');
    need(str(b.title, 1, 200) && str(b.text, 1, 200000), 400, 'fields');
    need(Number.isInteger(b.price) && b.price >= 0 && b.price <= 10000, 400, 'price');
    const num = db.prepare('SELECT COALESCE(MAX(num), 0) + 1 AS n FROM chapters WHERE novel_id = ?').get(id).n;
    const { lastInsertRowid } = db.prepare('INSERT INTO chapters (novel_id, num, title, text, price) VALUES (?, ?, ?, ?, ?)')
      .run(id, num, b.title.trim(), b.text.trim(), b.price);
    return { id: Number(lastInsertRowid) };
  }],

  ['GET', /^\/api\/chapters\/(\d+)$/, ([id], b, user) => {
    const ch = db.prepare(CHAPTER).get(id);
    need(ch, 404, 'not found');
    const nav = (op, dir) => db.prepare(`SELECT id FROM chapters WHERE novel_id = ? AND num ${op} ? ORDER BY num ${dir} LIMIT 1`).get(ch.novel_id, ch.num)?.id ?? null;
    const open = owned(user, ch);
    return {
      id: ch.id, num: ch.num, title: ch.title, price: ch.price, novelId: ch.novel_id, novelTitle: ch.novel_title,
      prev: nav('<', 'DESC'), next: nav('>', 'ASC'), locked: !open, text: open ? ch.text : null,
    };
  }],

  ['POST', /^\/api\/chapters\/(\d+)\/buy$/, ([id], b, user) => {
    need(user, 401, 'login required');
    const ch = db.prepare(CHAPTER).get(id);
    need(ch, 404, 'not found');
    if (owned(user, ch)) return { ok: true };
    tx(() => {
      const r = db.prepare('UPDATE users SET balance = balance - ? WHERE id = ? AND balance >= ?').run(ch.price, user.id, ch.price);
      need(r.changes === 1, 402, 'insufficient balance');
      db.prepare('INSERT INTO purchases (user_id, chapter_id, price) VALUES (?, ?, ?)').run(user.id, ch.id, ch.price);
      db.prepare('UPDATE users SET earnings = earnings + ? WHERE id = ?').run(Math.floor(ch.price * AUTHOR_SHARE), ch.author_id);
    });
    return { ok: true };
  }],

  // shortcut: тестовое пополнение без реальных денег; заменить на вебхук Kaspi Pay, когда будет договор с банком.
  ['POST', /^\/api\/topup$/, (p, b, user) => {
    need(DEMO_PAYMENTS, 404, 'not found');
    need(user, 401, 'login required');
    need(Number.isInteger(b.amount) && b.amount > 0 && b.amount <= 50000, 400, 'amount');
    db.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').run(b.amount, user.id);
    return { ok: true };
  }],
];

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(new HttpError(400, 'bad json')); } });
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
    for (const [method, re, fn] of routes) {
      const m = req.method === method && re.exec(pathname);
      if (!m) continue;
      const body = method === 'POST' ? await readJson(req) : {};
      const out = fn(m.slice(1).map(Number), body, currentUser(req), req, res);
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
  const port = process.env.PORT || 3000;
  server.listen(port, () => console.log(`http://localhost:${port}`));
}

module.exports = { server, db };
