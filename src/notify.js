import { log } from './log.js';

const API_URL = 'https://api.pushover.net/1/messages.json';
const ATTEMPTS = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Send a Pushover message. Never throws: a notification problem must not
 * affect the build. Returns true if Pushover accepted the message.
 */
export async function notify(cfg, title, message, { fetchFn = fetch, retryDelayMs = 5000 } = {}) {
  const { user, token } = cfg.pushover;
  if (!user || !token) {
    log.debug('Pushover not configured; notification skipped');
    return false;
  }
  for (let i = 1; i <= ATTEMPTS; i++) {
    let retry = true;
    try {
      const res = await fetchFn(API_URL, {
        method: 'POST',
        body: new URLSearchParams({ token, user, title, message }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        log.info(`Pushover sent: ${title}`);
        return true;
      }
      // 4xx means the request itself is bad (e.g. wrong token); resending won't help.
      retry = res.status >= 500;
      const detail = (await res.text()).slice(0, 200);
      log.warn(`Pushover returned HTTP ${res.status}: ${detail}`);
    } catch (err) {
      log.warn(`Pushover send failed (attempt ${i}/${ATTEMPTS}): ${err.message}`);
    }
    if (!retry) break;
    if (i < ATTEMPTS) await sleep(retryDelayMs);
  }
  return false;
}
