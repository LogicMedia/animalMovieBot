/**
 * Turn a list of raw motion events into the clips to pull from the NVR.
 *
 * events: [{ t: epochMs, type: 'start' | 'stop' }]
 * window: { start: Date, end: Date }
 * opts:   { mergeGapSec, minMotionSec, preRollSec, postRollSec, stuckTimeoutSec }
 *
 * Returns [{ start, end, motionStart, motionEnd, parts }] (epoch ms), where
 * start/end include pre/post roll and motionStart/motionEnd do not.
 */
export function buildSegments(events, window, opts) {
  const winStart = window.start.getTime();
  const winEnd = window.end.getTime();
  const stuckMs = opts.stuckTimeoutSec * 1000;

  // 1. Pair start/stop into intervals. Duplicate starts while motion is
  //    already active and stops with no start are ignored.
  const sorted = [...events].sort((a, b) => a.t - b.t);
  const intervals = [];
  let open = null;
  for (const ev of sorted) {
    if (open !== null && ev.t - open > stuckMs) {
      // Stop never arrived; close at the timeout.
      intervals.push([open, open + stuckMs]);
      open = null;
    }
    if (ev.type === 'start') {
      if (open === null) open = ev.t;
    } else if (ev.type === 'stop' && open !== null) {
      intervals.push([open, ev.t]);
      open = null;
    }
  }
  if (open !== null) intervals.push([open, Math.min(open + stuckMs, winEnd)]);

  // 2. Clip to the night window.
  const inWindow = intervals
    .map(([s, e]) => [Math.max(s, winStart), Math.min(e, winEnd)])
    .filter(([s, e]) => e > s);

  // 3. Merge motions separated by less than the gap.
  const gapMs = opts.mergeGapSec * 1000;
  const merged = [];
  for (const [s, e] of inWindow) {
    const last = merged.at(-1);
    if (last && s - last.motionEnd <= gapMs) {
      last.motionEnd = Math.max(last.motionEnd, e);
      last.parts++;
    } else {
      merged.push({ motionStart: s, motionEnd: e, parts: 1 });
    }
  }

  // 4. Drop activity that is too short overall. Done after merging so a
  //    burst of short blips close together still counts.
  const minMs = opts.minMotionSec * 1000;
  const kept = merged.filter((m) => m.motionEnd - m.motionStart >= minMs);

  // 5. Add pre/post roll, then merge any clips that now overlap so no
  //    footage appears twice.
  const padded = [];
  for (const m of kept) {
    const seg = {
      start: m.motionStart - opts.preRollSec * 1000,
      end: m.motionEnd + opts.postRollSec * 1000,
      motionStart: m.motionStart,
      motionEnd: m.motionEnd,
      parts: m.parts,
    };
    const last = padded.at(-1);
    if (last && seg.start <= last.end) {
      last.end = Math.max(last.end, seg.end);
      last.motionEnd = Math.max(last.motionEnd, seg.motionEnd);
      last.parts += seg.parts;
    } else {
      padded.push(seg);
    }
  }
  return padded;
}
