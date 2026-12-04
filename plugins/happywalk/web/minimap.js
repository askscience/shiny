// minimap.js — the map in the top left corner, and how the character gets
// about.
//
// The game publishes what is around the character a few times a second
// (`hw_map`, see game/src/minimap.rs): the lots by kind, where the
// character is and which way it looks, where to go next, the way a tap set
// and what is going on in town, and where home, the office and the
// character's bike and car are. The map turns with the character, so ahead
// is always up; whatever is off the map shows as a pointer on its rim. A
// tap on the map makes it bigger and shows more of the town; another makes
// it small again.
//
// Under it, three icons: on foot, by bike, by car (`hw_ride`). The game has
// the last word (indoors the character always walks), so the choice shown
// follows `hw_state`.

import { segmented } from '../../ui/index.js';

const WORDS = {
  it: { map: 'Mappa: tocca per ingrandire', ride: 'Come ti muovi', walk: 'A piedi', bike: 'In bici', car: 'In auto' },
  en: { map: 'Map: tap to enlarge', ride: 'How you get about', walk: 'On foot', bike: 'By bike', car: 'By car' },
};

/** Size on screen (CSS pixels) and metres from the middle to the rim. */
const SMALL = { size: 132, metres: 70 };
const LARGE = { size: 248, metres: 150 };
const PHONE = { size: 104, metres: 60 };

const LOTS = {
  H: '#f2dfc8', // homes
  S: '#f7cdb8', // shops
  P: '#b9e0a0', // park
  Q: '#ebe6dd', // square
  V: '#d3ebc0', // villas in their gardens
  K: '#c9ccd8', // a car park
  W: '#b9e0a0', // a park round a pond
};
/** A pond's water, half its size in metres (`gen::POND_HALF`). */
const POND = { colour: '#8cc4ee', half: [4.8, 2.8] };
const STREET = '#9aa3b8';
const TARGETS = { office: '#4c7bd9', scene: '#e0485e', suspect: '#f09a32' };
/** Places of the character's own, drawn as small pictures on a white disc. */
const OWN = { home: '#3a9d63', office: '#4c7bd9', bike: '#d0503c', car: '#d0503c' };

function picture(ctx, kind, x, y) {
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(x, y, 7.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = OWN[kind];
  ctx.strokeStyle = OWN[kind];
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  if (kind === 'home') {
    ctx.moveTo(x, y - 4.5);
    ctx.lineTo(x + 4.5, y - 0.5);
    ctx.lineTo(x + 3, y - 0.5);
    ctx.lineTo(x + 3, y + 4);
    ctx.lineTo(x - 3, y + 4);
    ctx.lineTo(x - 3, y - 0.5);
    ctx.lineTo(x - 4.5, y - 0.5);
    ctx.closePath();
    ctx.fill();
  } else if (kind === 'office') {
    ctx.fillRect(x - 4.5, y - 2, 9, 6);
    ctx.strokeRect(x - 1.8, y - 4, 3.6, 2);
  } else if (kind === 'bike') {
    ctx.arc(x - 2.8, y + 1.5, 2.2, 0, Math.PI * 2);
    ctx.moveTo(x + 5, y + 1.5);
    ctx.arc(x + 2.8, y + 1.5, 2.2, 0, Math.PI * 2);
    ctx.moveTo(x - 2.8, y + 1.5);
    ctx.lineTo(x - 0.5, y - 2.5);
    ctx.lineTo(x + 2.8, y + 1.5);
    ctx.stroke();
  } else if (kind === 'car') {
    ctx.fillRect(x - 4.8, y - 1, 9.6, 3.6);
    ctx.fillRect(x - 2.6, y - 3.6, 5.2, 2.8);
    ctx.fillStyle = '#33384d';
    ctx.beginPath();
    ctx.arc(x - 2.6, y + 2.8, 1.4, 0, Math.PI * 2);
    ctx.arc(x + 2.6, y + 2.8, 1.4, 0, Math.PI * 2);
    ctx.fill();
  }
}
const EVENTS = {
  concert: { glyph: '♪', colour: '#a24ad6' },
  busker: { glyph: '♪', colour: '#c46fd0' },
  cinema: { glyph: '▶', colour: '#3a8fd0' },
  market: { glyph: '●', colour: '#e07a2e' },
  march: { glyph: '⚑', colour: '#d64a7a' },
};

export function createMinimap({ game, lang = 'en' }) {
  const words = WORDS[lang.startsWith('it') ? 'it' : 'en'];
  const element = document.createElement('div');
  element.className = 'minimap';
  const canvas = document.createElement('canvas');
  canvas.className = 'minimap-map';
  canvas.setAttribute('role', 'button');
  canvas.setAttribute('aria-label', words.map);
  canvas.title = words.map;
  element.appendChild(canvas);

  let large = false;
  canvas.addEventListener('click', () => { large = !large; draw(); });

  const ride = segmented({
    label: words.ride,
    value: 'walk',
    options: ['walk', 'bike', 'car'].map((value) => ({ value, label: words[value], icon: `ui/${value}` })),
    onChange: (value) => game.hw_ride(value),
  });
  ride.classList.add('minimap-ride');
  element.appendChild(ride);

  let map = null;

  function scale() {
    if (large) return LARGE;
    return window.matchMedia('(max-width: 640px)').matches ? PHONE : SMALL;
  }

  function draw() {
    const { size, metres } = scale();
    const ratio = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(size * ratio)) {
      canvas.width = Math.round(size * ratio);
      canvas.height = Math.round(size * ratio);
      canvas.style.width = `${size}px`;
      canvas.style.height = `${size}px`;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!map) return;
    const half = size / 2;
    const s = half / metres;
    ctx.scale(ratio, ratio);
    ctx.save();
    ctx.beginPath();
    ctx.arc(half, half, half - 1, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = STREET;
    ctx.fillRect(0, 0, size, size);

    // The town in metres, turned so that ahead is up: x to the right and z
    // down, as seen from above.
    ctx.save();
    ctx.translate(half, half);
    ctx.rotate(map.facing);
    ctx.scale(s, s);
    ctx.translate(-map.x, -map.z);
    const side = map.reach * 2 + 1;
    for (let row = 0; row < side; row++) {
      for (let col = 0; col < side; col++) {
        const kind = map.lots[row * side + col];
        const x = (map.chunk[0] - map.reach + col) * map.pitch;
        const z = (map.chunk[1] - map.reach + row) * map.pitch;
        ctx.fillStyle = LOTS[kind] || LOTS.H;
        ctx.fillRect(x - map.paved / 2, z - map.paved / 2, map.paved, map.paved);
        if (kind === 'W') {
          ctx.fillStyle = POND.colour;
          const [hx, hz] = POND.half;
          ctx.fillRect(x - hx, z - hz, hx * 2, hz * 2);
        }
      }
    }
    if (map.route.length) {
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2.4 / s;
      ctx.setLineDash([4 / s, 3 / s]);
      ctx.beginPath();
      ctx.moveTo(map.x, map.z);
      for (const [x, z] of map.route) ctx.lineTo(x, z);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    const toScreen = ctx.getTransform();
    ctx.restore();

    // Marks stay upright: placed through the same turn, drawn without it.
    const place = (x, z) => {
      const p = toScreen.transformPoint(new DOMPoint(x, z));
      return { x: p.x / ratio, y: p.y / ratio };
    };
    const rim = half - 9;
    const onRim = (p) => {
      const dx = p.x - half;
      const dy = p.y - half;
      const far = Math.hypot(dx, dy);
      if (far <= rim) return { ...p, off: false };
      return { x: half + (dx / far) * rim, y: half + (dy / far) * rim, off: true, angle: Math.atan2(dy, dx) };
    };
    ctx.font = '600 11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    // Car parks: a P in the middle.
    ctx.fillStyle = '#4c6fc4';
    for (let row = 0; row < side; row++) {
      for (let col = 0; col < side; col++) {
        if (map.lots[row * side + col] !== 'K') continue;
        const p = place((map.chunk[0] - map.reach + col) * map.pitch, (map.chunk[1] - map.reach + row) * map.pitch);
        if (Math.hypot(p.x - half, p.y - half) <= rim) ctx.fillText('P', p.x, p.y + 0.5);
      }
    }
    // Home, the office, the bike and the car, when on the map.
    for (const target of map.targets) {
      if (target.goal || !OWN[target.kind]) continue;
      const p = place(target.x, target.z);
      if (Math.hypot(p.x - half, p.y - half) > rim) continue;
      picture(ctx, target.kind, p.x, p.y);
    }
    ctx.font = '600 11px system-ui, sans-serif';
    for (const event of map.events) {
      const look = EVENTS[event.kind];
      const p = place(event.x, event.z);
      if (!look || Math.hypot(p.x - half, p.y - half) > rim) continue;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(p.x, p.y, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = look.colour;
      ctx.fillText(look.glyph, p.x, p.y + 0.5);
    }
    for (const target of map.targets) {
      if (!target.goal) continue;
      const p = onRim(place(target.x, target.z));
      ctx.fillStyle = TARGETS[target.kind] || TARGETS.office;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      if (p.off) {
        // A pointer on the rim, towards it.
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.angle);
        ctx.beginPath();
        ctx.moveTo(7, 0);
        ctx.lineTo(-4, -5.5);
        ctx.lineTo(-4, 5.5);
        ctx.closePath();
        ctx.stroke();
        ctx.fill();
        ctx.restore();
      } else {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 5.5, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fill();
        if (target.label && large) {
          ctx.fillStyle = '#33384d';
          ctx.fillText(target.label, p.x, p.y - 12);
        }
      }
    }
    // North, on the rim.
    const north = onRim(place(map.x, map.z - 10000));
    ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.font = '700 10px system-ui, sans-serif';
    ctx.fillText('N', north.x, north.y);
    // The character, in the middle, looking up.
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#33384d';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(half, half - 8);
    ctx.lineTo(half + 6, half + 6);
    ctx.lineTo(half, half + 3);
    ctx.lineTo(half - 6, half + 6);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
    // The rim.
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(half, half, half - 1, 0, Math.PI * 2);
    ctx.stroke();
  }

  function update() {
    try { map = JSON.parse(game.hw_map() || 'null'); } catch (_) { map = null; }
    element.hidden = !map || map.inside;
    if (element.hidden) return;
    draw();
    try {
      const state = JSON.parse(game.hw_state() || 'null');
      if (state?.ride && ride.value !== state.ride) ride.setValue(state.ride, { silent: true });
    } catch (_) { /* not yet */ }
  }

  return { element, update };
}
