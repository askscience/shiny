import {
  button, controlButton, toolButton, searchBar, segmented, swatches, chip, emptyState, toast,
  confirmDialog, metaLine, paneStack, toolbar, menuSurface, placePopover,
  listReveal, icon, pullRefresh,
} from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t, tp, getLocale } from '../../js/i18n.js';
import { openUrl } from '../../js/linkRouter.js';
import { openContextMenu } from '../../js/contextMenu.js';
import { saveOrDownload, saveToFiles, openWithPlugin, pickFiles, safeFileName } from '../../js/files.js';
import {
  renderMarkdown, toggleTaskLine, wrapSelection, toggleLinePrefix, continueList, indentLines,
  insertText, imageMarkdown, displayTitle, snippetParts, parseHashtags,
} from './markdown.js';

/**
 * notes.js — the Notes plugin's window.
 *
 * Two panes in a pane stack (ui paneStack): the list (the floor) and the
 * open note. Wide they sit side by side; narrow or on a phone the list
 * fills the window and the note slides in over it with the shared Back.
 *
 *   bar: (the window bar) the Notes | Archive | Trash sections, the
 *           search field (SQLite FTS5 on the server: prefix matching,
 *           accents ignored, `#tag` filters), New note, Import and, in the
 *           trash, Empty the trash.
 *   list: a strip of tag chips, then the rows: pinned first, then by
 *           last change.
 *   note: its bar (Write | Read, pin, colour, archive, export, delete; in
 *           the trash restore and delete for good), a formatting row while
 *           writing, the title and the markdown source. While writing in a
 *           wide pane the rendered note sits beside the source (live
 *           preview); Read shows it alone. Checklist boxes in the rendered
 *           note tick the item in the source. Pictures pasted or dropped on
 *           the source are stored with the note (/api/notes/:id/attachments).
 *
 * Every change saves itself (debounced; flushed when the note changes, the
 * window closes or the page hides). A new note exists on the server only
 * once something is written in it; a note left completely empty is removed.
 *
 * AI wiring: `notes_*` tool outcomes arrive via `agent:actions`; the window
 * reloads and opens the note the assistant touched.
 *
 * The desktop widget (widget.js) edits the same notes: each side sends
 * `notes:changed` ({ note_id, source }) after a save and the other reloads.
 */

export const NOTES_PLUGIN = 'notes';

/** Note colours: names stored on the server, swatches here. */
const COLORS = [
  { value: '', labelKey: 'plugin.notes.color.none' },
  { value: 'red', color: '#e5484d', labelKey: 'plugin.notes.color.red' },
  { value: 'orange', color: '#f76b15', labelKey: 'plugin.notes.color.orange' },
  { value: 'yellow', color: '#e2b203', labelKey: 'plugin.notes.color.yellow' },
  { value: 'green', color: '#30a46c', labelKey: 'plugin.notes.color.green' },
  { value: 'teal', color: '#12a594', labelKey: 'plugin.notes.color.teal' },
  { value: 'blue', color: '#3e63dd', labelKey: 'plugin.notes.color.blue' },
  { value: 'purple', color: '#8e4ec6', labelKey: 'plugin.notes.color.purple' },
  { value: 'pink', color: '#d6409f', labelKey: 'plugin.notes.color.pink' },
  { value: 'gray', color: '#8b8d98', labelKey: 'plugin.notes.color.gray' },
];
const colorOf = (name) => COLORS.find((c) => c.value === name)?.color || '';
const SAVE_DELAY = 700;
const MODE_KEY = 'notes.mode';

/* ── State ──────────────────────────────────────────────────── */

let tileEl = null;
let bodyEl = null;
let listPane = null;
let listScroll = null;
let notePane = null;
let nav = null;
let searchEl = null;
let viewSwitch = null;
let tagStrip = null;
let rowsEl = null;
let emptyTrashBtn = null;
let releasePull = null;

let noteBar = null;
let modeSwitch = null;
let statusEl = null;
let formatRow = null;
let noteScroll = null;
let noteEmpty = null;
let noteDoc = null;
let titleInput = null;
let metaEl = null;
let sourceEl = null;
let previewEl = null;
let pinBtn = null;
let colorBtn = null;
let archiveBtn = null;
let exportBtn = null;
let deleteBtn = null;
let restoreBtn = null;
let purgeBtn = null;
let colorPopup = null;

let view = 'notes';          // notes | archive | trash
let activeTag = '';
let query = '';
let notes = [];              // list rows (summaries)
let counts = { notes: 0, archive: 0, trash: 0 };
let tags = [];               // [{ tag, count }]
let current = null;          // the open note (full), or a draft { note_id: null }
let mode = readMode();       // write | read
let dirty = false;
let saving = null;           // the in-flight save promise
let saveTimer = 0;
let searchTimer = 0;
let loadSeq = 0;
let lastReveal = '';

function readMode() {
  try { return localStorage.getItem(MODE_KEY) === 'read' ? 'read' : 'write'; } catch (_) { return 'write'; }
}

function storeMode() {
  try { localStorage.setItem(MODE_KEY, mode); } catch (_) { /* private mode */ }
}

/* ── Stylesheet ─────────────────────────────────────────────── */

/** Load this window's layout stylesheet once (core does not inject it). */
function ensureStylesheet() {
  const id = 'notes-plugin-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = '/plugins/notes/plugin.css';
  document.head.appendChild(link);
}

/* ── API ────────────────────────────────────────────────────── */

const enc = encodeURIComponent;

async function apiList() {
  const qs = new URLSearchParams({ view });
  if (activeTag) qs.set('tag', activeTag);
  if (query.trim()) qs.set('q', query.trim());
  const res = await apiFetch(`/api/notes?${qs}`);
  return res?.data || { notes: [], counts };
}

async function apiTags() {
  const res = await apiFetch('/api/notes/tags');
  return res?.data?.tags || [];
}

async function apiGet(id) {
  const res = await apiFetch(`/api/notes/${enc(id)}`);
  return res?.data;
}

async function apiCreate(payload) {
  const res = await apiFetch('/api/notes', { method: 'POST', body: JSON.stringify(payload) });
  return res?.data;
}

async function apiUpdate(id, payload) {
  const res = await apiFetch(`/api/notes/${enc(id)}`, { method: 'PUT', body: JSON.stringify(payload) });
  return res?.data;
}

/* ── Formatting helpers ─────────────────────────────────────── */

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const locale = getLocale();
  try {
    if (d.toDateString() === now.toDateString()) {
      return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(d);
    }
    const opts = d.getFullYear() === now.getFullYear()
      ? { day: 'numeric', month: 'short' }
      : { day: 'numeric', month: 'short', year: 'numeric' };
    return new Intl.DateTimeFormat(locale, opts).format(d);
  } catch (_) {
    return d.toLocaleDateString();
  }
}

function untitled() {
  return t('plugin.notes.untitled', null, 'New note');
}

function isTrashed(n) {
  return !!n?.trashed;
}

/* ── List ───────────────────────────────────────────────────── */

async function loadList() {
  const seq = ++loadSeq;
  try {
    const [data, tagList] = await Promise.all([apiList(), apiTags()]);
    if (seq !== loadSeq || !tileEl) return;
    notes = data.notes || [];
    counts = data.counts || counts;
    tags = tagList;
    if (activeTag && !tags.some((x) => x.tag === activeTag)) {
      // The tag no longer exists: drop the filter.
      activeTag = '';
      return loadList();
    }
  } catch (e) {
    if (seq !== loadSeq) return;
    toast(e.message || t('plugin.notes.toast.loadFailed', null, 'Could not load the notes'), { type: 'error' });
  }
  renderTrashAction();
  renderTags();
  renderRows();
}

function renderTrashAction() {
  if (emptyTrashBtn) {
    emptyTrashBtn.hidden = view !== 'trash';
    emptyTrashBtn.disabled = !counts.trash;
  }
}

function renderTags() {
  if (!tagStrip) return;
  tagStrip.textContent = '';
  tagStrip.hidden = !tags.length;
  for (const { tag, count } of tags) {
    const c = chip({ label: `#${tag}`, active: tag === activeTag, onClick: () => setTag(tag === activeTag ? '' : tag) });
    c.classList.add('notes-tag-chip');
    c.title = tp('plugin.notes.count.notes', count, null, `${count} notes`);
    tagStrip.appendChild(c);
  }
}

function rowFor(n) {
  const row = controlButton();
  row.className = 'notes-row';
  row.dataset.id = n.note_id;
  if (current?.note_id === n.note_id) row.classList.add('is-active');
  if (n.color) row.style.setProperty('--note-color', colorOf(n.color));

  const head = document.createElement('span');
  head.className = 'notes-row-head';
  if (n.color) {
    const dot = document.createElement('span');
    dot.className = 'notes-row-dot';
    dot.setAttribute('aria-hidden', 'true');
    head.appendChild(dot);
  }
  const title = document.createElement('span');
  title.className = 'notes-row-title';
  title.textContent = n.display_title || untitled();
  head.appendChild(title);
  if (n.pinned && view !== 'trash') {
    const pin = icon('ui/pin', { size: 13 });
    pin.classList.add('notes-row-pin');
    pin.setAttribute('aria-label', t('plugin.notes.pinned', null, 'Pinned'));
    head.appendChild(pin);
  }
  row.appendChild(head);

  const sub = document.createElement('span');
  sub.className = 'notes-row-sub';
  if (n.snippet) {
    for (const part of snippetParts(n.snippet)) {
      if (part.hit) {
        const m = document.createElement('mark');
        m.textContent = part.text;
        sub.appendChild(m);
      } else {
        sub.appendChild(document.createTextNode(part.text));
      }
    }
  } else {
    sub.textContent = n.excerpt || '';
  }
  if (sub.textContent) row.appendChild(sub);

  const meta = document.createElement('span');
  meta.className = 'notes-row-meta';
  const bits = [fmtDate(view === 'trash' ? n.trashed_at : n.updated_at)];
  if (n.checklist?.total) bits.push(`${n.checklist.done}/${n.checklist.total}`);
  if (n.tags?.length) bits.push(n.tags.slice(0, 3).map((x) => `#${x}`).join(' '));
  meta.textContent = bits.filter(Boolean).join(' · ');
  if (n.has_images) {
    const pic = icon('ui/image', { size: 12 });
    pic.classList.add('notes-row-pic');
    meta.prepend(pic);
  }
  row.appendChild(meta);

  row.addEventListener('click', () => void openNote(n.note_id, { show: true }));
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openContextMenu(rowMenu(n), e.clientX, e.clientY);
  });
  return row;
}

function renderRows() {
  if (!rowsEl) return;
  rowsEl.textContent = '';
  if (!notes.length) {
    let title;
    let body;
    if (query.trim() || activeTag) {
      title = t('plugin.notes.empty.noMatch', null, 'Nothing found');
      body = t('plugin.notes.empty.noMatchBody', null, 'No note matches this search.');
    } else if (view === 'archive') {
      title = t('plugin.notes.empty.archive', null, 'The archive is empty');
      body = t('plugin.notes.empty.archiveBody', null, 'Archived notes leave the list but stay searchable.');
    } else if (view === 'trash') {
      title = t('plugin.notes.empty.trash', null, 'The trash is empty');
      body = t('plugin.notes.empty.trashBody', null, 'Deleted notes stay here for 30 days.');
    } else {
      title = t('plugin.notes.empty.notes', null, 'No notes yet');
      body = t('plugin.notes.empty.notesBody', null, 'Write one, or ask the assistant to take a note.');
    }
    rowsEl.appendChild(emptyState({ title, body }));
    return;
  }
  const frag = document.createDocumentFragment();
  for (const n of notes) frag.appendChild(rowFor(n));
  rowsEl.appendChild(frag);
  const key = `${view}|${activeTag}|${query}|${notes.length}`;
  if (key !== lastReveal) {
    lastReveal = key;
    void listReveal(rowsEl.children);
  }
}

function markActiveRow() {
  rowsEl?.querySelectorAll('.notes-row').forEach((r) => r.classList.toggle('is-active', r.dataset.id === current?.note_id));
}

/** Put the saved note's summary into the list without a reload. */
function patchRow(full) {
  if (!full) return;
  const belongs = view === 'trash' ? full.trashed : !full.trashed && (view === 'archive') === !!full.archived;
  const idx = notes.findIndex((n) => n.note_id === full.note_id);
  if (!belongs || (activeTag && !full.tags.includes(activeTag)) || query.trim()) {
    // Out of this view (or a search whose hits may have changed): reload.
    void loadList();
    return;
  }
  const summary = { ...full };
  delete summary.body;
  if (idx >= 0) notes.splice(idx, 1);
  // Pinned first, then by last change (the server's order).
  const pos = notes.findIndex((n) => (summary.pinned && !n.pinned)
    || (summary.pinned === n.pinned && (n.updated_at || '') < (summary.updated_at || '')));
  notes.splice(pos < 0 ? notes.length : pos, 0, summary);
  renderRows();
  const before = tags.map((x) => x.tag).join(' ');
  void apiTags().then((list) => {
    tags = list;
    if (tags.map((x) => x.tag).join(' ') !== before) renderTags();
  }).catch(() => {});
}

function setView(next) {
  if (next === view) return;
  void flush();
  view = next;
  viewSwitch?.setValue(next, { silent: true });
  lastReveal = '';
  showList();
  void loadList();
}

/** Narrow or on a phone: back to the list, where a section or a search shows its result. */
function showList() {
  if (nav?.isStacked?.() && nav.top?.() !== 'list') nav.back();
}

function setTag(tag) {
  activeTag = tag;
  lastReveal = '';
  void loadList();
}

/* ── The open note ──────────────────────────────────────────── */

function showNoteEmpty(on) {
  if (noteEmpty) noteEmpty.hidden = !on;
  if (noteDoc) noteDoc.hidden = on;
  if (noteBar) noteBar.hidden = on;
  if (formatRow) formatRow.hidden = on || mode !== 'write' || isTrashed(current);
}

async function openNote(id, { show = false } = {}) {
  await flush();
  if (current?.note_id === id && current.body != null) {
    if (show) nav?.show('note');
    return;
  }
  const prev = current;
  try {
    const full = await apiGet(id);
    if (!full || !tileEl) return;
    setCurrent(full);
    void dropIfEmpty(prev);
    if (show) nav?.show('note');
  } catch (e) {
    toast(e.message || t('plugin.notes.toast.openFailed', null, 'Could not open the note'), { type: 'error' });
  }
}

function setCurrent(note) {
  current = note;
  dirty = false;
  if (!note) {
    showNoteEmpty(true);
    markActiveRow();
    return;
  }
  titleInput.value = note.title || '';
  titleInput.placeholder = displayTitle('', note.body) || untitled();
  sourceEl.value = note.body || '';
  const trashed = isTrashed(note);
  titleInput.readOnly = trashed;
  sourceEl.readOnly = trashed;
  showNoteEmpty(false);
  renderNoteChrome();
  renderPreview();
  renderMeta();
  autoGrow();
  markActiveRow();
}

function renderNoteChrome() {
  if (!current || !noteBar) return;
  const trashed = isTrashed(current);
  const effectiveMode = trashed ? 'read' : mode;
  noteDoc.dataset.mode = effectiveMode;
  modeSwitch.hidden = trashed;
  modeSwitch.setValue(effectiveMode, { silent: true });
  formatRow.hidden = effectiveMode !== 'write';
  for (const b of [pinBtn, colorBtn, archiveBtn, exportBtn, deleteBtn]) b.hidden = trashed;
  restoreBtn.hidden = !trashed;
  purgeBtn.hidden = !trashed;
  const pinLabel = current.pinned ? t('plugin.notes.action.unpin', null, 'Unpin') : t('plugin.notes.action.pin', null, 'Pin');
  pinBtn.title = pinLabel;
  pinBtn.setAttribute('aria-label', pinLabel);
  pinBtn.setAttribute('aria-pressed', String(!!current.pinned));
  pinBtn.classList.toggle('is-on', !!current.pinned);
  const archLabel = current.archived ? t('plugin.notes.action.unarchive', null, 'Move to notes') : t('plugin.notes.action.archive', null, 'Archive');
  archiveBtn.title = archLabel;
  archiveBtn.setAttribute('aria-label', archLabel);
  noteDoc.style.setProperty('--note-color', colorOf(current.color) || 'transparent');
  noteDoc.classList.toggle('has-color', !!current.color);
}

function renderMeta() {
  if (!metaEl || !current) return;
  const parts = [];
  if (current.updated_at) parts.push(t('plugin.notes.doc.edited', { date: fmtDate(current.updated_at) }, `Edited ${fmtDate(current.updated_at)}`));
  const tagList = current.note_id ? current.tags || [] : parseHashtags(sourceEl.value);
  if (tagList.length) parts.push(tagList.map((x) => `#${x}`).join(' '));
  metaEl.set(parts);
}

function renderPreview() {
  if (!previewEl) return;
  const src = sourceEl.value;
  previewEl.innerHTML = renderMarkdown(src);
  if (!src.trim()) {
    const hint = document.createElement('p');
    hint.className = 'notes-preview-empty';
    hint.textContent = t('plugin.notes.editor.emptyPreview', null, 'Nothing written yet.');
    previewEl.appendChild(hint);
  }
}

function setStatus(state) {
  if (!statusEl) return;
  const text = {
    saving: t('plugin.notes.status.saving', null, 'Saving…'),
    saved: t('plugin.notes.status.saved', null, 'Saved'),
    error: t('plugin.notes.status.error', null, 'Not saved'),
  }[state] || '';
  statusEl.textContent = text;
  statusEl.dataset.state = state || '';
}

function setMode(next) {
  mode = next === 'read' ? 'read' : 'write';
  storeMode();
  renderNoteChrome();
  if (mode === 'write') sourceEl?.focus({ preventScroll: true });
  autoGrow();
}

/** The source grows with its text; the note pane scrolls. */
function autoGrow() {
  if (!sourceEl) return;
  sourceEl.style.height = 'auto';
  sourceEl.style.height = `${Math.max(sourceEl.scrollHeight, 160)}px`;
}

/* ── Saving ─────────────────────────────────────────────────── */

function onEdit() {
  if (!current || isTrashed(current)) return;
  dirty = true;
  setStatus('');
  titleInput.placeholder = displayTitle('', sourceEl.value) || untitled();
  renderPreview();
  autoGrow();
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void flush(), SAVE_DELAY);
}

/** Save now if anything changed. Resolves once the note is on the server. */
async function flush() {
  window.clearTimeout(saveTimer);
  if (saving) await saving.catch(() => {});
  if (!dirty || !current || !tileEl) return;
  const note = current;
  const payload = { title: titleInput.value, body: sourceEl.value };
  dirty = false;
  setStatus('saving');
  saving = (async () => {
    let saved;
    if (!note.note_id) {
      if (!payload.title.trim() && !payload.body.trim()) { setStatus(''); return; }
      saved = await apiCreate({ ...payload, color: note.color || '', pinned: !!note.pinned });
    } else {
      saved = await apiUpdate(note.note_id, payload);
    }
    if (!saved) return;
    // The editor may have moved on to another note meanwhile.
    if (current === note) {
      current = saved;
      // Keep the text being typed: only the server's derived fields change.
      if (titleInput.value !== payload.title || sourceEl.value !== payload.body) dirty = true;
      renderMeta();
      setStatus(dirty ? '' : 'saved');
      if (dirty) saveTimer = window.setTimeout(() => void flush(), SAVE_DELAY);
    }
    if (!note.note_id) {
      // A draft just became a note: it joins the list.
      void loadList();
      markActiveRow();
    } else {
      patchRow(saved);
    }
    // The desktop widget shows the same notes.
    window.dispatchEvent(new CustomEvent('notes:changed', { detail: { note_id: saved.note_id, source: 'window' } }));
  })();
  try {
    await saving;
  } catch (e) {
    dirty = true;
    setStatus('error');
    toast(e.message || t('plugin.notes.toast.saveFailed', null, 'Could not save the note'), { type: 'error' });
  } finally {
    saving = null;
  }
}

/** Make sure the open note exists on the server (pictures need its id). */
async function ensureSaved() {
  if (!current) return null;
  if (current.note_id) return current.note_id;
  dirty = true;
  if (!titleInput.value.trim() && !sourceEl.value.trim()) {
    // An empty draft: give it a body so it can be created.
    sourceEl.value = ' ';
  }
  await flush();
  if (sourceEl.value === ' ') sourceEl.value = '';
  return current?.note_id || null;
}

/** Leaving a note: one that holds nothing at all is removed. */
async function dropIfEmpty(note) {
  if (!note?.note_id || isTrashed(note)) return;
  if ((note.title || '').trim() || (note.body || '').trim()) return;
  try {
    await apiFetch(`/api/notes/${enc(note.note_id)}?permanent=1`, { method: 'DELETE' });
    notes = notes.filter((n) => n.note_id !== note.note_id);
    renderRows();
  } catch (_) { /* best effort */ }
}

/* ── Actions ────────────────────────────────────────────────── */

async function newNote() {
  await flush();
  const prev = current;
  if (view !== 'notes') {
    view = 'notes';
    viewSwitch?.setValue('notes', { silent: true });
    void loadList();
  }
  setCurrent({ note_id: null, title: '', body: activeTag ? `\n\n#${activeTag}` : '', tags: [], pinned: false, archived: false, color: '' });
  void dropIfEmpty(prev);
  if (mode === 'read') { mode = 'write'; renderNoteChrome(); }
  setStatus('');
  nav?.show('note');
  sourceEl.setSelectionRange(0, 0);
  sourceEl.focus({ preventScroll: true });
}

async function patchCurrent(payload, okKey, okText) {
  if (!current) return;
  const id = await ensureSaved();
  if (!id) return;
  await flush();
  try {
    const saved = await apiUpdate(id, payload);
    if (current?.note_id === id) {
      current = { ...current, ...saved, body: current.body };
      renderNoteChrome();
      renderMeta();
    }
    patchRow(saved);
    if (okKey) toast(t(okKey, null, okText), { type: 'info' });
  } catch (e) {
    toast(e.message || t('plugin.notes.toast.saveFailed', null, 'Could not save the note'), { type: 'error' });
  }
}

function togglePin(n = current) {
  if (!n) return;
  if (n === current) return patchCurrent({ pinned: !current.pinned });
  return quickPatch(n.note_id, { pinned: !n.pinned });
}

function toggleArchive(n = current) {
  if (!n) return;
  const archived = !n.archived;
  const key = archived ? 'plugin.notes.toast.archived' : 'plugin.notes.toast.unarchived';
  const text = archived ? 'Note archived' : 'Note moved to notes';
  if (n === current) {
    return patchCurrent({ archived }, key, text).then(() => leaveIfOutOfView());
  }
  return quickPatch(n.note_id, { archived }, key, text);
}

/** Change a note from its list row (not the open one). */
async function quickPatch(id, payload, okKey, okText) {
  try {
    const saved = await apiUpdate(id, payload);
    if (current?.note_id === id) {
      current = { ...current, ...saved, body: current.body };
      renderNoteChrome();
    }
    await loadList();
    if (okKey) toast(t(okKey, null, okText), { type: 'info' });
  } catch (e) {
    toast(e.message || t('plugin.notes.toast.saveFailed', null, 'Could not save the note'), { type: 'error' });
  }
}

/** After archiving/deleting the open note, close it if this view no longer has it. */
function leaveIfOutOfView() {
  if (!current) return;
  const inView = view === 'trash' ? isTrashed(current) : !isTrashed(current) && (view === 'archive') === !!current.archived;
  if (!inView) {
    setCurrent(null);
    nav?.back?.();
  }
}

async function trashNote(n = current) {
  if (!n) return;
  if (n === current) {
    if (!current.note_id) { setCurrent(null); nav?.back?.(); return; }
    await flush();
  }
  try {
    await apiFetch(`/api/notes/${enc(n.note_id)}`, { method: 'DELETE' });
    if (current?.note_id === n.note_id) { setCurrent(null); nav?.back?.(); }
    await loadList();
    toast(t('plugin.notes.toast.trashed', null, 'Note moved to the trash'), { type: 'info' });
  } catch (e) {
    toast(e.message || t('plugin.notes.toast.deleteFailed', null, 'Could not delete the note'), { type: 'error' });
  }
}

async function restoreNote(n = current) {
  if (!n?.note_id) return;
  try {
    const saved = await apiFetch(`/api/notes/${enc(n.note_id)}/restore`, { method: 'POST' });
    if (current?.note_id === n.note_id) setCurrent(saved?.data || null);
    await loadList();
    leaveIfOutOfView();
    toast(t('plugin.notes.toast.restored', null, 'Note restored'), { type: 'info' });
  } catch (e) {
    toast(e.message || t('plugin.notes.toast.saveFailed', null, 'Could not save the note'), { type: 'error' });
  }
}

async function purgeNote(n = current) {
  if (!n?.note_id) return;
  const name = n.display_title || untitled();
  if (!await confirmDialog(t('plugin.notes.confirm.purge', { title: name }, `Delete "${name}" for good?`))) return;
  try {
    await apiFetch(`/api/notes/${enc(n.note_id)}?permanent=1`, { method: 'DELETE' });
    if (current?.note_id === n.note_id) { setCurrent(null); nav?.back?.(); }
    await loadList();
    toast(t('plugin.notes.toast.purged', null, 'Note deleted'), { type: 'info' });
  } catch (e) {
    toast(e.message || t('plugin.notes.toast.deleteFailed', null, 'Could not delete the note'), { type: 'error' });
  }
}

async function emptyTrash() {
  if (!counts.trash) return;
  if (!await confirmDialog(t('plugin.notes.confirm.emptyTrash', null, 'Delete every note in the trash for good?'))) return;
  try {
    await apiFetch('/api/notes/empty-trash', { method: 'POST' });
    if (isTrashed(current)) setCurrent(null);
    await loadList();
    toast(t('plugin.notes.toast.trashEmptied', null, 'Trash emptied'), { type: 'info' });
  } catch (e) {
    toast(e.message || t('plugin.notes.toast.deleteFailed', null, 'Could not delete the note'), { type: 'error' });
  }
}

/* ── Colour ─────────────────────────────────────────────────── */

function closeColor() {
  if (!colorPopup) return;
  colorPopup.remove();
  colorPopup = null;
  document.removeEventListener('pointerdown', onColorOutside, true);
}

function onColorOutside(e) {
  if (colorPopup && !colorPopup.contains(e.target) && !colorBtn?.contains(e.target)) closeColor();
}

function openColor() {
  if (colorPopup) { closeColor(); return; }
  if (!current) return;
  colorPopup = menuSurface({ className: 'notes-color-menu', onEscape: closeColor });
  const sw = swatches({
    label: t('plugin.notes.action.color', null, 'Colour'),
    options: COLORS.map((c) => ({ value: c.value, color: c.color, label: t(c.labelKey, null, c.value || 'None') })),
    value: current.color || '',
    onChange: (value) => {
      closeColor();
      void patchCurrent({ color: value });
    },
  });
  colorPopup.appendChild(sw);
  document.body.appendChild(colorPopup);
  colorPopup.classList.remove('hidden');
  placePopover(colorPopup, colorBtn);
  sw.querySelector('[aria-checked="true"]')?.focus();
  document.addEventListener('pointerdown', onColorOutside, true);
}

/* ── Export / import ────────────────────────────────────────── */

function exportName(n = current) {
  return safeFileName(`${(n?.display_title || displayTitle(n?.title, n?.body) || 'note').replace(/[\\/:*?"<>|]+/g, '-')}.md`, 'note.md');
}

async function exportBlob(id) {
  const blob = await apiFetch(`/api/notes/${enc(id)}/export`, { responseType: 'blob' });
  return new Blob([blob], { type: 'text/markdown' });
}

async function exportMarkdown(n = current) {
  const id = n === current ? await ensureSaved() : n?.note_id;
  if (!id) return;
  if (n === current) await flush();
  try {
    await saveOrDownload(await exportBlob(id), { name: exportName(n === current ? current : n), dir: 'Documents', app: 'Notes' });
  } catch (e) {
    toast(e.message || t('plugin.notes.toast.exportFailed', null, 'Export failed'), { type: 'error' });
  }
}

/** Save the note as .md in Documents, then hand the file to Word. */
async function openInWord(n = current) {
  const id = n === current ? await ensureSaved() : n?.note_id;
  if (!id) return;
  if (n === current) await flush();
  try {
    const name = exportName(n === current ? current : n);
    const saved = await saveToFiles(await exportBlob(id), { name, dir: 'Documents' });
    if (!saved.ok) throw saved.error || new Error('save failed');
    const opened = await openWithPlugin({ plugin: 'word', path: saved.path, name: saved.name });
    if (!opened) toast(t('plugin.notes.toast.noWord', { path: saved.path }, `Saved to ${saved.path}; Word is not installed`), { type: 'info' });
  } catch (e) {
    toast(e.message || t('plugin.notes.toast.exportFailed', null, 'Export failed'), { type: 'error' });
  }
}

async function copyMarkdown(n = current) {
  try {
    const text = n === current ? sourceEl.value : (await apiGet(n.note_id))?.body || '';
    await navigator.clipboard.writeText(text);
    toast(t('plugin.notes.toast.copied', null, 'Copied'), { type: 'info' });
  } catch (_) {
    toast(t('plugin.notes.toast.copyFailed', null, 'Could not copy'), { type: 'error' });
  }
}

function exportMenuEntries(n = current) {
  return [
    { type: 'item', label: t('plugin.notes.export.markdown', null, 'Save as Markdown (.md)'), icon: 'ui/download', onClick: () => void exportMarkdown(n) },
    { type: 'item', label: t('plugin.notes.export.word', null, 'Open in Word'), icon: 'ui/doc', onClick: () => void openInWord(n) },
    { type: 'item', label: t('plugin.notes.export.copy', null, 'Copy as Markdown'), icon: 'ui/copy', onClick: () => void copyMarkdown(n) },
  ];
}

function openExportMenu() {
  const r = exportBtn.getBoundingClientRect();
  openContextMenu(exportMenuEntries(), r.left, r.bottom + 4);
}

async function importFiles() {
  await flush();
  let files;
  try {
    files = await pickFiles({ accept: '.md,.markdown,.txt,text/markdown,text/plain', multiple: true });
  } catch (_) { return; }
  if (!files?.length) return;
  let last = null;
  let done = 0;
  for (const file of files) {
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error(t('plugin.notes.toast.importTooLarge', null, 'The file is too large (2 MB max)'));
      const text = await file.text();
      const res = await apiFetch('/api/notes/import', { method: 'POST', body: JSON.stringify({ name: file.name, text }) });
      last = res?.data || last;
      done++;
    } catch (e) {
      toast(`${file.name}: ${e.message || t('plugin.notes.toast.importFailed', null, 'Import failed')}`, { type: 'error' });
    }
  }
  if (!done) return;
  if (view !== 'notes') { view = 'notes'; viewSwitch?.setValue('notes', { silent: true }); }
  await loadList();
  if (last) { setCurrent(last); nav?.show('note'); }
  toast(tp('plugin.notes.toast.imported', done, null, `${done} notes imported`), { type: 'ok' });
}

/* ── Pictures ───────────────────────────────────────────────── */

async function addPictures(files) {
  const images = [...files].filter((f) => /^image\//.test(f.type) || /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(f.name || ''));
  if (!images.length || !current || isTrashed(current)) return false;
  const at = { start: sourceEl.selectionStart, end: sourceEl.selectionEnd };
  const id = await ensureSaved();
  if (!id) return false;
  const inserted = [];
  for (const file of images) {
    try {
      const res = await apiFetch(`/api/notes/${enc(id)}/attachments`, {
        method: 'POST',
        body: file,
        headers: {
          'Content-Type': file.type || 'application/octet-stream',
          'X-File-Name': encodeURIComponent(file.name || 'picture.png'),
        },
      });
      if (res?.data?.url) inserted.push(imageMarkdown(file.name || 'picture', res.data.url));
    } catch (e) {
      toast(e.message || t('plugin.notes.toast.pictureFailed', null, 'Could not add the picture'), { type: 'error' });
    }
  }
  if (!inserted.length || current?.note_id !== id) return true;
  const value = sourceEl.value;
  const start = Math.min(at.start, value.length);
  const end = Math.min(at.end, value.length);
  const before = value.slice(0, start);
  const lead = before && !before.endsWith('\n') ? '\n' : '';
  applyEdit(insertText({ value, start, end }, `${lead}${inserted.join('\n')}\n`));
  return true;
}

async function pickPictures() {
  let files;
  try { files = await pickFiles({ accept: 'image/*', multiple: true }); } catch (_) { return; }
  if (files?.length) await addPictures(files);
}

/* ── Editing ────────────────────────────────────────────────── */

function editState() {
  return { value: sourceEl.value, start: sourceEl.selectionStart, end: sourceEl.selectionEnd };
}

/** Apply an editing helper's result, keeping the browser's undo stack. */
function applyEdit(next) {
  if (!next) return;
  sourceEl.focus({ preventScroll: true });
  const cur = sourceEl.value;
  if (next.value !== cur) {
    // Replace only the span that changed so undo works (execCommand keeps
    // the textarea's undo history; setRangeText is the fallback).
    let a = 0;
    while (a < cur.length && a < next.value.length && cur[a] === next.value[a]) a++;
    let b = 0;
    while (b < cur.length - a && b < next.value.length - a
      && cur[cur.length - 1 - b] === next.value[next.value.length - 1 - b]) b++;
    sourceEl.setSelectionRange(a, cur.length - b);
    const ins = next.value.slice(a, next.value.length - b);
    let ok = false;
    try { ok = document.execCommand('insertText', false, ins); } catch (_) { ok = false; }
    if (!ok || sourceEl.value !== next.value) {
      sourceEl.value = next.value;
    }
  }
  sourceEl.setSelectionRange(next.start, next.end);
  onEdit();
}

function fmt(kind) {
  if (!current || isTrashed(current)) return;
  if (mode !== 'write') setMode('write');
  const s = editState();
  switch (kind) {
    case 'bold': return applyEdit(wrapSelection(s, '**', '**', t('plugin.notes.format.sampleText', null, 'text')));
    case 'italic': return applyEdit(wrapSelection(s, '*', '*', t('plugin.notes.format.sampleText', null, 'text')));
    case 'strike': return applyEdit(wrapSelection(s, '~~', '~~', t('plugin.notes.format.sampleText', null, 'text')));
    case 'code': {
      const sel = s.value.slice(s.start, s.end);
      if (sel.includes('\n')) return applyEdit(wrapSelection(s, '```\n', '\n```'));
      return applyEdit(wrapSelection(s, '`', '`', 'code'));
    }
    case 'link': {
      const sel = s.value.slice(s.start, s.end);
      const isUrl = /^https?:\/\//.test(sel);
      const text = isUrl ? t('plugin.notes.format.sampleLink', null, 'link') : (sel || t('plugin.notes.format.sampleLink', null, 'link'));
      const url = isUrl ? sel : 'https://';
      const md = `[${text}](${url})`;
      const next = insertText(s, md);
      // Select the part to type next: the URL, or the text when a URL was selected.
      const base = s.start;
      if (isUrl) return applyEdit({ value: next.value, start: base + 1, end: base + 1 + text.length });
      return applyEdit({ value: next.value, start: base + text.length + 3, end: base + md.length - 1 });
    }
    case 'image': return void pickPictures();
    default: return applyEdit(toggleLinePrefix(s, kind));
  }
}

function onSourceKey(e) {
  if (sourceEl.readOnly) return;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && !e.altKey) {
    const k = e.key.toLowerCase();
    if (k === 'b') { e.preventDefault(); fmt('bold'); return; }
    if (k === 'i') { e.preventDefault(); fmt('italic'); return; }
    if (k === 'k') { e.preventDefault(); fmt('link'); return; }
    if (k === 's') { e.preventDefault(); void flush(); return; }
    if (e.shiftKey && (k === 'x' || k === 's')) { e.preventDefault(); fmt('strike'); return; }
    if (k === 'enter') { e.preventDefault(); fmt('task'); return; }
  }
  if (e.key === 'Enter' && !mod && !e.shiftKey && !e.isComposing) {
    const next = continueList(editState());
    if (next) { e.preventDefault(); applyEdit(next); }
    return;
  }
  if (e.key === 'Tab' && !mod) {
    const next = indentLines(editState(), e.shiftKey);
    if (next) { e.preventDefault(); applyEdit(next); }
  }
}

function onPaste(e) {
  const files = [...(e.clipboardData?.files || [])];
  if (files.some((f) => /^image\//.test(f.type))) {
    e.preventDefault();
    void addPictures(files);
  }
}

function onDrop(e) {
  const files = [...(e.dataTransfer?.files || [])];
  if (!files.length) return;
  e.preventDefault();
  noteDoc?.classList.remove('is-drop');
  void addPictures(files);
}

function onDragOver(e) {
  if (![...(e.dataTransfer?.types || [])].includes('Files') || sourceEl.readOnly) return;
  e.preventDefault();
  noteDoc?.classList.add('is-drop');
}

/** Clicks inside the rendered note: boxes tick, links open, tags filter. */
function onPreviewClick(e) {
  const box = e.target.closest?.('input[type="checkbox"][data-line]');
  if (box) {
    if (!current || isTrashed(current)) { e.preventDefault(); return; }
    const next = toggleTaskLine(sourceEl.value, Number(box.dataset.line), box.checked);
    if (next !== sourceEl.value) {
      sourceEl.value = next;
      onEdit();
    }
    return;
  }
  const tagBtn = e.target.closest?.('.notes-tag[data-tag]');
  if (tagBtn) {
    e.preventDefault();
    if (view === 'trash') setView('notes');
    setTag(tagBtn.dataset.tag);
    nav?.back?.();
    return;
  }
  const a = e.target.closest?.('a[href]');
  if (a) {
    e.preventDefault();
    void openUrl(a.href);
  }
}

/* ── Menus ──────────────────────────────────────────────────── */

function rowMenu(n) {
  if (view === 'trash') {
    return [
      { type: 'item', label: t('plugin.notes.action.restore', null, 'Restore'), icon: 'ui/undo', onClick: () => void restoreNote(n) },
      { type: 'item', label: t('plugin.notes.action.purge', null, 'Delete for good'), icon: 'ui/trash', danger: true, onClick: () => void purgeNote(n) },
    ];
  }
  return [
    { type: 'item', label: n.pinned ? t('plugin.notes.action.unpin', null, 'Unpin') : t('plugin.notes.action.pin', null, 'Pin'), icon: 'ui/pin', onClick: () => void togglePin(n) },
    { type: 'item', label: n.archived ? t('plugin.notes.action.unarchive', null, 'Move to notes') : t('plugin.notes.action.archive', null, 'Archive'), icon: 'ui/archive', onClick: () => void toggleArchive(n) },
    { type: 'separator' },
    ...exportMenuEntries(n),
    { type: 'separator' },
    { type: 'item', label: t('plugin.notes.action.delete', null, 'Delete'), icon: 'ui/trash', danger: true, onClick: () => void trashNote(n) },
  ];
}

/* ── Tile ───────────────────────────────────────────────────── */

function buildListPane() {
  listPane = document.createElement('div');
  listPane.className = 'notes-list';

  listScroll = document.createElement('div');
  listScroll.className = 'notes-list-scroll';
  listPane.appendChild(listScroll);

  tagStrip = document.createElement('div');
  tagStrip.className = 'notes-tags';
  tagStrip.setAttribute('role', 'group');
  tagStrip.setAttribute('aria-label', t('plugin.notes.tags', null, 'Tags'));
  tagStrip.hidden = true;
  listScroll.appendChild(tagStrip);

  rowsEl = document.createElement('div');
  rowsEl.className = 'notes-rows';
  rowsEl.setAttribute('role', 'list');
  listScroll.appendChild(rowsEl);

  releasePull = pullRefresh(listScroll, () => loadList());
  return listPane;
}

/** The window bar: sections, search, then the actions (New note first). */
function buildBar() {
  const bar = document.createElement('div');
  bar.className = 'notes-bar';
  bar.dataset.windowBar = '';
  viewSwitch = segmented({
    label: t('plugin.notes.view.label', null, 'Show'),
    options: [
      { value: 'notes', label: t('plugin.notes.view.notes', null, 'Notes'), icon: 'ui/doc' },
      { value: 'archive', label: t('plugin.notes.view.archive', null, 'Archive'), icon: 'ui/archive' },
      { value: 'trash', label: t('plugin.notes.view.trash', null, 'Trash'), icon: 'ui/trash' },
    ],
    value: view,
    onChange: setView,
  });
  viewSwitch.classList.add('notes-views');
  searchEl = searchBar({
    placeholder: t('plugin.notes.search', null, 'Search notes'),
    onInput: (value) => {
      query = value;
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => { lastReveal = ''; showList(); void loadList(); }, 220);
    },
    onClear: () => { query = ''; void loadList(); },
    clearLabel: t('plugin.notes.searchClear', null, 'Clear search'),
  });
  searchEl.classList.add('notes-search');
  const newBtn = button({ icon: 'ui/plus', label: t('plugin.notes.action.new', null, 'New note'), variant: 'primary', size: 'sm', onClick: () => void newNote() });
  newBtn.dataset.keep = '';
  const importBtn = toolButton('ui/upload', t('plugin.notes.action.import', null, 'Import'), () => void importFiles());
  emptyTrashBtn = toolButton('ui/trash', t('plugin.notes.action.emptyTrash', null, 'Empty the trash'), () => void emptyTrash(), { danger: true });
  emptyTrashBtn.hidden = true;
  bar.append(viewSwitch, searchEl, newBtn, importBtn, emptyTrashBtn);
  return bar;
}

function buildNotePane() {
  notePane = document.createElement('div');
  notePane.className = 'notes-note';

  modeSwitch = segmented({
    label: t('plugin.notes.mode.label', null, 'View'),
    options: [
      { value: 'write', label: t('plugin.notes.mode.write', null, 'Write'), icon: 'ui/pencil' },
      { value: 'read', label: t('plugin.notes.mode.read', null, 'Read'), icon: 'ui/eye' },
    ],
    value: mode,
    onChange: setMode,
  });
  modeSwitch.dataset.foldable = '';
  statusEl = document.createElement('span');
  statusEl.className = 'notes-status';
  statusEl.setAttribute('role', 'status');
  const spacer = document.createElement('span');
  spacer.className = 'notes-spacer';

  pinBtn = toolButton('ui/pin', t('plugin.notes.action.pin', null, 'Pin'), () => void togglePin());
  pinBtn.classList.add('notes-pin');
  colorBtn = toolButton('ui/palette', t('plugin.notes.action.color', null, 'Colour'), openColor);
  archiveBtn = toolButton('ui/archive', t('plugin.notes.action.archive', null, 'Archive'), () => void toggleArchive());
  exportBtn = toolButton('ui/download', t('plugin.notes.action.export', null, 'Export'), openExportMenu);
  deleteBtn = toolButton('ui/trash', t('plugin.notes.action.delete', null, 'Delete'), () => void trashNote(), { danger: true });
  restoreBtn = toolButton('ui/undo', t('plugin.notes.action.restore', null, 'Restore'), () => void restoreNote());
  purgeBtn = toolButton('ui/trash', t('plugin.notes.action.purge', null, 'Delete for good'), () => void purgeNote(), { danger: true });

  noteBar = toolbar([modeSwitch, statusEl, spacer, pinBtn, colorBtn, archiveBtn, exportBtn, deleteBtn, restoreBtn, purgeBtn], {
    className: 'notes-note-bar',
    label: t('plugin.notes.noteActions', null, 'Note actions'),
    compact: true,
  });
  noteBar.dataset.paneBar = '';
  notePane.appendChild(noteBar);

  const F = (iconName, labelKey, fallback, kind) => toolButton(iconName, t(labelKey, null, fallback), () => fmt(kind));
  formatRow = toolbar([
    F('ui/heading', 'plugin.notes.format.heading', 'Heading', 'h2'),
    F('ui/bold', 'plugin.notes.format.bold', 'Bold', 'bold'),
    F('ui/italic', 'plugin.notes.format.italic', 'Italic', 'italic'),
    F('ui/strikethrough', 'plugin.notes.format.strike', 'Strikethrough', 'strike'),
    F('ui/check', 'plugin.notes.format.checklist', 'Checklist', 'task'),
    F('ui/list', 'plugin.notes.format.bullets', 'Bulleted list', 'bullet'),
    F('ui/list-ordered', 'plugin.notes.format.numbers', 'Numbered list', 'number'),
    F('ui/indent', 'plugin.notes.format.quote', 'Quote', 'quote'),
    F('ui/type', 'plugin.notes.format.code', 'Code', 'code'),
    F('ui/link', 'plugin.notes.format.link', 'Link', 'link'),
    F('ui/image', 'plugin.notes.format.image', 'Picture', 'image'),
  ], { className: 'notes-format', label: t('plugin.notes.format.label', null, 'Formatting'), compact: true });
  // Keep the caret in the source while a formatting button is pressed.
  formatRow.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
  notePane.appendChild(formatRow);

  noteScroll = document.createElement('div');
  noteScroll.className = 'notes-note-scroll';
  notePane.appendChild(noteScroll);

  noteEmpty = emptyState({
    title: t('plugin.notes.empty.noNote', null, 'No note open'),
    body: t('plugin.notes.empty.noNoteBody', null, 'Pick a note from the list or write a new one.'),
  });
  noteEmpty.classList.add('notes-note-empty');
  noteScroll.appendChild(noteEmpty);

  noteDoc = document.createElement('article');
  noteDoc.className = 'notes-doc';
  noteDoc.hidden = true;

  titleInput = document.createElement('input');
  titleInput.type = 'text';
  titleInput.className = 'notes-title-input';
  titleInput.maxLength = 200;
  titleInput.setAttribute('aria-label', t('plugin.notes.editor.title', null, 'Title'));
  titleInput.addEventListener('input', onEdit);
  titleInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || (e.key === 'ArrowDown' && titleInput.selectionStart === titleInput.value.length)) {
      e.preventDefault();
      if (mode === 'write') { sourceEl.focus(); sourceEl.setSelectionRange(0, 0); }
    }
  });

  metaEl = metaLine([], 'notes-doc-meta');

  const panes = document.createElement('div');
  panes.className = 'notes-doc-panes';
  sourceEl = document.createElement('textarea');
  sourceEl.className = 'notes-source';
  sourceEl.spellcheck = true;
  sourceEl.setAttribute('aria-label', t('plugin.notes.editor.body', null, 'Note text'));
  sourceEl.placeholder = t('plugin.notes.editor.placeholder', null, 'Write in markdown: # heading, **bold**, - [ ] to do, #tag');
  sourceEl.addEventListener('input', onEdit);
  sourceEl.addEventListener('keydown', onSourceKey);
  sourceEl.addEventListener('paste', onPaste);
  previewEl = document.createElement('div');
  previewEl.className = 'notes-preview';
  previewEl.addEventListener('click', onPreviewClick);
  previewEl.addEventListener('dblclick', (e) => {
    if (mode === 'read' && current && !isTrashed(current) && !e.target.closest('a, input, button')) setMode('write');
  });
  panes.append(sourceEl, previewEl);

  noteDoc.append(titleInput, metaEl, panes);
  noteDoc.addEventListener('dragover', onDragOver);
  noteDoc.addEventListener('dragleave', () => noteDoc.classList.remove('is-drop'));
  noteDoc.addEventListener('drop', onDrop);
  noteScroll.appendChild(noteDoc);
  return notePane;
}

function onKeydown(e) {
  if (!tileEl?.contains(document.activeElement) && document.activeElement !== document.body) return;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && !e.shiftKey && e.key.toLowerCase() === 'n' && tileEl?.contains(document.activeElement)) {
    e.preventDefault();
    void newNote();
  } else if (mod && e.key.toLowerCase() === 'f' && tileEl?.contains(document.activeElement)) {
    e.preventDefault();
    nav?.back?.();
    searchEl?.input?.focus();
  }
}

function onHide() {
  if (document.visibilityState === 'hidden') void flush();
}

/** Create the Notes window. */
export function mountNotesTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();
  mode = readMode();

  tileEl = document.createElement('section');
  tileEl.className = 'tile notes-tile';
  tileEl.dataset.plugin = NOTES_PLUGIN;

  tileEl.appendChild(buildBar());

  bodyEl = document.createElement('div');
  bodyEl.className = 'notes-body';
  bodyEl.append(buildListPane(), buildNotePane());
  tileEl.appendChild(bodyEl);

  nav = paneStack(bodyEl, {
    panes: [
      { id: 'list', el: listPane },
      { id: 'note', el: notePane },
    ],
    onChange: ({ id, stacked }) => {
      // Back to the list on a phone: an untouched draft disappears.
      if (stacked && id === 'list') {
        void flush().then(() => dropIfEmpty(current));
      }
    },
  });

  setCurrent(null);
  void loadList().then(() => {
    const handed = takeHandOff();
    if (handed?.note) void showNote(handed.note);
    else if (handed?.new) void newNote();
  });
  document.addEventListener('keydown', onKeydown);
  document.addEventListener('visibilitychange', onHide);
  return tileEl;
}

/** Deactivated: save what is pending and drop the window. */
export function unmountNotesTile() {
  if (dirty) void flush();
  closeColor();
  document.removeEventListener('keydown', onKeydown);
  document.removeEventListener('visibilitychange', onHide);
  window.clearTimeout(searchTimer);
  releasePull?.();
  releasePull = null;
  modeSwitch?.destroy?.();
  viewSwitch?.destroy?.();
  nav?.destroy();
  nav = null;
  tileEl?.remove();
  tileEl = null;
  bodyEl = listPane = listScroll = notePane = null;
  searchEl = viewSwitch = tagStrip = rowsEl = emptyTrashBtn = null;
  noteBar = modeSwitch = statusEl = formatRow = noteScroll = noteEmpty = noteDoc = null;
  titleInput = metaEl = previewEl = null;
  pinBtn = colorBtn = archiveBtn = exportBtn = deleteBtn = restoreBtn = purgeBtn = null;
  lastReveal = '';
  // `sourceEl` and `current` stay until a pending save has read them.
  const pending = saving;
  const clear = () => { if (!tileEl) { sourceEl = null; current = null; dirty = false; } };
  if (pending) pending.finally(clear); else clear();
}

export function getNotesTileElement() {
  return tileEl;
}

/* ── AI wiring ──────────────────────────────────────────────── */

async function onAgentActions(e) {
  const actions = (e.detail || []).filter((a) => /^notes_/.test(a?.action || '') && a?.result !== 'error');
  if (!actions.length) return;
  window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: NOTES_PLUGIN } }));
  if (!tileEl) return;
  const last = actions[actions.length - 1];
  const id = last.data?.note_id;
  const action = last.action;
  if (action === 'notes_delete' && last.data?.deleted && current?.note_id === id) setCurrent(null);
  if (action === 'notes_empty_trash' && isTrashed(current)) setCurrent(null);
  // The assistant's note: show it in the view that holds it.
  if (id && ['notes_create', 'notes_update', 'notes_check', 'notes_tag', 'notes_pin', 'notes_import', 'notes_read', 'notes_restore', 'notes_archive'].includes(action)) {
    const target = last.data?.trashed ? 'trash' : last.data?.archived ? 'archive' : 'notes';
    if (target !== view) { view = target; viewSwitch?.setValue(view, { silent: true }); }
    await loadList();
    if (current?.note_id === id && dirty) {
      toast(t('plugin.notes.toast.changedByAssistant', null, 'The assistant changed this note; your unsaved edits were kept'), { type: 'info' });
      return;
    }
    try {
      const full = await apiGet(id);
      if (full && tileEl) { setCurrent(full); nav?.show('note'); }
    } catch (_) { /* gone meanwhile */ }
    return;
  }
  await loadList();
}

/* ── Opening a note from outside (the launcher's search) ─────── */

/** A hand-off: `{ note }` shows a note, `{ new: true }` starts one. */
function handOffOf(d) {
  if (d?.name !== NOTES_PLUGIN) return null;
  if (typeof d.note === 'string' && d.note) return { note: d.note };
  if (d.new === true) return { new: true };
  return null;
}

/** A hand-off left before the window mounted (`openPluginWith`). */
function takeHandOff() {
  const pending = window.__pendingPluginFocus;
  const hit = handOffOf(pending);
  if (!hit) return null;
  window.__pendingPluginFocus = null;
  return Date.now() - (pending.ts || 0) < 60000 ? hit : null;
}

/** Show one note, switching to the view that holds it. */
async function showNote(id) {
  if (!tileEl) return;
  if (dirty) await flush();
  try {
    const full = await apiGet(id);
    if (!full || !tileEl) return;
    const target = isTrashed(full) ? 'trash' : full.archived ? 'archive' : 'notes';
    if (target !== view) {
      view = target;
      viewSwitch?.setValue(view, { silent: true });
      await loadList();
    }
    setCurrent(full);
    nav?.show('note');
  } catch (_) { /* gone meanwhile */ }
}

let wired = false;
export function wireNotesEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('agent:actions', (e) => void onAgentActions(e));
  window.addEventListener('plugin:focus', (e) => {
    const hit = handOffOf(e.detail);
    if (!hit || !tileEl) return;
    if (window.__pendingPluginFocus?.name === NOTES_PLUGIN) window.__pendingPluginFocus = null;
    if (hit.note) void showNote(hit.note);
    else void newNote();
  });
  window.addEventListener('beforeunload', () => { if (dirty) void flush(); });
  window.addEventListener('notes:changed', (e) => void onNoteChanged(e.detail));
}

/** The desktop widget saved a note: show its text unless it is being typed here. */
async function onNoteChanged(detail) {
  if (detail?.source !== 'widget' || !tileEl) return;
  const id = detail.note_id;
  const editing = current?.note_id === id
    && (dirty || saving || document.activeElement === sourceEl || document.activeElement === titleInput);
  if (current?.note_id !== id || editing) { void loadList(); return; }
  try {
    const full = await apiGet(id);
    if (!full || !tileEl || current?.note_id !== id || dirty) return;
    setCurrent(full);
    patchRow(full);
  } catch (_) { void loadList(); }
}

/** Entries core splices into this window's right-click menu. */
export function notesContextMenu() {
  const items = [
    { type: 'item', label: t('plugin.notes.action.new', null, 'New note'), icon: 'ui/plus', onClick: () => void newNote() },
    { type: 'item', label: t('plugin.notes.action.import', null, 'Import'), icon: 'ui/upload', onClick: () => void importFiles() },
    { type: 'item', label: t('plugin.notes.ctx.refresh', null, 'Refresh'), icon: 'ui/refresh', onClick: () => void loadList() },
  ];
  if (view === 'trash') {
    items.push({ type: 'separator' });
    items.push({ type: 'item', label: t('plugin.notes.action.emptyTrash', null, 'Empty the trash'), icon: 'ui/trash', danger: true, disabled: !counts.trash, onClick: () => void emptyTrash() });
  }
  return items;
}

export default {
  name: 'notes',
  icon: 'ui/doc',
  mount: mountNotesTile,
  unmount: unmountNotesTile,
  getElement: getNotesTileElement,
  wireEvents: wireNotesEvents,
  contextMenu: notesContextMenu,
};
