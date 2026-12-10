import {
  button, controlButton, toolButton, searchBar, segmented, emptyState, toast, confirmDialog,
  promptDialog, paneStack, toolbar, menuSurface, placePopover, icon,
  pullRefresh, selectControl, toggleRow, pushBack, spinner, modal, progress,
} from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t, tp } from '../../js/i18n.js';

/** Something done, for a child's trophies (nothing on an adult's account or an older host). */
const familyEvent = (name, value) => { import('../../js/familyTrophies.js').then((m) => m.familyEvent(name, value)).catch(() => {}); };
import { openUrl } from '../../js/linkRouter.js';
import { openContextMenu } from '../../js/contextMenu.js';
import { saveOrDownload, openWithPlugin, onOpenFromFiles, pickFiles, revealInFiles } from '../../js/files.js';
import { askInChat } from '../../js/textInput.js';
import {
  DEFAULT_SETTINGS, HIGHLIGHT_COLORS, mergeSettings, settingsStyle, padFor, columns, pageCount, pageAt,
  locateOffset, segments, bookProgress, locateProgress, percent, nthIndex, tapZone, initials, hueFor,
} from './model.js';
import { createDiscover, pdfAppInstalled } from './discover.js';
import { createReadAloud } from './readaloud.js';
import { openCoreWindowSection } from '../../js/tiles.js';

/**
 * plugin.js — the Reader plugin's window.
 *
 * Three panes in a pane stack (ui paneStack), always one at a time: the
 * library (the floor), Discover and the open book.
 *
 *   library: the window bar holds the All / Reading / Finished / Papers
 *             sections, the search, Import, Discover, Look for new books
 *             and the sort; the body is the covers in a grid (cover or a
 *             placeholder, title, author, progress). Import
 *             copies a file into ~/Books; the list rescans the library
 *             folders when it is stale (server side) and on pull/refresh.
 *   discover — find and download free e-books (discover.js): Project
 *             Gutenberg, Standard Ebooks, arXiv papers and the user's OPDS
 *             catalogues.
 *   PDFs    — read as text once reflowed (POST /books/:id/reflow, converted
 *             in the reader's own binary, cached). Opening one that is not
 *             reflowed yet asks: reflow it, or open it in the PDF app (only
 *             offered when that app is installed; otherwise Show in Files).
 *             A reflowed PDF shows one short line saying the layout may be
 *             imperfect and an "Open original PDF" action in the bar.
 *   reader  — the bar (title, contents, search, bookmark, appearance,
 *             assistant), the page and a footer with the chapter, the page
 *             number, the percent and a progress track that seeks. Paged
 *             mode lays the chapter out in CSS columns (two side by side on
 *             a wide window) and moves them; scroll mode scrolls. Arrows,
 *             PageUp/Down, Space, tap zones (left/right thirds; the middle
 *             hides the chrome) and swipes turn pages. A side panel holds
 *             the table of contents, bookmarks, highlights (exportable as
 *             markdown) and search. Read aloud (readaloud.js) speaks the
 *             book with the desktop's voice, highlighting the sentence.
 *
 * Chapters come sanitized from the server (no scripts; pictures, links and
 * the book's own CSS rewritten to plugin routes). A location is
 * `chapter:offset` with the offset counted in characters of the chapter's
 * textContent, the unit the server uses, so positions, highlights and search
 * hits mean the same on both sides. The position saves itself (debounced).
 *
 * AI wiring: `reader_*` tool outcomes arrive via `agent:actions`; the window
 * opens the book at the place `reader_open` chose, applies settings and
 * refreshes highlights/bookmarks the assistant changed. Selected text can
 * be explained, translated or looked up by the assistant (`askInChat`).
 */

export const READER_PLUGIN = 'reader';
const SAVE_DELAY = 800;
const OPEN_KEY = 'reader.openBook';
const FILTER_KEY = 'reader.filter';
const SORT_KEY = 'reader.sort';
const COLOR_HEX = { yellow: '#f5c518', green: '#4cc38a', blue: '#4f8ff7', pink: '#f06fa8', purple: '#a77bf3' };

/* ── State ──────────────────────────────────────────────────── */

let tileEl = null;
let bodyEl = null;
let nav = null;
let discover = null;
let releasePull = null;

// Library
let libPane = null;
let libScroll = null;
let gridEl = null;
let filterSwitch = null;
let pdfOriginalBtn = null;
let reflowNote = null;
let sortSelect = null;
let books = [];
let query = '';
let filter = readPref(FILTER_KEY, 'all');
let sort = readPref(SORT_KEY, 'recent');
let searchTimer = 0;
let loadSeq = 0;

// Reader
let readPane = null;
let barTitle = null;
let bookmarkBtn = null;
let stageEl = null;
let viewportEl = null;
let pageEl = null;
let cssHolder = null;
let footChapter = null;
let footPage = null;
let footPercent = null;
let trackEl = null;
let trackFill = null;
let loadingEl = null;
let panelEl = null;
let panelTabs = null;
let panelBody = null;
let panelTab = 'contents';
let releasePanelBack = null;
let popup = null;
let popupAnchor = null;
let selBar = null;
let ttsBtn = null;
let readAloud = null;
let pendingReadAloud = null;   // a reader_read_aloud start waiting for its book

let settings = { ...DEFAULT_SETTINGS };
let book = null;            // the open book (payload of GET /books/:id)
let chapterIndex = 0;
let chapterTitle = '';
let pages = 1;
let page = 0;
let step = 0;
let gap = 0;
let chapterSeq = 0;
let saveTimer = 0;
let settingsTimer = 0;
let relayoutTimer = 0;
let resizeObs = null;
let searchQuery = '';
let searchHits = [];
let searchPanelTimer = 0;
let swipe = null;
let fileOpening = false;
const chapterCache = new Map();

function readPref(key, fallback) {
  try { return localStorage.getItem(key) || fallback; } catch (_) { return fallback; }
}

function writePref(key, value) {
  try { if (value == null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch (_) { /* private mode */ }
}

/* ── Stylesheet ─────────────────────────────────────────────── */

function ensureStylesheet() {
  const id = 'reader-plugin-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = '/plugins/reader/plugin.css';
  document.head.appendChild(link);
}

/* ── API ────────────────────────────────────────────────────── */

const enc = encodeURIComponent;

async function api(path, options) {
  const res = await apiFetch(path, options);
  return res?.data;
}

const putJson = (path, body) => api(path, { method: 'PUT', body: JSON.stringify(body) });
const postJson = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) });

/* ── Helpers ────────────────────────────────────────────────── */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function authorsOf(b) {
  return (b?.authors || []).join(', ');
}

function untitled() {
  return t('plugin.reader.untitled', null, 'Untitled');
}

function errorToast(e, key, fallback) {
  toast(e?.message || t(key, null, fallback), { type: 'error' });
}

/* ── Library ────────────────────────────────────────────────── */

async function loadLibrary({ rescan = false } = {}) {
  const seq = ++loadSeq;
  const qs = new URLSearchParams({ sort, filter });
  if (query.trim()) qs.set('q', query.trim());
  if (rescan) qs.set('rescan', '1');
  try {
    const data = await api(`/api/reader/library?${qs}`);
    if (seq !== loadSeq || !tileEl) return;
    books = data?.books || [];
    if (rescan && data?.scan) {
      const added = data.scan.added || 0;
      toast(added
        ? tp('plugin.reader.toast.added', added, { count: added }, `${added} new books`)
        : t('plugin.reader.toast.upToDate', null, 'The library is up to date'), { type: 'ok' });
    }
  } catch (e) {
    if (seq !== loadSeq) return;
    errorToast(e, 'plugin.reader.toast.loadFailed', 'Could not load the library');
  }
  renderLibrary();
}

function renderLibrary() {
  if (!gridEl) return;
  gridEl.textContent = '';
  if (!books.length) {
    const searching = query.trim() || filter !== 'all';
    const empty = emptyState({
      icon: searching ? 'ui/search' : 'ui/doc',
      title: searching ? t('plugin.reader.empty.noMatch', null, 'Nothing found') : t('plugin.reader.empty.title', null, 'No books yet'),
      body: searching
        ? t('plugin.reader.empty.noMatchBody', null, 'No book matches this search.')
        : t('plugin.reader.empty.body', null, 'Put EPUB, TXT, MD or CBZ files in ~/Books, or import one.'),
      action: searching ? null : button({ icon: 'ui/upload', label: t('plugin.reader.action.import', null, 'Import'), variant: 'primary', size: 'sm', onClick: () => void importBooks() }),
    });
    empty.classList.add('reader-empty');
    gridEl.appendChild(empty);
    return;
  }
  for (const b of books) gridEl.appendChild(cardFor(b));
}

function coverFor(b, className = 'reader-cover') {
  const cover = el('span', className);
  cover.setAttribute('aria-hidden', 'true');
  const placeholder = () => {
    cover.textContent = '';
    cover.classList.add('is-placeholder');
    cover.style.setProperty('--cover-hue', String(hueFor(b.title || b.file_name)));
    cover.appendChild(el('span', 'reader-cover-initials', initials(b.title || b.file_name)));
    cover.appendChild(el('span', 'reader-cover-title', b.title || b.file_name || ''));
  };
  if (b.cover_url) {
    const img = document.createElement('img');
    img.src = b.cover_url;
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.onerror = placeholder;
    cover.appendChild(img);
  } else {
    placeholder();
  }
  if (b.format && b.format !== 'epub') cover.appendChild(el('span', 'reader-format', b.format.toUpperCase()));
  return cover;
}

function cardFor(b) {
  const card = controlButton();
  card.className = 'reader-card';
  card.dataset.id = b.book_id;
  card.setAttribute('aria-label', [b.title, authorsOf(b)].filter(Boolean).join(', '));
  card.appendChild(coverFor(b));
  const meta = el('span', 'reader-card-meta');
  meta.appendChild(el('span', 'reader-card-title', b.title || b.file_name || untitled()));
  const sub = [authorsOf(b)];
  if (b.series) sub.push(b.series_index != null ? `${b.series} ${b.series_index}` : b.series);
  meta.appendChild(el('span', 'reader-card-sub', sub.filter(Boolean).join(' · ')));
  if (b.finished || b.progress > 0) {
    const bar = el('span', 'reader-card-progress');
    const fill = el('span', 'reader-card-progress-fill');
    fill.style.width = `${b.finished ? 100 : percent(b.progress)}%`;
    bar.appendChild(fill);
    meta.appendChild(bar);
    meta.appendChild(el('span', 'reader-card-percent', b.finished
      ? t('plugin.reader.finished', null, 'Finished')
      : `${percent(b.progress)}%`));
  }
  card.appendChild(meta);
  card.addEventListener('click', () => void openBook(b));
  card.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openContextMenu(cardMenu(b), e.clientX, e.clientY);
  });
  return card;
}

function cardMenu(b) {
  const items = [
    { type: 'item', label: t('plugin.reader.action.open', null, 'Open'), icon: 'ui/doc', onClick: () => void openBook(b) },
    {
      type: 'item',
      label: b.finished ? t('plugin.reader.action.markUnread', null, 'Mark as not finished') : t('plugin.reader.action.markFinished', null, 'Mark as finished'),
      icon: 'ui/check',
      onClick: () => void markFinished(b, !b.finished),
    },
  ];
  if (b.format === 'pdf' && b.home_path) {
    items.push({ type: 'item', label: t('plugin.reader.pdf.original', null, 'Open original PDF'), icon: 'ui/file', onClick: () => void openOriginalPdf(b) });
  }
  if (b.home_path) {
    items.push({ type: 'item', label: t('plugin.reader.action.showInFiles', null, 'Show in Files'), icon: 'ui/folder-open', onClick: () => revealInFiles(b.home_path.split('/').slice(0, -1).join('/')) });
  }
  items.push({ type: 'separator' });
  items.push({ type: 'item', label: t('plugin.reader.action.remove', null, 'Remove from library'), icon: 'ui/close', onClick: () => void removeBook(b, false) });
  items.push({ type: 'item', label: t('plugin.reader.action.deleteFile', null, 'Delete the file'), icon: 'ui/trash', danger: true, onClick: () => void removeBook(b, true) });
  return items;
}

async function markFinished(b, finished) {
  try {
    await postJson(`/api/reader/books/${enc(b.book_id)}/finished`, { finished });
    if (finished) familyEvent('book', b.book_id);
    await loadLibrary();
  } catch (e) {
    errorToast(e, 'plugin.reader.toast.failed', 'Something went wrong');
  }
}

async function removeBook(b, deleteFile) {
  const ok = await confirmDialog(deleteFile
    ? t('plugin.reader.confirm.deleteFile', { title: b.title }, `Delete "${b.title}" from the disk? Its highlights go too.`)
    : t('plugin.reader.confirm.remove', { title: b.title }, `Remove "${b.title}" from the library? The file stays where it is.`));
  if (!ok) return;
  try {
    await api(`/api/reader/books/${enc(b.book_id)}${deleteFile ? '?file=1' : ''}`, { method: 'DELETE' });
    if (book?.book_id === b.book_id) closeBook();
    await loadLibrary();
  } catch (e) {
    errorToast(e, 'plugin.reader.toast.failed', 'Something went wrong');
  }
}

async function importFiles(files) {
  let last = null;
  for (const file of files) {
    try {
      last = await api('/api/reader/import', {
        method: 'POST',
        body: file,
        headers: { 'Content-Type': 'application/octet-stream', 'x-file-name': enc(file.name || 'book.epub') },
      });
      toast(t('plugin.reader.toast.imported', { title: last?.title || file.name }, `Added "${last?.title || file.name}"`), { type: 'ok' });
    } catch (e) {
      toast(`${file.name}: ${e?.message || t('plugin.reader.toast.importFailed', null, 'Could not import the book')}`, { type: 'error' });
    }
  }
  await loadLibrary();
  return last;
}

async function importBooks() {
  const files = await pickFiles({ accept: '.epub,.pdf,.txt,.md,.markdown,.cbz,application/epub+zip,application/pdf,text/plain,text/markdown', multiple: true });
  if (!files?.length) return;
  const last = await importFiles(files);
  if (files.length === 1 && last?.book_id) void openBook(last);
}

/* ── Opening a book ─────────────────────────────────────────── */

async function openPath(path) {
  try {
    const b = await postJson('/api/reader/open-path', { path });
    if (b?.book_id) await openBook(b);
  } catch (e) {
    errorToast(e, 'plugin.reader.toast.openFailed', 'Could not open the book');
  }
}

/** Open a book (a library row or `{ book_id }`), optionally at a place. */
async function openBook(b, { chapter = null, offset = null } = {}) {
  if (!tileEl || !b?.book_id) return;
  hidePopup();
  hideSelBar();
  if (book?.book_id !== b.book_id) readAloud?.stop();
  showLoading(true);
  nav?.show('reader');
  try {
    const full = await api(`/api/reader/books/${enc(b.book_id)}`);
    if (!tileEl) return;
    if (full.format === 'pdf' && !full.reflowed) {
      showLoading(false);
      if (!book) nav?.back?.();
      else nav?.show('reader');
      offerReflow(full);
      return;
    }
    if (book?.book_id !== full.book_id) chapterCache.clear();
    book = full;
    writePref(OPEN_KEY, book.book_id);
    searchHits = [];
    searchQuery = '';
    barTitle.textContent = book.title || untitled();
    syncReflowNote();
    barTitle.title = [book.title, authorsOf(book)].filter(Boolean).join(', ');
    const ch = chapter ?? book.chapter ?? 0;
    const off = offset ?? (chapter == null ? book.offset : 0) ?? 0;
    await loadChapter(Math.min(ch, chapterCount() - 1), { offset: off });
    if (panelEl && !panelEl.hidden) renderPanel();
    if (pendingReadAloud && pendingReadAloud.book_id === book.book_id) {
      const pending = pendingReadAloud;
      pendingReadAloud = null;
      await agentReadAloud(pending);
    }
  } catch (e) {
    showLoading(false);
    errorToast(e, 'plugin.reader.toast.openFailed', 'Could not open the book');
    if (!book) nav?.back?.();
  }
}

/* ── PDFs: reflow or the original ───────────────────────────── */

/** The original PDF in the PDF app when it is installed, else in Files. */
async function openOriginalPdf(b) {
  if (!b?.home_path) {
    toast(t('plugin.reader.pdf.outside', null, 'This PDF is outside your home folder'), { type: 'info' });
    return;
  }
  if (await pdfAppInstalled()) {
    void openWithPlugin({ plugin: 'pdf', path: b.home_path, name: b.file_name });
  } else {
    revealInFiles(b.home_path.split('/').slice(0, -1).join('/'));
  }
}

let reflowDialog = null;

/** Ask what to do with a PDF that is not reflowed yet. */
async function offerReflow(b) {
  reflowDialog?.destroy?.();
  const hasPdfApp = await pdfAppInstalled();
  const body = el('div', 'reader-reflow-ask');
  body.appendChild(el('p', 'reader-reflow-text', t('plugin.reader.pdf.ask', null, 'Reflow this PDF to read it as a book? The layout may be imperfect.')));
  const prog = progress({ value: 0 });
  const progText = el('p', 'reader-reflow-progress-text');
  const progWrap = el('div', 'reader-reflow-progress');
  progWrap.append(prog, progText);
  progWrap.hidden = true;
  body.appendChild(progWrap);
  const actions = el('div', 'reader-reflow-actions');
  const reflowBtn = button({
    icon: 'ui/doc',
    label: t('plugin.reader.pdf.reflow', null, 'Reflow'),
    variant: 'primary',
    onClick: () => void runReflow(b, { prog, progText, progWrap, actions }),
  });
  reflowBtn.dataset.keep = '';
  actions.appendChild(reflowBtn);
  if (b.home_path) {
    actions.appendChild(hasPdfApp
      ? button({ icon: 'ui/file', label: t('plugin.reader.pdf.openApp', null, 'Open in the PDF app'), variant: 'ghost', onClick: () => { reflowDialog?.close(); void openWithPlugin({ plugin: 'pdf', path: b.home_path, name: b.file_name }); } })
      : button({ icon: 'ui/folder-open', label: t('plugin.reader.action.showInFiles', null, 'Show in Files'), variant: 'ghost', onClick: () => { reflowDialog?.close(); revealInFiles(b.home_path.split('/').slice(0, -1).join('/')); } }));
  }
  body.appendChild(actions);
  reflowDialog = modal({ title: b.title || untitled(), body: [body], removeOnClose: true, onClose: () => { reflowDialog = null; } });
  reflowDialog.el.classList.add('reader-reflow-modal');
  reflowDialog.open();
}

async function runReflow(b, { prog, progText, progWrap, actions }) {
  for (const x of actions.querySelectorAll('button')) x.disabled = true;
  progWrap.hidden = false;
  progText.textContent = t('plugin.reader.pdf.reflowing', null, 'Reflowing…');
  const job = await reflowJob(b.book_id, (pct) => {
    if (pct != null) { prog.set(pct); progText.textContent = `${t('plugin.reader.pdf.reflowing', null, 'Reflowing…')} ${pct}%`; }
  });
  if (job.state !== 'done') {
    for (const x of actions.querySelectorAll('button')) x.disabled = false;
    progWrap.hidden = true;
    toast(job.error || t('plugin.reader.pdf.failed', null, 'Could not reflow this PDF'), { type: 'error' });
    return;
  }
  reflowDialog?.close();
  await openBook({ book_id: b.book_id });
}

/** Reflow a PDF on the server, following the job; resolves with it. */
async function reflowJob(bookId, onProgress) {
  let job;
  try {
    job = await api(`/api/reader/books/${enc(bookId)}/reflow`, { method: 'POST', body: '{}' });
  } catch (e) {
    return { state: 'error', error: e?.message };
  }
  for (;;) {
    if (job.state && job.state !== 'running') return job;
    await new Promise((r) => setTimeout(r, 400));
    try {
      job = await api(`/api/reader/discover/jobs/${enc(job.job_id)}`);
    } catch (e) {
      return { state: 'error', error: e?.message };
    }
    const total = Number(job.total) || 0;
    onProgress?.(total ? Math.min(100, Math.round((Number(job.received) || 0) * 100 / total)) : null);
  }
}

let reflowNoteHidden = '';

function syncReflowNote() {
  const on = !!(book?.format === 'pdf' && book.reflowed);
  if (pdfOriginalBtn) pdfOriginalBtn.hidden = !on;
  if (reflowNote) {
    reflowNote.hidden = !on || reflowNoteHidden === book.book_id;
    const cut = on ? book.reflow_pages : null;
    reflowNote.querySelector('.reader-reflow-note-text').textContent = cut
      ? t('plugin.reader.pdf.partial', { done: cut.done, total: cut.total }, `Reflowed from a PDF: only the first ${cut.done} of ${cut.total} pages. The original has the rest.`)
      : t('plugin.reader.pdf.note', null, 'Reflowed from a PDF: the layout may be imperfect.');
  }
}

function closeBook() {
  readAloud?.stop();
  book = null;
  writePref(OPEN_KEY, null);
  chapterCache.clear();
  if (pageEl) pageEl.textContent = '';
  closePanel();
  nav?.back?.();
}

function chapterCount() {
  return book?.chapter_list?.length || book?.chapters || 1;
}

function chapterLengths() {
  return (book?.chapter_list || []).map((c) => c.length || 0);
}

function showLoading(on) {
  if (loadingEl) loadingEl.hidden = !on;
}

/* ── Chapters and layout ────────────────────────────────────── */

async function fetchChapter(i) {
  const key = `${book.book_id}:${i}`;
  if (chapterCache.has(key)) return chapterCache.get(key);
  const p = api(`/api/reader/books/${enc(book.book_id)}/chapter?i=${i}`);
  chapterCache.set(key, p);
  p.catch(() => chapterCache.delete(key));
  if (chapterCache.size > 8) chapterCache.delete(chapterCache.keys().next().value);
  return p;
}

/**
 * Show chapter `i`. `offset` (a character offset), `anchor` (an element id),
 * `end` (the last page) or `hit` ({ query, occurrence }) say where.
 */
async function loadChapter(i, { offset = 0, anchor = null, end = false, hit = null } = {}) {
  if (!book) return;
  const seq = ++chapterSeq;
  showLoading(true);
  let data;
  try {
    data = await fetchChapter(i);
  } catch (e) {
    showLoading(false);
    errorToast(e, 'plugin.reader.toast.chapterFailed', 'Could not load the chapter');
    return;
  }
  if (seq !== chapterSeq || !pageEl || !book) return;
  chapterIndex = i;
  chapterTitle = data.title || '';
  applyBookCss(data.css || []);
  pageEl.innerHTML = data.html || '';
  pageEl.classList.toggle('is-comic', data.format === 'cbz');
  pageEl.lang = book.language || '';
  for (const img of pageEl.querySelectorAll('img')) {
    if (!img.complete) img.addEventListener('load', scheduleRelayout, { once: true });
  }
  applyHighlights();
  layout();
  if (hit) {
    const at = markHit(hit);
    if (at != null) offset = at;
  }
  if (anchor) {
    const target = pageEl.querySelector(`[id="${CSS.escape(anchor)}"]`);
    if (target) offset = offsetOfNode(target);
  }
  if (end) goPage(pages - 1, { save: false });
  else showOffset(offset);
  showLoading(false);
  updateFooter();
  scheduleSave();
  readAloud?.chapterShown(i);
  // Warm the next chapter.
  if (i + 1 < chapterCount()) void fetchChapter(i + 1).catch(() => {});
}

function applyBookCss(urls) {
  if (!cssHolder) return;
  const want = settings.publisher_styles ? urls : [];
  const have = [...cssHolder.querySelectorAll('link')].map((l) => l.getAttribute('href'));
  if (want.length === have.length && want.every((u, k) => u === have[k])) return;
  cssHolder.textContent = '';
  for (const href of want) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.addEventListener('load', scheduleRelayout, { once: true });
    cssHolder.appendChild(link);
  }
}

function applySettingsStyle() {
  if (!stageEl) return;
  const width = viewportEl?.clientWidth || 800;
  for (const [k, v] of Object.entries(settingsStyle(settings, width))) stageEl.style.setProperty(k, v);
  stageEl.dataset.theme = settings.theme;
  stageEl.dataset.layout = settings.layout;
  pageEl?.classList.toggle('reader-pub', !!settings.publisher_styles);
}

function paged() {
  return settings.layout === 'paged';
}

/** Lay the chapter out (columns or scroll) and count its pages. */
function layout() {
  if (!viewportEl || !pageEl) return;
  applySettingsStyle();
  const width = viewportEl.clientWidth;
  const height = viewportEl.clientHeight;
  const pad = padFor(settings, width);
  const padY = Math.round(Math.max(16, Math.min(40, height * 0.05)));
  stageEl.style.setProperty('--reader-pad-y', `${padY}px`);
  if (!paged()) {
    Object.assign(pageEl.style, { columnWidth: '', columnGap: '', height: '', width: '', transform: '' });
    pageEl.style.removeProperty('--reader-page-h');
    pages = 1;
    page = 0;
    step = 0;
    return;
  }
  const w = Math.max(100, width - pad * 2);
  const h = Math.max(100, height - padY * 2);
  gap = pad * 2;
  const geo = columns(w, h, gap);
  step = geo.step;
  Object.assign(pageEl.style, {
    width: `${w}px`,
    height: `${h}px`,
    columnWidth: `${geo.colWidth}px`,
    columnGap: `${gap}px`,
  });
  pageEl.style.setProperty('--reader-page-h', `${h}px`);
  stageEl.classList.toggle('is-spread', geo.spread);
  pages = pageCount(pageEl.scrollWidth, step, gap);
  page = Math.min(page, pages - 1);
  pageEl.style.transform = `translateX(${-page * step}px)`;
}

function scheduleRelayout() {
  window.clearTimeout(relayoutTimer);
  relayoutTimer = window.setTimeout(() => {
    if (!book || !pageEl) return;
    const off = currentOffset();
    layout();
    showOffset(off, { save: false });
  }, 60);
}

function goPage(n, { save = true } = {}) {
  if (!paged()) return;
  page = Math.max(0, Math.min(pages - 1, n));
  pageEl.style.transform = `translateX(${-page * step}px)`;
  updateFooter();
  if (save) scheduleSave();
}

async function next() {
  if (!book) return;
  hideSelBar();
  if (paged()) {
    if (page < pages - 1) { goPage(page + 1); return; }
  } else {
    const v = viewportEl;
    if (v.scrollTop + v.clientHeight < v.scrollHeight - 4) {
      v.scrollBy({ top: v.clientHeight * 0.9, behavior: 'smooth' });
      return;
    }
  }
  if (chapterIndex + 1 < chapterCount()) await loadChapter(chapterIndex + 1);
}

async function prev() {
  if (!book) return;
  hideSelBar();
  if (paged()) {
    if (page > 0) { goPage(page - 1); return; }
  } else if (viewportEl.scrollTop > 4) {
    viewportEl.scrollBy({ top: -viewportEl.clientHeight * 0.9, behavior: 'smooth' });
    return;
  }
  if (chapterIndex > 0) await loadChapter(chapterIndex - 1, { end: true });
}

/* ── Text offsets ───────────────────────────────────────────── */

function textNodes(root = pageEl) {
  const out = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let n = walker.nextNode();
  while (n) { out.push(n); n = walker.nextNode(); }
  return out;
}

/** Characters of the chapter before (node, local). */
function offsetAt(node, local) {
  const range = document.createRange();
  range.setStart(pageEl, 0);
  try { range.setEnd(node, local); } catch (_) { return 0; }
  return range.toString().length;
}

function offsetOfNode(target) {
  return offsetAt(target, 0);
}

function pointAt(offset) {
  const nodes = textNodes();
  const { index, local } = locateOffset(nodes.map((n) => n.data.length), offset);
  return index < 0 ? null : { node: nodes[index], local };
}

function charRect(node, local) {
  const range = document.createRange();
  const len = node.data.length;
  if (!len) return null;
  const a = Math.min(local, len - 1);
  range.setStart(node, a);
  range.setEnd(node, a + 1);
  const rects = range.getClientRects();
  return rects[0] || range.getBoundingClientRect();
}

/** The visible box of the page. */
function visibleBox() {
  const r = viewportEl.getBoundingClientRect();
  const style = getComputedStyle(viewportEl);
  return {
    left: r.left + parseFloat(style.paddingLeft || 0),
    right: r.right - parseFloat(style.paddingRight || 0),
    top: r.top + parseFloat(style.paddingTop || 0),
    bottom: r.bottom - parseFloat(style.paddingBottom || 0),
  };
}

/** Offset of the first character shown. */
function currentOffset() {
  if (!pageEl || !viewportEl) return 0;
  const box = visibleBox();
  const visible = (rect) => rect.width + rect.height > 0 && rect.right > box.left + 1 && rect.left < box.right - 1 && rect.bottom > box.top + 1 && rect.top < box.bottom - 1;
  const nodes = textNodes();
  for (const node of nodes) {
    if (!node.data.trim()) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()];
    if (!rects.some(visible)) continue;
    // Binary search the first visible character of the node.
    let lo = 0;
    let hi = node.data.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const rect = charRect(node, mid);
      const before = paged() ? rect.right <= box.left + 1 : rect.bottom <= box.top + 1;
      if (before) lo = mid + 1; else hi = mid;
    }
    return offsetAt(node, lo);
  }
  return 0;
}

/** Bring `offset` into view. */
function showOffset(offset, { save = true } = {}) {
  if (!pageEl) return;
  const p = offset > 0 ? pointAt(offset) : null;
  if (!p) {
    if (paged()) goPage(0, { save }); else viewportEl.scrollTop = 0;
    return;
  }
  const rect = charRect(p.node, p.local);
  if (!rect) return;
  if (paged()) {
    const origin = pageEl.getBoundingClientRect().left;
    goPage(pageAt(rect.left - origin, step), { save });
  } else {
    const top = rect.top - pageEl.getBoundingClientRect().top;
    viewportEl.scrollTop = Math.max(0, top - 8);
    updateFooter();
    if (save) scheduleSave();
  }
}

function offsetVisible(offset) {
  const p = pointAt(offset);
  if (!p) return false;
  const rect = charRect(p.node, p.local);
  if (!rect) return false;
  const box = visibleBox();
  return rect.right > box.left && rect.left < box.right && rect.bottom > box.top && rect.top < box.bottom;
}

function chapterFraction(offset = currentOffset()) {
  const len = book?.chapter_list?.[chapterIndex]?.length || 0;
  if (len > 0) return Math.min(1, offset / len);
  if (paged()) return pages > 1 ? page / (pages - 1) : 0;
  const v = viewportEl;
  return v.scrollHeight > v.clientHeight ? v.scrollTop / (v.scrollHeight - v.clientHeight) : 0;
}

/* ── Highlights in the page ─────────────────────────────────── */

/** Wrap `[start, end)` in elements made by `make()`. */
function wrapRange(start, end, make) {
  const nodes = textNodes();
  const parts = segments(nodes.map((n) => n.data.length), start, end);
  const made = [];
  for (const part of parts.reverse()) {
    let node = nodes[part.index];
    if (part.to < node.data.length) node.splitText(part.to);
    if (part.from > 0) node = node.splitText(part.from);
    if (!node.data.length) continue;
    const wrap = make();
    node.parentNode.insertBefore(wrap, node);
    wrap.appendChild(node);
    made.push(wrap);
  }
  return made.reverse();
}

function unwrapAll(selector) {
  for (const m of pageEl.querySelectorAll(selector)) {
    const parent = m.parentNode;
    while (m.firstChild) parent.insertBefore(m.firstChild, m);
    parent.removeChild(m);
    parent.normalize();
  }
}

function applyHighlights() {
  if (!pageEl || !book) return;
  unwrapAll('mark.reader-hl');
  const mine = (book.highlights || []).filter((h) => h.chapter === chapterIndex);
  for (const h of mine) {
    wrapRange(h.start, h.end, () => {
      const m = document.createElement('mark');
      m.className = 'reader-hl';
      m.dataset.id = h.highlight_id;
      m.dataset.color = h.color || 'yellow';
      if (h.note) {
        m.classList.add('has-note');
        m.title = h.note;
      }
      return m;
    });
  }
}

/** Mark the occurrence-th match of a query; returns its offset. */
function markHit({ query: q, occurrence = 0, offset = null }) {
  unwrapAll('mark.reader-hit');
  const text = pageEl.textContent;
  let at = offset != null && text.slice(offset, offset + q.length).toLowerCase() === q.toLowerCase() ? offset : nthIndex(text, q, occurrence);
  if (at < 0) at = nthIndex(text, q, 0);
  if (at < 0) return null;
  wrapRange(at, at + q.length, () => {
    const m = document.createElement('mark');
    m.className = 'reader-hit';
    return m;
  });
  return at;
}

async function reloadAnnotations() {
  if (!book) return;
  try {
    const [h, b] = await Promise.all([
      api(`/api/reader/books/${enc(book.book_id)}/highlights`),
      api(`/api/reader/books/${enc(book.book_id)}/bookmarks`),
    ]);
    book.highlights = h?.highlights || [];
    book.bookmarks = b?.bookmarks || [];
    const off = currentOffset();
    applyHighlights();
    layout();
    showOffset(off, { save: false });
    readAloud?.repaint();
    updateFooter();
    if (panelEl && !panelEl.hidden) renderPanel();
  } catch (_) { /* the next open refreshes */ }
}

/* ── Footer and position ────────────────────────────────────── */

function updateFooter() {
  if (!footChapter || !book) return;
  footChapter.textContent = chapterTitle || t('plugin.reader.chapterN', { n: chapterIndex + 1 }, `Chapter ${chapterIndex + 1}`);
  footPage.textContent = paged() && pages > 1
    ? t('plugin.reader.pageOf', { page: page + 1, pages }, `${page + 1} of ${pages}`)
    : '';
  const p = bookProgress(chapterLengths(), chapterIndex, chapterFraction());
  footPercent.textContent = `${percent(p)}%`;
  trackFill.style.width = `${p * 100}%`;
  trackEl.setAttribute('aria-valuenow', String(percent(p)));
  bookmarkBtn?.classList.toggle('is-active', !!bookmarkHere());
  bookmarkBtn?.setAttribute('aria-pressed', bookmarkHere() ? 'true' : 'false');
}

function bookmarkHere() {
  if (!book?.bookmarks?.length || !pageEl) return null;
  return book.bookmarks.find((b) => b.chapter === chapterIndex && offsetVisible(b.offset)) || null;
}

function scheduleSave() {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void savePosition(), SAVE_DELAY);
}

async function savePosition() {
  if (!book || !pageEl) return;
  // While reading aloud the saved place follows the voice.
  const offset = readAloud?.offset() ?? currentOffset();
  const fraction = chapterFraction(offset);
  book.chapter = chapterIndex;
  book.offset = offset;
  try {
    const id = book.book_id;
    const res = await putJson(`/api/reader/books/${enc(id)}/position`, { chapter: chapterIndex, offset, fraction });
    if (res && book) book.progress = res.progress;
    if (res && (res.finished || res.progress >= 0.98)) familyEvent('book', id);
    // The desktop widget follows the reading.
    if (res) window.dispatchEvent(new CustomEvent('reader:position', { detail: { book_id: id, progress: res.progress } }));
  } catch (_) { /* the next turn saves again */ }
}

function seekTrack(e) {
  if (!book) return;
  const r = trackEl.getBoundingClientRect();
  const p = Math.min(1, Math.max(0, (e.clientX - r.left) / Math.max(1, r.width)));
  const { chapter, fraction } = locateProgress(chapterLengths(), p);
  const len = book.chapter_list?.[chapter]?.length || 0;
  const offset = Math.round(len * fraction);
  if (chapter === chapterIndex) showOffset(offset);
  else void loadChapter(chapter, { offset });
}

/* ── Bookmarks ──────────────────────────────────────────────── */

async function toggleBookmark() {
  if (!book) return;
  const here = bookmarkHere();
  try {
    if (here) {
      await api(`/api/reader/bookmarks/${enc(here.bookmark_id)}`, { method: 'DELETE' });
      book.bookmarks = book.bookmarks.filter((b) => b.bookmark_id !== here.bookmark_id);
      toast(t('plugin.reader.toast.bookmarkRemoved', null, 'Bookmark removed'), { type: 'info' });
    } else {
      const offset = currentOffset();
      const bm = await postJson(`/api/reader/books/${enc(book.book_id)}/bookmarks`, { chapter: chapterIndex, offset, fraction: chapterFraction(offset) });
      book.bookmarks = [...(book.bookmarks || []), bm];
      toast(t('plugin.reader.toast.bookmarkAdded', null, 'Page bookmarked'), { type: 'ok' });
    }
  } catch (e) {
    errorToast(e, 'plugin.reader.toast.failed', 'Something went wrong');
  }
  updateFooter();
  if (panelEl && !panelEl.hidden) renderPanel();
}

/* ── Selection: highlight, note, copy, ask ──────────────────── */

function selectionInPage() {
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || !sel.rangeCount || !pageEl) return null;
  const range = sel.getRangeAt(0);
  if (!pageEl.contains(range.commonAncestorContainer)) return null;
  const text = sel.toString();
  if (!text.trim()) return null;
  const start = offsetAt(range.startContainer, range.startOffset);
  const end = offsetAt(range.endContainer, range.endOffset);
  return { range, text, start, end };
}

function onSelectionDone() {
  window.setTimeout(() => {
    const s = selectionInPage();
    if (s) showSelBar(s); else hideSelBar();
  }, 10);
}

function showSelBar(s) {
  hideSelBar();
  hidePopup();
  selBar = menuSurface({ className: 'reader-selbar', onEscape: hideSelBar });
  const row = el('div', 'reader-selbar-row');
  for (const color of HIGHLIGHT_COLORS.slice(0, 4)) {
    const sw = controlButton();
    sw.className = 'reader-swatch';
    sw.dataset.color = color;
    sw.style.setProperty('--swatch', COLOR_HEX[color]);
    const label = t(`plugin.reader.color.${color}`, null, color);
    sw.title = label;
    sw.setAttribute('aria-label', label);
    sw.addEventListener('click', () => void addHighlight(s, color));
    row.appendChild(sw);
  }
  row.append(
    toolButton('ui/pencil', t('plugin.reader.action.note', null, 'Add a note'), () => void addHighlight(s, 'yellow', { withNote: true })),
    toolButton('ui/copy', t('plugin.reader.action.copy', null, 'Copy'), () => { void navigator.clipboard?.writeText(s.text); hideSelBar(); }),
    toolButton('ui/message-circle', t('plugin.reader.action.ask', null, 'Ask the assistant'), (e) => askMenu(e.currentTarget, s.text)),
  );
  selBar.appendChild(row);
  document.body.appendChild(selBar);
  selBar.classList.remove('hidden');
  const rect = s.range.getBoundingClientRect();
  placePopover(selBar, { getBoundingClientRect: () => rect, isConnected: true });
}

function hideSelBar() {
  selBar?.remove();
  selBar = null;
}

async function addHighlight(s, color, { withNote = false } = {}) {
  hideSelBar();
  let note = '';
  if (withNote) {
    const typed = await promptDialog(t('plugin.reader.prompt.note', null, 'Note'), '');
    if (typed === null) return;
    note = typed;
  }
  try {
    const h = await postJson(`/api/reader/books/${enc(book.book_id)}/highlights`, { chapter: chapterIndex, start: s.start, end: s.end, quote: s.text, note, color });
    book.highlights = [...(book.highlights || []), h];
    window.getSelection?.()?.removeAllRanges();
    applyHighlights();
    if (panelEl && !panelEl.hidden) renderPanel();
  } catch (e) {
    errorToast(e, 'plugin.reader.toast.failed', 'Something went wrong');
  }
}

function askMenu(anchor, text) {
  const r = anchor.getBoundingClientRect();
  const title = book?.title || '';
  const quote = text.trim().slice(0, 3000);
  const ask = (msg) => {
    hideSelBar();
    void askInChat(msg).then((sent) => {
      if (!sent) toast(t('plugin.reader.toast.assistantBusy', null, 'The assistant is busy, try again in a moment'), { type: 'info' });
    });
  };
  openContextMenu([
    { type: 'item', label: t('plugin.reader.ai.explain', null, 'Explain'), icon: 'ui/info', onClick: () => ask(t('plugin.reader.ai.explainPrompt', { title, text: quote }, `Explain this passage from "${title}":\n\n"${quote}"`)) },
    { type: 'item', label: t('plugin.reader.ai.translate', null, 'Translate'), icon: 'ui/message-circle', onClick: () => ask(t('plugin.reader.ai.translatePrompt', { text: quote }, `Translate into my language:\n\n"${quote}"`)) },
    { type: 'item', label: t('plugin.reader.ai.define', null, 'Look up'), icon: 'ui/search', onClick: () => ask(t('plugin.reader.ai.definePrompt', { title, text: quote }, `What does "${quote}" mean here? It is from "${title}".`)) },
  ], r.left, r.bottom + 4);
}

function highlightMenu(h, x, y) {
  openContextMenu([
    { type: 'item', label: h.note ? t('plugin.reader.action.editNote', null, 'Edit the note') : t('plugin.reader.action.note', null, 'Add a note'), icon: 'ui/pencil', onClick: () => void editNote(h) },
    { type: 'item', label: t('plugin.reader.action.copy', null, 'Copy'), icon: 'ui/copy', onClick: () => void navigator.clipboard?.writeText(h.quote) },
    { type: 'item', label: t('plugin.reader.action.ask', null, 'Ask the assistant'), icon: 'ui/message-circle', onClick: () => askMenuAt(h.quote, x, y) },
    { type: 'separator' },
    ...HIGHLIGHT_COLORS.filter((c) => c !== h.color).map((c) => ({
      type: 'item', label: t(`plugin.reader.color.${c}`, null, c), icon: 'ui/droplet', onClick: () => void recolor(h, c),
    })),
    { type: 'separator' },
    { type: 'item', label: t('plugin.reader.action.deleteHighlight', null, 'Delete the highlight'), icon: 'ui/trash', danger: true, onClick: () => void deleteHighlight(h) },
  ], x, y);
}

function askMenuAt(text, x, y) {
  askMenu({ getBoundingClientRect: () => ({ left: x, bottom: y }) }, text);
}

async function patchHighlight(h, body) {
  try {
    const next = await putJson(`/api/reader/highlights/${enc(h.highlight_id)}`, body);
    book.highlights = book.highlights.map((x) => (x.highlight_id === h.highlight_id ? next : x));
    applyHighlights();
    if (panelEl && !panelEl.hidden) renderPanel();
  } catch (e) {
    errorToast(e, 'plugin.reader.toast.failed', 'Something went wrong');
  }
}

async function editNote(h) {
  const typed = await promptDialog(t('plugin.reader.prompt.note', null, 'Note'), h.note || '');
  if (typed === null) return;
  await patchHighlight(h, { note: typed });
}

function recolor(h, color) {
  return patchHighlight(h, { color });
}

async function deleteHighlight(h) {
  try {
    await api(`/api/reader/highlights/${enc(h.highlight_id)}`, { method: 'DELETE' });
    book.highlights = book.highlights.filter((x) => x.highlight_id !== h.highlight_id);
    applyHighlights();
    if (panelEl && !panelEl.hidden) renderPanel();
  } catch (e) {
    errorToast(e, 'plugin.reader.toast.failed', 'Something went wrong');
  }
}

async function exportHighlights() {
  if (!book) return;
  try {
    const blob = await apiFetch(`/api/reader/books/${enc(book.book_id)}/highlights/export`, { responseType: 'blob' });
    const name = `${(book.title || 'book').replace(/[\\/:*?"<>|]+/g, '-')} highlights.md`;
    await saveOrDownload(new Blob([blob], { type: 'text/markdown' }), { name, dir: 'Documents', app: t('plugin.reader.appName', null, 'Reader') });
  } catch (e) {
    errorToast(e, 'plugin.reader.toast.exportFailed', 'Export failed');
  }
}

/* ── Page clicks: links, highlights, footnotes, tap zones ───── */

function onPageClick(e) {
  if (swipe?.moved) { swipe = null; return; }
  const sel = window.getSelection?.();
  if (sel && !sel.isCollapsed) return;
  const a = e.target.closest?.('a[href]');
  if (a && pageEl.contains(a)) {
    e.preventDefault();
    if (a.dataset.external) { void openUrl(a.href); return; }
    if (a.dataset.chapter != null) { void followLink(a); return; }
    return;
  }
  if (readAloud?.isActive()) {
    // While reading aloud a tap on the text moves the voice there.
    const at = offsetAtPoint(e.clientX, e.clientY);
    if (at != null) { readAloud.seek(at); return; }
  }
  const mark = e.target.closest?.('mark.reader-hl');
  if (mark) {
    const h = book?.highlights?.find((x) => x.highlight_id === mark.dataset.id);
    if (h) { highlightMenu(h, e.clientX, e.clientY); return; }
  }
  const zone = tapZone(e.clientX - viewportEl.getBoundingClientRect().left, viewportEl.clientWidth);
  if (zone === 'prev') void prev();
  else if (zone === 'next') void next();
  else readPane.classList.toggle('is-immersive');
}

/** The chapter offset of the character under a point, or null off the text. */
function offsetAtPoint(x, y) {
  let node = null;
  let local = 0;
  if (document.caretPositionFromPoint) {
    const p = document.caretPositionFromPoint(x, y);
    node = p?.offsetNode;
    local = p?.offset ?? 0;
  } else if (document.caretRangeFromPoint) {
    const r = document.caretRangeFromPoint(x, y);
    node = r?.startContainer;
    local = r?.startOffset ?? 0;
  }
  if (!node || node.nodeType !== 3 || !pageEl?.contains(node) || !node.data.length) return null;
  // The caret snaps to the nearest line: only a tap on the words counts.
  const rect = charRect(node, Math.min(local, node.data.length - 1));
  if (!rect || y < rect.top - 6 || y > rect.bottom + 6 || x < rect.left - 40 || x > rect.right + 40) return null;
  return offsetAt(node, local);
}

async function followLink(a) {
  const ch = Number(a.dataset.chapter);
  const anchor = a.dataset.anchor || null;
  const type = `${a.dataset.epubType || ''}`;
  if (anchor && /noteref/.test(type)) {
    const note = await noteText(ch, anchor);
    if (note) { showNote(a, note, ch, anchor); return; }
  }
  if (ch === chapterIndex && anchor) {
    const target = pageEl.querySelector(`[id="${CSS.escape(anchor)}"]`);
    if (target) { showOffset(offsetOfNode(target)); return; }
  }
  await loadChapter(ch, { anchor });
}

async function noteText(ch, anchor) {
  let root = pageEl;
  if (ch !== chapterIndex) {
    try {
      const data = await fetchChapter(ch);
      const tpl = document.createElement('template');
      tpl.innerHTML = data.html || '';
      root = tpl.content;
    } catch (_) { return ''; }
  }
  const target = root.querySelector(`[id="${CSS.escape(anchor)}"]`);
  if (!target) return '';
  const holder = target.closest('aside, li, p, div') || target;
  return (holder.textContent || '').trim().slice(0, 1500);
}

function showNote(anchorEl, text, ch, anchor) {
  hidePopup();
  popup = menuSurface({ className: 'reader-note', onEscape: hidePopup });
  popup.appendChild(el('p', 'reader-note-text', text));
  popup.appendChild(toolbar([
    toolButton('ui/arrow-left', t('plugin.reader.action.goToNote', null, 'Go to the note'), () => { hidePopup(); void loadChapter(ch, { anchor }); }),
  ], { className: 'reader-note-actions', compact: true }));
  document.body.appendChild(popup);
  popup.classList.remove('hidden');
  popupAnchor = anchorEl;
  placePopover(popup, anchorEl);
}

/* ── Swipes and keys ────────────────────────────────────────── */

function onPointerDown(e) {
  if (e.pointerType === 'mouse') return;
  // A swipe on a formula, table or figure wider than the column scrolls it
  // (its own box scrolls sideways) instead of turning the page.
  if (sideScroller(e.target)) { swipe = null; return; }
  swipe = { x: e.clientX, y: e.clientY, moved: false };
}

/** The nearest box inside the page that scrolls sideways and overflows. */
function sideScroller(node) {
  for (let n = node instanceof Element ? node : node?.parentElement; n && n !== pageEl && n !== viewportEl; n = n.parentElement) {
    if (n.scrollWidth > n.clientWidth + 1 && /(auto|scroll)/.test(getComputedStyle(n).overflowX)) return n;
  }
  return null;
}

function onPointerUp(e) {
  if (!swipe || e.pointerType === 'mouse') return;
  const dx = e.clientX - swipe.x;
  const dy = e.clientY - swipe.y;
  if (Math.abs(dx) > 50 && Math.abs(dy) < 60 && paged()) {
    swipe.moved = true;
    if (dx < 0) void next(); else void prev();
    return;
  }
  swipe = null;
}

function onKeydown(e) {
  if (!tileEl || !book || nav?.top?.() !== 'reader') return;
  const active = document.activeElement;
  if (active && active !== document.body && !tileEl.contains(active)) return;
  if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return;
  if (active?.isContentEditable) return;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'f') { e.preventDefault(); openPanel('search'); return; }
  if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); void toggleBookmark(); return; }
  if (mod || e.altKey) return;
  switch (e.key) {
    case 'ArrowRight': case 'PageDown': e.preventDefault(); void next(); break;
    case 'ArrowLeft': case 'PageUp': e.preventDefault(); void prev(); break;
    case ' ': e.preventDefault(); void (e.shiftKey ? prev() : next()); break;
    case 'ArrowDown': if (paged()) { e.preventDefault(); void next(); } break;
    case 'ArrowUp': if (paged()) { e.preventDefault(); void prev(); } break;
    case 'Home': e.preventDefault(); showOffset(0); break;
    case 'End': e.preventDefault(); if (paged()) goPage(pages - 1); else viewportEl.scrollTop = viewportEl.scrollHeight; break;
    default: break;
  }
}

/* ── Side panel: contents, bookmarks, highlights, search ────── */

function openPanel(tab = panelTab) {
  if (!panelEl || !book) return;
  hidePopup();
  panelTab = tab;
  panelTabs?.setValue(tab, { silent: true });
  panelEl.hidden = false;
  if (!releasePanelBack) releasePanelBack = pushBack(() => { closePanel(); return true; });
  renderPanel();
  if (tab === 'search') panelBody.querySelector('input')?.focus();
}

function closePanel() {
  if (panelEl) panelEl.hidden = true;
  releasePanelBack?.();
  releasePanelBack = null;
}

function togglePanel(tab) {
  if (panelEl && !panelEl.hidden && panelTab === tab) closePanel();
  else openPanel(tab);
}

function panelRow({ title, sub, meta, active = false, level = 0, onClick, trailing = null, color = null }) {
  const row = el('div', 'reader-row');
  const main = controlButton();
  main.className = 'reader-row-main';
  if (active) row.classList.add('is-active');
  if (level) main.style.paddingInlineStart = `${12 + level * 14}px`;
  if (color) {
    const dot = el('span', 'reader-row-dot');
    dot.style.setProperty('--dot', COLOR_HEX[color] || COLOR_HEX.yellow);
    main.appendChild(dot);
  }
  const text = el('span', 'reader-row-text');
  text.appendChild(el('span', 'reader-row-title', title));
  if (sub) text.appendChild(el('span', 'reader-row-sub', sub));
  main.appendChild(text);
  if (meta) main.appendChild(el('span', 'reader-row-meta', meta));
  main.addEventListener('click', onClick);
  row.appendChild(main);
  if (trailing) row.appendChild(trailing);
  return row;
}

function narrowPanel() {
  return (panelEl?.offsetWidth || 0) >= (stageEl?.offsetWidth || 1) - 4;
}

function goAndMaybeClose(fn) {
  return () => {
    if (narrowPanel()) closePanel();
    void fn();
  };
}

function renderPanel() {
  if (!panelBody || !book) return;
  panelBody.textContent = '';
  if (panelTab === 'contents') renderContents();
  else if (panelTab === 'bookmarks') renderBookmarks();
  else if (panelTab === 'highlights') renderHighlightList();
  else renderSearch();
}

function renderContents() {
  const toc = book.toc?.length
    ? book.toc
    : (book.chapter_list || []).map((c) => ({ title: c.title || t('plugin.reader.chapterN', { n: c.index + 1 }, `Chapter ${c.index + 1}`), chapter: c.index, level: 0 }));
  const head = el('div', 'reader-panel-meta');
  head.appendChild(el('span', 'reader-panel-book', book.title || untitled()));
  if (book.authors?.length) head.appendChild(el('span', 'reader-panel-author', authorsOf(book)));
  panelBody.appendChild(head);
  const list = el('div', 'reader-list');
  list.setAttribute('role', 'list');
  // The current entry: the last TOC entry at or before this chapter.
  let current = -1;
  toc.forEach((e, k) => { if (e.chapter <= chapterIndex) current = k; });
  toc.forEach((e, k) => {
    list.appendChild(panelRow({
      title: e.title,
      level: Math.min(e.level || 0, 4),
      active: k === current,
      onClick: goAndMaybeClose(() => loadChapter(e.chapter, { anchor: e.anchor || null })),
    }));
  });
  panelBody.appendChild(list);
  list.querySelector('.is-active')?.scrollIntoView?.({ block: 'center' });
}

function emptyPanel(title, body) {
  const e = emptyState({ title, body });
  e.classList.add('reader-panel-empty');
  panelBody.appendChild(e);
}

function renderBookmarks() {
  const list = el('div', 'reader-list');
  const marks = book.bookmarks || [];
  if (!marks.length) {
    emptyPanel(t('plugin.reader.empty.bookmarks', null, 'No bookmarks'), t('plugin.reader.empty.bookmarksBody', null, 'Bookmark a page to find it again.'));
    return;
  }
  for (const b of marks) {
    const del = toolButton('ui/trash', t('plugin.reader.action.deleteBookmark', null, 'Delete the bookmark'), async () => {
      try {
        await api(`/api/reader/bookmarks/${enc(b.bookmark_id)}`, { method: 'DELETE' });
        book.bookmarks = book.bookmarks.filter((x) => x.bookmark_id !== b.bookmark_id);
        renderPanel();
        updateFooter();
      } catch (e) { errorToast(e, 'plugin.reader.toast.failed', 'Something went wrong'); }
    });
    list.appendChild(panelRow({
      title: b.label || t('plugin.reader.chapterN', { n: b.chapter + 1 }, `Chapter ${b.chapter + 1}`),
      sub: b.excerpt,
      meta: `${percent(b.progress)}%`,
      onClick: goAndMaybeClose(() => goTo(b.chapter, b.offset)),
      trailing: del,
    }));
  }
  panelBody.appendChild(list);
}

function renderHighlightList() {
  const tools = el('div', 'reader-panel-tools');
  const count = (book.highlights || []).length;
  tools.appendChild(el('span', 'reader-panel-count', tp('plugin.reader.count.highlights', count, { count }, `${count} highlights`)));
  const exportBtn = toolButton('ui/download', t('plugin.reader.action.export', null, 'Export as markdown'), () => void exportHighlights());
  exportBtn.disabled = !count;
  tools.appendChild(exportBtn);
  panelBody.appendChild(tools);
  if (!count) {
    emptyPanel(t('plugin.reader.empty.highlights', null, 'No highlights'), t('plugin.reader.empty.highlightsBody', null, 'Select text in the book to highlight it or add a note.'));
    return;
  }
  const titles = book.chapter_list || [];
  const list = el('div', 'reader-list');
  for (const h of book.highlights) {
    const more = toolButton('ui/more', t('plugin.reader.action.more', null, 'More'), (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      highlightMenu(h, r.left, r.bottom + 4);
    });
    list.appendChild(panelRow({
      title: h.quote,
      sub: h.note || '',
      meta: titles[h.chapter]?.title || '',
      color: h.color,
      onClick: goAndMaybeClose(() => goTo(h.chapter, h.start)),
      trailing: more,
    }));
  }
  panelBody.appendChild(list);
}

function renderSearch() {
  const bar = searchBar({
    placeholder: t('plugin.reader.searchBook', null, 'Search in the book'),
    value: searchQuery,
    onInput: (value) => {
      searchQuery = value;
      window.clearTimeout(searchPanelTimer);
      searchPanelTimer = window.setTimeout(() => void runSearch(), 300);
    },
    onClear: () => { searchQuery = ''; searchHits = []; renderSearchResults(); },
    clearLabel: t('plugin.reader.searchClear', null, 'Clear search'),
  });
  bar.classList.add('reader-panel-search');
  panelBody.appendChild(bar);
  const results = el('div', 'reader-list reader-search-results');
  panelBody.appendChild(results);
  renderSearchResults();
}

async function runSearch() {
  const q = searchQuery.trim();
  if (!book || q.length < 2) { searchHits = []; renderSearchResults(); return; }
  try {
    const data = await api(`/api/reader/books/${enc(book.book_id)}/search?q=${enc(q)}`);
    if (q !== searchQuery.trim()) return;
    searchHits = data?.hits || [];
  } catch (e) {
    searchHits = [];
    errorToast(e, 'plugin.reader.toast.searchFailed', 'Search failed');
  }
  renderSearchResults();
}

function renderSearchResults() {
  const results = panelBody?.querySelector('.reader-search-results');
  if (!results) return;
  results.textContent = '';
  if (searchQuery.trim().length >= 2) {
    results.appendChild(el('div', 'reader-panel-count', tp('plugin.reader.count.matches', searchHits.length, { count: searchHits.length }, `${searchHits.length} matches`)));
  }
  for (const h of searchHits) {
    const row = panelRow({
      title: '',
      meta: h.chapter_title || '',
      onClick: goAndMaybeClose(() => loadChapter(h.chapter, { hit: { query: h.match, occurrence: h.occurrence, offset: h.offset } })),
    });
    const title = row.querySelector('.reader-row-title');
    title.append(document.createTextNode(h.before || ''), el('mark', '', h.match), document.createTextNode(h.after || ''));
    results.appendChild(row);
  }
}

function goTo(chapter, offset) {
  if (chapter === chapterIndex) { showOffset(offset); return Promise.resolve(); }
  return loadChapter(chapter, { offset });
}

/* ── Appearance popover ─────────────────────────────────────── */

function hidePopup() {
  popup?.querySelectorAll('.ui-segmented').forEach((s) => s.destroy?.());
  popup?.remove();
  popup = null;
  popupAnchor = null;
  document.removeEventListener('pointerdown', onPopupOutside, true);
}

function onPopupOutside(e) {
  if (popup && !popup.contains(e.target) && !popupAnchor?.contains?.(e.target) && !e.target.closest?.('.ui-select-menu')) hidePopup();
}

function setSetting(patch) {
  const before = settings;
  settings = mergeSettings(settings, patch);
  const off = book ? currentOffset() : 0;
  if (before.publisher_styles !== settings.publisher_styles && book) {
    const cached = chapterCache.get(`${book.book_id}:${chapterIndex}`);
    void cached?.then((d) => applyBookCss(d?.css || []));
  }
  layout();
  if (book) showOffset(off, { save: false });
  updateFooter();
  window.clearTimeout(settingsTimer);
  settingsTimer = window.setTimeout(() => {
    void putJson('/api/reader/settings', settings).catch(() => {});
  }, 400);
}

function openAppearance(anchor) {
  if (popup && popupAnchor === anchor) { hidePopup(); return; }
  hidePopup();
  popup = menuSurface({ className: 'reader-appearance', onEscape: hidePopup });
  popupAnchor = anchor;
  const theme = segmented({
    label: t('plugin.reader.settings.theme', null, 'Theme'),
    options: [
      { value: 'auto', label: t('plugin.reader.theme.auto', null, 'Auto'), icon: 'ui/monitor' },
      { value: 'light', label: t('plugin.reader.theme.light', null, 'Light'), icon: 'ui/brightness' },
      { value: 'sepia', label: t('plugin.reader.theme.sepia', null, 'Sepia'), icon: 'ui/sepia' },
      { value: 'dark', label: t('plugin.reader.theme.dark', null, 'Dark'), icon: 'ui/contrast' },
    ],
    value: settings.theme,
    onChange: (v) => setSetting({ theme: v }),
  });
  const font = selectControl({
    label: t('plugin.reader.settings.font', null, 'Font'),
    options: [
      { value: 'book', label: t('plugin.reader.font.book', null, 'Default') },
      { value: 'serif', label: t('plugin.reader.font.serif', null, 'Serif') },
      { value: 'sans', label: t('plugin.reader.font.sans', null, 'Sans serif') },
      { value: 'mono', label: t('plugin.reader.font.mono', null, 'Monospace') },
    ],
    value: settings.font,
    onChange: (v) => setSetting({ font: v }),
  });
  const sizeOut = el('span', 'reader-readout', `${settings.size}%`);
  const lineOut = el('span', 'reader-readout', settings.line_height.toFixed(1));
  const sizeRow = el('div', 'reader-stepper');
  sizeRow.append(
    toolButton('ui/minus', t('plugin.reader.settings.smaller', null, 'Smaller text'), () => { setSetting({ size: settings.size - 10 }); sizeOut.textContent = `${settings.size}%`; }),
    sizeOut,
    toolButton('ui/plus', t('plugin.reader.settings.larger', null, 'Larger text'), () => { setSetting({ size: settings.size + 10 }); sizeOut.textContent = `${settings.size}%`; }),
  );
  const lineRow = el('div', 'reader-stepper');
  lineRow.append(
    toolButton('ui/minus', t('plugin.reader.settings.tighter', null, 'Less line spacing'), () => { setSetting({ line_height: settings.line_height - 0.1 }); lineOut.textContent = settings.line_height.toFixed(1); }),
    lineOut,
    toolButton('ui/plus', t('plugin.reader.settings.looser', null, 'More line spacing'), () => { setSetting({ line_height: settings.line_height + 0.1 }); lineOut.textContent = settings.line_height.toFixed(1); }),
  );
  sizeRow.prepend(icon('ui/type', { size: 16 }));
  lineRow.prepend(icon('ui/align-left', { size: 16 }));
  const margins = segmented({
    label: t('plugin.reader.settings.margins', null, 'Margins'),
    options: [
      { value: 'narrow', label: t('plugin.reader.margins.narrow', null, 'Narrow') },
      { value: 'normal', label: t('plugin.reader.margins.normal', null, 'Normal') },
      { value: 'wide', label: t('plugin.reader.margins.wide', null, 'Wide') },
    ],
    value: settings.margins,
    onChange: (v) => setSetting({ margins: v }),
  });
  const layoutSwitch = segmented({
    label: t('plugin.reader.settings.layout', null, 'Layout'),
    options: [
      { value: 'paged', label: t('plugin.reader.layout.paged', null, 'Pages'), icon: 'ui/doc' },
      { value: 'scroll', label: t('plugin.reader.layout.scroll', null, 'Scroll'), icon: 'ui/align-justify' },
    ],
    value: settings.layout,
    onChange: (v) => setSetting({ layout: v }),
  });
  const justify = toggleRow({ label: t('plugin.reader.settings.justify', null, 'Justify text'), checked: settings.justify, onChange: (v) => setSetting({ justify: v }) });
  const bookStyles = toggleRow({ label: t('plugin.reader.settings.publisherStyles', null, 'Book styles'), checked: settings.publisher_styles, onChange: (v) => setSetting({ publisher_styles: v }) });
  const wrap = el('div', 'reader-appearance-body');
  wrap.append(theme, font, sizeRow, lineRow, margins, layoutSwitch, justify, bookStyles);
  popup.appendChild(wrap);
  document.body.appendChild(popup);
  popup.classList.remove('hidden');
  placePopover(popup, anchor);
  document.addEventListener('pointerdown', onPopupOutside, true);
}

/* ── Assistant (whole chapter / book) ───────────────────────── */

function openAssistantMenu(anchor) {
  if (!book) return;
  const r = anchor.getBoundingClientRect();
  const title = book.title || '';
  const chapter = chapterTitle || t('plugin.reader.chapterN', { n: chapterIndex + 1 }, `Chapter ${chapterIndex + 1}`);
  const ask = (msg) => void askInChat(msg).then((sent) => {
    if (!sent) toast(t('plugin.reader.toast.assistantBusy', null, 'The assistant is busy, try again in a moment'), { type: 'info' });
  });
  openContextMenu([
    { type: 'item', label: t('plugin.reader.ai.summarize', null, 'Summarise this chapter'), icon: 'ui/doc', onClick: () => ask(t('plugin.reader.ai.summarizePrompt', { title, chapter }, `Summarise the chapter "${chapter}" of "${title}" that I am reading.`)) },
    { type: 'item', label: t('plugin.reader.ai.soFar', null, 'What happened so far'), icon: 'ui/history', onClick: () => ask(t('plugin.reader.ai.soFarPrompt', { title }, `What has happened so far in "${title}", up to where I am? No spoilers.`)) },
    { type: 'item', label: t('plugin.reader.ai.page', null, 'Explain this page'), icon: 'ui/info', onClick: () => ask(t('plugin.reader.ai.pagePrompt', { title }, `Explain the page of "${title}" I am reading now.`)) },
  ], r.left, r.bottom + 4);
}

/* ── Read aloud ─────────────────────────────────────────────── */

/** What readaloud.js may touch in the window. */
function readAloudHost() {
  return {
    book: () => book,
    chapter: () => chapterIndex,
    chapterTitle: () => chapterTitle,
    chapterCount,
    page: () => pageEl,
    viewport: () => viewportEl,
    paged,
    pageIndex: () => page,
    currentOffset,
    offsetVisible,
    showOffset: (offset) => showOffset(offset, { save: false }),
    pointAt,
    loadChapter: (i, opts) => loadChapter(i, opts),
    fetchChapter,
    scheduleSave,
    onChange: syncReadAloudButton,
  };
}

function syncReadAloudButton() {
  if (!ttsBtn || !readAloud) return;
  const on = readAloud.isActive();
  ttsBtn.classList.toggle('is-active', on);
  ttsBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  readPane?.classList.toggle('is-reading-aloud', on);
}

/** The read-aloud button: start at the page shown, or close the player. */
async function toggleReadAloud(anchor) {
  if (!book || !readAloud) return;
  if (readAloud.isActive()) { readAloud.stop(); return; }
  hidePopup();
  hideSelBar();
  const started = await readAloud.start();
  if (!started && tileEl) showTtsHint(anchor);
}

/** No voice yet: a short hint and a way to the voice settings. */
function showTtsHint(anchor) {
  hidePopup();
  if (!anchor?.isConnected) {
    toast(t('plugin.reader.tts.unavailable', null, 'Reading aloud needs a voice: set one up in Settings, Voice'), { type: 'info' });
    return;
  }
  popup = menuSurface({ className: 'reader-note reader-tts-hint', onEscape: hidePopup });
  popup.appendChild(el('p', 'reader-note-text', t('plugin.reader.tts.unavailable', null, 'Reading aloud needs a voice: set one up in Settings, Voice')));
  popup.appendChild(toolbar([
    toolButton('ui/settings', t('plugin.reader.tts.openSettings', null, 'Open voice settings'), () => {
      hidePopup();
      void openCoreWindowSection('settings', 'voice');
    }),
  ], { className: 'reader-note-actions', compact: true }));
  document.body.appendChild(popup);
  popup.classList.remove('hidden');
  popupAnchor = anchor;
  placePopover(popup, anchor);
  document.addEventListener('pointerdown', onPopupOutside, true);
}

/** `reader_read_aloud` from the assistant: start, stop, pause, resume, speed, sleep. */
async function agentReadAloud(d) {
  const action = d.action || 'start';
  if (action === 'start') {
    window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: READER_PLUGIN } }));
    if (!tileEl || !readAloud) {
      // The window opens a moment later: its book open starts the voice.
      pendingReadAloud = d;
      if (d.book_id) writePref(OPEN_KEY, d.book_id);
      return;
    }
    if (d.book_id && book?.book_id !== d.book_id) {
      pendingReadAloud = d;
      await openBook({ book_id: d.book_id }, { chapter: d.chapter ?? null, offset: d.offset ?? null });
      return;
    }
    if (!book) return;
    if (d.moved && d.chapter != null) await goTo(d.chapter, d.offset ?? 0);
    if (d.speed != null) readAloud.setSpeed(d.speed);
    const started = await readAloud.start({ offset: d.moved ? (d.offset ?? 0) : null });
    if (!started) { showTtsHint(ttsBtn); return; }
    if (d.sleep === 'chapter') readAloud.setSleep('chapter');
    else if (d.sleep_minutes) readAloud.setSleep(d.sleep_minutes);
    return;
  }
  if (!readAloud) return;
  switch (action) {
    case 'stop': readAloud.stop(); break;
    case 'pause': readAloud.pause(); break;
    case 'resume':
      if (readAloud.isActive()) readAloud.resume();
      else if (book) await agentReadAloud({ ...d, action: 'start' });
      break;
    case 'speed': if (d.speed != null) readAloud.setSpeed(d.speed); break;
    case 'sleep':
      if (d.sleep === 'chapter') readAloud.setSleep('chapter');
      else if (d.sleep === 'off') readAloud.setSleep(null);
      else if (d.sleep_minutes) readAloud.setSleep(d.sleep_minutes);
      break;
    default: break;
  }
}

/* ── Tile ───────────────────────────────────────────────────── */

/** Show Discover (over the library; closes the open book first). */
function showDiscover() {
  if (!nav || !discover) return;
  if (nav.top?.() === 'reader') nav.back?.();
  if (nav.top?.() !== 'discover') nav.show('discover');
}

/** The library's window bar: sections, search, actions (Music's layout). */
function buildLibraryBar(bar) {
  filterSwitch = segmented({
    label: t('plugin.reader.filter.label', null, 'Show'),
    options: [
      { value: 'all', label: t('plugin.reader.filter.all', null, 'All'), icon: 'ui/grid' },
      { value: 'reading', label: t('plugin.reader.filter.reading', null, 'Reading'), icon: 'ui/eye' },
      { value: 'finished', label: t('plugin.reader.filter.finished', null, 'Finished'), icon: 'ui/check' },
      { value: 'papers', label: t('plugin.reader.filter.papers', null, 'Papers'), icon: 'ui/scientific' },
    ],
    value: filter,
    onChange: (v) => { filter = v; writePref(FILTER_KEY, v); void loadLibrary(); },
  });
  filterSwitch.classList.add('reader-sections');
  const search = searchBar({
    placeholder: t('plugin.reader.search', null, 'Search books'),
    onInput: (value) => {
      query = value;
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => void loadLibrary(), 220);
    },
    onClear: () => { query = ''; void loadLibrary(); },
    clearLabel: t('plugin.reader.searchClear', null, 'Clear search'),
  });
  search.classList.add('reader-search');
  const importBtn = button({ icon: 'ui/upload', label: t('plugin.reader.action.import', null, 'Import'), variant: 'primary', size: 'sm', onClick: () => void importBooks() });
  const discoverBtn = toolButton('ui/network', t('plugin.reader.discover.title', null, 'Discover'), () => showDiscover());
  const rescanBtn = toolButton('ui/refresh', t('plugin.reader.action.rescan', null, 'Look for new books'), () => void loadLibrary({ rescan: true }));
  sortSelect = selectControl({
    label: t('plugin.reader.sort.label', null, 'Sort'),
    options: [
      { value: 'recent', label: t('plugin.reader.sort.recent', null, 'Recently read') },
      { value: 'title', label: t('plugin.reader.sort.title', null, 'Title') },
      { value: 'author', label: t('plugin.reader.sort.author', null, 'Author') },
      { value: 'added', label: t('plugin.reader.sort.added', null, 'Recently added') },
    ],
    value: sort,
    onChange: (v) => { sort = v; writePref(SORT_KEY, v); void loadLibrary(); },
  });
  sortSelect.classList.add('reader-sort');
  sortSelect.dataset.foldable = '';
  bar.append(filterSwitch, search, importBtn, discoverBtn, rescanBtn, sortSelect);
}

function buildLibraryPane() {
  libPane = el('div', 'reader-library');
  libScroll = el('div', 'reader-library-scroll');
  libPane.appendChild(libScroll);

  gridEl = el('div', 'reader-grid');
  gridEl.setAttribute('role', 'list');
  libScroll.appendChild(gridEl);

  libPane.addEventListener('dragover', (e) => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    e.preventDefault();
    libPane.classList.add('is-drop');
  });
  libPane.addEventListener('dragleave', () => libPane.classList.remove('is-drop'));
  libPane.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer?.files || [])];
    libPane.classList.remove('is-drop');
    if (!files.length) return;
    e.preventDefault();
    void importFiles(files);
  });
  releasePull = pullRefresh(libScroll, () => loadLibrary({ rescan: true }));
  return libPane;
}

function buildReaderPane() {
  readPane = el('div', 'reader-view');

  barTitle = el('span', 'reader-bar-title');
  const spacer = el('span', 'reader-spacer');
  const contentsBtn = toolButton('ui/list', t('plugin.reader.action.contents', null, 'Contents'), () => togglePanel('contents'));
  const searchBtn = toolButton('ui/search', t('plugin.reader.action.search', null, 'Search in the book'), () => togglePanel('search'));
  bookmarkBtn = toolButton('ui/pin', t('plugin.reader.action.bookmark', null, 'Bookmark this page'), () => void toggleBookmark());
  bookmarkBtn.classList.add('reader-bookmark-btn');
  const highlightsBtn = toolButton('ui/highlight', t('plugin.reader.action.highlights', null, 'Highlights'), () => togglePanel('highlights'));
  ttsBtn = toolButton('ui/volume', t('plugin.reader.tts.start', null, 'Read aloud'), (e) => void toggleReadAloud(e.currentTarget));
  ttsBtn.classList.add('reader-tts-btn');
  // Kept in the bar on a phone too (the others fold into More first).
  ttsBtn.dataset.keep = '';
  const appearanceBtn = toolButton('ui/type', t('plugin.reader.action.appearance', null, 'Appearance'), (e) => openAppearance(e.currentTarget));
  const aiBtn = toolButton('ui/message-circle', t('plugin.reader.action.assistant', null, 'Ask the assistant'), (e) => openAssistantMenu(e.currentTarget));
  pdfOriginalBtn = toolButton('ui/file', t('plugin.reader.pdf.original', null, 'Open original PDF'), () => void openOriginalPdf(book));
  pdfOriginalBtn.hidden = true;
  const bar = toolbar([barTitle, spacer, contentsBtn, searchBtn, bookmarkBtn, highlightsBtn, ttsBtn, appearanceBtn, aiBtn, pdfOriginalBtn], {
    className: 'reader-bar',
    label: t('plugin.reader.bookActions', null, 'Book actions'),
    compact: true,
  });
  bar.dataset.paneBar = '';
  readPane.appendChild(bar);

  reflowNote = el('div', 'reader-reflow-note');
  reflowNote.appendChild(el('span', 'reader-reflow-note-text', t('plugin.reader.pdf.note', null, 'Reflowed from a PDF: the layout may be imperfect.')));
  reflowNote.appendChild(toolButton('ui/close', t('plugin.reader.action.closePanel', null, 'Close'), () => {
    reflowNoteHidden = book?.book_id || '';
    reflowNote.hidden = true;
  }));
  reflowNote.hidden = true;
  readPane.appendChild(reflowNote);

  stageEl = el('div', 'reader-stage');
  viewportEl = el('div', 'reader-viewport');
  pageEl = el('div', 'reader-page reader-pub');
  pageEl.setAttribute('role', 'document');
  cssHolder = el('div', 'reader-book-css');
  cssHolder.hidden = true;
  viewportEl.append(pageEl);
  loadingEl = el('div', 'reader-loading');
  loadingEl.appendChild(spinner({ size: 22 }));
  loadingEl.hidden = true;

  panelEl = el('aside', 'reader-panel');
  panelEl.hidden = true;
  panelEl.setAttribute('aria-label', t('plugin.reader.panel', null, 'Book panel'));
  panelTabs = segmented({
    label: t('plugin.reader.panel', null, 'Book panel'),
    options: [
      { value: 'contents', label: t('plugin.reader.tab.contents', null, 'Contents'), icon: 'ui/list' },
      { value: 'bookmarks', label: t('plugin.reader.tab.bookmarks', null, 'Bookmarks'), icon: 'ui/pin' },
      { value: 'highlights', label: t('plugin.reader.tab.highlights', null, 'Highlights'), icon: 'ui/highlight' },
      { value: 'search', label: t('plugin.reader.tab.search', null, 'Search'), icon: 'ui/search' },
    ],
    value: panelTab,
    onChange: (v) => { panelTab = v; renderPanel(); },
  });
  panelTabs.classList.add('reader-panel-tabs');
  const panelHead = el('div', 'reader-panel-head');
  panelHead.append(panelTabs, toolButton('ui/close', t('plugin.reader.action.closePanel', null, 'Close'), closePanel));
  panelBody = el('div', 'reader-panel-body');
  panelEl.append(panelHead, panelBody);

  stageEl.append(cssHolder, viewportEl, loadingEl, panelEl);
  readPane.appendChild(stageEl);

  const foot = el('div', 'reader-footer');
  footChapter = el('span', 'reader-foot-chapter');
  footPage = el('span', 'reader-foot-page');
  footPercent = el('span', 'reader-foot-percent');
  trackEl = el('div', 'reader-track');
  trackEl.setAttribute('role', 'slider');
  trackEl.setAttribute('aria-label', t('plugin.reader.progress', null, 'Progress in the book'));
  trackEl.setAttribute('aria-valuemin', '0');
  trackEl.setAttribute('aria-valuemax', '100');
  trackEl.tabIndex = 0;
  trackFill = el('span', 'reader-track-fill');
  trackEl.appendChild(trackFill);
  trackEl.addEventListener('click', seekTrack);
  trackEl.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight') { e.preventDefault(); void next(); }
    if (e.key === 'ArrowLeft') { e.preventDefault(); void prev(); }
  });
  const footText = el('div', 'reader-foot-text');
  footText.append(footChapter, footPage, footPercent);
  foot.append(trackEl, footText);
  readAloud = createReadAloud(readAloudHost());
  readPane.append(readAloud.el, foot);

  viewportEl.addEventListener('click', onPageClick);
  viewportEl.addEventListener('pointerdown', onPointerDown);
  viewportEl.addEventListener('pointerup', onPointerUp);
  viewportEl.addEventListener('mouseup', onSelectionDone);
  viewportEl.addEventListener('touchend', onSelectionDone);
  viewportEl.addEventListener('keyup', onSelectionDone);
  viewportEl.addEventListener('scroll', () => {
    if (paged()) return;
    hideSelBar();
    updateFooter();
    scheduleSave();
  }, { passive: true });
  viewportEl.addEventListener('wheel', (e) => {
    if (!paged() || Math.abs(e.deltaY) < 20 || e.ctrlKey) return;
    e.preventDefault();
    if (Date.now() - (viewportEl._wheelAt || 0) < 350) return;
    viewportEl._wheelAt = Date.now();
    void (e.deltaY > 0 ? next() : prev());
  }, { passive: false });
  resizeObs = typeof ResizeObserver === 'function' ? new ResizeObserver(() => scheduleRelayout()) : null;
  resizeObs?.observe(viewportEl);
  return readPane;
}

async function loadSettings() {
  try {
    settings = mergeSettings(await api('/api/reader/settings'));
  } catch (_) {
    settings = { ...DEFAULT_SETTINGS };
  }
  applySettingsStyle();
}

/** Create the Reader window. */
export function mountReaderTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();

  tileEl = document.createElement('section');
  tileEl.className = 'tile reader-tile';
  tileEl.dataset.plugin = READER_PLUGIN;
  tileEl.dataset.pane = 'library';

  const bar = el('div', 'reader-winbar');
  bar.dataset.windowBar = '';
  buildLibraryBar(bar);
  tileEl.appendChild(bar);

  bodyEl = el('div', 'reader-body');
  discover = createDiscover({ onOpenBook: (b) => void openBook(b) });
  bodyEl.append(buildLibraryPane(), discover.el, buildReaderPane());
  tileEl.appendChild(bodyEl);

  nav = paneStack(bodyEl, {
    panes: [
      { id: 'library', el: libPane },
      { id: 'discover', el: discover.el },
      { id: 'reader', el: readPane },
    ],
    compactWhen: () => true,
    onChange: ({ id }) => {
      // The window bar holds library actions: hidden while a book is open.
      if (tileEl) tileEl.dataset.pane = id;
      if (id === 'library' || id === 'discover') {
        readAloud?.stop();
        hidePopup();
        hideSelBar();
        closePanel();
        void savePosition();
        writePref(OPEN_KEY, null);
        if (id === 'library') void loadLibrary();
        else void discover?.activate();
      } else {
        window.setTimeout(scheduleRelayout, 320);
      }
    },
  });

  document.addEventListener('keydown', onKeydown);
  void loadSettings().then(() => {
    void loadLibrary();
    const handed = takeHandOff();
    if (handed) { void openBook({ book_id: handed }); return; }
    const reopen = readPref(OPEN_KEY, '');
    if (reopen && !book && !fileOpening) void openBook({ book_id: reopen });
  });
  return tileEl;
}

/* ── Opening a book from outside (the launcher's search) ─────── */

/** A hand-off left before the window mounted (`openPluginWith`). */
function takeHandOff() {
  const pending = window.__pendingPluginFocus;
  if (pending?.name !== READER_PLUGIN || typeof pending.book !== 'string') return null;
  window.__pendingPluginFocus = null;
  return Date.now() - (pending.ts || 0) < 60000 ? pending.book : null;
}

/** Deactivated: save the position and drop the window. */
export function unmountReaderTile() {
  if (book) void savePosition();
  const keepOpen = book?.book_id || null;
  readAloud?.destroy();
  readAloud = null;
  ttsBtn = null;
  hidePopup();
  hideSelBar();
  closePanel();
  document.removeEventListener('keydown', onKeydown);
  window.clearTimeout(searchTimer);
  window.clearTimeout(saveTimer);
  window.clearTimeout(relayoutTimer);
  resizeObs?.disconnect();
  resizeObs = null;
  releasePull?.();
  releasePull = null;
  filterSwitch?.destroy?.();
  panelTabs?.destroy?.();
  discover?.destroy();
  discover = null;
  nav?.destroy();
  nav = null;
  tileEl?.remove();
  tileEl = null;
  bodyEl = libPane = libScroll = gridEl = filterSwitch = sortSelect = pdfOriginalBtn = reflowNote = null;
  reflowDialog?.destroy?.();
  reflowDialog = null;
  readPane = barTitle = bookmarkBtn = stageEl = viewportEl = pageEl = cssHolder = null;
  footChapter = footPage = footPercent = trackEl = trackFill = loadingEl = null;
  panelEl = panelTabs = panelBody = null;
  book = null;
  chapterCache.clear();
  // Reopen the same book next time the window opens.
  writePref(OPEN_KEY, keepOpen);
}

export function getReaderTileElement() {
  return tileEl;
}

/* ── AI wiring ──────────────────────────────────────────────── */

async function onAgentActions(e) {
  const list = (e.detail || []).filter((a) => /^reader_/.test(a?.action || '') && a?.result !== 'error');
  if (!list.length) return;
  for (const a of list) {
    const d = a.data || {};
    switch (a.action) {
      case 'reader_open':
        if (d.format === 'pdf' && !d.reflowed) {
          // The PDF app when installed; otherwise the Reader offers reflow.
          if (d.open_file && await pdfAppInstalled()) { void openWithPlugin(d.open_file); break; }
        }
        window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: READER_PLUGIN } }));
        if (tileEl && d.book_id) {
          if (book?.book_id === d.book_id) await goTo(d.chapter ?? 0, d.offset ?? 0);
          else await openBook({ book_id: d.book_id }, { chapter: d.chapter ?? null, offset: d.offset ?? null });
        } else if (d.book_id) {
          writePref(OPEN_KEY, d.book_id);
        }
        break;
      case 'reader_settings':
        if (d.settings && tileEl) {
          settings = mergeSettings(d.settings);
          const off = book ? currentOffset() : 0;
          layout();
          if (book) showOffset(off, { save: false });
        }
        break;
      case 'reader_highlights':
      case 'reader_bookmarks':
        if (tileEl && book && (!d.book_id || d.book_id === book.book_id)) await reloadAnnotations();
        break;
      case 'reader_remove':
        if (tileEl && book?.book_id === d.book_id) closeBook();
        if (tileEl) await loadLibrary();
        break;
      case 'reader_download':
        if (tileEl) discover?.markDownloaded(d.item_id, d.book_id);
        if (!d.open) {
          if (tileEl && nav?.top?.() === 'library') await loadLibrary();
          break;
        }
        if (d.format === 'pdf' && !d.reflowed && d.open_file && await pdfAppInstalled()) {
          void openWithPlugin(d.open_file);
          break;
        }
        window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: READER_PLUGIN } }));
        if (tileEl && d.book_id) await openBook({ book_id: d.book_id });
        else if (d.book_id) writePref(OPEN_KEY, d.book_id);
        break;
      case 'reader_catalogs':
        if (tileEl) await discover?.catalogsChanged();
        break;
      case 'reader_read_aloud':
        await agentReadAloud(d);
        break;
      case 'reader_finished':
      case 'reader_library':
        if (tileEl && nav?.top?.() !== 'reader') await loadLibrary();
        break;
      default:
        break;
    }
  }
}

let wired = false;
export function wireReaderEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('agent:actions', (e) => void onAgentActions(e));
  window.addEventListener('plugin:focus', (e) => {
    const d = e.detail;
    if (d?.name !== READER_PLUGIN || typeof d.book !== 'string' || !tileEl) return;
    if (window.__pendingPluginFocus?.name === READER_PLUGIN) window.__pendingPluginFocus = null;
    if (book?.book_id === d.book) nav?.show('reader');
    else void openBook({ book_id: d.book });
  });
  onOpenFromFiles(READER_PLUGIN, (d) => {
    window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: READER_PLUGIN } }));
    fileOpening = true;
    const run = () => openPath(d.path, d.name).finally(() => { fileOpening = false; });
    if (tileEl) return run();
    // The window mounts a moment later: open once it exists.
    return new Promise((resolve) => {
      let tries = 0;
      const wait = () => {
        if (tileEl) { void run().finally(resolve); return; }
        if (++tries > 40) { fileOpening = false; resolve(); return; }
        window.setTimeout(wait, 100);
      };
      wait();
    });
  });
  window.addEventListener('beforeunload', () => { if (book) void savePosition(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && book) void savePosition(); });
}

/** Entries core splices into this window's right-click menu. */
export function readerContextMenu() {
  const items = [
    { type: 'item', label: t('plugin.reader.action.import', null, 'Import'), icon: 'ui/upload', onClick: () => void importBooks() },
    { type: 'item', label: t('plugin.reader.discover.title', null, 'Discover'), icon: 'ui/network', onClick: () => showDiscover() },
    { type: 'item', label: t('plugin.reader.action.rescan', null, 'Look for new books'), icon: 'ui/refresh', onClick: () => void loadLibrary({ rescan: true }) },
  ];
  if (book) {
    items.push({ type: 'separator' });
    items.push({ type: 'item', label: t('plugin.reader.action.contents', null, 'Contents'), icon: 'ui/list', onClick: () => openPanel('contents') });
    items.push({ type: 'item', label: t('plugin.reader.action.export', null, 'Export as markdown'), icon: 'ui/download', onClick: () => void exportHighlights() });
  }
  return items;
}

export default {
  name: 'reader',
  icon: 'ui/doc',
  mount: mountReaderTile,
  unmount: unmountReaderTile,
  getElement: getReaderTileElement,
  wireEvents: wireReaderEvents,
  contextMenu: readerContextMenu,
};
