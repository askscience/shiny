/**
 * widget.js: Photos' desktop widget (see web/js/widgets/widgetHost.js for
 * the contract and widgets.json for its sizes).
 *
 *   frame  2x2  the photo full-bleed, nothing over it
 *          4x2  the photo with the date (or "3 years ago") at the bottom
 *          4x4  the same with where the photos come from above the date
 *
 * A slideshow of the user's photos (not videos), shuffled, crossfading
 * every `config.interval` seconds (10 by default) only while the desktop is
 * visible. The settings pick where they come from (`config.source`):
 *   all    the newest 500 photos (the default)
 *   day    taken on this day in past years (`day=MM-DD&to=<last year>`);
 *          a day with none falls back to all photos
 *   album  one album (`config.album`)
 * Data: `GET /api/photos/items` (the compact listing) and
 * `GET /api/photos/albums` for the settings, refreshed every 30 minutes
 * while visible and on a `photos_*` assistant action. A tap opens the photo
 * in the Photos viewer (`{ photo, album? }` hand-off).
 */
import { widgetEmpty, widgetHead, widgetStylesheet } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t } from '../../js/i18n.js';

const REFRESH_MS = 30 * 60000;
const DEFAULT_INTERVAL = 10;
const INTERVALS = [5, 10, 30, 60, 300];
const DECK_LIMIT = 500;
const FADE_MS = 900;
/* The compact listing: [id, taken_ts, kind, favourite, duration, version]. */
const ID = 0;
const TS = 1;
const VER = 5;

/** Albums seen by any mounted widget, for the synchronous settings menu. */
let knownAlbums = [];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

/** Taken times are wall clock stored as UTC: read them back in UTC. */
function takenDate(ts) {
  return new Date(Number(ts) * 1000);
}

function dateText(ts) {
  const d = takenDate(ts);
  try {
    return new Intl.DateTimeFormat(getLocale(), { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(d);
  } catch (_) {
    return d.toISOString().slice(0, 10);
  }
}

function yearsAgo(ts, now) {
  const n = now.getFullYear() - takenDate(ts).getUTCFullYear();
  try {
    return new Intl.RelativeTimeFormat(getLocale(), { numeric: 'auto' }).format(-n, 'year');
  } catch (_) {
    return String(takenDate(ts).getUTCFullYear());
  }
}

function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function thumbUrl(it, size) {
  return `/api/photos/thumb/${it[ID]}?size=${size}&v=${encodeURIComponent(it[VER] || '')}`;
}

async function fetchItems(params) {
  const qs = new URLSearchParams({ kind: 'photo', limit: String(DECK_LIMIT), ...params });
  const res = await apiFetch(`/api/photos/items?${qs}`, { authRedirect: false });
  return res?.data?.items || [];
}

async function fetchAlbums() {
  const res = await apiFetch('/api/photos/albums', { authRedirect: false });
  knownAlbums = res?.data?.albums || [];
  return knownAlbums;
}

function intervalOf(config) {
  const n = Number(config.interval);
  return INTERVALS.includes(n) ? n : DEFAULT_INTERVAL;
}

const frame = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'photos-widget-css');
    root.classList.add('photos-w');
    let size = ctx.size;
    let deck = [];
    let index = 0;
    let used = 'all';      // the source the deck really came from
    let albumName = '';
    let loaded = false;
    let failed = false;
    let gen = 0;
    let shown = 0;         // bumps on every picture asked for
    let stage = null;
    let caption = null;
    let slideTimer = 0;
    let refreshTimer = 0;
    const fades = new Set();

    async function load() {
      const my = ++gen;
      const source = ctx.config.source || 'all';
      const now = new Date();
      try {
        let list = [];
        used = source;
        albumName = '';
        if (source === 'album' && ctx.config.album != null) {
          const [items, albums] = await Promise.all([
            fetchItems({ album_id: String(ctx.config.album) }),
            fetchAlbums().catch(() => knownAlbums),
          ]);
          list = items;
          albumName = albums.find((a) => a.id === Number(ctx.config.album))?.name || '';
        } else if (source === 'day') {
          const md = `${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
          const items = await fetchItems({ day: md, to: String(now.getFullYear() - 1) });
          // An older server ignores `day`: keep only this day of past years.
          list = items.filter((it) => {
            const d = takenDate(it[TS]);
            return d.getUTCFullYear() < now.getFullYear() && `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` === md;
          });
        } else {
          used = 'all';
        }
        if (!list.length) {
          if (used !== 'all') used = 'all';
          list = await fetchItems({});
        }
        if (my !== gen) return;
        deck = shuffle(list);
        index = 0;
        failed = false;
      } catch (_) {
        if (my !== gen) return;
        failed = !loaded;
      }
      loaded = true;
      draw();
    }

    function open() {
      const it = deck[index];
      if (!it) { ctx.open(); return; }
      const args = { photo: it[ID] };
      if (used === 'album') args.album = Number(ctx.config.album);
      ctx.open(args);
    }

    function setCaption() {
      if (!caption) return;
      const it = deck[index];
      caption.textContent = '';
      if (!it) return;
      if (size.h >= 4) {
        const label = used === 'day'
          ? t('plugin.photos.widget.onThisDay', null, 'On this day')
          : used === 'album' ? albumName : t('plugin.photos.widget.frame.name', null, 'Photo frame');
        if (label) caption.append(widgetHead({ icon: used === 'day' ? 'ui/history' : 'ui/image', label }));
      }
      const line = el('span', 'photos-w-date', used === 'day' ? yearsAgo(it[TS], new Date()) : dateText(it[TS]));
      if (used === 'day') line.title = dateText(it[TS]);
      caption.append(line);
    }

    /** Put deck[i] on the stage; `fade` crossfades over the one there. */
    function show(i, { fade = false } = {}) {
      const it = deck[i];
      if (!it || !stage) return;
      const my = ++shown;
      const img = document.createElement('img');
      img.className = 'photos-w-img';
      img.alt = '';
      img.decoding = 'async';
      img.draggable = false;
      img.onload = () => {
        if (my !== shown || !stage) return;
        const old = [...stage.children].filter((c) => c.classList.contains('photos-w-img'));
        if (fade && old.length) {
          img.classList.add('is-fading');
          stage.append(img);
          const id = setTimeout(() => {
            fades.delete(id);
            for (const o of old) o.remove();
            img.classList.remove('is-fading');
          }, FADE_MS + 50);
          fades.add(id);
        } else {
          for (const o of old) o.remove();
          stage.append(img);
        }
        setCaption();
      };
      img.onerror = () => {
        if (my !== shown) return;
        // A file gone or not readable: drop it and go on.
        deck.splice(i, 1);
        if (!deck.length) { draw(); return; }
        index = i % deck.length;
        show(index, { fade });
      };
      img.src = thumbUrl(it, size.w >= 4 || size.h >= 4 ? 1024 : 512);
    }

    function schedule() {
      clearTimeout(slideTimer);
      slideTimer = 0;
      if (!ctx.visible() || deck.length < 2) return;
      slideTimer = setTimeout(() => {
        index = (index + 1) % deck.length;
        show(index, { fade: true });
        schedule();
      }, intervalOf(ctx.config) * 1000);
    }

    function draw() {
      root.textContent = '';
      stage = null;
      caption = null;
      root.dataset.size = `${size.w}x${size.h}`;
      if (!loaded || failed || !deck.length) {
        root.classList.remove('ui-widget--bleed');
        root.append(widgetHead({ icon: 'ui/image', label: t('plugin.photos.widget.frame.name', null, 'Photo frame') }));
        if (loaded) {
          root.append(widgetEmpty({
            icon: 'ui/image',
            text: failed
              ? t('plugin.photos.widget.unavailable', null, 'Photos not available')
              : t('plugin.photos.widget.empty', null, 'No photos yet'),
            action: failed ? null : { label: t('plugin.photos.widget.openPhotos', null, 'Open Photos'), onClick: () => ctx.open() },
          }));
        }
        clearTimeout(slideTimer);
        return;
      }
      root.classList.add('ui-widget--bleed');
      stage = el('button', 'photos-w-stage');
      stage.type = 'button';
      stage.title = t('plugin.photos.widget.openInPhotos', null, 'Open in Photos');
      stage.setAttribute('aria-label', stage.title);
      stage.addEventListener('click', (e) => {
        e.stopPropagation();
        open();
      });
      root.append(stage);
      if (size.w >= 4) {
        caption = el('div', 'ui-widget-scrim photos-w-caption');
        root.append(caption);
      }
      show(index);
      schedule();
    }

    let lastLoad = 0;
    function refresh() {
      clearTimeout(refreshTimer);
      lastLoad = Date.now();
      void load();
      refreshTimer = setTimeout(refresh, REFRESH_MS);
    }

    /** Back on screen: the same deck if it is fresh, the slideshow goes on. */
    function resume() {
      const age = Date.now() - lastLoad;
      if (!loaded || age >= REFRESH_MS) { refresh(); return; }
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(refresh, REFRESH_MS - age);
      schedule();
    }

    const onAgent = (e) => {
      if ((e.detail || []).some((a) => /^photos_/.test(a?.action || '')) && ctx.visible()) void load();
    };
    const onConfig = () => void load();
    window.addEventListener('agent:actions', onAgent);
    window.addEventListener('photos-widget:config', onConfig);
    const off = ctx.onVisible((on) => {
      if (on) { resume(); return; }
      clearTimeout(refreshTimer);
      clearTimeout(slideTimer);
    });
    draw();
    if (ctx.visible()) refresh(); else void load();
    void fetchAlbums().catch(() => {});

    return {
      resize(next) {
        const before = size;
        size = next;
        if (before.w !== next.w || before.h !== next.h) draw();
      },
      unmount() {
        gen += 1;
        shown += 1;
        clearTimeout(slideTimer);
        clearTimeout(refreshTimer);
        for (const id of fades) clearTimeout(id);
        fades.clear();
        off();
        window.removeEventListener('agent:actions', onAgent);
        window.removeEventListener('photos-widget:config', onConfig);
        stage = null;
      },
    };
  },

  settings(ctx) {
    const source = ctx.config.source || 'all';
    const every = intervalOf(ctx.config);
    const set = (patch) => () => {
      ctx.setConfig(patch);
      window.dispatchEvent(new CustomEvent('photos-widget:config'));
    };
    const items = [
      { label: t('plugin.photos.widget.sourceAll', null, 'All photos'), checked: source === 'all', onClick: set({ source: 'all' }) },
      { label: t('plugin.photos.widget.sourceDay', null, 'This day in past years'), checked: source === 'day', onClick: set({ source: 'day' }) },
    ];
    if (knownAlbums.length) {
      items.push({
        type: 'submenu',
        label: t('plugin.photos.widget.sourceAlbum', null, 'Album'),
        checked: source === 'album',
        items: knownAlbums.map((a) => ({
          type: 'item',
          label: a.name,
          checked: source === 'album' && Number(ctx.config.album) === a.id,
          onClick: set({ source: 'album', album: a.id }),
        })),
      });
    }
    items.push({ type: 'separator' });
    items.push({
      type: 'submenu',
      label: t('plugin.photos.widget.interval', null, 'Change every'),
      items: INTERVALS.map((s) => ({
        type: 'item',
        label: s < 60
          ? t('plugin.photos.widget.seconds', { n: s }, `${s} seconds`)
          : s === 60
            ? t('plugin.photos.widget.minute', null, '1 minute')
            : t('plugin.photos.widget.minutes', { n: s / 60 }, `${s / 60} minutes`),
        checked: every === s,
        onClick: set({ interval: s }),
      })),
    });
    return items;
  },
};

export default { frame };
