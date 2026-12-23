import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Values already in the environment win over .env, so one-off overrides like
// `MERGE_GAP_SEC=60 node src/index.js build 2026-12-16` work.
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

function str(name, def) {
  const v = process.env[name];
  if (v === undefined || v.trim() === '') {
    if (def === undefined) throw new Error(`Missing required setting ${name} in .env`);
    return def;
  }
  return v.trim();
}

function num(name, def) {
  const raw = str(name, def === undefined ? undefined : String(def));
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Setting ${name} must be a number, got "${raw}"`);
  return n;
}

function bool(name, def) {
  const raw = str(name, String(def)).toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(raw);
}

function hhmm(name, def) {
  const raw = str(name, def);
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!m || +m[1] > 23 || +m[2] > 59) throw new Error(`Setting ${name} must be HH:MM, got "${raw}"`);
  return { h: +m[1], m: +m[2] };
}

function dir(name, def) {
  return path.resolve(ROOT, str(name, def));
}

export function loadConfig() {
  // Must be set before any Date math so local times use the configured zone.
  const tz = str('TZ', '');
  if (tz) process.env.TZ = tz;

  const windowMode = str('WINDOW_MODE', 'fixed').toLowerCase();
  if (!['sun', 'fixed'].includes(windowMode)) throw new Error('WINDOW_MODE must be "sun" or "fixed"');

  const youtubeClient = str('YOUTUBE_CLIENT_SECRET', '');
  const youtubePrivacy = str('YOUTUBE_PRIVACY', 'public').toLowerCase();
  if (!['private', 'unlisted', 'public'].includes(youtubePrivacy)) {
    throw new Error('YOUTUBE_PRIVACY must be "private", "unlisted" or "public"');
  }

  const cfg = {
    root: ROOT,
    tz: tz || Intl.DateTimeFormat().resolvedOptions().timeZone,
    mqtt: {
      url: str('MQTT_URL'),
      username: str('MQTT_USERNAME', ''),
      password: str('MQTT_PASSWORD', ''),
      topic: str('MQTT_TOPIC'),
      payloadStart: str('MQTT_PAYLOAD_START', '1'),
      payloadStop: str('MQTT_PAYLOAD_STOP', '0'),
    },
    protect: {
      host: str('PROTECT_HOST').replace(/^https?:\/\//, '').replace(/\/+$/, ''),
      username: str('PROTECT_USERNAME'),
      password: str('PROTECT_PASSWORD'),
      cameraId: str('PROTECT_CAMERA_ID', ''),
      cameraName: str('PROTECT_CAMERA_NAME', ''),
      verifyTls: bool('PROTECT_VERIFY_TLS', false),
    },
    window: {
      mode: windowMode,
      latitude: windowMode === 'sun' ? num('LATITUDE') : null,
      longitude: windowMode === 'sun' ? num('LONGITUDE') : null,
      sunsetOffsetMin: num('SUNSET_OFFSET_MIN', 0),
      sunriseOffsetMin: num('SUNRISE_OFFSET_MIN', 0),
      start: hhmm('WINDOW_START', '20:00'),
      end: hhmm('WINDOW_END', '07:00'),
    },
    motion: {
      mergeGapSec: num('MERGE_GAP_SEC', 30),
      minMotionSec: num('MIN_MOTION_SEC', 2),
      preRollSec: num('PRE_ROLL_SEC', 5),
      postRollSec: num('POST_ROLL_SEC', 10),
      stuckTimeoutSec: num('MOTION_STUCK_TIMEOUT_SEC', 900),
    },
    video: {
      overlayTimestamp: bool('OVERLAY_TIMESTAMP', true),
      overlayFont: str('OVERLAY_FONT', ''),
      height: num('OUTPUT_HEIGHT', 1080),
      fps: num('OUTPUT_FPS', 30),
      crf: num('VIDEO_CRF', 23),
      preset: str('VIDEO_PRESET', 'veryfast'),
      keepAudio: bool('KEEP_AUDIO', true),
      buildDelayMin: num('BUILD_DELAY_MIN', 15),
    },
    storage: {
      outputDir: dir('OUTPUT_DIR', './output'),
      outputPrefix: str('OUTPUT_PREFIX', 'animals_'),
      dataDir: dir('DATA_DIR', './data'),
      rawRetentionDays: num('RAW_RETENTION_DAYS', 7),
      eventRetentionDays: num('EVENT_RETENTION_DAYS', 60),
    },
    pushover: {
      user: str('PUSHOVER_USER', ''),
      token: str('PUSHOVER_TOKEN', ''),
    },
    youtube: {
      clientFile: youtubeClient ? path.resolve(ROOT, youtubeClient) : '',
      tokenFile: path.join(dir('DATA_DIR', './data'), 'youtube-token.json'),
      privacy: youtubePrivacy,
      title: str('YOUTUBE_TITLE', 'Critter Cam - {start} through {end}'),
      description: str('YOUTUBE_DESCRIPTION', ''),
    },
    logLevel: str('LOG_LEVEL', 'info').toLowerCase(),
  };

  if (!cfg.protect.cameraId && !cfg.protect.cameraName) {
    throw new Error('Set PROTECT_CAMERA_ID or PROTECT_CAMERA_NAME in .env');
  }
  return cfg;
}
