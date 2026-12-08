/**
 * widget.js — the Videos plugin's desktop widget, "Continue watching" (see
 * docs/window.md, Widget, and web/js/widgets/widgetHost.js for the contract).
 *
 * It reads GET /api/videos/videos?view=continue (library videos, opened
 * files, YouTube and Discover rows stopped halfway, newest first). 2x2: the
 * first one's thumbnail full-bleed with its title, a progress bar and play;
 * 4x2: the same on the left and the next two as small rows on the right.
 * Play (or a row) opens the window with `{ play: <id> }`, which the window
 * takes as a hand-off and plays from where it stopped. With nothing to
 * continue: an empty state that opens Videos.
 */
import { icon, iconButton, widgetHead, widgetMeter, widgetEmpty } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t } from '../../js/i18n.js';

const m = (key, params, fallback) => t(`plugin.videos.${key}`, params, fallback);
const w = (key, params, fallback) => m(`widget.${key}`, params, fallback);

function ensureStylesheet() {
  const id = 'videos-widget-css';
  let href = '/plugins/videos/widget.css';
  try {
    const here = new URL(import.meta.url);
    const url = new URL('./widget.css', here);
    url.search = here.search;
    href = url.href;
  } catch (_) { /* the plain path */ }
  const old = document.getElementById(id);
  if (old && old.getAttribute('href') === href) return;
  old?.remove();
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = href;
  document.head.appendChild(link);
}

function div(className, text) {
  const el = document.createElement('div');
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function titleOf(v) {
  if (v.title) return v.title;
  if (v.show && v.episode) return m('meta.episode', { n: v.episode }, `Episode ${v.episode}`);
  return m('unknown.title', null, 'Untitled');
}

function subOf(v) {
  if (v.show) {
    const ep = v.season && v.episode ? `S${String(v.season).padStart(2, '0')}E${String(v.episode).padStart(2, '0')}` : '';
    return [v.show, ep].filter(Boolean).join(' · ');
  }
  return v.author || '';
}

const fraction = (v) => (v.duration_ms > 0 && v.resume_ms > 0 ? Math.min(1, v.resume_ms / v.duration_ms) : 0);

function minutesLeft(v) {
  if (!(v.duration_ms > 0)) return '';
  const n = Math.max(1, Math.round((v.duration_ms - (v.resume_ms || 0)) / 60000));
  return w('left', { n }, `${n} min left`);
}

function thumb(v, className) {
  const box = div(`videos-w-thumb ${className || ''}`);
  const src = v.thumb_url || v.artwork_url || v.artwork || '';
  const fallback = () => { box.classList.add('is-empty'); box.append(icon('ui/video', { size: 28 })); };
  if (src) {
    const img = document.createElement('img');
    img.alt = '';
    img.src = src;
    img.onerror = () => { img.remove(); fallback(); };
    box.append(img);
  } else {
    fallback();
  }
  return box;
}

const continueWidget = {
  mount(el, ctx) {
    ensureStylesheet();
    let size = ctx.size;
    let items = null;      // null until the first answer
    let loading = false;

    const play = (v) => ctx.open({ play: v.id });

    function playBtn(v) {
      const b = iconButton({
        icon: 'ui/play',
        label: m('action.play', null, 'Play'),
        className: 'videos-w-play',
        iconSize: 20,
        onClick: (e) => { e.stopPropagation(); play(v); },
      });
      return b;
    }

    function hero(v) {
      const box = div('videos-w-hero');
      box.append(thumb(v, 'is-bleed'));
      const scrim = div('ui-widget-scrim videos-w-scrim');
      scrim.append(widgetHead({ icon: 'ui/history', label: m('view.continue', null, 'Continue watching') }));
      const row = div('videos-w-scrim-row');
      const text = div('videos-w-text');
      const title = div('videos-w-title', titleOf(v));
      title.title = titleOf(v);
      text.append(title);
      const sub = [subOf(v), minutesLeft(v)].filter(Boolean).join(' · ');
      if (sub) text.append(div('videos-w-sub', sub));
      row.append(text, playBtn(v));
      scrim.append(row, widgetMeter(fraction(v)));
      box.append(scrim);
      return box;
    }

    function smallRow(v) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'videos-w-row';
      row.title = titleOf(v);
      row.setAttribute('aria-label', `${m('action.play', null, 'Play')}: ${titleOf(v)}`);
      const art = thumb(v, 'is-small');
      const meter = widgetMeter(fraction(v));
      meter.classList.add('videos-w-row-meter');
      art.append(meter);
      const text = div('videos-w-row-text');
      text.append(div('videos-w-row-title', titleOf(v)));
      row.append(art, text);
      row.addEventListener('click', (e) => { e.stopPropagation(); play(v); });
      return row;
    }

    function draw() {
      el.textContent = '';
      el.classList.add('videos-w');
      el.dataset.size = `${size.w}x${size.h}`;
      if (items === null) return;
      if (!items.length) {
        el.classList.remove('ui-widget--bleed');
        el.append(widgetEmpty({
          icon: 'ui/video',
          text: m('empty.continue', null, 'Nothing to continue'),
          action: { label: w('open', null, 'Open Videos'), onClick: () => ctx.open({}) },
        }));
        return;
      }
      el.classList.add('ui-widget--bleed');
      const wide = size.w >= 4 && items.length > 1;
      el.classList.toggle('is-split', wide);
      el.append(hero(items[0]));
      if (wide) {
        const side = div('videos-w-side');
        for (const v of items.slice(1, 3)) side.append(smallRow(v));
        el.append(side);
      }
    }

    /** Progress only moves while the window plays (and covers the desktop):
     *  reading again whenever the widget comes back on screen is enough. */
    async function refresh() {
      if (loading) return;
      loading = true;
      try {
        const res = await apiFetch('/api/videos/videos?view=continue&limit=3');
        const data = res?.data ?? res;
        items = (data?.videos || []).filter((v) => v && v.id);
      } catch (_) {
        if (items === null) items = [];
      }
      loading = false;
      draw();
    }

    el.addEventListener('click', () => ctx.open({}));
    const off = ctx.onVisible((on) => { if (on) void refresh(); });
    draw();
    void refresh();

    return {
      resize(next) { size = next; draw(); },
      unmount() { off(); },
    };
  },
};

export default { continue: continueWidget };
