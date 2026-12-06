/**
 * sounds.js: the Clock's ring tones, synthesised with WebAudio (no audio
 * files to ship or decode). Shared by the top-bar ringer (`hud.js`) and the
 * window's sound preview.
 *
 * A tone is one short phrase that repeats every `period` seconds. `ring()`
 * loops it until stopped (or until `maxMs`), getting louder over the first
 * cycles so an alarm starts gently and then insists.
 */

export const SOUND_IDS = ['classic', 'chime', 'digital', 'gentle', 'bell'];

let ctx = null;

function audio() {
  if (ctx && ctx.state !== 'closed') return ctx;
  const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!Ctx) return null;
  ctx = new Ctx();
  return ctx;
}

/* Sounds playing now. When the last one ends the context is suspended: a
   running AudioContext keeps an audio thread and an output stream open for
   the rest of the session. The next sound resumes it. */
let playing = 0;

function begin(ac) {
  playing += 1;
  void ac.resume?.();
}

function end(ac) {
  playing = Math.max(0, playing - 1);
  if (!playing) void ac.suspend?.().catch?.(() => {});
}

/** One note: an oscillator through an envelope into `out`. */
function note(ac, out, { freq, start, dur, type = 'sine', gain = 0.3, attack = 0.01 }) {
  const osc = ac.createOscillator();
  const env = ac.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, start);
  env.gain.setValueAtTime(0.0001, start);
  env.gain.exponentialRampToValueAtTime(gain, start + attack);
  env.gain.exponentialRampToValueAtTime(0.0001, start + dur);
  osc.connect(env).connect(out);
  osc.start(start);
  osc.stop(start + dur + 0.05);
}

/** A struck bell: a fundamental with inharmonic partials, long decay. */
function bellNote(ac, out, freq, start, gain = 0.25) {
  for (const [ratio, g, dur] of [[1, 1, 2.2], [2.76, 0.45, 1.4], [5.4, 0.25, 0.8], [8.93, 0.12, 0.5]]) {
    note(ac, out, { freq: freq * ratio, start, dur, gain: gain * g, attack: 0.004 });
  }
}

const TONES = {
  classic: {
    period: 1.0,
    play(ac, out, t) {
      for (let i = 0; i < 4; i++) note(ac, out, { freq: 880, start: t + i * 0.12, dur: 0.08, type: 'square', gain: 0.12 });
    },
  },
  digital: {
    period: 0.9,
    play(ac, out, t) {
      for (let i = 0; i < 2; i++) note(ac, out, { freq: 2093, start: t + i * 0.18, dur: 0.1, type: 'square', gain: 0.08 });
    },
  },
  chime: {
    period: 2.0,
    play(ac, out, t) {
      [1318.5, 1046.5, 784].forEach((f, i) => note(ac, out, { freq: f, start: t + i * 0.28, dur: 1.1, gain: 0.25 }));
    },
  },
  gentle: {
    period: 2.4,
    play(ac, out, t) {
      [523.25, 659.25, 784, 1046.5].forEach((f, i) => note(ac, out, { freq: f, start: t + i * 0.22, dur: 0.9, gain: 0.18, attack: 0.08 }));
    },
  },
  bell: {
    period: 2.6,
    play(ac, out, t) {
      bellNote(ac, out, 659.25, t);
      bellNote(ac, out, 523.25, t + 0.6, 0.2);
    },
  },
};

/** One phrase of `sound`, for the window's preview button. */
export function preview(sound) {
  const ac = audio();
  if (!ac) return;
  begin(ac);
  const tone = TONES[sound] || TONES.classic;
  const out = ac.createGain();
  out.gain.value = 0.9;
  out.connect(ac.destination);
  tone.play(ac, out, ac.currentTime + 0.05);
  setTimeout(() => { out.disconnect(); end(ac); }, (tone.period + 2.5) * 1000);
}

/**
 * Loop `sound` until the returned handle's `stop()` (or `maxMs`). Volume
 * rises from 35% to full over the first five phrases.
 */
export function ring(sound, { maxMs = 60000 } = {}) {
  const ac = audio();
  if (!ac) return { stop() {} };
  begin(ac);
  const tone = TONES[sound] || TONES.classic;
  const out = ac.createGain();
  out.connect(ac.destination);
  let cycle = 0;
  let stopped = false;
  let next = ac.currentTime + 0.05;
  const schedule = () => {
    if (stopped) return;
    // Queue phrases a little ahead of the clock so timer jitter never gaps.
    while (next < ac.currentTime + 0.6) {
      out.gain.setValueAtTime(Math.min(1, 0.35 + cycle * 0.13), next);
      tone.play(ac, out, next);
      next += tone.period;
      cycle += 1;
    }
  };
  schedule();
  const tick = setInterval(schedule, 200);
  const cap = setTimeout(() => handle.stop(), maxMs);
  const handle = {
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(tick);
      clearTimeout(cap);
      try {
        out.gain.cancelScheduledValues(ac.currentTime);
        out.gain.setValueAtTime(0, ac.currentTime);
      } catch { /* the context may be closing */ }
      setTimeout(() => { out.disconnect(); end(ac); }, 100);
    },
  };
  return handle;
}
