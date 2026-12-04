// Happy Walk's sounds, made on the spot with WebAudio: no sound files.
//
// The game says what is heard (`hw_sounds`, see game/src/sound.rs): where
// the character is and which way it faces, what goes on sounding (sirens,
// its car's engine), how much background there is (traffic, birds by day,
// crickets at night where it is green), and what has just happened (steps
// and on what, horns, bumps, quacks, pigeons flying off, a reward). Here
// each becomes a small synthesised sound, to the left or right of the
// character and quieter with distance. Indoors the town is muffled.
//
// Browsers start audio only after a gesture: the first key or tap starts
// it. A button by the wardrobe's turns it off and on (kept per browser).

const POLL_MS = 100;
const HEARD_WITHIN = 48;
const MASTER = 0.55;

export function createSound({ game, storageKey = 'happywalk.sound' }) {
  let ctx = null;
  let master = null;
  let muffle = null;
  let noise = null;
  let on = readOn();
  let scene = null;
  const sirens = new Map();
  let engine = null;
  let hum = null;
  const played = {};
  const received = {};
  let nextBirds = 0;
  let nextCrickets = 0;

  function readOn() {
    try { return window.localStorage.getItem(storageKey) !== 'off'; } catch (_) { return true; }
  }

  function start() {
    if (ctx || !on) return;
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context) return;
    ctx = new Context();
    master = ctx.createGain();
    master.gain.value = MASTER;
    muffle = ctx.createBiquadFilter();
    muffle.type = 'lowpass';
    muffle.frequency.value = 18000;
    muffle.connect(master);
    master.connect(ctx.destination);
    // Two seconds of white noise, for steps, wings, the town's hum.
    noise = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const data = noise.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    hum = startHum();
  }

  function setOn(value) {
    on = value;
    try { window.localStorage.setItem(storageKey, on ? 'on' : 'off'); } catch (_) { /* storage blocked */ }
    if (on) {
      start();
      ctx?.resume();
    } else if (ctx) {
      ctx.suspend();
    }
  }

  // Where a sound at (x, z) is for the character: how loud (0..1) and how
  // far to the right (-1..1).
  function place(x, z) {
    const l = scene?.listener;
    if (!l) return { gain: 1, pan: 0 };
    const dx = x - l.x;
    const dz = z - l.z;
    const d = Math.hypot(dx, dz);
    if (d > HEARD_WITHIN) return { gain: 0, pan: 0 };
    const right = { x: Math.cos(l.facing), z: -Math.sin(l.facing) };
    const pan = d < 0.3 ? 0 : Math.max(-1, Math.min(1, (dx * right.x + dz * right.z) / d));
    const gain = 1 / (1 + Math.pow(d / 6, 1.4));
    return { gain, pan: pan * 0.8 };
  }

  // A voice's way out: through a gain and a panner, into the mix.
  function out(where, level = 1) {
    const gain = ctx.createGain();
    gain.gain.value = where.gain * level;
    const pan = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    if (pan) {
      pan.pan.value = where.pan;
      gain.connect(pan).connect(muffle);
    } else {
      gain.connect(muffle);
    }
    return { gain, pan };
  }

  function envelope(param, t, peak, attack, release) {
    param.setValueAtTime(0.0001, t);
    param.exponentialRampToValueAtTime(peak, t + attack);
    param.exponentialRampToValueAtTime(0.0001, t + attack + release);
  }

  function tone({ type = 'sine', freq, to = null, at = 0, length = 0.2, level = 0.3, where, filter = null }) {
    const t = ctx.currentTime + at;
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    if (to) osc.frequency.exponentialRampToValueAtTime(to, t + length);
    const env = ctx.createGain();
    envelope(env.gain, t, level, Math.min(0.02, length / 4), length);
    const { gain } = out(where);
    let tail = osc.connect(env);
    if (filter) {
      const f = ctx.createBiquadFilter();
      f.type = filter.type;
      f.frequency.value = filter.freq;
      f.Q.value = filter.q || 1;
      tail = tail.connect(f);
    }
    tail.connect(gain);
    osc.start(t);
    osc.stop(t + length + 0.1);
  }

  function burst({ at = 0, length = 0.06, level = 0.3, freq = 1200, q = 1, type = 'bandpass', where }) {
    const t = ctx.currentTime + at;
    const src = ctx.createBufferSource();
    src.buffer = noise;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const env = ctx.createGain();
    envelope(env.gain, t, level, 0.004, length);
    const { gain } = out(where);
    src.connect(f).connect(env).connect(gain);
    src.start(t, Math.random() * 1.5);
    src.stop(t + length + 0.05);
  }

  // ── What happens once ──────────────────────────────────────────────

  const STEPS = {
    stone: { freq: 1500, q: 1.2, level: 0.16, length: 0.05 },
    road: { freq: 1100, q: 1.0, level: 0.14, length: 0.05 },
    grass: { freq: 700, q: 0.6, level: 0.09, length: 0.09, type: 'lowpass' },
    wood: { freq: 380, q: 2.5, level: 0.3, length: 0.07 },
    floor: { freq: 900, q: 1.5, level: 0.14, length: 0.05 },
  };

  const HORNS = {
    car_ice_cream: [523, 659, 784, 659],
    car_police: null,
    car_sports: [110],
    car_limo: [196],
    car_van_cream: [294],
    car_van_sky: [294],
  };

  function play(e) {
    const where = place(e.x, e.z);
    if (where.gain <= 0.01) return;
    played[e.kind] = (played[e.kind] || 0) + 1;
    switch (e.kind) {
      case 'step': {
        const s = STEPS[e.what] || STEPS.stone;
        burst({ ...s, freq: s.freq * (0.9 + Math.random() * 0.2), where });
        break;
      }
      case 'horn': {
        const notes = HORNS[e.what];
        if (e.what?.startsWith('bike')) {
          // A bicycle bell: two rings.
          for (const at of [0, 0.16]) tone({ freq: 2100, at, length: 0.35, level: 0.12, where });
          tone({ freq: 2650, length: 0.3, level: 0.05, where });
        } else if (e.what === 'car_police') {
          tone({ type: 'sawtooth', freq: 700, to: 1300, length: 0.45, level: 0.08, where, filter: { type: 'lowpass', freq: 2500 } });
        } else if (notes && notes.length > 1) {
          notes.forEach((freq, i) => tone({ type: 'triangle', freq, at: i * 0.16, length: 0.15, level: 0.14, where }));
        } else {
          const base = notes ? notes[0] : 392;
          for (const at of [0, 0.22]) {
            tone({ type: 'square', freq: base, at, length: 0.17, level: 0.07, where, filter: { type: 'lowpass', freq: 1800 } });
            tone({ type: 'square', freq: base * 1.25, at, length: 0.17, level: 0.05, where, filter: { type: 'lowpass', freq: 1800 } });
          }
        }
        break;
      }
      case 'bump':
        burst({ freq: 220, q: 0.8, type: 'lowpass', length: 0.12, level: 0.35, where });
        tone({ freq: 140, to: 70, length: 0.12, level: 0.2, where });
        break;
      case 'quack':
        for (const at of [0, 0.2]) {
          tone({ type: 'sawtooth', freq: 260, to: 200, at, length: 0.13, level: 0.16, where, filter: { type: 'bandpass', freq: 1100, q: 3 } });
        }
        break;
      case 'flap':
        for (let i = 0; i < 8; i++) burst({ at: i * 0.07, freq: 900, q: 0.7, length: 0.05, level: 0.12 * (1 - i / 10), where });
        break;
      case 'cash':
        tone({ type: 'triangle', freq: 1318, length: 0.25, level: 0.18, where });
        tone({ type: 'triangle', freq: 1760, at: 0.12, length: 0.5, level: 0.18, where });
        burst({ freq: 5000, q: 2, length: 0.15, level: 0.06, where });
        break;
      default:
        played[e.kind] -= 1;
    }
  }

  // ── What goes on sounding ──────────────────────────────────────────

  // A siren: two tones in turn (NI-NO) for ambulances and fire engines, a
  // wail rising and falling for the police.
  function startSiren() {
    const osc = ctx.createOscillator();
    osc.type = 'square';
    const f = ctx.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 2200;
    const voice = out({ gain: 0, pan: 0 });
    osc.connect(f).connect(voice.gain);
    osc.start();
    return { osc, ...voice, phase: 0 };
  }

  function updateSiren(s, source, dt) {
    s.phase += dt;
    const police = source.what === 'car_police';
    const freq = police
      ? 650 + 550 * (0.5 - 0.5 * Math.cos(s.phase * Math.PI * 0.8))
      : Math.floor(s.phase / 0.55) % 2 === 0 ? 660 : 880;
    s.osc.frequency.setTargetAtTime(freq, ctx.currentTime, police ? 0.05 : 0.01);
    const where = place(source.x, source.z);
    s.gain.gain.setTargetAtTime(where.gain * 0.09, ctx.currentTime, 0.08);
    s.pan?.pan.setTargetAtTime(where.pan, ctx.currentTime, 0.08);
  }

  function stopVoice(v) {
    v.gain.gain.setTargetAtTime(0.0001, ctx.currentTime, 0.1);
    setTimeout(() => { try { v.osc?.stop(); v.src?.stop(); } catch (_) { /* already stopped */ } }, 600);
  }

  function startEngine() {
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    const f = ctx.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 320;
    const voice = out({ gain: 0, pan: 0 });
    osc.connect(f).connect(voice.gain);
    osc.start();
    return { osc, ...voice };
  }

  // The town's background: low noise, louder with traffic about.
  function startHum() {
    const src = ctx.createBufferSource();
    src.buffer = noise;
    src.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 260;
    const voice = out({ gain: 0, pan: 0 });
    src.connect(f).connect(voice.gain);
    src.start();
    return { src, ...voice };
  }

  // A bird somewhere near: a few quick chirps, each a little whistle.
  function birdsong() {
    const l = scene.listener;
    const a = Math.random() * Math.PI * 2;
    const d = 4 + Math.random() * 10;
    const where = place(l.x + Math.cos(a) * d, l.z + Math.sin(a) * d);
    const base = 2400 + Math.random() * 1800;
    const count = 2 + Math.floor(Math.random() * 4);
    for (let i = 0; i < count; i++) {
      tone({ freq: base, to: base * (1.2 + Math.random() * 0.4), at: i * 0.11, length: 0.07, level: 0.07, where });
    }
    played.bird = (played.bird || 0) + 1;
  }

  function crickets() {
    const l = scene.listener;
    const a = Math.random() * Math.PI * 2;
    const where = place(l.x + Math.cos(a) * 6, l.z + Math.sin(a) * 6);
    for (let i = 0; i < 3; i++) tone({ freq: 4400, at: i * 0.05, length: 0.03, level: 0.03, where });
    played.cricket = (played.cricket || 0) + 1;
  }

  // ── Every tenth of a second ────────────────────────────────────────

  let last = performance.now();
  function tick() {
    const now = performance.now();
    const dt = Math.min(0.5, (now - last) / 1000);
    last = now;
    let heard = null;
    try { heard = JSON.parse(game.hw_sounds() || 'null'); } catch (_) { heard = null; }
    if (!heard || !ctx || !on) return;
    scene = heard.scene;
    const l = scene.listener;
    muffle.frequency.setTargetAtTime(l.indoors ? 700 : 18000, ctx.currentTime, 0.2);
    for (const e of heard.events) {
      received[e.kind] = (received[e.kind] || 0) + 1;
      play(e);
    }
    // Sirens come and go.
    const seen = new Set();
    scene.sources.filter((s) => s.kind === 'siren').forEach((source, i) => {
      const key = `${source.what}:${i}`;
      seen.add(key);
      if (!sirens.has(key)) sirens.set(key, startSiren());
      updateSiren(sirens.get(key), source, dt);
    });
    for (const [key, s] of sirens) {
      if (!seen.has(key)) {
        stopVoice(s);
        sirens.delete(key);
      }
    }
    const car = scene.sources.find((s) => s.kind === 'engine');
    if (car) {
      engine ||= startEngine();
      const speed = Math.min(14, car.speed || 0);
      engine.osc.frequency.setTargetAtTime(45 + speed * 7, ctx.currentTime, 0.15);
      engine.gain.gain.setTargetAtTime(0.05 + speed * 0.004, ctx.currentTime, 0.15);
    } else if (engine) {
      stopVoice(engine);
      engine = null;
    }
    const a = scene.ambience;
    const outside = l.indoors ? 0.3 : 1;
    hum.gain.gain.setTargetAtTime((0.03 + a.traffic * 0.07) * outside, ctx.currentTime, 0.5);
    const t = now / 1000;
    if (!l.indoors && a.night < 0.5 && a.green > 0.2 && t > nextBirds) {
      birdsong();
      nextBirds = t + (1.2 + Math.random() * 4) / a.green;
    }
    if (!l.indoors && a.night > 0.6 && a.green > 0.3 && t > nextCrickets) {
      crickets();
      nextCrickets = t + 0.4 + Math.random() * 0.8 / a.green;
    }
  }

  const timer = setInterval(tick, POLL_MS);
  const wake = () => {
    start();
    if (on) ctx?.resume();
  };
  window.addEventListener('pointerdown', wake, { passive: true });
  window.addEventListener('keydown', wake);

  return {
    get on() { return on; },
    setOn,
    /** What has played so far, by kind, and whether audio runs (tests). */
    get stats() {
      return { running: ctx?.state === 'running', on, played: { ...played }, received: { ...received }, sirens: sirens.size, engine: !!engine };
    },
    stop() { clearInterval(timer); ctx?.close(); },
  };
}
