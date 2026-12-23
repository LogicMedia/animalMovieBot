import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { log } from './log.js';

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    log.debug(cmd, args.join(' '));
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (c) => (out += c));
    p.stderr.on('data', (c) => (err += c));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`${cmd} exited ${code}: ${err.trim().split('\n').slice(-5).join(' | ')}`));
    });
  });
}

export async function probe(file) {
  const out = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file]);
  const info = JSON.parse(out);
  return {
    duration: Number(info.format?.duration) || 0,
    hasAudio: (info.streams || []).some((s) => s.codec_type === 'audio'),
    hasVideo: (info.streams || []).some((s) => s.codec_type === 'video'),
  };
}

const DEFAULT_FONTS = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/System/Library/Fonts/Supplemental/Arial.ttf',
];

function pickFont(configured) {
  if (configured) return configured;
  return DEFAULT_FONTS.find((f) => fs.existsSync(f)) || null; // null: let fontconfig choose
}

// Quote a value for use inside an ffmpeg filter option.
const fq = (s) => `'${s.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`;

/**
 * Re-encode one exported clip into a uniform format so all clips can be
 * joined without re-encoding again. Burns in a running clock if enabled.
 */
export async function normalizeClip(input, output, clipStartMs, v) {
  const info = await probe(input);
  if (!info.hasVideo) throw new Error(`${path.basename(input)} has no video stream`);

  const filters = [
    'setpts=PTS-STARTPTS',
    `fps=${v.fps}`,
    `scale=-2:${v.height}:flags=bicubic`,
    'format=yuv420p',
  ];

  if (v.overlayTimestamp) {
    // The text lives in a file so the format string needs no filtergraph escaping.
    const textFile = `${output}.overlay.txt`;
    const epoch = Math.floor(clipStartMs / 1000);
    fs.writeFileSync(textFile, `%{pts:localtime:${epoch}:%a %b %d  %I\\:%M\\:%S %p}`);
    const size = Math.max(16, Math.round(v.height / 30));
    const font = pickFont(v.overlayFont);
    filters.push(
      'drawtext=' +
        [
          `textfile=${fq(textFile)}`,
          font && `fontfile=${fq(font)}`,
          `fontsize=${size}`,
          'fontcolor=white',
          'box=1',
          'boxcolor=black@0.55',
          `boxborderw=${Math.round(size / 3)}`,
          `x=${size}`,
          `y=h-th-${size}`,
        ]
          .filter(Boolean)
          .join(':'),
    );
  }

  const args = ['-hide_banner', '-y', '-i', input];
  const audioIn = v.keepAudio && !info.hasAudio;
  if (audioIn) args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');

  args.push('-map', '0:v:0', '-vf', filters.join(','));
  args.push('-c:v', 'libx264', '-preset', v.preset, '-crf', String(v.crf), '-pix_fmt', 'yuv420p');
  args.push('-video_track_timescale', '90000');

  if (v.keepAudio) {
    // Pad/trim audio to the video length so audio and video stay in sync
    // across the joined clips.
    if (info.hasAudio) args.push('-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0,apad');
    else args.push('-map', '1:a:0');
    args.push('-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2', '-shortest');
  } else {
    args.push('-an');
  }

  args.push('-movflags', '+faststart', output);
  await run('ffmpeg', args);
  if (v.overlayTimestamp) fs.rmSync(`${output}.overlay.txt`, { force: true });
}

/** Join normalized clips into one MP4 without re-encoding. */
export async function concatClips(inputs, output) {
  const listFile = `${output}.list.txt`;
  fs.writeFileSync(listFile, inputs.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
  const tmp = `${output}.tmp.mp4`;
  try {
    await run('ffmpeg', ['-hide_banner', '-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', tmp]);
    fs.renameSync(tmp, output);
  } finally {
    fs.rmSync(listFile, { force: true });
    fs.rmSync(tmp, { force: true });
  }
}
