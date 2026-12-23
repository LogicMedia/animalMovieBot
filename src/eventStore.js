import fs from 'node:fs';
import path from 'node:path';
import { dateKey, addDays } from './nightWindow.js';

// Motion events are appended to one JSON-lines file per local calendar day,
// so a restart never loses what was already received.
export class EventStore {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'events');
    fs.mkdirSync(this.dir, { recursive: true });
  }

  fileFor(key) {
    return path.join(this.dir, `${key}.jsonl`);
  }

  append(type, t = Date.now()) {
    const line = JSON.stringify({ t, type, iso: new Date(t).toISOString() }) + '\n';
    fs.appendFileSync(this.fileFor(dateKey(new Date(t))), line);
  }

  /** All events with fromMs <= t <= toMs. */
  read(fromMs, toMs) {
    const events = [];
    const lastKey = dateKey(new Date(toMs));
    for (let key = dateKey(new Date(fromMs)); key <= lastKey; key = addDays(key, 1)) {
      const file = this.fileFor(key);
      if (!fs.existsSync(file)) continue;
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.t >= fromMs && ev.t <= toMs) events.push(ev);
        } catch {
          // A partial line from a crash mid-write; skip it.
        }
      }
    }
    return events;
  }

  prune(retentionDays) {
    const cutoff = addDays(dateKey(new Date()), -retentionDays);
    for (const f of fs.readdirSync(this.dir)) {
      const key = f.replace(/\.jsonl$/, '');
      if (/^\d{4}-\d{2}-\d{2}$/.test(key) && key < cutoff) fs.rmSync(path.join(this.dir, f));
    }
  }
}
