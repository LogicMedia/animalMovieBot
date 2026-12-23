import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSegments } from '../src/segments.js';
import { nightWindow } from '../src/nightWindow.js';

process.env.TZ = 'America/New_York';

const T0 = Date.UTC(2026, 11, 18, 4, 0, 0); // 11pm local
const s = (sec) => T0 + sec * 1000;
const win = { start: new Date(T0 - 3600_000), end: new Date(T0 + 6 * 3600_000) };
const opts = { mergeGapSec: 30, minMotionSec: 2, preRollSec: 5, postRollSec: 10, stuckTimeoutSec: 900 };
const ev = (...pairs) => pairs.flatMap(([a, b]) => [{ t: s(a), type: 'start' }, ...(b == null ? [] : [{ t: s(b), type: 'stop' }])]);

test('motions within the gap merge into one clip', () => {
  const segs = buildSegments(ev([0, 10], [30, 40], [65, 70]), win, opts);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].parts, 3);
  assert.equal(segs[0].start, s(-5));
  assert.equal(segs[0].end, s(80));
});

test('motions further apart than the gap stay separate', () => {
  const segs = buildSegments(ev([0, 10], [100, 110]), win, opts);
  assert.equal(segs.length, 2);
});

test('padding overlap merges clips without duplicating footage', () => {
  // 40s gap > 30s merge gap, but 10s post + 5s pre overlap is only 15s, so separate...
  assert.equal(buildSegments(ev([0, 10], [50, 60]), win, opts).length, 2);
  // ...while with a 0 merge gap, padding alone joins them.
  const segs = buildSegments(ev([0, 10], [20, 30]), win, { ...opts, mergeGapSec: 0 });
  assert.equal(segs.length, 1);
  assert.equal(segs[0].end, s(40));
});

test('short blips are dropped unless merged into something longer', () => {
  assert.equal(buildSegments(ev([0, 1]), win, opts).length, 0);
  assert.equal(buildSegments(ev([0, 1], [10, 11]), win, opts).length, 1); // 11s merged
});

test('missing stop closes at the stuck timeout', () => {
  const segs = buildSegments(ev([0, null], [2000, 2010]), win, opts);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].motionEnd, s(900));
});

test('duplicate starts and orphan stops are ignored', () => {
  const events = [
    { t: s(-5), type: 'stop' },
    { t: s(0), type: 'start' },
    { t: s(3), type: 'start' },
    { t: s(10), type: 'stop' },
  ];
  const segs = buildSegments(events, win, opts);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].motionStart, s(0));
  assert.equal(segs[0].motionEnd, s(10));
});

test('motion outside the window is excluded and straddling motion is clipped', () => {
  const segs = buildSegments(ev([-4000, -3500], [-3700, -3500]), win, opts);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].motionStart, win.start.getTime());
});

test('fixed window crosses midnight', () => {
  const w = nightWindow('2026-12-17', { mode: 'fixed', start: { h: 20, m: 0 }, end: { h: 7, m: 0 } });
  assert.equal(w.start.toString().slice(0, 21), 'Thu Dec 17 2026 20:00');
  assert.equal(w.end.toString().slice(0, 21), 'Fri Dec 18 2026 07:00');
});

test('sun window is evening to next morning', () => {
  const w = nightWindow('2026-12-17', { mode: 'sun', latitude: 38.25, longitude: -85.76, sunsetOffsetMin: 0, sunriseOffsetMin: 0 });
  assert.equal(w.start.getDate(), 17);
  assert.ok(w.start.getHours() >= 17 && w.start.getHours() <= 18);
  assert.equal(w.end.getDate(), 18);
  assert.ok(w.end.getHours() >= 7 && w.end.getHours() <= 8);
});
