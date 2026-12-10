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

/* ── The garden (a child's account only) ─────────────────────── */

/** Flower colours by season: the garden never wilts, it only changes. */
const SEASON_FLOWERS = {
  winter: ['#f4f7fb', '#bcd6f5', '#d9cdf2'],
  spring: ['#f6a5c0', '#ffd45c', '#b99cf2', '#ffffff'],
  summer: ['#f2594b', '#ff9f43', '#ffd23f', '#e84393'],
  autumn: ['#e67e22', '#c0392b', '#f1c40f', '#a0522d'],
};

function season(month) {
  if (month === 11 || month <= 1) return 'winter';
  if (month <= 4) return 'spring';
  if (month <= 7) return 'summer';
  return 'autumn';
}

/** A small seeded random, so the garden looks the same every time. */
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

/** The garden picture: one flower for each day the child stopped early. */
function drawGarden(count, wide) {
  const w = wide ? 200 : 100;
  const h = 100;
  const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, class: 'core-garden-art', 'aria-hidden': 'true' });
  svg.append(svgEl('rect', { x: 0, y: 78, width: w, height: 22, rx: 6, fill: '#7cb36b', opacity: 0.55 }));
  const colours = SEASON_FLOWERS[season(new Date().getMonth())];
  const shown = Math.min(count, wide ? 40 : 20);
  const rnd = seeded(7);
  for (let i = 0; i < shown; i += 1) {
    const x = 6 + rnd() * (w - 12);
    const stem = 18 + rnd() * 34;
    const base = 82 + rnd() * 12;
    const top = base - stem;
    const colour = colours[i % colours.length];
    svg.append(svgEl('path', { d: `M${x} ${base} Q${x + (rnd() - 0.5) * 8} ${(base + top) / 2} ${x} ${top}`, stroke: '#3f8f4f', 'stroke-width': 1.6, fill: 'none', 'stroke-linecap': 'round' }));
    svg.append(svgEl('ellipse', { cx: x + 3, cy: top + stem * 0.55, rx: 3.2, ry: 1.6, fill: '#4fa35e', transform: `rotate(-30 ${x + 3} ${top + stem * 0.55})` }));
    const r = 3.2 + rnd() * 1.6;
    for (let k = 0; k < 5; k += 1) {
      const a = (k / 5) * Math.PI * 2;
      svg.append(svgEl('circle', { cx: x + Math.cos(a) * r, cy: top + Math.sin(a) * r, r: r * 0.75, fill: colour }));
    }
    svg.append(svgEl('circle', { cx: x, cy: top, r: r * 0.55, fill: '#f6c445' }));
  }
  if (!shown) {
    // A seed waiting in the soil.
    svg.append(svgEl('ellipse', { cx: w / 2, cy: 82, rx: 4, ry: 3, fill: '#8a5a3b' }));
    svg.append(svgEl('path', { d: `M${w / 2} 80 q2 -8 7 -9`, stroke: '#3f8f4f', 'stroke-width': 1.6, fill: 'none', 'stroke-linecap': 'round' }));
  }
  return svg;
}

const garden = {
  id: 'garden',
  name: 'Garden',
  description: 'A flower for each day you stopped before the time was up',
  icon: 'ui/flower',
  sizes: ['2x2', '4x2'],
  default: '2x2',
  child: true,
  mount(el, ctx) {
    el.classList.add('core-garden-widget');
    let size = ctx.size;
    let count = 0;

    function draw() {
      el.textContent = '';
      el.append(widgetHead({ icon: 'ui/flower', label: t('widgets.core.garden.name', null, 'Garden') }));
      el.append(drawGarden(count, size.w >= 4));
      el.append(div('core-garden-line', count
        ? t('widgets.core.garden.count', { n: count }, 'Flowers: {n}')
        : t('widgets.core.garden.empty', null, 'Stop before your time is up and a flower grows.')));
    }

    async function load() {
      try {
        const r = await apiFetch('/api/family/trophies', { authRedirect: false });
        count = Number(r?.data?.garden) || 0;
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

export const CORE_WIDGETS = [clock, garden];
