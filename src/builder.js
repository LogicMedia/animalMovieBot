import fs from 'node:fs';
import path from 'node:path';
import { nightWindow, addDays, dateKey } from './nightWindow.js';
import { buildSegments } from './segments.js';
import { ProtectClient } from './protect.js';
import { normalizeClip, concatClips } from './video.js';
import { log } from './log.js';

const fmt = (ms) => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withRetry(label, fn, attempts = 3) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts) throw err;
      log.warn(`${label} failed (attempt ${i}/${attempts}): ${err.message}`);
      await sleep(5000 * i);
    }
  }
}

export function outputPath(cfg, key) {
  return path.join(cfg.storage.outputDir, `${cfg.storage.outputPrefix}${key}.mp4`);
}

/**
 * Build the summary video for the night starting on `key` (YYYY-MM-DD).
 * Downloaded clips are cached, so re-running only fetches what changed.
 * `onStart({ clips, seconds })` is called just before clips are processed.
 * Returns the output path, or null if there was no motion.
 */
export async function buildNight(cfg, store, key, { fresh = false, onStart } = {}) {
  const win = nightWindow(key, cfg.window);
  log.info(`Building night ${key}: ${win.start.toLocaleString()} -> ${win.end.toLocaleString()}`);

  // Read a little before the window so motion already in progress at the
  // start of the window is picked up.
  const events = store.read(win.start.getTime() - cfg.motion.stuckTimeoutSec * 1000, win.end.getTime());
  const segments = buildSegments(events, win, cfg.motion);
  log.info(`${events.length} motion events -> ${segments.length} clips`);

  const rawDir = path.join(cfg.storage.dataDir, 'raw', key);
  const workDir = path.join(cfg.storage.dataDir, 'work', key);
  fs.mkdirSync(cfg.storage.outputDir, { recursive: true });
  fs.mkdirSync(rawDir, { recursive: true });
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });

  fs.writeFileSync(
    path.join(rawDir, 'manifest.json'),
    JSON.stringify(
      {
        night: key,
        window: { start: win.start.toISOString(), end: win.end.toISOString() },
        settings: cfg.motion,
        segments: segments.map((s) => ({
          ...s,
          startIso: new Date(s.start).toISOString(),
          endIso: new Date(s.end).toISOString(),
          seconds: Math.round((s.end - s.start) / 1000),
        })),
      },
      null,
      2,
    ),
  );

  if (segments.length === 0) {
    log.info(`No motion for night ${key}; no video made`);
    return null;
  }

  const protect = new ProtectClient(cfg.protect);
  const cam = await withRetry('Protect connection', () => protect.resolveCamera(cfg.protect));
  log.info(`Camera "${cam.name}" (${cam.id}), Protect ${cam.protectVersion ?? 'unknown version'}`);

  await onStart?.({
    clips: segments.length,
    seconds: Math.round(segments.reduce((sum, s) => sum + (s.end - s.start), 0) / 1000),
  });

  const normalized = [];
  for (const [i, seg] of segments.entries()) {
    const n = `${i + 1}/${segments.length}`;
    const secs = Math.round((seg.end - seg.start) / 1000);
    const rawFile = path.join(rawDir, `${seg.start}-${seg.end}.mp4`);
    try {
      if (fresh || !fs.existsSync(rawFile)) {
        log.info(`Clip ${n}: downloading ${fmt(seg.start)} - ${fmt(seg.end)} (${secs}s, ${seg.parts} motion${seg.parts > 1 ? 's' : ''})`);
        const bytes = await withRetry(`Clip ${n} download`, () => protect.exportVideo(cam.id, seg.start, seg.end, rawFile));
        log.debug(`Clip ${n}: ${(bytes / 1e6).toFixed(1)} MB`);
      } else {
        log.info(`Clip ${n}: using cached download ${path.basename(rawFile)}`);
      }
      const normFile = path.join(workDir, `${String(i + 1).padStart(4, '0')}.mp4`);
      await normalizeClip(rawFile, normFile, seg.start, cfg.video);
      normalized.push(normFile);
    } catch (err) {
      // One bad clip shouldn't lose the whole night.
      log.error(`Clip ${n} skipped: ${err.message}`);
      fs.rmSync(rawFile, { force: true });
    }
  }

  if (normalized.length === 0) throw new Error(`All ${segments.length} clips failed for night ${key}`);

  const out = outputPath(cfg, key);
  await concatClips(normalized, out);
  fs.rmSync(workDir, { recursive: true, force: true });
  log.info(`Saved ${out} (${normalized.length} clips${normalized.length < segments.length ? `, ${segments.length - normalized.length} failed` : ''})`);
  return out;
}

/** Remove downloaded clips older than the retention period. */
export function pruneRaw(cfg) {
  const cutoff = addDays(dateKey(new Date()), -cfg.storage.rawRetentionDays);
  for (const sub of ['raw', 'work']) {
    const base = path.join(cfg.storage.dataDir, sub);
    if (!fs.existsSync(base)) continue;
    for (const key of fs.readdirSync(base)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(key) && key < cutoff) {
        fs.rmSync(path.join(base, key), { recursive: true, force: true });
        log.info(`Removed old clips for ${key}`);
      }
    }
  }
}
