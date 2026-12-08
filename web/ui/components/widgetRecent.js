/**
 * widgetRecent.js: the "recent documents" desktop widget, shared by Word,
 * Impress, Calc, Editor and PDF (docs/core/widgets.md). A plugin's
 * web/widget.js gives the data and the pictures; this draws the sizes,
 * polls while visible and cleans up:
 *
 *   2x2  the latest documents, one line each (art, name, when)
 *   4x2  the same in two columns (one on a narrow phone card)
 *   4x4  the latest document big (spec.preview) with the others under it
 *
 *   widgetRecent(spec) → { mount(el, ctx) }   spec:
 *     prefix      the plugin's class (`word-w`), added to the card next to
 *                 `ui-wrecent`, and the id of its stylesheet
 *     styles      import.meta.url of the plugin's widget.js: loads the
 *                 widget.css beside it (optional, for plugin-only rules)
 *     appIcon     the app's icon, for the head and documents without art
 *     label() / newLabel() / emptyText() / failText()
 *     load()      → [{ key, title, edited: Date|null, open, detail?, wide? }]
 *                 newest first; `key` changes when the document does
 *     art(item)   optional small picture (a Node) for the rows
 *     preview(item)  optional async big picture (a Node) for 4x4
 *     create()    optional: the hand-off args that make a new document
 *     agent       RegExp of the plugin's assistant actions that reload it
 *     events      window events that reload it
 *
 *   widgetTime(value)    a server time (SQLite UTC text or ms) → Date|null
 *   editedLabel(date)    "5 min. ago", "yesterday", "3 Dec" in the user's language
 *   widgetStylesheet(moduleUrl, id)   load widget.css beside a widget module
 */
import { icon } from '../icon.js';
import { iconButton } from './button.js';
import { widgetHead, widgetEmpty, fitRows } from './widget.js';
import { getLocale } from '../../js/i18n.js';

const RECENT_REFRESH_MS = 60000;
const RECENT_MAX = 12;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** The stylesheet beside a widget module (`import.meta.url`), with the module's version query. */
export function widgetStylesheet(moduleUrl, id) {
  let href = './widget.css';
  try {
    const here = new URL(moduleUrl);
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

/** A server time: SQLite's `datetime('now')` is UTC without a zone; numbers are ms. */
export function widgetTime(value) {
  if (value == null || value === '') return null;
  const text = String(value);
  const d = typeof value === 'number'
    ? new Date(value)
    : new Date(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(text) ? `${text.replace(' ', 'T')}Z` : text);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** When a document was edited, short and in the user's language: "5 min. ago", "yesterday", "3 Dec". */
export function editedLabel(date, now = new Date()) {
  if (!date) return '';
  const locale = getLocale() || undefined;
  let rtf;
  try { rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' }); } catch (_) { rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' }); }
  const secs = Math.round((now.getTime() - date.getTime()) / 1000);
  if (secs < 60) return rtf.format(0, 'second');
  if (secs < 3600) return rtf.format(-Math.round(secs / 60), 'minute');
  const midnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(date)) / 86400000);
  if (days <= 0) return rtf.format(-Math.round(secs / 3600), 'hour');
  if (days < 7) return rtf.format(-days, 'day');
  const opts = { day: 'numeric', month: 'short' };
  if (date.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
  try { return date.toLocaleDateString(locale, opts); } catch (_) { return date.toLocaleDateString(undefined, opts); }
}

export function widgetRecent(spec) {
  const p = 'ui-wrecent';
  return {
    mount(root, ctx) {
      if (spec.styles) widgetStylesheet(spec.styles, `${spec.prefix}-css`);
      root.classList.add(p);
      if (spec.prefix) root.classList.add(spec.prefix);
      let size = ctx.size;
      let items = [];
      let loaded = false;
      let failed = false;
      let timer = 0;
      let gen = 0;
      let gone = false;
      const previews = new Map(); // item key → the 4x4 picture, kept across redraws

      async function load() {
        const my = ++gen;
        try {
          const list = await spec.load();
          if (my !== gen) return;
          items = (list || []).slice(0, RECENT_MAX);
          failed = false;
        } catch (_) {
          if (my !== gen) return;
          failed = !loaded || failed; // keep the documents already shown
        }
        loaded = true;
        draw();
      }

      const stop = (fn) => (e) => {
        e?.stopPropagation?.();
        fn(e);
      };

      function appIcon(px) {
        return icon(spec.appIcon, { size: px });
      }

      function art(item) {
        const box = el('span', `${p}-art`);
        const node = spec.art ? spec.art(item) : null;
        if (node) {
          if (item.wide) box.classList.add('is-wide');
          box.append(node);
        } else {
          box.classList.add('is-icon');
          box.append(appIcon(20));
        }
        return box;
      }

      function subline(item) {
        return [size.w >= 4 ? item.detail : '', editedLabel(item.edited)].filter(Boolean).join(' · ');
      }

      function row(item) {
        const r = el('button', `${p}-row`);
        r.type = 'button';
        r.title = item.title;
        r.addEventListener('click', stop(() => ctx.open(item.open)));
        r.append(art(item));
        const text = el('span', `${p}-text`);
        text.append(el('span', `${p}-title`, item.title));
        const sub = subline(item);
        if (sub) text.append(el('span', `${p}-when`, sub));
        r.append(text);
        return r;
      }

      function preview(item) {
        if (previews.has(item.key)) return previews.get(item.key);
        const holder = el('span', `${p}-preview is-icon`);
        holder.append(appIcon(44));
        previews.set(item.key, holder);
        const fallback = () => {
          holder.textContent = '';
          holder.classList.add('is-icon');
          holder.append(appIcon(44));
        };
        if (spec.preview) {
          Promise.resolve()
            .then(() => spec.preview(item))
            .then((node) => {
              if (!node || gone) return;
              holder.textContent = '';
              holder.classList.remove('is-icon');
              if (node.tagName === 'IMG') node.addEventListener('error', fallback);
              holder.append(node);
            })
            .catch(() => {});
        }
        return holder;
      }

      function hero(item) {
        const h = el('button', `${p}-hero`);
        h.type = 'button';
        h.title = item.title;
        h.addEventListener('click', stop(() => ctx.open(item.open)));
        const frame = el('span', `${p}-frame`);
        frame.append(preview(item));
        h.append(frame);
        const cap = el('span', `${p}-cap`);
        cap.append(el('span', `${p}-title`, item.title));
        const sub = subline(item);
        if (sub) cap.append(el('span', `${p}-when`, sub));
        h.append(cap);
        return h;
      }

      function draw() {
        root.textContent = '';
        root.dataset.size = `${size.w}x${size.h}`;
        let trailing = null;
        if (spec.create) {
          trailing = iconButton({
            icon: 'ui/plus',
            size: 'sm',
            label: spec.newLabel(),
            className: `${p}-new`,
            onClick: stop(() => ctx.open(spec.create())),
          });
        }
        root.append(widgetHead({ icon: spec.appIcon, label: spec.label(), trailing }));
        if (!loaded) return;
        if (failed || !items.length) {
          const empty = widgetEmpty({ icon: spec.appIcon, text: failed ? spec.failText() : spec.emptyText() });
          if (!failed) {
            empty.classList.add(`${p}-empty`);
            empty.addEventListener('click', stop(() => ctx.open({})));
          }
          root.append(empty);
          return;
        }
        let rest = items;
        if (size.w >= 4 && size.h >= 4) {
          root.append(hero(items[0]));
          rest = items.slice(1);
          for (const key of [...previews.keys()]) if (key !== items[0].key) previews.delete(key);
        }
        if (rest.length) {
          const list = el('div', `${p}-list`);
          for (const item of rest) list.append(row(item));
          root.append(list);
          fitRows(list);
        }
      }

      function tick() {
        clearTimeout(timer);
        void load();
        timer = setTimeout(tick, RECENT_REFRESH_MS);
      }

      const reload = () => { if (ctx.visible()) void load(); };
      const onAgent = (e) => {
        if (spec.agent && (e.detail || []).some((a) => spec.agent.test(a?.action || ''))) reload();
      };
      window.addEventListener('agent:actions', onAgent);
      for (const name of spec.events || []) window.addEventListener(name, reload);
      const off = ctx.onVisible((on) => { if (on) tick(); else clearTimeout(timer); });
      draw();
      if (ctx.visible()) tick(); else void load();

      return {
        resize(next) { size = next; draw(); },
        unmount() {
          gone = true;
          gen += 1;
          clearTimeout(timer);
          off();
          window.removeEventListener('agent:actions', onAgent);
          for (const name of spec.events || []) window.removeEventListener(name, reload);
          previews.clear();
        },
      };
    },
  };
}
