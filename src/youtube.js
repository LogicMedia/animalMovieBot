import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { log } from './log.js';
import { nightWindow, dateKey, parseDateKey } from './nightWindow.js';

const UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';
const SCOPE = 'https://www.googleapis.com/auth/youtube.upload';
const CHUNK = 16 * 1024 * 1024; // must be a multiple of 256 KiB
const ATTEMPTS = 5; // consecutive failures before an upload is given up for now
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const youtubeEnabled = (cfg) => Boolean(cfg.youtube.clientFile);
export const videoUrl = (id) => `https://youtu.be/${id}`;

const readJson = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null);

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Write then rename, so a crash can't leave a half-written file. Private: these hold credentials.
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

function loadClient(cfg) {
  const json = readJson(cfg.youtube.clientFile);
  if (!json) throw new Error(`YOUTUBE_CLIENT_SECRET file not found: ${cfg.youtube.clientFile}`);
  if (!json.installed) throw new Error('The YouTube OAuth client must be of type "Desktop app"');
  return json.installed;
}

async function tokenRequest(client, params, fetchFn) {
  const res = await fetchFn(client.token_uri, {
    method: 'POST',
    body: new URLSearchParams({ client_id: client.client_id, client_secret: client.client_secret, ...params }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.json().catch(() => ({}));
  if (body.error === 'invalid_grant') {
    throw new Error('Google rejected the YouTube login; run "node src/index.js youtube-auth"');
  }
  if (!res.ok) throw new Error(`Google login returned HTTP ${res.status}: ${body.error_description ?? body.error ?? ''}`);
  return body;
}

/** Start a login. Returns the URL to open and a function that finishes it from the pasted redirect URL. */
export function beginAuth(cfg, { fetchFn = fetch } = {}) {
  const client = loadClient(cfg);
  const redirectUri = client.redirect_uris?.[0] ?? 'http://localhost';
  const verifier = crypto.randomBytes(32).toString('base64url');
  const state = crypto.randomBytes(16).toString('base64url');
  const url = new URL(client.auth_uri);
  url.search = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent', // always issue a refresh token, even on a repeat login
    state,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  });

  const finish = async (pasted) => {
    let params;
    try {
      params = new URL(pasted.trim()).searchParams;
    } catch {
      throw new Error('That is not a full address; copy everything in the address bar');
    }
    if (params.get('error')) throw new Error(`Google login failed: ${params.get('error')}`);
    if (params.get('state') !== state) throw new Error('That address is from a different login attempt; start again');
    const token = await tokenRequest(
      client,
      { grant_type: 'authorization_code', code: params.get('code') ?? '', redirect_uri: redirectUri, code_verifier: verifier },
      fetchFn,
    );
    if (!token.refresh_token) throw new Error('Google did not return a refresh token; start again');
    writeJson(cfg.youtube.tokenFile, { refreshToken: token.refresh_token });
  };
  return { url: url.href, finish };
}

/** Returns a function giving a valid access token, refreshed as needed. */
export function createAuth(cfg, { fetchFn = fetch } = {}) {
  let token;
  let expires = 0;
  return async () => {
    if (Date.now() < expires) return token;
    const saved = readJson(cfg.youtube.tokenFile);
    if (!saved) throw new Error('Not logged in to YouTube; run "node src/index.js youtube-auth"');
    const res = await tokenRequest(loadClient(cfg), { grant_type: 'refresh_token', refresh_token: saved.refreshToken }, fetchFn);
    token = res.access_token;
    expires = Date.now() + (res.expires_in - 120) * 1000;
    return token;
  };
}

// ----- Per-night upload state: { file, session?, size?, mtimeMs?, videoId?, uploadedAt? } -----

const statePath = (cfg, key) => path.join(cfg.storage.dataDir, 'youtube', `${key}.json`);
export const readUpload = (cfg, key) => readJson(statePath(cfg, key));

/** Mark a night for upload. A night that is already queued or uploaded is left alone. */
export function queueUpload(cfg, key, file) {
  if (!readUpload(cfg, key)) writeJson(statePath(cfg, key), { file });
}

async function failure(what, res) {
  const err = new Error(`${what} returned HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  err.status = res.status;
  return err;
}

const longDate = (key) => {
  const { y, mo, d } = parseDateKey(key);
  return new Date(y, mo, d, 12).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
};

/** Fill {date} (the evening's YYYY-MM-DD), {start} and {end} (e.g. "Dec 20, 2026": evening and morning). */
export function fillTemplate(text, key, win) {
  const end = dateKey(nightWindow(key, win).end);
  return text.replaceAll('{date}', key).replaceAll('{start}', longDate(key)).replaceAll('{end}', longDate(end));
}

async function startSession(cfg, key, size, getToken, fetchFn) {
  const fill = (s) => fillTemplate(s, key, cfg.window);
  const res = await fetchFn(UPLOAD_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${await getToken()}`,
      'content-type': 'application/json; charset=UTF-8',
      'x-upload-content-type': 'video/mp4',
      'x-upload-content-length': String(size),
    },
    body: JSON.stringify({
      snippet: { title: fill(cfg.youtube.title), description: fill(cfg.youtube.description), categoryId: '15' }, // Pets & Animals
      status: { privacyStatus: cfg.youtube.privacy, selfDeclaredMadeForKids: false },
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw await failure('YouTube', res);
  const session = res.headers.get('location');
  if (!session) throw new Error('YouTube did not return an upload address');
  return session;
}

/**
 * Upload a night's queued video and return its video ID. The upload session is
 * saved, so a retry (even after a restart) continues the same upload instead of
 * creating a second copy. Throws if the upload can't be finished now.
 */
export async function uploadNight(cfg, key, { fetchFn = fetch, retryDelayMs = 5000, chunkSize = CHUNK } = {}) {
  let state = readUpload(cfg, key);
  if (!state) throw new Error(`Night ${key} is not queued for upload`);
  if (state.videoId) return state.videoId;

  const getToken = createAuth(cfg, { fetchFn });
  const { size, mtimeMs } = fs.statSync(state.file);
  // A rebuilt file can't continue an upload of the old one.
  if (state.session && (state.size !== size || state.mtimeMs !== mtimeMs)) state = { file: state.file };

  const fd = fs.openSync(state.file, 'r');
  try {
    let offset = null; // null = ask YouTube how much it has
    let failures = 0;
    for (;;) {
      try {
        if (!state.session) {
          log.info(`Uploading ${path.basename(state.file)} to YouTube (${Math.round(size / 1e6)} MB)`);
          const session = await startSession(cfg, key, size, getToken, fetchFn);
          state = { file: state.file, session, size, mtimeMs };
          writeJson(statePath(cfg, key), state);
          offset = 0;
        }
        let body;
        let range = `bytes */${size}`;
        if (offset !== null) {
          body = Buffer.alloc(Math.min(chunkSize, size - offset));
          fs.readSync(fd, body, 0, body.length, offset);
          range = `bytes ${offset}-${offset + body.length - 1}/${size}`;
        }
        const res = await fetchFn(state.session, {
          method: 'PUT',
          headers: { authorization: `Bearer ${await getToken()}`, 'content-range': range },
          body,
          redirect: 'manual', // YouTube uses 308 for "send more", not as a redirect
          signal: AbortSignal.timeout(600_000),
        });
        if (res.status === 308) {
          await res.arrayBuffer();
          const got = /-(\d+)$/.exec(res.headers.get('range') ?? '');
          const next = got ? Number(got[1]) + 1 : 0;
          if (offset === null || next > offset) failures = 0;
          else if (++failures >= ATTEMPTS) throw Object.assign(new Error('YouTube stopped accepting data'), { status: 400 });
          offset = next;
          log.debug(`YouTube upload ${Math.floor((offset / size) * 100)}%`);
          continue;
        }
        if (!res.ok) throw await failure('YouTube upload', res);
        const video = await res.json();
        writeJson(statePath(cfg, key), { file: state.file, videoId: video.id, uploadedAt: new Date().toISOString() });
        log.info(`Uploaded to YouTube: ${videoUrl(video.id)} (${video.status?.privacyStatus ?? cfg.youtube.privacy})`);
        return video.id;
      } catch (err) {
        const expired = state.session && (err.status === 404 || err.status === 410);
        // Other 4xx (quota, bad request, not logged in) won't be fixed by an immediate resend.
        const permanent = err.status >= 400 && err.status < 500 && err.status !== 429 && !expired;
        if (permanent || ++failures >= ATTEMPTS) throw err;
        log.warn(`YouTube upload interrupted: ${err.message}`);
        if (expired) {
          state = { file: state.file };
          writeJson(statePath(cfg, key), state);
        }
        offset = null;
        await sleep(retryDelayMs * failures);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}
