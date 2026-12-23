import test from 'node:test';
import assert from 'node:assert/strict';
import { notify } from '../src/notify.js';

const cfg = { pushover: { user: 'u', token: 't' } };

// Fake fetch: returns/throws each result in turn, recording the calls.
function fake(...results) {
  const calls = [];
  const fetchFn = async (url, opts) => {
    calls.push({ url, body: Object.fromEntries(opts.body) });
    const r = results[calls.length - 1];
    if (r instanceof Error) throw r;
    return new Response('{}', { status: r });
  };
  return { calls, opts: { fetchFn, retryDelayMs: 0 } };
}

test('sends the credentials, title and message', async () => {
  const f = fake(200);
  assert.equal(await notify(cfg, 'Title', 'Body', f.opts), true);
  assert.deepEqual(f.calls[0].body, { token: 't', user: 'u', title: 'Title', message: 'Body' });
});

test('does nothing when not configured', async () => {
  const f = fake(200);
  assert.equal(await notify({ pushover: { user: '', token: '' } }, 'T', 'B', f.opts), false);
  assert.equal(f.calls.length, 0);
});

test('retries network and server errors', async () => {
  const f = fake(new Error('offline'), 500, 200);
  assert.equal(await notify(cfg, 'T', 'B', f.opts), true);
  assert.equal(f.calls.length, 3);
});

test('gives up without throwing, and does not retry a rejected request', async () => {
  const down = fake(new Error('a'), new Error('b'), new Error('c'));
  assert.equal(await notify(cfg, 'T', 'B', down.opts), false);
  const rejected = fake(400);
  assert.equal(await notify(cfg, 'T', 'B', rejected.opts), false);
  assert.equal(rejected.calls.length, 1);
});
