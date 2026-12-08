/**
 * widget.js: the Browser's desktop widget (see web/js/widgets/widgetHost.js
 * for the contract and widgets.json for its sizes).
 *
 *   bookmarks  2x2  six bookmark tiles (three by two)
 *              4x2  the search field, then six tiles in a row
 *              4x3  the search field, then twelve tiles (six by two)
 *
 * Each tile is the site's own `/favicon.ico` (as the start page draws them,
 * no third-party icon service) over its initials, with the page's name
 * under it; a tap opens the page in the browser (`{ url }`, the desktop
 * search's hand-off). The search field hands what was typed to the window
 * (`{ query }`): the address bar's route makes it a search with the user's
 * engine, or opens it when it is an address. Data:
 * `GET /api/browser/bookmarks` (newest first), reloaded every 10 minutes
 * while visible, on `browser:bookmarks-changed` (the window's star) and on a
 * `browser_bookmark*` assistant action.
 */
import { searchBar, widgetEmpty, widgetHead, widgetTiles, widgetStylesheet } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t } from '../../js/i18n.js';

const REFRESH_MS = 10 * 60 * 1000;

/** Columns and rows of tiles, and whether the search shows, per size. */
const LAYOUT = {
  '2x2': { columns: 3, rows: 2, search: false },
  '4x2': { columns: 6, rows: 1, search: true },
  '4x3': { columns: 6, rows: 2, search: true },
};

const w = (key, params, fallback) => t(`plugin.browser.widget.${key}`, params, fallback);

/** The site's own icon, or '' for anything but a web page. */
export function faviconFor(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return `${parsed.origin}/favicon.ico`;
  } catch (_) {
    return '';
  }
}

/** The bookmark's name: its title, else the host without `www.`. */
export function bookmarkName(b) {
  const title = String(b?.title || '').trim();
  if (title && title !== b?.url) return title;
  try {
    return new URL(b.url).hostname.replace(/^www\./, '');
  } catch (_) {
    return String(b?.url || '');
  }
}

function layoutFor(size) {
  return LAYOUT[`${size.w}x${size.h}`] || (size.w >= 4 ? (size.h >= 3 ? LAYOUT['4x3'] : LAYOUT['4x2']) : LAYOUT['2x2']);
}

const bookmarks = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'browser-widget-css');
    root.classList.add('browser-w');
    let size = ctx.size;
    let marks = [];
    let state = 'loading'; // loading | ready | failed
    let timer = 0;
    let gen = 0;

    async function load() {
      const my = ++gen;
      try {
        const res = await apiFetch('/api/browser/bookmarks?limit=24', { authRedirect: false });
        if (my !== gen) return;
        marks = (res?.data?.bookmarks || []).filter((b) => /^https?:\/\//i.test(String(b?.url || '')));
        state = 'ready';
      } catch (_) {
        if (my !== gen) return;
        if (state !== 'ready') state = 'failed';
      }
      draw();
    }

    function search() {
      const box = searchBar({
        placeholder: w('search', null, 'Search the web'),
        label: w('search', null, 'Search the web'),
      });
      box.classList.add('browser-w-search');
      const field = box.input;
      // Keys stay in the field (no desktop shortcuts while typing).
      field.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key !== 'Enter' || e.isComposing) return;
        const query = String(field.value || '').trim();
        if (!query) return;
        e.preventDefault();
        field.value = '';
        ctx.open({ query });
      });
      field.addEventListener('pointerdown', (e) => e.stopPropagation());
      return box;
    }

    let bar = null;

    function draw() {
      root.dataset.size = `${size.w}x${size.h}`;
      const layout = layoutFor(size);
      if (layout.search) {
        // A reload keeps the field (and what is being typed in it).
        bar ||= search();
        while (root.lastChild && root.lastChild !== bar) root.lastChild.remove();
        if (bar.parentNode !== root) {
          root.textContent = '';
          root.append(bar);
        }
      } else {
        bar = null;
        root.textContent = '';
        root.append(widgetHead({ icon: 'ui/star', label: w('bookmarks.name', null, 'Bookmarks') }));
      }
      if (state === 'loading') return;
      if (state === 'failed' || !marks.length) {
        root.append(widgetEmpty({
          icon: 'ui/star',
          text: state === 'failed'
            ? w('unavailable', null, 'Bookmarks not available')
            : w('empty', null, 'No bookmarks yet'),
          action: state === 'failed' || layout.search ? null : { label: w('openBrowser', null, 'Open Browser'), onClick: () => ctx.open() },
        }));
        return;
      }
      const grid = widgetTiles(marks.slice(0, layout.columns * layout.rows).map((b) => ({
        art: faviconFor(b.url) || null,
        text: bookmarkName(b),
        label: bookmarkName(b),
        onClick: () => ctx.open({ url: b.url }),
      })), { columns: layout.columns });
      grid.classList.add('browser-w-tiles');
      root.append(grid);
    }

    function tick() {
      clearTimeout(timer);
      void load();
      timer = setTimeout(tick, REFRESH_MS);
    }

    const onChanged = () => { if (ctx.visible()) void load(); };
    const onAgent = (e) => {
      if ((e.detail || []).some((a) => /^browser_bookmark/.test(a?.action || ''))) onChanged();
    };
    window.addEventListener('browser:bookmarks-changed', onChanged);
    window.addEventListener('agent:actions', onAgent);
    const off = ctx.onVisible((on) => { if (on) tick(); else clearTimeout(timer); });
    draw();
    if (ctx.visible()) tick(); else void load();

    return {
      resize(next) { size = next; draw(); },
      unmount() {
        gen += 1;
        clearTimeout(timer);
        off();
        window.removeEventListener('browser:bookmarks-changed', onChanged);
        window.removeEventListener('agent:actions', onAgent);
      },
    };
  },
};

export default { bookmarks };
