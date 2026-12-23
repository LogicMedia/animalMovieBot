import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import mqtt from 'mqtt';
import { loadConfig } from './config.js';
import { log, setLogLevel } from './log.js';
import { EventStore } from './eventStore.js';
import { buildNight, pruneRaw, outputPath } from './builder.js';
import { nightWindow, dateKey, addDays } from './nightWindow.js';
import { buildSegments } from './segments.js';
import { ProtectClient } from './protect.js';
import { notify } from './notify.js';
import { youtubeEnabled, beginAuth, createAuth, queueUpload, readUpload, uploadNight, videoUrl } from './youtube.js';

const USAGE = `Usage:
  node src/index.js                      Run the service (listen to MQTT, build each night)
  node src/index.js build [date] [--fresh]
                                         Build (or rebuild) one night now. date = YYYY-MM-DD of
                                         the evening, or "last" (default). --fresh re-downloads clips.
  node src/index.js preview [date]       Show the clips a night would contain, without building
  node src/index.js check                Test the Protect login and camera (and YouTube login, if set up)
  node src/index.js youtube-auth         Log in to YouTube (once)
  node src/index.js upload [date]        Upload an already built night to YouTube
`;

function resolveKey(arg, cfg) {
  if (arg && arg !== 'last') return arg;
  // Most recent night whose window has already ended.
  const now = Date.now();
  for (let k = dateKey(new Date()); ; k = addDays(k, -1)) {
    if (nightWindow(k, cfg.window).end.getTime() <= now) return k;
  }
}

function startMqtt(cfg, store) {
  const client = mqtt.connect(cfg.mqtt.url, {
    username: cfg.mqtt.username || undefined,
    password: cfg.mqtt.password || undefined,
    clientId: `animal-movie-bot-${Math.random().toString(16).slice(2, 8)}`,
    reconnectPeriod: 5000,
    connectTimeout: 15_000,
  });

  client.on('connect', () => {
    log.info(`MQTT connected to ${cfg.mqtt.url}`);
    client.subscribe(cfg.mqtt.topic, { qos: 1 }, (err) => {
      if (err) log.error(`MQTT subscribe to ${cfg.mqtt.topic} failed: ${err.message}`);
      else log.info(`Listening on ${cfg.mqtt.topic}`);
    });
  });
  client.on('reconnect', () => log.debug('MQTT reconnecting'));
  client.on('offline', () => log.warn('MQTT offline'));
  client.on('error', (err) => log.error(`MQTT error: ${err.message}`));

  client.on('message', (topic, payload, packet) => {
    const value = payload.toString().trim();
    // A retained message is old state replayed on subscribe, not new motion.
    if (packet.retain) {
      log.debug(`Ignoring retained message "${value}"`);
      return;
    }
    let type;
    if (value === cfg.mqtt.payloadStart) type = 'start';
    else if (value === cfg.mqtt.payloadStop) type = 'stop';
    else {
      log.warn(`Unknown payload on ${topic}: "${value}"`);
      return;
    }
    store.append(type);
    log.info(`Motion ${type}`);
  });

  return client;
}

function startScheduler(cfg, store) {
  const builtDir = path.join(cfg.storage.dataDir, 'built');
  fs.mkdirSync(builtDir, { recursive: true });
  let busy = false;
  const RETRY_MIN = 15;
  const retryAfter = new Map(); // night -> epoch ms before which not to retry a failed build
  const startNotified = new Set(); // nights already announced, so retries don't repeat the message

  const uploadRetryAfter = new Map(); // night -> epoch ms before which not to retry a failed upload

  const upload = async (key) => {
    const state = readUpload(cfg, key);
    if (!state || state.videoId || Date.now() < (uploadRetryAfter.get(key) ?? 0)) return;
    try {
      const id = await uploadNight(cfg, key);
      await notify(cfg, 'Animal video on YouTube', `Night of ${key}: ${videoUrl(id)}`);
    } catch (err) {
      log.error(`YouTube upload for ${key} failed: ${err.message}; retrying in ${RETRY_MIN} min`);
      if (!uploadRetryAfter.has(key)) {
        await notify(cfg, 'Animal video ready, upload failed', `Night of ${key}: ${path.basename(state.file)} is saved, but the YouTube upload failed and will be retried. ${err.message}`);
      }
      uploadRetryAfter.set(key, Date.now() + RETRY_MIN * 60_000);
    }
  };

  const notifyStart = async (key, { clips, seconds }) => {
    if (startNotified.has(key)) return;
    startNotified.add(key);
    const length = `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    await notify(cfg, 'Animal video rendering', `Night of ${key}: ${clips} clip${clips === 1 ? '' : 's'}, about ${length} of video.`);
  };

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const today = dateKey(new Date());
      for (const key of [addDays(today, -2), addDays(today, -1), today]) {
        const marker = path.join(builtDir, `${key}.json`);
        if (fs.existsSync(marker)) continue;
        const readyAt = nightWindow(key, cfg.window).end.getTime() + cfg.video.buildDelayMin * 60_000;
        if (Date.now() < readyAt || Date.now() < (retryAfter.get(key) ?? 0)) continue;
        try {
          const out = await buildNight(cfg, store, key, { onStart: (info) => notifyStart(key, info) });
          // Queued before the night is marked built, so a crash in between can't lose the upload.
          if (out && youtubeEnabled(cfg)) queueUpload(cfg, key, out);
          fs.writeFileSync(marker, JSON.stringify({ builtAt: new Date().toISOString(), output: out }));
          // With YouTube on, the message is sent once the upload finishes or fails.
          if (out && !youtubeEnabled(cfg)) {
            const mb = Math.round(fs.statSync(out).size / 1e6);
            await notify(cfg, 'Animal video ready', `Night of ${key}: ${path.basename(out)} (${mb} MB)`);
          }
        } catch (err) {
          log.error(`Build for ${key} failed: ${err.message}; retrying in ${RETRY_MIN} min`);
          retryAfter.set(key, Date.now() + RETRY_MIN * 60_000);
        }
      }
      if (youtubeEnabled(cfg)) {
        for (const key of [addDays(today, -2), addDays(today, -1), today]) await upload(key);
      }
      pruneRaw(cfg);
      store.prune(cfg.storage.eventRetentionDays);
      for (const f of fs.readdirSync(builtDir)) {
        if (f.slice(0, 10) < addDays(today, -30)) fs.rmSync(path.join(builtDir, f));
      }
    } catch (err) {
      log.error(`Scheduler error: ${err.message}`);
    } finally {
      busy = false;
    }
  };

  tick();
  return setInterval(tick, 60_000);
}

function describeWindow(cfg) {
  const key = resolveKey('last', cfg);
  const next = nightWindow(addDays(key, 1), cfg.window);
  return `next window ${next.start.toLocaleString()} -> ${next.end.toLocaleString()} (${cfg.tz})`;
}

async function main() {
  const [cmd = 'run', ...rest] = process.argv.slice(2);
  if (!['run', 'build', 'preview', 'check', 'youtube-auth', 'upload'].includes(cmd)) {
    console.log(USAGE);
    process.exit(['help', '--help', '-h'].includes(cmd) ? 0 : 1);
  }
  const cfg = loadConfig();
  setLogLevel(cfg.logLevel);
  const store = new EventStore(cfg.storage.dataDir);

  switch (cmd) {
    case 'run': {
      log.info(`Starting; ${describeWindow(cfg)}`);
      const client = startMqtt(cfg, store);
      const timer = startScheduler(cfg, store);
      const stop = (sig) => {
        log.info(`${sig} received, shutting down`);
        clearInterval(timer);
        client.end(false, () => process.exit(0));
        setTimeout(() => process.exit(0), 3000).unref();
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      break;
    }
    case 'build': {
      const fresh = rest.includes('--fresh');
      const key = resolveKey(rest.find((a) => !a.startsWith('--')), cfg);
      const out = await buildNight(cfg, store, key, { fresh });
      fs.mkdirSync(path.join(cfg.storage.dataDir, 'built'), { recursive: true });
      if (out) fs.writeFileSync(path.join(cfg.storage.dataDir, 'built', `${key}.json`), JSON.stringify({ builtAt: new Date().toISOString(), output: out }));
      break;
    }
    case 'preview': {
      const key = resolveKey(rest[0], cfg);
      const win = nightWindow(key, cfg.window);
      const events = store.read(win.start.getTime() - cfg.motion.stuckTimeoutSec * 1000, win.end.getTime());
      const segs = buildSegments(events, win, cfg.motion);
      console.log(`Night ${key}: ${win.start.toLocaleString()} -> ${win.end.toLocaleString()}`);
      console.log(`${events.length} events -> ${segs.length} clips`);
      let total = 0;
      for (const s of segs) {
        const secs = Math.round((s.end - s.start) / 1000);
        total += secs;
        console.log(`  ${new Date(s.start).toLocaleTimeString()} - ${new Date(s.end).toLocaleTimeString()}  ${String(secs).padStart(5)}s  (${s.parts} motion${s.parts > 1 ? 's' : ''})`);
      }
      console.log(`Total length ~${Math.floor(total / 60)}m ${total % 60}s -> ${outputPath(cfg, key)}`);
      break;
    }
    case 'check': {
      const protect = new ProtectClient(cfg.protect);
      const cam = await protect.resolveCamera(cfg.protect);
      console.log(`OK: logged in, Protect ${cam.protectVersion}, camera "${cam.name}" (${cam.id})`);
      console.log(describeWindow(cfg));
      if (youtubeEnabled(cfg)) {
        await createAuth(cfg)();
        console.log(`OK: YouTube login works; uploads will be ${cfg.youtube.privacy}`);
      }
      break;
    }
    case 'youtube-auth': {
      if (!youtubeEnabled(cfg)) throw new Error('Set YOUTUBE_CLIENT_SECRET in .env first');
      const auth = beginAuth(cfg);
      console.log(`Open this address in a browser on any computer and allow access:\n\n${auth.url}\n`);
      console.log('The browser then goes to a "localhost" page that fails to load. That is expected:');
      console.log('copy the full address of that page and paste it here.\n');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        await auth.finish(await rl.question('Address: '));
      } finally {
        rl.close();
      }
      console.log(`OK: logged in to YouTube; uploads will be ${cfg.youtube.privacy}`);
      break;
    }
    case 'upload': {
      if (!youtubeEnabled(cfg)) throw new Error('Set YOUTUBE_CLIENT_SECRET in .env first');
      const key = resolveKey(rest[0], cfg);
      const done = readUpload(cfg, key)?.videoId;
      if (done) {
        console.log(`Night ${key} was already uploaded: ${videoUrl(done)}`);
        break;
      }
      const file = outputPath(cfg, key);
      if (!fs.existsSync(file)) throw new Error(`${file} does not exist; build the night first`);
      queueUpload(cfg, key, file);
      await uploadNight(cfg, key);
      break;
    }
  }
}

main().catch((err) => {
  log.error(err.message);
  process.exit(1);
});
