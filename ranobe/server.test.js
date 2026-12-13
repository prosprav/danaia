const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rb-')), 'test.db');
process.env.OWNER_PASSWORD = 'correct-horse';
const { server, splitChapters } = require('./server');

function client(base) {
  let cookie = '';
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { cookie }, body: body && JSON.stringify(body) });
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    return { status: r.status, data: await r.json() };
  };
  return { get: (p) => call('GET', p), post: (p, b = {}) => call('POST', p, b), del: (p) => call('DELETE', p) };
}

test('splitChapters: headings, prologue, text before first heading', () => {
  const book = 'Аннотация книги\n\nПролог\nТьма.\n\nГлава 1. Начало пути\nТекст один.\n\nГлава 2\nТекст два.\nГлавная мысль — не заголовок.';
  assert.deepEqual(splitChapters(book), [
    { title: 'Начало', text: 'Аннотация книги' },
    { title: 'Пролог', text: 'Тьма.' },
    { title: 'Глава 1. Начало пути', text: 'Текст один.' },
    { title: 'Глава 2', text: 'Текст два.\nГлавная мысль — не заголовок.' },
  ]);
  assert.deepEqual(splitChapters('Chapter IV\r\nfour'), [{ title: 'Chapter IV', text: 'four' }]);
  assert.deepEqual(splitChapters('просто текст'), [{ title: 'Начало', text: 'просто текст' }]);
});

test('private library: login, import, progress, delete', async () => {
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const me = client(base), stranger = client(base);

  assert.equal((await stranger.get('/api/novels')).status, 401); // без входа ничего не видно
  assert.equal((await stranger.post('/api/login', { password: 'wrong' })).status, 401);
  assert.equal((await me.post('/api/login', { password: 'correct-horse' })).status, 200);

  const { data: { id } } = await me.post('/api/novels', { title: 'Моя новелла', author: 'Кто-то' });
  assert.equal((await me.post(`/api/novels/${id}/import`, { text: 'Глава 1\nРаз\nГлава 2\nДва' })).data.added, 2);
  await me.post(`/api/novels/${id}/chapters`, { title: 'Глава 3', text: 'Три' });
  const novel = (await me.get(`/api/novels/${id}`)).data;
  assert.deepEqual(novel.chapters.map((c) => c.num), [1, 2, 3]);

  const ch2 = (await me.get(`/api/chapters/${novel.chapters[1].id}`)).data;
  assert.equal(ch2.text, 'Два');
  assert.equal(ch2.prev, novel.chapters[0].id);
  assert.equal(ch2.next, novel.chapters[2].id);
  assert.equal((await me.get('/api/novels')).data[0].progressNum, 2); // место чтения запомнилось

  await me.del(`/api/chapters/${novel.chapters[1].id}`);
  assert.equal((await me.get('/api/novels')).data[0].progressId, null);
  await me.del(`/api/novels/${id}`);
  assert.equal((await me.get('/api/novels')).data.length, 0);

  // подбор пароля: после 10 неудач — 429 даже с верным паролем
  for (let i = 0; i < 9; i++) await stranger.post('/api/login', { password: 'nope' });
  assert.equal((await stranger.post('/api/login', { password: 'correct-horse' })).status, 429);

  await me.post('/api/logout');
  assert.equal((await me.get('/api/novels')).status, 401);
  server.close();
});
