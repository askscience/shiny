/**
 * coreWidgets.js — the widgets the desktop has without any plugin: the
 * clock with the weather (the same reading as the top bar, hudLeft.js).
 * Same shape as a plugin's `web/widget.js` entry plus its widgets.json line.
 */
import { icon } from '../../ui/icon.js';
import { widgetHead } from '../../ui/components/widget.js';
import { getLocale, t } from '../i18n.js';
import { getWeatherState } from '../hudLeft.js';
import { formatLocationTime } from '../clockShared.js';
import { forecastDayLabel, tempText, weatherIconStem, weatherLabel } from '../weatherShared.js';
import { apiFetch } from '../api.js';

function div(className, text) {
  const el = document.createElement('div');
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

const clock = {
  id: 'clock',
  name: 'Clock and weather',
  description: 'The time, the date and the weather where you are',
  icon: 'hud/clock',
  sizes: ['2x1', '2x2', '4x2'],
  default: '2x2',
  mount(el, ctx) {
    el.classList.add('core-clock-widget');
    let size = ctx.size;
    let timer = 0;

    function draw() {
      const now = new Date();
      const locale = getLocale();
      const w = getWeatherState();
      const zone = w?.timezone || undefined;
      el.textContent = '';
      el.dataset.size = `${size.w}x${size.h}`;
      const date = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: zone }).format(now);
      if (size.h > 1) el.append(widgetHead({ icon: 'ui/calendar', label: date }));
      const time = div('core-clock-time', formatLocationTime(now, zone, locale));
      el.append(time);
      if (size.h === 1) {
        const line = div('core-clock-line', date);
        if (w?.current) line.textContent = `${date} · ${tempText(w.current.temp)}`;
        el.append(line);
        return;
      }
      if (!w?.current) {
        el.append(div('core-clock-line', t('widgets.core.clock.noWeather', null, 'Weather not available')));
        return;
      }
      const today = w.daily?.[0];
      const now2 = div('core-clock-weather');
      now2.append(icon(`insights/${weatherIconStem(w.current.code)}`, { size: 30 }));
      const txt = div('core-clock-weather-text');
      txt.append(div('core-clock-temp', `${tempText(w.current.temp)} ${weatherLabel(w.current.code)}`));
      if (today) {
        txt.append(div('core-clock-range', t('widgets.core.clock.range', { max: tempText(today.max), min: tempText(today.min) }, `Max ${tempText(today.max)} · Min ${tempText(today.min)}`)));
      }
      now2.append(txt);
      el.append(now2);
      if (size.w >= 4 && Array.isArray(w.daily) && w.daily.length > 1) {
        const days = div('core-clock-days');
        w.daily.slice(1, 5).forEach((d, i) => {
          const day = div('core-clock-day');
          day.append(div('core-clock-day-name', forecastDayLabel(d.date, i + 1, locale)));
          day.append(icon(`insights/${weatherIconStem(d.code)}`, { size: 20 }));
          day.append(div('core-clock-day-temp', `${tempText(d.max)} / ${tempText(d.min)}`));
          days.append(day);
        });
        el.append(days);
      }
    }

    function tick() {
      clearTimeout(timer);
      draw();
      // Wake on the next minute.
      timer = setTimeout(tick, 60000 - (Date.now() % 60000) + 50);
    }

    const onWeather = () => draw();
    window.addEventListener('weather:update', onWeather);
    const off = ctx.onVisible((on) => { if (on) tick(); else clearTimeout(timer); });
    tick();
    return {
      resize(next) { size = next; draw(); },
      unmount() {
        clearTimeout(timer);
        off();
        window.removeEventListener('weather:update', onWeather);
      },
    };
  },
};

/* ── The night sky (a child's account only) ──────────────────── */

/** A small seeded random, so the sky looks the same every time. */
function seeded(n) {
  let x = (n * 2654435761) % 4294967296;
  return () => {
    x = (x * 1664525 + 1013904223) % 4294967296;
    return x / 4294967296;
  };
}

const SVG = 'http://www.w3.org/2000/svg';
function svgEl(name, attrs) {
  const n = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
}

/** Stars in one constellation, and the colours constellations take in turn. */
const CONSTELLATION = 7;
const STAR_COLOURS = ['#ffd66b', '#9fd0ff', '#ffb3c7', '#b6f0c9'];
let skyIds = 0;

/**
 * The sky picture: one star for each day the child stopped early. Seven
 * stars join into a constellation; the ones still loose shine white. The sky
 * never loses a star, and it is the same sky every time it is drawn.
 */
function drawSky(count, wide) {
  const w = wide ? 340 : 160;
  const h = 160;
  const id = `core-sky-${(skyIds += 1)}`;
  const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, preserveAspectRatio: 'xMidYMid slice', class: 'core-sky-art', 'aria-hidden': 'true' });
  const defs = svgEl('defs', {});
  const glow = svgEl('radialGradient', { id, cx: '80%', cy: '0%', r: '95%' });
  glow.append(svgEl('stop', { offset: 0, 'stop-color': '#2a2f63' }), svgEl('stop', { offset: 1, 'stop-color': '#0e1020' }));
  defs.append(glow);
  svg.append(defs, svgEl('rect', { width: w, height: h, fill: `url(#${id})` }));

  // The far stars that are always there.
  const rnd = seeded(7);
  for (let i = 0; i < (wide ? 44 : 24); i += 1) {
    svg.append(svgEl('circle', { cx: rnd() * w, cy: rnd() * (h - 30), r: 0.4 + rnd() * 0.5, fill: '#fff', opacity: 0.2 }));
  }
  // The moon.
  svg.append(svgEl('circle', { cx: w - 28, cy: 26, r: 11, fill: '#f4efd8' }));
  svg.append(svgEl('circle', { cx: w - 23.5, cy: 22.5, r: 10.2, fill: '#2a2f63', opacity: 0.94 }));

  // The child's stars: constellations left to right, row by row.
  const perRow = wide ? 4 : 2;
  const rows = 2;
  const shown = Math.min(count, perRow * rows * CONSTELLATION);
  const groups = Math.ceil(shown / CONSTELLATION);
  const cellW = (w - 24) / perRow;
  const cellH = (h - 62) / rows;
  const big = wide ? 1.9 : 1.6;
  for (let g = 0; g < groups; g += 1) {
    const full = (g + 1) * CONSTELLATION <= shown;
    const n = full ? CONSTELLATION : shown - g * CONSTELLATION;
    const cx = 12 + cellW * ((g % perRow) + 0.5);
    const cy = 22 + cellH * (Math.floor(g / perRow) + 0.5) + (g % 2 ? 5 : -3);
    const shape = seeded(31 + g * 17);
    const turn = shape() * Math.PI * 2;
    const points = [];
    for (let i = 0; i < n; i += 1) {
      const a = turn + (i / CONSTELLATION) * Math.PI * 1.7;
      const reach = 0.5 + shape() * 0.5;
      points.push([cx + Math.cos(a) * cellW * 0.4 * reach, cy + Math.sin(a) * cellH * 0.4 * reach]);
    }
    const colour = STAR_COLOURS[g % STAR_COLOURS.length];
    if (full) {
      svg.append(svgEl('polyline', {
        points: points.map((pt) => pt.map((v) => v.toFixed(1)).join(',')).join(' '),
        fill: 'none', stroke: colour, 'stroke-width': 0.7, opacity: 0.45,
      }));
    }
    for (const [x, y] of points) {
      svg.append(svgEl('circle', { cx: x, cy: y, r: big * 2.3, fill: full ? colour : '#fff', opacity: 0.16 }));
      svg.append(svgEl('circle', { cx: x, cy: y, r: big, fill: full ? colour : '#fff' }));
    }
  }
  // The hills the sky is seen from.
  svg.append(svgEl('path', { d: `M0 ${h - 30} Q ${w * 0.25} ${h - 46} ${w * 0.5} ${h - 33} T ${w} ${h - 38} V ${h} H0Z`, fill: '#080a16' }));
  return svg;
}

const sky = {
  id: 'sky',
  name: 'Night sky',
  description: 'A star for each day you stopped before the time was up',
  icon: 'ui/star',
  sizes: ['2x2', '4x2'],
  default: '2x2',
  child: true,
  mount(el, ctx) {
    el.classList.add('core-sky-widget');
    let size = ctx.size;
    let count = 0;

    function draw() {
      el.textContent = '';
      const wide = size.w >= 4;
      const line = div('core-sky-line');
      line.append(div('core-sky-count', count
        ? t('widgets.core.sky.count', { n: count }, 'Stars: {n}')
        : t('widgets.core.sky.empty', null, 'Stop before your time is up and a star lights up.')));
      const whole = Math.floor(count / CONSTELLATION);
      if (wide && whole) line.append(div('core-sky-more', t('widgets.core.sky.constellations', { n: whole }, 'Constellations: {n}')));
      el.append(drawSky(count, wide), line);
    }

    async function load() {
      try {
        const r = await apiFetch('/api/family/trophies', { authRedirect: false });
        count = Number(r?.data?.stars) || 0;
      } catch (_) { /* keep the last one */ }
      draw();
    }

    const off = ctx.onVisible((on) => { if (on) void load(); });
    draw();
    void load();
    return {
      resize(next) { size = next; draw(); },
      unmount() { off(); },
    };
  },
};

export const CORE_WIDGETS = [clock, sky];
