const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.INTERPRETER_KEY = 'secret';
process.env.TURN_HOST = 'turn.test';
process.env.TURN_SECRET = 'ts';
process.env.TURN_TLS_HOST = 'turn.tls.test';
process.env.CALLS_LOG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sl-')), 'calls.jsonl');
const server = require('./server');

// Открывает SSE-поток и возвращает функцию «следующее событие».
async function connect(base, params) {
  const res = await fetch(`${base}/events?${new URLSearchParams(params)}`);
  if (res.status !== 200) return { status: res.status };
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const next = async () => {
    for (;;) {
      const i = buf.indexOf('\n\n');
      if (i >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        if (chunk.startsWith('data: ')) return JSON.parse(chunk.slice(6));
        continue;
      }
      const { value } = await reader.read();
      buf += dec.decode(value);
    }
  };
  return { status: 200, next, close: () => reader.cancel() };
}

test('queue, match, signal relay, call log and report', async () => {
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const post = (p, body) => fetch(base + p, { method: 'POST', body: JSON.stringify(body) });

  assert.equal((await connect(base, { role: 'interpreter', name: 'I', key: 'wrong' })).status, 403);
  assert.equal((await fetch(`${base}/calls.csv?key=wrong`)).status, 403);

  const u = await connect(base, { role: 'user', name: 'Айгерим' });
  const uid = (await u.next()).id;
  assert.equal((await fetch(`${base}/ice?id=nope`)).status, 404);
  const [, turn] = await (await fetch(`${base}/ice?id=${uid}`)).json();
  const { createHmac } = require('node:crypto');
  assert.ok(turn.username.endsWith(':' + uid));
  assert.ok(turn.urls.includes('turns:turn.tls.test:443?transport=tcp'));
  assert.equal(turn.credential, createHmac('sha1', 'ts').update(turn.username).digest('base64'));

  await post('/call', { id: uid });
  assert.deepEqual(await u.next(), { type: 'queued', position: 1 });

  const i = await connect(base, { role: 'interpreter', name: 'Ерлан', key: 'secret' });
  const iid = (await i.next()).id;
  await post('/ready', { id: iid });
  assert.deepEqual(await i.next(), { type: 'matched', peerName: 'Айгерим', initiator: true });
  assert.deepEqual(await u.next(), { type: 'matched', peerName: 'Ерлан', initiator: false });

  await post('/signal', { id: iid, data: { sdp: 'x' } });
  assert.deepEqual(await u.next(), { type: 'signal', data: { sdp: 'x' } });

  await post('/hangup', { id: uid });
  assert.equal((await u.next()).type, 'ended');
  assert.equal((await i.next()).type, 'ended');

  const csv = await (await fetch(`${base}/calls.csv?key=secret`)).text();
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[1], /"Айгерим","Ерлан"$/);

  // разрыв соединения переводчика во время звонка тоже пишет запись и освобождает пользователя
  await post('/call', { id: uid });
  await u.next(); // queued
  const i2 = await connect(base, { role: 'interpreter', name: 'Дана', key: 'secret' });
  await post('/ready', { id: (await i2.next()).id });
  await u.next(); // matched
  await i2.close();
  assert.equal((await u.next()).type, 'ended');
  const csv2 = await (await fetch(`${base}/calls.csv?key=secret`)).text();
  assert.equal(csv2.trim().split('\n').length, 3);

  await u.close(); await i.close();
  server.closeAllConnections();
  server.close();
});
