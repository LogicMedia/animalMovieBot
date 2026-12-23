import https from 'node:https';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { log } from './log.js';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Minimal client for the UniFi OS / Protect local API (same calls the web UI makes).
export class ProtectClient {
  constructor({ host, username, password, verifyTls }) {
    this.host = host;
    this.username = username;
    this.password = password;
    this.agent = new https.Agent({ rejectUnauthorized: verifyTls, keepAlive: true });
    this.cookie = null;
    this.csrf = null;
  }

  request(method, path, { body, headers = {}, stream = false } = {}) {
    return new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : null;
      const req = https.request(
        {
          host: this.host,
          port: Number(process.env.PROTECT_PORT || 443),
          method,
          path,
          agent: this.agent,
          headers: {
            Accept: '*/*',
            ...(data && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }),
            ...(this.cookie && { Cookie: this.cookie }),
            ...(this.csrf && { 'X-CSRF-Token': this.csrf }),
            ...headers,
          },
        },
        (res) => {
          if (res.headers['x-updated-csrf-token']) this.csrf = res.headers['x-updated-csrf-token'];
          if (res.statusCode < 200 || res.statusCode >= 300) {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (c) => (text += c));
            res.on('end', () => reject(new HttpError(res.statusCode, `${method} ${path.split('?')[0]} -> ${res.statusCode} ${text.slice(0, 200)}`)));
            return;
          }
          if (stream) return resolve(res);
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ res, body: Buffer.concat(chunks) }));
          res.on('error', reject);
        },
      );
      // Idle timeout; exports of long clips can take a while to start streaming.
      req.setTimeout(5 * 60_000, () => req.destroy(new Error(`${method} ${path.split('?')[0]} timed out`)));
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  async login() {
    this.cookie = null;
    this.csrf = null;
    const { res } = await this.request('POST', '/api/auth/login', {
      body: { username: this.username, password: this.password, rememberMe: true, token: '' },
    });
    const token = (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).find((c) => c.startsWith('TOKEN='));
    if (!token) throw new Error('Login succeeded but no TOKEN cookie was returned');
    this.cookie = token;
    if (res.headers['x-csrf-token']) this.csrf = res.headers['x-csrf-token'];
    log.debug('Logged in to Protect');
  }

  /** Runs fn, logging in first if needed and once more if the session expired. */
  async authed(fn) {
    if (!this.cookie) await this.login();
    try {
      return await fn();
    } catch (err) {
      if (err.status !== 401 && err.status !== 403) throw err;
      log.info(`Protect returned ${err.status}; logging in again`);
      await this.login();
      return await fn();
    }
  }

  async bootstrap() {
    return this.authed(async () => {
      const { body } = await this.request('GET', '/proxy/protect/api/bootstrap');
      return JSON.parse(body.toString('utf8'));
    });
  }

  /** Confirms the camera exists and returns { id, name }. */
  async resolveCamera({ cameraId, cameraName }) {
    const boot = await this.bootstrap();
    const cams = boot.cameras || [];
    const cam = cameraId
      ? cams.find((c) => c.id === cameraId)
      : cams.find((c) => c.name?.toLowerCase() === cameraName.toLowerCase());
    if (!cam) {
      const names = cams.map((c) => `"${c.name}" (${c.id})`).join(', ');
      throw new Error(`Camera ${cameraId || `"${cameraName}"`} not found. Available: ${names || 'none'}`);
    }
    return { id: cam.id, name: cam.name, protectVersion: boot.nvr?.version };
  }

  /** Downloads [startMs, endMs] of recorded video to destFile (MP4). */
  async exportVideo(cameraId, startMs, endMs, destFile) {
    const qs = new URLSearchParams({ camera: cameraId, start: String(Math.round(startMs)), end: String(Math.round(endMs)) });
    const tmp = `${destFile}.part`;
    await this.authed(async () => {
      const res = await this.request('GET', `/proxy/protect/api/video/export?${qs}`, { stream: true });
      await pipeline(res, fs.createWriteStream(tmp));
    });
    const size = fs.statSync(tmp).size;
    if (size < 1024) {
      fs.rmSync(tmp, { force: true });
      throw new Error(`Export returned only ${size} bytes`);
    }
    fs.renameSync(tmp, destFile);
    return size;
  }
}
