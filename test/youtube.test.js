import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { beginAuth, fillTemplate, queueUpload, readUpload, uploadNight } from '../src/youtube.js';

const KEY = '2026-12-20';
const WIN = { mode: 'fixed', start: { h: 20, m: 0 }, end: { h: 7, m: 0 } };
const CONTENT = Buffer.from('0123456789abcdefghij');

// A local stand-in for Google. `onPut(n)` can return 'drop' (store, then cut the
// connection) or a status code to fail the nth upload request with.
async function setup(t, onPut = () => null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-'));
  const g = { sessions: 0, puts: 0, data: Buffer.alloc(0), meta: null, tokenStatus: 200, tokenParams: null };
  const server = http.createServer(async (req, res) => {
    const parts = [];
    for await (const p of req) parts.push(p);
    const body = Buffer.concat(parts);
    const send = (status, json, headers = {}) => res.writeHead(status, headers).end(JSON.stringify(json));
    if (req.url === '/token') {
      g.tokenParams = Object.fromEntries(new URLSearchParams(body.toString()));
      if (g.tokenStatus !== 200) return send(g.tokenStatus, { error: 'invalid_grant' });
      return send(200, { access_token: 'at', refresh_token: 'rt', expires_in: 3600 });
    }
    assert.equal(req.headers.authorization, 'Bearer at');
    if (req.method === 'POST') {
      g.sessions++;
      g.data = Buffer.alloc(0);
      g.meta = JSON.parse(body);
      return send(200, {}, { location: `${base}/session/${g.sessions}` });
    }
    const action = onPut(++g.puts);
    if (typeof action === 'number') return send(action, { error: 'x' });
    const m = /^bytes (\d+)-/.exec(req.headers['content-range']);
    if (m) {
      assert.equal(Number(m[1]), g.data.length);
      g.data = Buffer.concat([g.data, body]);
    }
    if (action === 'drop') return req.socket.destroy();
    if (g.data.length === CONTENT.length) return send(200, { id: 'vid', status: { privacyStatus: 'private' } });
    res.writeHead(308, g.data.length ? { range: `bytes=0-${g.data.length - 1}` } : {}).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const clientFile = path.join(root, 'client.json');
  const tokenFile = path.join(root, 'token.json');
  const file = path.join(root, 'night.mp4');
  fs.writeFileSync(clientFile, JSON.stringify({
    installed: { client_id: 'id', client_secret: 's', auth_uri: 'https://accounts.example/auth', token_uri: `${base}/token`, redirect_uris: ['http://localhost'] },
  }));
  fs.writeFileSync(tokenFile, JSON.stringify({ refreshToken: 'rt' }));
  fs.writeFileSync(file, CONTENT);
  const cfg = {
    storage: { dataDir: root },
    window: WIN,
    youtube: { clientFile, tokenFile, privacy: 'public', title: 'Critter Cam - {start} through {end}', description: 'Night {date}' },
  };
  const fetchFn = (url, o) => fetch(url.startsWith('https://www.googleapis.com/') ? `${base}/start` : url, o);
  return { g, cfg, file, opts: { fetchFn, retryDelayMs: 0, chunkSize: 8 } };
}

test('uploads in chunks and only once', async (t) => {
  const { g, cfg, file, opts } = await setup(t);
  queueUpload(cfg, KEY, file);
  assert.equal(await uploadNight(cfg, KEY, opts), 'vid');
  assert.deepEqual(g.data, CONTENT);
  assert.equal(g.puts, 3);
  assert.equal(g.meta.snippet.title, 'Critter Cam - Dec 20, 2026 through Dec 21, 2026');
  assert.equal(g.meta.snippet.description, `Night ${KEY}`);
  assert.equal(g.meta.status.privacyStatus, 'public');
  queueUpload(cfg, KEY, file);
  assert.equal(await uploadNight(cfg, KEY, opts), 'vid');
  assert.equal(g.sessions, 1);
});

test('continues after a dropped connection, including on the last chunk', async (t) => {
  const { g, cfg, file, opts } = await setup(t, (n) => (n === 2 || n === 4 ? 'drop' : null));
  queueUpload(cfg, KEY, file);
  assert.equal(await uploadNight(cfg, KEY, opts), 'vid');
  assert.deepEqual(g.data, CONTENT);
  assert.equal(g.sessions, 1);
});

test('a later run continues the same session', async (t) => {
  let down = true;
  const { g, cfg, file, opts } = await setup(t, (n) => (down && n > 1 ? 503 : null));
  queueUpload(cfg, KEY, file);
  await assert.rejects(uploadNight(cfg, KEY, opts), /503/);
  assert.ok(readUpload(cfg, KEY).session);
  down = false;
  assert.equal(await uploadNight(cfg, KEY, opts), 'vid');
  assert.deepEqual(g.data, CONTENT);
  assert.equal(g.sessions, 1);
});

test('starts over when the session has expired', async (t) => {
  const { g, cfg, file, opts } = await setup(t, (n) => (n === 2 ? 404 : null));
  queueUpload(cfg, KEY, file);
  assert.equal(await uploadNight(cfg, KEY, opts), 'vid');
  assert.deepEqual(g.data, CONTENT);
  assert.equal(g.sessions, 2);
});

test('does not immediately resend a rejected upload', async (t) => {
  const { g, cfg, file, opts } = await setup(t, () => 403);
  queueUpload(cfg, KEY, file);
  await assert.rejects(uploadNight(cfg, KEY, opts), /403/);
  assert.equal(g.puts, 1);
});

test('a revoked login says how to fix it', async (t) => {
  const { g, cfg, file, opts } = await setup(t);
  g.tokenStatus = 400;
  queueUpload(cfg, KEY, file);
  await assert.rejects(uploadNight(cfg, KEY, { ...opts }), /youtube-auth/);
});

test('login exchanges the pasted address and saves the token', async (t) => {
  const { g, cfg } = await setup(t);
  fs.rmSync(cfg.youtube.tokenFile);
  const auth = beginAuth(cfg);
  const state = new URL(auth.url).searchParams.get('state');
  await assert.rejects(auth.finish('http://localhost/?state=wrong&code=c'), /different login/);
  await auth.finish(`http://localhost/?state=${state}&code=c`);
  assert.equal(g.tokenParams.code, 'c');
  assert.equal(JSON.parse(fs.readFileSync(cfg.youtube.tokenFile)).refreshToken, 'rt');
  assert.equal(fs.statSync(cfg.youtube.tokenFile).mode & 0o777, 0o600);
});

test('title dates follow the night window, across a year end', () => {
  const t = 'Critter Cam - {start} through {end}';
  assert.equal(fillTemplate(t, '2026-12-31', WIN), 'Critter Cam - Dec 31, 2026 through Jan 1, 2027');
  // A window that doesn't cross midnight ends on the same day.
  assert.equal(fillTemplate(t, '2026-12-20', { mode: 'fixed', start: { h: 1, m: 0 }, end: { h: 5, m: 0 } }), 'Critter Cam - Dec 20, 2026 through Dec 20, 2026');
});
