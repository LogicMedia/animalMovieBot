import SunCalc from 'suncalc';

// A "night" is identified by the local date of the evening it starts on.
// All local-time math relies on process.env.TZ, set in loadConfig().

export function dateKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function parseDateKey(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!m) throw new Error(`Bad date "${key}", expected YYYY-MM-DD`);
  return { y: +m[1], mo: +m[2] - 1, d: +m[3] };
}

export function addDays(key, n) {
  const { y, mo, d } = parseDateKey(key);
  return dateKey(new Date(y, mo, d + n, 12));
}

function localTime(key, h, m) {
  const { y, mo, d } = parseDateKey(key);
  return new Date(y, mo, d, h, m, 0, 0);
}

/** Returns { start: Date, end: Date } for the night that begins on `key`. */
export function nightWindow(key, win) {
  if (win.mode === 'sun') {
    const { y, mo, d } = parseDateKey(key);
    // Noon anchors keep SunCalc on the intended calendar day.
    const evening = SunCalc.getTimes(new Date(y, mo, d, 12), win.latitude, win.longitude);
    const morning = SunCalc.getTimes(new Date(y, mo, d + 1, 12), win.latitude, win.longitude);
    if (isNaN(evening.sunset) || isNaN(morning.sunrise)) {
      throw new Error(`No sunset/sunrise for ${key} at that latitude; use WINDOW_MODE=fixed`);
    }
    return {
      start: new Date(evening.sunset.getTime() + win.sunsetOffsetMin * 60_000),
      end: new Date(morning.sunrise.getTime() + win.sunriseOffsetMin * 60_000),
    };
  }

  const { start: s, end: e } = win;
  const crossesMidnight = e.h * 60 + e.m <= s.h * 60 + s.m;
  return {
    start: localTime(key, s.h, s.m),
    end: localTime(crossesMidnight ? addDays(key, 1) : key, e.h, e.m),
  };
}
