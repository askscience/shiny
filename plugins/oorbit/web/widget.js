/**
 * widget.js: Oorbit's desktop widget (see docs/core/widgets.md for the
 * contract and widgets.json for its sizes).
 *
 *   play  2x2  the planet on its night sky, the era and the play button
 *         4x2  the same, wider: the capital's name, the era, the population,
 *              and a bar towards the next era
 *
 * The planet is drawn in CSS (no Godot, no GPU): its seas and land take the
 * planet's climate, its glow the era. Data: `GET /api/oorbit/state` (the
 * planet advanced to now, `{ planet: null }` before founding), every two
 * minutes while visible. The bar counts the era's required discoveries and
 * its monument. Play, or a tap on the card, opens the game's window.
 */
import { widgetAction, widgetMeter, widgetStylesheet } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t } from '../../js/i18n.js';

const REFRESH_MS = 120000;

/** The catalogue's eras (crates/oorbit-sim/data/catalog.toml), in order. */
const ERAS = {
  stone: 'Stone Age',
  agricultural: 'Agricultural Age',
  bronze: 'Bronze Age',
  classical: 'Classical Age',
  medieval: 'Middle Ages',
  renaissance: 'Renaissance',
  industrial: 'Industrial Age',
  electric: 'Electric Age',
  neon: 'Neon Age',
  orbital: 'Orbital Age',
};
const ERA_COUNT = Object.keys(ERAS).length;
const CLIMATES = new Set(['temperate', 'arid', 'frozen', 'oceanic']);

const w = (key, params, fallback) => t(`plugin.oorbit.widget.${key}`, params, fallback);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function eraName(id) {
  return w(`era.${id}`, null, ERAS[id] || id || '');
}

/** What the widget needs from the state view, or `{ founded: false }`. */
function summarize(view) {
  const planet = view?.planet;
  if (!planet) return { founded: false };
  const era = view.era || {};
  const known = new Set(Array.isArray(planet.known) ? planet.known : []);
  const requires = Array.isArray(era.requires) ? era.requires : [];
  const monument = (view.buildings || []).find((b) => b.id === era.monument);
  const done = requires.filter((id) => known.has(id)).length + (monument?.status === 'monument_done' ? 1 : 0);
  const total = requires.length + (era.monument ? 1 : 0);
  return {
    founded: true,
    era: era.id || '',
    number: Number(era.number || planet.era || 1),
    last: !!planet.eras_done,
    progress: planet.eras_done ? 1 : (total ? done / total : 0),
    population: Math.max(0, Math.round(Number(planet.population) || 0)),
    capital: String(view.cities?.[0]?.name || '').trim(),
    climate: CLIMATES.has(planet.climate) ? planet.climate : 'temperate',
    event: !!view.event,
  };
}

const play = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'oorbit-widget-css');
    root.classList.add('ui-widget--bleed', 'oorbit-w');
    let size = ctx.size;
    let info = null;
    let failed = false;
    let timer = 0;
    let gen = 0;

    async function load() {
      const my = ++gen;
      try {
        const res = await apiFetch('/api/oorbit/state', { authRedirect: false });
        if (my !== gen) return;
        info = summarize(res?.data);
        failed = false;
      } catch (_) {
        if (my !== gen) return;
        failed = !info;
      }
      draw();
    }

    function planetArt() {
      const sky = el('div', 'oorbit-w-sky');
      const planet = el('div', 'oorbit-w-planet');
      planet.dataset.climate = info?.climate || 'temperate';
      planet.append(el('span', 'oorbit-w-land'), el('span', 'oorbit-w-shade'));
      sky.append(planet, el('span', 'oorbit-w-ring'), el('span', 'oorbit-w-moon'));
      return sky;
    }

    function draw() {
      root.textContent = '';
      root.dataset.size = `${size.w}x${size.h}`;
      if (info?.era) root.dataset.era = info.era;
      const wide = size.w >= 4;
      root.append(planetArt());
      const scrim = el('div', 'ui-widget-scrim oorbit-w-scrim');
      const text = el('div', 'oorbit-w-text');
      text.append(el('span', 'oorbit-w-title', (wide && info?.capital) || w('title', null, 'Oorbit')));
      if (failed) {
        text.append(el('span', 'oorbit-w-sub', w('unavailable', null, 'Planet not available')));
      } else if (info && !info.founded) {
        text.append(el('span', 'oorbit-w-sub', w('found', null, 'Found your planet')));
      } else if (info) {
        text.append(el('span', 'oorbit-w-sub', eraName(info.era)));
        if (wide) {
          const facts = el('div', 'oorbit-w-facts');
          const nf = new Intl.NumberFormat(getLocale());
          facts.append(el('span', '', w('population', { n: nf.format(info.population) }, `Population ${nf.format(info.population)}`)));
          facts.append(el('span', '', w('eraOf', { n: info.number, total: ERA_COUNT }, `Era ${info.number} of ${ERA_COUNT}`)));
          text.append(facts);
          if (!info.last) {
            const bar = widgetMeter(info.progress);
            bar.classList.add('oorbit-w-meter');
            bar.title = w('nextEra', null, 'Next era');
            text.append(bar);
          }
        }
        if (info.event) {
          const dot = el('span', 'oorbit-w-event');
          dot.title = w('event', null, 'Something happened on your planet');
          dot.setAttribute('aria-label', dot.title);
          root.append(dot);
        }
      }
      scrim.append(text);
      scrim.append(widgetAction({ icon: 'ui/play', label: w('play', null, 'Play'), onClick: () => ctx.open() }));
      root.append(scrim);
    }

    function tick() {
      clearTimeout(timer);
      void load();
      timer = setTimeout(tick, REFRESH_MS);
    }

    const onClick = () => ctx.open();
    root.addEventListener('click', onClick);
    const off = ctx.onVisible((on) => { if (on) tick(); else clearTimeout(timer); });
    draw();
    if (ctx.visible()) tick(); else void load();

    return {
      resize(next) { size = next; draw(); },
      unmount() {
        gen += 1;
        clearTimeout(timer);
        timer = 0;
        off();
        root.removeEventListener?.('click', onClick);
      },
    };
  },
};

export default { play };
