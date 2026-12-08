/**
 * widget.js: Feeds' desktop widget (see web/js/widgets/widgetHost.js for
 * the contract and widgets.json for its sizes).
 *
 *   headlines  2x2  the latest titles, the source and age under each
 *              4x2  the same with the article's picture (or the feed's
 *                   icon) at the start of each row
 *              4x4  the newest article with its picture on top, the
 *                   others under it
 *
 * Data: `GET /api/feeds/items?view=all` (newest first; `feed_id=` when the
 * settings picked one feed, `config.feed`) and `GET /api/feeds` for the
 * feed names and icons. Unread titles are bold. A tap opens the article in
 * the window (`feeds:open-item`, or `window.__feedsPendingOpen` for a window
 * that mounts a moment later, as the notifications do). Reloads every five
 * minutes while visible and on a `feeds_*` assistant action. Pictures go
 * through the plugin's image proxy when its setting is on.
 */
import { widgetEmpty, widgetHead, widgetRow, widgetStylesheet, fitRows } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t } from '../../js/i18n.js';
import { formatWhen, imageSrc } from './model.js';

const REFRESH_MS = 5 * 60 * 1000;
const LIMIT = 24;

const w = (key, params, fallback) => t(`plugin.feeds.widget.${key}`, params, fallback);

/** Feeds seen by any mounted widget, for the synchronous settings menu. */
let knownFeeds = [];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** Open one article in the window (the notifications' hand-off). */
function openArticle(ctx, id) {
  window.__feedsPendingOpen = id;
  // A window already open (or its module loaded) takes it from the event.
  window.dispatchEvent(new CustomEvent('feeds:open-item', { detail: { item_id: id } }));
  ctx.open();
}

const headlines = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'feeds-widget-css');
    root.classList.add('feeds-w');
    let size = ctx.size;
    let items = [];
    let proxy = true;
    let state = 'loading'; // loading | ready | failed
    let timer = 0;
    let gen = 0;

    async function load() {
      const my = ++gen;
      const params = new URLSearchParams({ view: 'all', limit: String(LIMIT) });
      const feed = ctx.config.feed || '';
      if (feed) params.set('feed_id', feed);
      try {
        const [list, overview] = await Promise.all([
          apiFetch(`/api/feeds/items?${params}`, { authRedirect: false }),
          apiFetch('/api/feeds', { authRedirect: false }).catch(() => null),
        ]);
        if (my !== gen) return;
        items = list?.data?.items || [];
        if (overview?.data) {
          knownFeeds = overview.data.feeds || [];
          proxy = overview.data.settings?.proxy_images !== false;
        }
        state = 'ready';
      } catch (_) {
        if (my !== gen) return;
        if (state !== 'ready') state = 'failed';
      }
      draw();
    }

    function feedOf(it) {
      return knownFeeds.find((f) => f.feed_id === it.feed_id) || null;
    }

    function sourceLine(it, now, locale) {
      const source = feedOf(it)?.title || it.feed_title || '';
      const when = formatWhen(it.published_at || it.sort_at, locale, now);
      return [source, when].filter(Boolean).join(' · ');
    }

    function titleOf(it) {
      return it.title || t('plugin.feeds.untitled', null, 'Untitled');
    }

    /** 2x2: the title on up to two lines, the source under it. */
    function item(it, now, locale) {
      const b = el('button', `feeds-w-item${it.read ? '' : ' is-unread'}`);
      b.type = 'button';
      b.title = titleOf(it);
      b.append(el('span', 'feeds-w-title', titleOf(it)), el('span', 'feeds-w-source', sourceLine(it, now, locale)));
      b.addEventListener('click', (e) => { e.stopPropagation(); openArticle(ctx, it.item_id); });
      return b;
    }

    /** 4x2, 4x4: a row with the picture or the feed's icon. */
    function row(it, now, locale) {
      const pic = it.image || feedOf(it)?.icon_url || it.feed_icon || '';
      const r = widgetRow({
        art: pic ? imageSrc(pic, proxy) : null,
        icon: 'ui/broadcast',
        title: titleOf(it),
        subtitle: sourceLine(it, now, locale),
        onClick: () => openArticle(ctx, it.item_id),
        className: `feeds-w-row${it.read ? '' : ' is-unread'}`,
      });
      r.title = titleOf(it);
      return r;
    }

    /** 4x4: the newest article with its picture. */
    function hero(it, now, locale) {
      const b = el('button', `feeds-w-hero${it.read ? '' : ' is-unread'}`);
      b.type = 'button';
      b.title = titleOf(it);
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.src = imageSrc(it.image, proxy);
      img.onerror = () => { b.classList.add('is-bare'); img.remove(); };
      const scrim = el('span', 'feeds-w-hero-text ui-widget-scrim');
      scrim.append(el('span', 'feeds-w-title', titleOf(it)), el('span', 'feeds-w-source', sourceLine(it, now, locale)));
      b.append(img, scrim);
      b.addEventListener('click', (e) => { e.stopPropagation(); openArticle(ctx, it.item_id); });
      return b;
    }

    function draw() {
      root.textContent = '';
      root.dataset.size = `${size.w}x${size.h}`;
      const feedId = ctx.config.feed || '';
      const feed = feedId ? knownFeeds.find((f) => f.feed_id === feedId) : null;
      root.append(widgetHead({ icon: 'ui/broadcast', label: feed?.title || w('headlines.name', null, 'Headlines') }));
      if (state === 'loading') return;
      if (state === 'failed' || !items.length) {
        root.append(widgetEmpty({
          icon: 'ui/broadcast',
          text: state === 'failed'
            ? w('unavailable', null, 'Feeds not available')
            : w('empty', null, 'No headlines yet'),
          action: state === 'failed' ? null : { label: w('openFeeds', null, 'Open Feeds'), onClick: () => ctx.open() },
        }));
        return;
      }
      const now = Date.now();
      const locale = getLocale();
      const list = el('div', 'feeds-w-list');
      if (size.w < 4) {
        for (const it of items) list.append(item(it, now, locale));
        root.append(list);
        fitRows(list);
        return;
      }
      let rest = items;
      if (size.h >= 4 && items[0]?.image) {
        root.append(hero(items[0], now, locale));
        rest = items.slice(1);
      }
      for (const it of rest) list.append(row(it, now, locale));
      if (rest.length) {
        root.append(list);
        fitRows(list);
      }
    }

    function tick() {
      clearTimeout(timer);
      void load();
      timer = setTimeout(tick, REFRESH_MS);
    }

    const onAgent = (e) => {
      if ((e.detail || []).some((a) => /^feeds_/.test(a?.action || '')) && ctx.visible()) void load();
    };
    const onConfig = () => void load();
    window.addEventListener('agent:actions', onAgent);
    window.addEventListener('feeds-widget:config', onConfig);
    const off = ctx.onVisible((on) => { if (on) tick(); else clearTimeout(timer); });
    draw();
    if (ctx.visible()) tick(); else void load();

    return {
      resize(next) { size = next; draw(); },
      unmount() {
        gen += 1;
        clearTimeout(timer);
        off();
        window.removeEventListener('agent:actions', onAgent);
        window.removeEventListener('feeds-widget:config', onConfig);
      },
    };
  },

  settings(ctx) {
    const current = ctx.config.feed || '';
    const pick = (feed) => () => {
      ctx.setConfig({ feed });
      window.dispatchEvent(new CustomEvent('feeds-widget:config'));
    };
    return [
      { label: w('allFeeds', null, 'All feeds'), checked: !current, onClick: pick('') },
      ...knownFeeds.map((f) => ({ label: f.title || f.url, checked: current === f.feed_id, onClick: pick(f.feed_id) })),
    ];
  },
};

export default { headlines };
