const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
let threshold = LEVELS.info;

export function setLogLevel(level) {
  threshold = LEVELS[level] ?? LEVELS.info;
}

function emit(level, args) {
  if (LEVELS[level] < threshold) return;
  const ts = new Date().toLocaleString('sv-SE'); // YYYY-MM-DD HH:MM:SS in local TZ
  const out = level === 'error' || level === 'warn' ? console.error : console.log;
  out(`${ts} ${level.toUpperCase().padEnd(5)}`, ...args);
}

export const log = {
  debug: (...a) => emit('debug', a),
  info: (...a) => emit('info', a),
  warn: (...a) => emit('warn', a),
  error: (...a) => emit('error', a),
};
