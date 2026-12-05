/**
 * model.js — the Recorder window's pure logic, with no DOM and no imports,
 * so `model.test.mjs` runs it under plain Node:
 *
 *   - time, size and speed helpers;
 *   - peaks: min/max buckets (`{ rate, min, max }`, int8) built while
 *     recording or from decoded audio, the shape `waveform()` draws;
 *   - PCM: mixing to mono, 16-bit little-endian for Whisper, a WAV file for
 *     the in-browser trim when the server has no ffmpeg;
 *   - ChunkUploader: sends MediaRecorder chunks one at a time, in order,
 *     retrying with backoff, and keeps every chunk so a recording whose
 *     upload failed can still be sent whole at the end.
 */

/** Waveform buckets per second. */
export const PEAK_RATE = 20;
/** Playback speeds offered, in order. */
export const SPEEDS = [0.75, 1, 1.25, 1.5, 2];

/** `m:ss`, or `h:mm:ss` from an hour. */
export function formatDuration(secs) {
  const t = Math.max(0, Math.floor(Number(secs) || 0));
  const h = Math.floor(t / 3600);
  const m = Math.floor(t / 60) % 60;
  const s = t % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** `m:ss.d` while recording (tenths shown). */
export function formatClock(secs) {
  const t = Math.max(0, Number(secs) || 0);
  return `${formatDuration(t)}.${Math.floor((t * 10) % 10)}`;
}

/** Bytes as `12 KB` / `3.4 MB`. */
export function formatSize(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${Math.round(b / 1024)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

/** The speed after `cur` in SPEEDS, wrapping round. */
export function nextSpeed(cur) {
  const i = SPEEDS.indexOf(cur);
  return SPEEDS[(i + 1) % SPEEDS.length] ?? 1;
}

/** `1.25×` */
export function speedLabel(s) {
  return `${Number(s).toString()}×`;
}

/** The first MediaRecorder type the browser supports, Opus first. */
export function pickMimeType(isTypeSupported) {
  const want = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm', 'audio/mp4'];
  for (const m of want) {
    try { if (isTypeSupported(m)) return m; } catch (_) { /* keep looking */ }
  }
  return '';
}

/* ── Peaks ──────────────────────────────────────────────────── */

const toI8 = (v) => Math.max(-127, Math.min(127, Math.round(v * 127)));

/** An empty, growing peaks object. */
export function newPeaks(rate = PEAK_RATE) {
  return { rate, min: [], max: [] };
}

/** Add one bucket from a frame of samples (-1..1). Returns its peak (0..1). */
export function pushFrame(peaks, frame) {
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < frame.length; i++) {
    const v = frame[i];
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  peaks.min.push(toI8(lo));
  peaks.max.push(toI8(hi));
  return Math.max(-lo, hi);
}

/** Peaks of a whole decoded channel. */
export function computePeaks(data, sampleRate, rate = PEAK_RATE) {
  const out = newPeaks(rate);
  const step = Math.max(1, Math.round(sampleRate / rate));
  for (let i = 0; i < data.length; i += step) {
    pushFrame(out, data.subarray ? data.subarray(i, i + step) : data.slice(i, i + step));
  }
  return out;
}

/** The buckets of `[start, end]` seconds. */
export function slicePeaks(peaks, start, end) {
  if (!peaks?.rate) return null;
  const n = Math.min(peaks.min.length, peaks.max.length);
  const a = Math.max(0, Math.min(n, Math.floor(start * peaks.rate)));
  const b = Math.max(a, Math.min(n, Math.ceil(end * peaks.rate)));
  return { rate: peaks.rate, min: peaks.min.slice(a, b), max: peaks.max.slice(a, b) };
}

/* ── PCM ────────────────────────────────────────────────────── */

/** Mix an AudioBuffer-like `{ numberOfChannels, length, getChannelData }` to mono. */
export function mixDown(buf) {
  const n = buf.numberOfChannels || 1;
  if (n === 1) return buf.getChannelData(0);
  const out = new Float32Array(buf.length);
  for (let c = 0; c < n; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < out.length; i++) out[i] += d[i] / n;
  }
  return out;
}

/** Signed 16-bit little-endian bytes (what Whisper's sidecar eats). */
export function toPcm16(data) {
  const out = new DataView(new ArrayBuffer(data.length * 2));
  for (let i = 0; i < data.length; i++) {
    const s = Math.max(-1, Math.min(1, data[i]));
    out.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(out.buffer);
}

/** Samples of `[start, end]` seconds. */
export function sliceSamples(data, sampleRate, start, end) {
  const a = Math.max(0, Math.min(data.length, Math.floor(start * sampleRate)));
  const b = Math.max(a, Math.min(data.length, Math.ceil(end * sampleRate)));
  return data.subarray ? data.subarray(a, b) : data.slice(a, b);
}

/** A mono 16-bit WAV file. */
export function encodeWav(data, sampleRate) {
  const pcm = toPcm16(data);
  const buf = new ArrayBuffer(44 + pcm.length);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF');
  v.setUint32(4, 36 + pcm.length, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, pcm.length, true);
  new Uint8Array(buf, 44).set(pcm);
  return buf;
}

/* ── Trim and transcript ────────────────────────────────────── */

/** Keep a trim range inside the recording and at least `minLen` long. */
export function clampTrim(start, end, duration, minLen = 0.2) {
  const d = Math.max(0, Number(duration) || 0);
  let a = Math.max(0, Math.min(Number(start) || 0, d));
  let b = Math.max(0, Math.min(Number(end) || d, d));
  if (b - a < minLen) {
    if (a + minLen <= d) b = a + minLen;
    else a = Math.max(0, b - minLen);
  }
  return { start: a, end: b };
}

/** Index of the segment playing at `t` (the last one started), or -1. */
export function segmentAt(segments, t) {
  let found = -1;
  for (let i = 0; i < (segments?.length || 0); i++) {
    if (segments[i].start <= t + 0.05) found = i;
    else break;
  }
  return found;
}

/** Split `text` around case-insensitive matches of `query`: `[{ text, match }]`. */
export function splitMatch(text, query) {
  const q = String(query || '').trim().toLowerCase();
  const s = String(text || '');
  if (!q) return [{ text: s, match: false }];
  const out = [];
  const lower = s.toLowerCase();
  let i = 0;
  for (;;) {
    const j = lower.indexOf(q, i);
    if (j < 0) break;
    if (j > i) out.push({ text: s.slice(i, j), match: false });
    out.push({ text: s.slice(j, j + q.length), match: true });
    i = j + q.length;
  }
  if (i < s.length) out.push({ text: s.slice(i), match: false });
  return out;
}

/** The transcript as plain text with `[m:ss]` times, for the clipboard and Notes. */
export function transcriptText(segments, { times = true } = {}) {
  return (segments || []).map((s) => (times ? `[${formatDuration(s.start)}] ${s.text}` : s.text)).join('\n');
}

/* ── Upload ─────────────────────────────────────────────────── */

/**
 * Sends chunks in order through `send(seq, blob, t)` (a promise). A failed
 * send is retried after `delays[k]` ms (the last delay repeats) until
 * `maxTries`; then the uploader is `failed` and stops sending, but keeps
 * every chunk (`blobs`) so the caller can upload the whole recording.
 */
export class ChunkUploader {
  constructor({ send, delays = [500, 1000, 2000, 4000], maxTries = 8, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    this.send = send;
    this.delays = delays;
    this.maxTries = maxTries;
    this.wait = wait;
    this.blobs = [];
    this.times = [];
    this.sent = 0;
    this.failed = false;
    this.error = null;
    this.running = null;
  }

  /** Queue a chunk recorded up to `t` seconds. */
  push(blob, t = 0) {
    this.blobs.push(blob);
    this.times.push(t);
    if (!this.running) this.running = this.pump().finally(() => { this.running = null; });
    return this.running;
  }

  /** Chunks recorded but not yet acknowledged. */
  get pending() {
    return this.blobs.length - this.sent;
  }

  async pump() {
    while (!this.failed && this.sent < this.blobs.length) {
      const seq = this.sent;
      let tries = 0;
      for (;;) {
        try {
          await this.send(seq, this.blobs[seq], this.times[seq]);
          this.sent = seq + 1;
          break;
        } catch (e) {
          tries++;
          if (e?.fatal || tries >= this.maxTries) {
            this.failed = true;
            this.error = e;
            return;
          }
          await this.wait(this.delays[Math.min(tries - 1, this.delays.length - 1)]);
        }
      }
    }
  }

  /** Resolves when everything queued so far was sent (or sending failed). */
  async drain() {
    while (this.running) await this.running;
    if (!this.failed && this.sent < this.blobs.length) {
      this.running = this.pump().finally(() => { this.running = null; });
      await this.running;
    }
    return !this.failed;
  }
}
