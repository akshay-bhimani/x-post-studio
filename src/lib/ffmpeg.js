// FFmpeg / ffprobe invocation. Arguments are passed as arrays (no shell interpolation).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { config } from '../config.js';

export class MissingBinaryError extends Error {
  constructor(name) { super(`${name} is not available. Install FFmpeg or set ${name === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH'}.`); this.code = 'MISSING_BINARY'; }
}

function bin(name) {
  const p = name === 'ffmpeg' ? config.ffmpegPath : config.ffprobePath;
  if (!p || !fs.existsSync(p)) throw new MissingBinaryError(name);
  return p;
}

export function binariesAvailable() {
  try { bin('ffmpeg'); bin('ffprobe'); return true; } catch { return false; }
}

export function run(name, args, { timeoutMs = 180000, maxBuffer = 64 * 1024 * 1024 } = {}) {
  const exe = bin(name);
  return new Promise((resolve, reject) => {
    execFile(exe, args, { timeout: timeoutMs, maxBuffer, windowsHide: true, shell: false }, (err, stdout, stderr) => {
      if (err) {
        const e = new Error(`${name} failed: ${(stderr || err.message).toString().split('\n').filter(Boolean).slice(-4).join(' | ')}`);
        e.code = err.killed ? 'TIMEOUT' : 'FFMPEG_ERROR';
        e.stderr = stderr;
        return reject(e);
      }
      resolve({ stdout: stdout.toString(), stderr: stderr.toString() });
    });
  });
}

export async function ffprobe(file) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file], { timeoutMs: 30000 });
  const data = JSON.parse(stdout);
  const v = (data.streams || []).find((s) => s.codec_type === 'video');
  const a = (data.streams || []).find((s) => s.codec_type === 'audio');
  const fpsParts = String(v?.avg_frame_rate || v?.r_frame_rate || '0/1').split('/').map(Number);
  return {
    format: data.format?.format_name,
    duration: Number(data.format?.duration || v?.duration || 0),
    size: Number(data.format?.size || 0),
    bitRate: Number(data.format?.bit_rate || 0),
    video: v ? { codec: v.codec_name, profile: v.profile, pixFmt: v.pix_fmt, width: v.width, height: v.height, fps: fpsParts[1] ? fpsParts[0] / fpsParts[1] : 0, frames: Number(v.nb_frames || 0) } : null,
    audio: a ? { codec: a.codec_name, profile: a.profile, channels: a.channels, sampleRate: Number(a.sample_rate) } : null,
    audioStreams: (data.streams || []).filter((s) => s.codec_type === 'audio').length,
    tags: data.format?.tags || {},
  };
}

/** Full decode pass: proves the file plays end to end. */
export async function decodeCheck(file) {
  try {
    const { stderr } = await run('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], { timeoutMs: 120000 });
    return { ok: !stderr.trim(), errors: stderr.trim() };
  } catch (e) {
    return { ok: false, errors: e.message };
  }
}
