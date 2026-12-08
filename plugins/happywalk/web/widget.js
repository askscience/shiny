/**
 * widget.js: Happy Walk's desktop widget (see docs/core/widgets.md for the
 * contract and widgets.json for its sizes).
 *
 *   play  2x2  a view of the city full bleed, the case count over it and
 *              the play button
 *         4x2  the same, wider: the city's name and three numbers (cases
 *              solved, level, money earned)
 *
 * The game keeps how far the player has come in localStorage, per profile
 * (`happywalk.progress.<profile id>`, written by host.js: `{ case, solved,
 * failed, money }`) and the city's name beside it (`happywalk.city.<id>`).
 * The widget reads them, again on `storage` (the game's frame writes them)
 * and every half minute while visible. Play, or a tap on the card, opens the
 * game's window. No server call, no GPU.
 */
import { widgetAction, widgetStylesheet } from '../../ui/index.js';
import { t } from '../../js/i18n.js';

const REFRESH_MS = 30000;

const w = (key, params, fallback) => t(`plugin.happywalk.widget.${key}`, params, fallback);

function artUrl() {
  try {
    const here = new URL(import.meta.url);
    const url = new URL('./widget-art.webp', here);
    url.search = here.search;
    return url.href;
  } catch (_) {
    return '/plugins/happywalk/widget-art.webp';
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function stored(key) {
  try { return window.localStorage.getItem(key); } catch (_) { return null; }
}

/** The keys host.js writes: suffixed with the profile id when there is one. */
function profileKey(base) {
  let id = null;
  try { id = JSON.parse(stored('traveler') || 'null')?.id; } catch (_) { /* none */ }
  return id ? `${base}.${id}` : base;
}

/** `{ progress: {case, solved, failed, money} | null, city }` as kept by the game. */
function readSave() {
  let progress = null;
  try {
    const raw = JSON.parse(stored(profileKey('happywalk.progress')) || 'null');
    if (raw && typeof raw === 'object') {
      const n = (v) => Math.max(0, Math.floor(Number(v) || 0));
      progress = { case: n(raw.case), solved: n(raw.solved), failed: n(raw.failed), money: n(raw.money) };
    }
  } catch (_) { /* a broken save reads as none */ }
  const city = String(stored(profileKey('happywalk.city')) || '').trim();
  return { progress, city };
}

/** The level of the next case: one up every two solved (mystery.rs). */
function level(progress) {
  return Math.min(8, 1 + Math.floor((progress?.solved || 0) / 2));
}

const play = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'happywalk-widget-css');
    root.classList.add('ui-widget--bleed', 'happywalk-w');
    let size = ctx.size;
    let save = readSave();
    let timer = 0;
    let last = '';

    function stat(value, label) {
      const box = el('span', 'happywalk-w-stat');
      box.append(el('span', 'happywalk-w-stat-value', String(value)), el('span', 'happywalk-w-stat-label', label));
      return box;
    }

    function draw() {
      root.textContent = '';
      root.dataset.size = `${size.w}x${size.h}`;
      const wide = size.w >= 4;
      const { progress, city } = save;
      const started = !!progress && (progress.case > 0 || progress.solved > 0 || progress.failed > 0);

      const art = el('div', 'happywalk-w-art');
      const img = document.createElement('img');
      img.alt = '';
      img.src = artUrl();
      img.onerror = () => { img.remove(); art.classList.add('is-empty'); };
      art.append(img);
      root.append(art);

      const scrim = el('div', 'ui-widget-scrim happywalk-w-scrim');
      const text = el('div', 'happywalk-w-text');
      text.append(el('span', 'happywalk-w-title', w('title', null, 'Happy Walk')));
      let line;
      if (!started) line = w('firstCase', null, 'A client is waiting at the office');
      else if (wide && city) line = w('inCity', { city }, `In ${city}`);
      else line = w('nextCase', { n: Math.max(1, progress.case + 1) }, `Case ${Math.max(1, progress.case + 1)}`);
      text.append(el('span', 'happywalk-w-sub', line));
      if (wide && started) {
        const stats = el('div', 'happywalk-w-stats');
        stats.append(
          stat(progress.solved, w('solved', null, 'Solved')),
          stat(level(progress), w('level', null, 'Level')),
          stat(`${progress.money} €`, w('earned', null, 'Earned')),
        );
        text.append(stats);
      }
      scrim.append(text);
      scrim.append(widgetAction({ icon: 'ui/play', label: w('play', null, 'Play'), onClick: () => ctx.open() }));
      root.append(scrim);
    }

    function refresh() {
      const next = readSave();
      const key = JSON.stringify(next);
      if (key === last) return;
      last = key;
      save = next;
      draw();
    }

    function tick() {
      clearTimeout(timer);
      refresh();
      timer = setTimeout(tick, REFRESH_MS);
    }

    const onStorage = (e) => {
      if (!e?.key || /^happywalk\.(progress|city)/.test(e.key)) refresh();
    };
    const onClick = () => ctx.open();
    window.addEventListener('storage', onStorage);
    root.addEventListener('click', onClick);
    const off = ctx.onVisible((on) => { if (on) tick(); else clearTimeout(timer); });
    last = JSON.stringify(save);
    draw();
    if (ctx.visible()) timer = setTimeout(tick, REFRESH_MS);

    return {
      resize(next) { size = next; draw(); },
      unmount() {
        clearTimeout(timer);
        timer = 0;
        off();
        window.removeEventListener('storage', onStorage);
        root.removeEventListener?.('click', onClick);
      },
    };
  },
};

export default { play };
