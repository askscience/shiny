/**
 * widget.js: Notes' desktop widgets (see web/js/widgets/widgetHost.js for
 * the contract and widgets.json for their sizes).
 *
 *   note    2x2  one note: its title in the head, the note rendered below
 *           4x2  the same, wider
 *           4x4  the note on top, the latest other notes under it
 *   recent  2x2  the latest notes, title and first line
 *           4x2  the same in two columns (one on a narrow phone card)
 *           4x4  a longer list with the date at the end of each title
 *
 * `note` shows the note chosen in its settings (`config.note`) or, by
 * default, the one changed last. The rendered note ticks checklist items in
 * place; a tap on its text turns it into a plain text field, saved by itself
 * (`PUT /api/notes/:id`, debounced, flushed when the field loses focus) and
 * rendered again when done. Saves send `notes:changed` so an open Notes
 * window shows them; the window sends the same after its own saves.
 *
 * Data: `GET /api/notes?view=notes` (pinned first, then by last change) and
 * `GET /api/notes/:id` for the shown note; reloaded every minute while
 * visible, on `notes:changed` and on a `notes_*` assistant action. A row
 * or the head's button opens the note in the window (`{ note }` hand-off).
 */
import { icon, iconButton, widgetEmpty, widgetHead, widgetStylesheet, fitRows } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t } from '../../js/i18n.js';
import { openUrl } from '../../js/linkRouter.js';
import { renderMarkdown, toggleTaskLine } from './markdown.js';

const REFRESH_MS = 60000;
const SAVE_MS = 800;
const LIST_LIMIT = 24;

/** Note colours (the window's swatches), for the small bar by a title. */
const COLORS = {
  red: '#e5484d', orange: '#f76b15', yellow: '#e2b203', green: '#30a46c', teal: '#12a594',
  blue: '#3e63dd', purple: '#8e4ec6', pink: '#d6409f', gray: '#8b8d98',
};

/** Notes seen by any mounted widget, for the synchronous settings menu. */
let knownNotes = [];

const enc = encodeURIComponent;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function untitled() {
  return t('plugin.notes.untitled', null, 'New note');
}

function titleOf(n) {
  return (n?.display_title || n?.title || '').trim() || untitled();
}

function shortDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  try {
    if (d.toDateString() === now.toDateString()) {
      return new Intl.DateTimeFormat(getLocale(), { hour: '2-digit', minute: '2-digit' }).format(d);
    }
    return new Intl.DateTimeFormat(getLocale(), d.getFullYear() === now.getFullYear()
      ? { day: 'numeric', month: 'short' }
      : { day: 'numeric', month: 'short', year: 'numeric' }).format(d);
  } catch (_) {
    return d.toLocaleDateString();
  }
}

async function fetchList() {
  const res = await apiFetch(`/api/notes?view=notes&limit=${LIST_LIMIT}`, { authRedirect: false });
  knownNotes = res?.data?.notes || [];
  return knownNotes;
}

async function fetchNote(id) {
  const res = await apiFetch(`/api/notes/${enc(id)}`, { authRedirect: false });
  return res?.data || null;
}

/** The note changed last (the list comes pinned first). */
function newest(list) {
  let best = null;
  for (const n of list) if (!best || String(n.updated_at || '') > String(best.updated_at || '')) best = n;
  return best;
}

function announce(noteId) {
  window.dispatchEvent(new CustomEvent('notes:changed', { detail: { note_id: noteId, source: 'widget' } }));
}

/**
 * A note line for the lists: a colour bar, the title and its first line
 * (local piece; a generic "two-line text row without art" for web/ui).
 */
function noteItem(n, { onClick, date = false }) {
  const b = el('button', 'notes-w-item');
  b.type = 'button';
  b.title = titleOf(n);
  const color = COLORS[n.color];
  if (color) b.style.setProperty('--note-color', color);
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick(n);
  });
  const top = el('span', 'notes-w-item-top');
  if (n.pinned) top.append(icon('ui/pin', { size: 11 }));
  top.append(el('span', 'notes-w-item-title', titleOf(n)));
  if (date) top.append(el('span', 'notes-w-item-date', shortDate(n.updated_at)));
  b.append(top);
  const ex = String(n.excerpt || '').trim();
  if (ex && ex !== titleOf(n)) b.append(el('span', 'notes-w-item-sub', ex));
  return b;
}

function listBox(list, size, { onClick, date }) {
  const box = el('div', 'notes-w-list');
  if (size.w >= 4 && size.h < 4) box.classList.add('is-columns');
  for (const n of list) box.append(noteItem(n, { onClick, date }));
  return box;
}

function wireReload(ctx, load, isBusy) {
  let timer = 0;
  const tick = () => {
    clearTimeout(timer);
    void load();
    timer = setTimeout(tick, REFRESH_MS);
  };
  const onChanged = (e) => {
    if (ctx.visible() && !isBusy()) void load();
  };
  const onAgent = (e) => {
    if ((e.detail || []).some((a) => /^notes_/.test(a?.action || ''))) onChanged({});
  };
  window.addEventListener('notes:changed', onChanged);
  window.addEventListener('agent:actions', onAgent);
  window.addEventListener('notes-widget:config', onChanged);
  const off = ctx.onVisible((on) => { if (on) tick(); else clearTimeout(timer); });
  if (ctx.visible()) tick(); else void load();
  return () => {
    clearTimeout(timer);
    off();
    window.removeEventListener('notes:changed', onChanged);
    window.removeEventListener('agent:actions', onAgent);
    window.removeEventListener('notes-widget:config', onChanged);
  };
}

/* ── note: one note, editable ───────────────────────────────── */

const note = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'notes-widget-css');
    root.classList.add('notes-w');
    let size = ctx.size;
    let list = [];
    let shown = null;     // the full note
    let loaded = false;
    let failed = false;
    let editing = false;
    let dirty = false;
    let saveTimer = 0;
    let saving = null;
    let gen = 0;
    let field = null;

    async function load() {
      const my = ++gen;
      try {
        list = await fetchList();
        const want = ctx.config.note || '';
        let full = null;
        if (want) full = await fetchNote(want).catch(() => null);
        if (!full || full.trashed) {
          const pick = newest(list);
          full = pick ? await fetchNote(pick.note_id) : null;
        }
        if (my !== gen) return;
        failed = false;
        // Never replace the text being typed.
        if (editing || dirty) return;
        shown = full;
      } catch (_) {
        if (my !== gen) return;
        failed = !loaded;
      }
      loaded = true;
      draw();
    }

    async function save() {
      clearTimeout(saveTimer);
      if (saving) await saving.catch(() => {});
      if (!dirty || !shown) return;
      const id = shown.note_id;
      const body = currentBody();
      dirty = false;
      saving = (async () => {
        const res = await apiFetch(`/api/notes/${enc(id)}`, {
          method: 'PUT',
          authRedirect: false,
          body: JSON.stringify({ body }),
        });
        const saved = res?.data;
        if (saved && shown?.note_id === id) {
          shown = { ...saved, body: currentBody() };
          if (shown.body !== body) dirty = true;
        }
        announce(id);
      })();
      try {
        await saving;
      } catch (_) {
        dirty = true;
        root.classList.add('is-error');
      } finally {
        saving = null;
      }
      if (dirty) saveTimer = setTimeout(() => void save(), SAVE_MS);
      else root.classList.remove('is-error');
    }

    /** What to save: the field while typing, else the shown note. */
    function currentBody() {
      return editing && field ? field.value : String(shown?.body || '');
    }

    function scheduleSave() {
      dirty = true;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => void save(), SAVE_MS);
    }

    function startEdit() {
      if (!shown || editing) return;
      editing = true;
      draw();
      field?.focus?.();
    }

    async function stopEdit() {
      if (!editing) return;
      if (field) shown = { ...shown, body: field.value };
      await save();
      editing = false;
      field = null;
      draw();
    }

    function onDocClick(e) {
      e.stopPropagation();
      const box = e.target?.closest?.('input[type="checkbox"][data-line]');
      if (box) {
        const next = toggleTaskLine(shown.body || '', Number(box.dataset.line), !!box.checked);
        if (next !== shown.body) {
          shown = { ...shown, body: next };
          dirty = true;
          void save();
        }
        return;
      }
      if (e.target?.closest?.('.notes-tag')) {
        ctx.open({ note: shown.note_id });
        return;
      }
      const a = e.target?.closest?.('a[href]');
      if (a) {
        e.preventDefault?.();
        void openUrl(a.href);
        return;
      }
      startEdit();
    }

    function drawDoc() {
      if (editing) {
        const area = el('textarea', 'notes-w-field');
        area.value = shown.body || '';
        area.spellcheck = true;
        area.setAttribute('aria-label', titleOf(shown));
        area.placeholder = t('plugin.notes.widget.placeholder', null, 'Write something');
        area.addEventListener('input', scheduleSave);
        area.addEventListener('blur', () => void stopEdit());
        area.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') { e.preventDefault?.(); area.blur?.(); }
          e.stopPropagation?.();
        });
        // Keep the desktop's drag and long press away from the text.
        area.addEventListener('pointerdown', (e) => e.stopPropagation?.());
        area.addEventListener('click', (e) => e.stopPropagation());
        field = area;
        return area;
      }
      const doc = el('div', 'notes-w-doc');
      const body = String(shown.body || '');
      // The title is in the head: drop a first heading that repeats it.
      const lines = body.split('\n');
      const first = lines.findIndex((l) => l.trim());
      if (first >= 0 && /^#{1,6}\s/.test(lines[first]) && lines[first].replace(/^#+\s*/, '').trim() === titleOf(shown)) {
        lines[first] = '';
      }
      const html = renderMarkdown(lines.join('\n'));
      if (html.trim()) doc.innerHTML = html;
      else doc.append(el('p', 'notes-w-hint', t('plugin.notes.widget.placeholder', null, 'Write something')));
      doc.setAttribute('role', 'button');
      doc.tabIndex = 0;
      doc.title = t('plugin.notes.widget.edit', null, 'Edit');
      doc.addEventListener('click', onDocClick);
      doc.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target === doc) { e.preventDefault?.(); startEdit(); }
      });
      return doc;
    }

    function draw() {
      root.textContent = '';
      root.dataset.size = `${size.w}x${size.h}`;
      root.classList.toggle('is-editing', editing);
      if (!loaded) {
        root.append(widgetHead({ icon: 'ui/pencil', label: t('plugin.notes.widget.note.name', null, 'Note') }));
        return;
      }
      if (failed || !shown) {
        root.append(widgetHead({ icon: 'ui/pencil', label: t('plugin.notes.widget.note.name', null, 'Note') }));
        root.append(widgetEmpty({
          icon: 'ui/pencil',
          text: failed
            ? t('plugin.notes.widget.unavailable', null, 'Notes not available')
            : t('plugin.notes.widget.empty', null, 'No notes yet'),
          action: failed ? null : { label: t('plugin.notes.widget.openNotes', null, 'Open Notes'), onClick: () => ctx.open() },
        }));
        return;
      }
      const open = iconButton({
        icon: 'ui/expand',
        label: t('plugin.notes.widget.openInNotes', null, 'Open in Notes'),
        className: 'notes-w-open',
        onClick: (e) => { e?.stopPropagation?.(); ctx.open({ note: shown.note_id }); },
      });
      const head = widgetHead({ icon: shown.pinned ? 'ui/pin' : 'ui/pencil', label: titleOf(shown), trailing: open });
      const color = COLORS[shown.color];
      if (color) root.style.setProperty('--note-color', color);
      else root.style.removeProperty?.('--note-color');
      root.classList.toggle('has-color', !!color);
      root.append(head);
      const main = el('div', 'notes-w-main');
      main.append(drawDoc());
      root.append(main);
      if (size.h >= 4) {
        const others = list.filter((n) => n.note_id !== shown.note_id);
        if (others.length) {
          root.append(el('div', 'notes-w-sep', t('plugin.notes.widget.recent.name', null, 'Recent notes')));
          const box = listBox(others, { w: size.w, h: 2 }, { onClick: (n) => ctx.open({ note: n.note_id }), date: true });
          box.classList.add('is-short');
          root.append(box);
          fitRows(box);
        }
      }
      if (field && editing) field.focus?.();
    }

    const stop = wireReload(ctx, load, () => editing || dirty || !!saving);
    draw();

    return {
      resize(next) {
        size = next;
        if (editing && field) shown = { ...shown, body: field.value };
        draw();
      },
      unmount() {
        gen += 1;
        stop();
        clearTimeout(saveTimer);
        // Keep what was typed.
        if (dirty && shown) {
          const body = currentBody();
          void apiFetch(`/api/notes/${enc(shown.note_id)}`, { method: 'PUT', authRedirect: false, body: JSON.stringify({ body }) })
            .then(() => announce(shown.note_id)).catch(() => {});
        }
        dirty = false;
        field = null;
      },
    };
  },

  settings(ctx) {
    const current = ctx.config.note || '';
    const pick = (id) => () => {
      ctx.setConfig({ note: id });
      window.dispatchEvent(new CustomEvent('notes-widget:config'));
    };
    const items = [{ label: t('plugin.notes.widget.mostRecent', null, 'Most recent note'), checked: !current, onClick: pick('') }];
    if (knownNotes.length) items.push({ type: 'separator' });
    for (const n of knownNotes) items.push({ label: titleOf(n), checked: current === n.note_id, onClick: pick(n.note_id) });
    return items;
  },
};

/* ── recent: the latest notes ───────────────────────────────── */

const recent = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'notes-widget-css');
    root.classList.add('notes-w');
    let size = ctx.size;
    let list = [];
    let loaded = false;
    let failed = false;
    let gen = 0;

    async function load() {
      const my = ++gen;
      try {
        const got = await fetchList();
        if (my !== gen) return;
        list = got;
        failed = false;
      } catch (_) {
        if (my !== gen) return;
        failed = !loaded;
      }
      loaded = true;
      draw();
    }

    function draw() {
      root.textContent = '';
      root.dataset.size = `${size.w}x${size.h}`;
      const add = iconButton({
        icon: 'ui/plus',
        label: t('plugin.notes.action.new', null, 'New note'),
        className: 'notes-w-open',
        onClick: (e) => { e?.stopPropagation?.(); ctx.open({ new: true }); },
      });
      root.append(widgetHead({
        icon: 'ui/doc',
        label: t('plugin.notes.widget.notes', null, 'Notes'),
        trailing: loaded && !failed ? add : null,
      }));
      if (!loaded) return;
      if (failed || !list.length) {
        root.append(widgetEmpty({
          icon: 'ui/doc',
          text: failed
            ? t('plugin.notes.widget.unavailable', null, 'Notes not available')
            : t('plugin.notes.widget.empty', null, 'No notes yet'),
          action: failed ? null : { label: t('plugin.notes.widget.openNotes', null, 'Open Notes'), onClick: () => ctx.open() },
        }));
        return;
      }
      const box = listBox(list, size, { onClick: (n) => ctx.open({ note: n.note_id }), date: size.h >= 4 });
      root.append(box);
      fitRows(box);
    }

    const stop = wireReload(ctx, load, () => false);
    draw();
    return {
      resize(next) { size = next; draw(); },
      unmount() { gen += 1; stop(); },
    };
  },
};

export default { note, recent };
