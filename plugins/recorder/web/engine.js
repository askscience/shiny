/**
 * engine.js — the microphone side of the Recorder window.
 *
 * getUserMedia + MediaRecorder (Opus in WebM where the engine has it) with
 * a one-second timeslice, so every second a chunk is handed to `onChunk`
 * and uploaded while recording goes on. An AnalyserNode on the same stream
 * feeds the level meter and the waveform: every 50 ms the newest samples
 * become one peaks bucket (model.js `pushFrame`), only while recording (not
 * paused), so the peaks follow the recorded timeline.
 *
 * The microphone comes from the app's own origin, which the kiosk shell
 * grants capture permission to (crates/liteaura `allowPermission`), as the
 * voice bar does (web/js/voice).
 */
import { PEAK_RATE, newPeaks, pickMimeType, pushFrame } from './model.js';

const TIMESLICE_MS = 1000;

/** Audio inputs, `{ deviceId, label }`. Labels need a granted permission. */
export async function listInputs() {
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications');
  } catch (_) {
    return [];
  }
}

export function canRecord() {
  return !!(navigator.mediaDevices?.getUserMedia && typeof window.MediaRecorder === 'function');
}

/**
 * @param {object} o
 * @param {string} [o.deviceId]
 * @param {(blob: Blob, seconds: number) => void} o.onChunk
 * @param {(peak: number, seconds: number) => void} [o.onFrame]
 * @param {(error: Error) => void} [o.onError]
 */
export function createRecorder(o) {
  let stream = null;
  let ctx = null;
  let analyser = null;
  let recorder = null;
  let timer = 0;
  let buf = null;
  let startedAt = 0;
  let pausedTotal = 0;
  let pausedAt = 0;
  let stopped = null;
  const peaks = newPeaks(PEAK_RATE);

  const elapsed = () => {
    if (!startedAt) return 0;
    const now = pausedAt || performance.now();
    return Math.max(0, (now - startedAt - pausedTotal) / 1000);
  };

  const sample = () => {
    if (!analyser || pausedAt) return;
    analyser.getFloatTimeDomainData(buf);
    const peak = pushFrame(peaks, buf);
    o.onFrame?.(peak, elapsed());
  };

  async function start() {
    const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: { ideal: 1 } };
    if (o.deviceId && o.deviceId !== 'default') audio.deviceId = { exact: o.deviceId };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
    } catch (e) {
      // A chosen device that went away: fall back to the default one.
      if (audio.deviceId && (e?.name === 'OverconstrainedError' || e?.name === 'NotFoundError')) {
        delete audio.deviceId;
        stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
      } else {
        throw e;
      }
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    ctx = new Ctx();
    const src = ctx.createMediaStreamSource(stream);
    analyser = ctx.createAnalyser();
    // About 50 ms of audio at 44.1/48 kHz: one bucket per sample tick.
    analyser.fftSize = 2048;
    buf = new Float32Array(analyser.fftSize);
    src.connect(analyser);

    const mimeType = pickMimeType((m) => window.MediaRecorder.isTypeSupported(m));
    recorder = new window.MediaRecorder(stream, mimeType ? { mimeType, audioBitsPerSecond: 64000 } : undefined);
    recorder.addEventListener('dataavailable', (e) => {
      if (e.data && e.data.size > 0) o.onChunk(e.data, elapsed());
    });
    recorder.addEventListener('error', (e) => o.onError?.(e.error || new Error('recording error')));
    stopped = new Promise((resolve) => recorder.addEventListener('stop', resolve, { once: true }));
    recorder.start(TIMESLICE_MS);
    startedAt = performance.now();
    timer = window.setInterval(sample, 1000 / PEAK_RATE);
    return { mime: recorder.mimeType || mimeType || 'audio/webm', label: stream.getAudioTracks()[0]?.label || '' };
  }

  function pause() {
    if (recorder?.state !== 'recording') return;
    recorder.pause();
    pausedAt = performance.now();
  }

  function resume() {
    if (recorder?.state !== 'paused') return;
    recorder.resume();
    pausedTotal += performance.now() - pausedAt;
    pausedAt = 0;
  }

  function release() {
    window.clearInterval(timer);
    timer = 0;
    stream?.getTracks().forEach((tr) => tr.stop());
    stream = null;
    try { ctx?.close(); } catch (_) { /* already closed */ }
    ctx = null;
    analyser = null;
  }

  /** Stop: resolves after the last chunk was handed over. */
  async function stop() {
    const duration = elapsed();
    if (recorder && recorder.state !== 'inactive') {
      if (pausedAt) { pausedTotal += performance.now() - pausedAt; pausedAt = 0; }
      recorder.stop();
      await stopped;
    }
    release();
    return { duration, peaks };
  }

  return {
    start,
    pause,
    resume,
    stop,
    release,
    elapsed,
    peaks,
    get paused() { return !!pausedAt; },
  };
}

/** Decode a recording's bytes (any rate). */
export async function decodeAudio(arrayBuffer, sampleRate) {
  const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  // An offline context at `sampleRate` resamples while decoding (16 kHz for
  // Whisper); without one the file's own rate is kept.
  const ctx = sampleRate ? new Offline(1, 1, sampleRate) : new (window.AudioContext || window.webkitAudioContext)();
  try {
    return await ctx.decodeAudioData(arrayBuffer.slice(0));
  } finally {
    if (!sampleRate) { try { ctx.close(); } catch (_) { /* noop */ } }
  }
}
