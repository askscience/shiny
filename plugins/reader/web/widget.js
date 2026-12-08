/**
 * widget.js: Reader's desktop widget (see web/js/widgets/widgetHost.js for
 * the contract and widgets.json for its sizes).
 *
 *   reading  2x2  the cover with the continue button beside it, the title,
 *                 how far you got (a meter and the percentage)
 *            4x2  the cover at full height, the title, the authors, the
 *                 meter with the percentage, the continue button
 *
 * The book is the one opened last among those started and not finished
 * (`GET /api/reader/library?filter=reading`, which comes most recently
 * opened first). Continue, or a tap on the cover or the title, opens it in
 * the window where it was left (`{ book }` hand-off: the window reopens the
 * saved position). Reloads every five minutes while visible and on a
 * `reader_*` assistant action; while the window reads, `reader:position`
 * moves the meter.
 */
import { widgetAction, widgetEmpty, widgetHead, widgetMeter, widgetStylesheet } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t } from '../../js/i18n.js';
import { hueFor, initials } from './model.js';

const REFRESH_MS = 300000;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function titleOf(b) {
  return b?.title || b?.file_name || t('plugin.reader.untitled', null, 'Untitled');
}

function percentText(p) {
  const v = Math.min(1, Math.max(0, Number(p) || 0));
  try {
    return new Intl.NumberFormat(getLocale(), { style: 'percent', maximumFractionDigits: 0 }).format(v);
  } catch (_) {
    return `${Math.round(v * 100)}%`;
  }
}

/** A book cover, or a coloured one with the initials (as the library draws it). */
function cover(b, onClick) {
  const box = el('button', 'reader-w-cover');
  box.type = 'button';
  box.setAttribute('aria-label', titleOf(b));
  box.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
  });
  const placeholder = () => {
    box.textContent = '';
    box.classList.add('is-placeholder');
    box.style.setProperty('--cover-hue', String(hueFor(titleOf(b))));
    box.append(el('span', 'reader-w-initials', initials(titleOf(b))));
  };
  if (b.cover_url) {
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = b.cover_url;
    img.onerror = placeholder;
    box.append(img);
  } else {
    placeholder();
  }
  return box;
}

const reading = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'reader-widget-css');
    root.classList.add('reader-w');
    let size = ctx.size;
    let book = null;
    let loaded = false;
    let failed = false;
    let timer = 0;
    let gen = 0;
    let meter = null;
    let pctEl = null;

    async function load() {
      const my = ++gen;
      try {
        const res = await apiFetch('/api/reader/library?filter=reading', { authRedirect: false });
        if (my !== gen) return;
        const books = (res?.data?.books || []).filter((b) => !b.missing);
        book = books[0] || null;
        failed = false;
      } catch (_) {
        if (my !== gen) return;
        failed = !loaded;
      }
      loaded = true;
      draw();
    }

    const go = () => { if (book) ctx.open({ book: book.book_id }); };

    function progressRow() {
      const row = el('div', 'reader-w-progress');
      meter = widgetMeter(book.progress);
      pctEl = el('span', 'reader-w-pct', percentText(book.progress));
      row.append(meter, pctEl);
      return row;
    }

    function draw() {
      root.textContent = '';
      meter = null;
      pctEl = null;
      root.dataset.size = `${size.w}x${size.h}`;
      const label = t('plugin.reader.widget.reading.name', null, 'Reading');
      if (!loaded || failed || !book) {
        root.append(widgetHead({ icon: 'ui/doc', label }));
        if (!loaded) return;
        root.append(widgetEmpty({
          icon: 'ui/doc',
          text: failed
            ? t('plugin.reader.widget.unavailable', null, 'Reader not available')
            : t('plugin.reader.widget.empty', null, 'No book in progress'),
          action: failed ? null : { label: t('plugin.reader.widget.openLibrary', null, 'Open the library'), onClick: () => ctx.open() },
        }));
        return;
      }
      const action = widgetAction({ icon: 'ui/play', label: t('plugin.reader.widget.continue', null, 'Continue reading'), onClick: go });
      const title = el('button', 'reader-w-title', titleOf(book));
      title.type = 'button';
      title.title = titleOf(book);
      title.addEventListener('click', (e) => { e.stopPropagation(); go(); });
      const authors = (book.authors || []).join(', ');
      if (size.w >= 4) {
        root.append(cover(book, go));
        const side = el('div', 'reader-w-side');
        side.append(widgetHead({ icon: 'ui/doc', label }));
        side.append(title);
        if (authors) side.append(el('span', 'reader-w-authors', authors));
        const foot = el('div', 'reader-w-foot');
        foot.append(progressRow(), action);
        side.append(foot);
        root.append(side);
        return;
      }
      const top = el('div', 'reader-w-top');
      top.append(cover(book, go), action);
      root.append(top, title, progressRow());
      if (authors) title.title = `${titleOf(book)}\n${authors}`;
    }

    function tick() {
      clearTimeout(timer);
      void load();
      timer = setTimeout(tick, REFRESH_MS);
    }

    const onPosition = (e) => {
      const d = e.detail || {};
      if (!book || d.book_id !== book.book_id) { if (ctx.visible()) void load(); return; }
      book = { ...book, progress: Number(d.progress) || 0 };
      meter?.set(book.progress);
      if (pctEl) pctEl.textContent = percentText(book.progress);
    };
    const onAgent = (e) => {
      if ((e.detail || []).some((a) => /^reader_/.test(a?.action || '')) && ctx.visible()) void load();
    };
    window.addEventListener('reader:position', onPosition);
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
        window.removeEventListener('reader:position', onPosition);
        window.removeEventListener('agent:actions', onAgent);
      },
    };
  },
};

export default { reading };
