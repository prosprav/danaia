const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rb-')), 'test.db');
process.env.DEMO_PAYMENTS = '1';
const { server } = require('./server');

// Клиент с собственной cookie — как отдельный браузер.
function client(base) {
  let cookie = '';
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { cookie }, body: body && JSON.stringify(body) });
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    return { status: r.status, data: await r.json() };
  };
  return { get: (p) => call('GET', p), post: (p, b = {}) => call('POST', p, b) };
}

test('authors, paid chapters, purchases and author share', async () => {
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const author = client(base), reader = client(base), anon = client(base);

  assert.equal((await author.post('/api/register', { email: 'a@x.kz', name: 'Автор', password: 'short' })).status, 400);
  assert.equal((await author.post('/api/register', { email: 'a@x.kz', name: 'Автор', password: 'password1' })).status, 200);
  assert.equal((await reader.post('/api/register', { email: 'A@x.kz', name: 'Дубль', password: 'password1' })).status, 409);
  assert.equal((await reader.post('/api/register', { email: 'r@x.kz', name: 'Читатель', password: 'password1' })).status, 200);
  assert.equal((await anon.post('/api/login', { email: 'r@x.kz', password: 'wrong-pass' })).status, 401);

  assert.equal((await anon.post('/api/novels', { title: 'T', description: 'D', genre: 'G' })).status, 401);
  const { data: { id: novelId } } = await author.post('/api/novels', { title: 'Степной маг', description: 'О магии', genre: 'Фэнтези' });
  const free = (await author.post(`/api/novels/${novelId}/chapters`, { title: 'Глава 1', text: 'Бесплатно', price: 0 })).data.id;
  const paid = (await author.post(`/api/novels/${novelId}/chapters`, { title: 'Глава 2', text: 'Секрет', price: 100 })).data.id;
  assert.equal((await reader.post(`/api/novels/${novelId}/chapters`, { title: 'X', text: 'Y', price: 0 })).status, 403);
  assert.equal((await author.post(`/api/novels/${novelId}/chapters`, { title: 'X', text: 'Y', price: -5 })).status, 400);

  assert.equal((await anon.get(`/api/chapters/${free}`)).data.text, 'Бесплатно');
  const locked = (await reader.get(`/api/chapters/${paid}`)).data;
  assert.equal(locked.locked, true);
  assert.equal(locked.text, null);
  assert.equal(locked.prev, free);
  assert.equal((await author.get(`/api/chapters/${paid}`)).data.text, 'Секрет'); // автор читает своё бесплатно

  assert.equal((await reader.post(`/api/chapters/${paid}/buy`)).status, 402); // баланс 0
  await reader.post('/api/topup', { amount: 150 });
  assert.equal((await reader.post(`/api/chapters/${paid}/buy`)).status, 200);
  assert.equal((await reader.post(`/api/chapters/${paid}/buy`)).status, 200); // повторная покупка не списывает
  assert.equal((await reader.get(`/api/chapters/${paid}`)).data.text, 'Секрет');
  assert.equal((await reader.get('/api/me')).data.balance, 50);
  assert.equal((await author.get('/api/me')).data.earnings, 80);

  const list = (await anon.get('/api/novels')).data;
  assert.equal(list[0].chapters, 2);
  assert.equal(list[0].author, 'Автор');

  await reader.post('/api/logout');
  assert.equal((await reader.get('/api/me')).data, null);
  server.close();
});
