/**
 * Editor: the window of the editor plugin. A plain text and code editor for
 * files in the user's home.
 *
 *   tabs     → the strip is the window's top bar; each tab is a file (or a new
 *              unsaved buffer) with its own `view.js` surface, so undo history
 *              stays per tab
 *   files    → read and written through `/api/editor/file` inside the home
 *              sandbox; Save keeps the file's line endings and encoding; a file
 *              changed on disk since it was opened is never overwritten
 *              silently
 *   session  → the open tabs (and a draft of every unsaved buffer) are kept on
 *              the server, so closing the window or reloading loses nothing
 *   outside  → open files are checked for outside changes every few seconds:
 *              a clean tab reloads, a modified one shows a banner
 *   find     → find and replace with case, whole word and regex options
 *   preview  → Markdown files get a rendered preview beside the text (wide)
 *              or over it (narrow and phone, through paneStack)
 *   assistant→ `editor_open` opens a tab; `editor_write`/`editor_patch` reload
 *              the tab and flash the changed lines
 */

import {
  toolButton, iconButton, toolbar, compactToolbar, tabStrip, tab as tabItem, searchBar, input, chip,
  emptyState, listItem, toast, confirmDialog, promptDialog, paneStack, element,
} from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t } from '../../js/i18n.js';
import { onOpenFromFiles, revealInFiles } from '../../js/files.js';
import { pickPaths } from '../../js/filePicker.js';
import { openContextMenu } from '../../js/contextMenu.js';
import { ensureMarked } from '../../js/vendorLoader.js';
import { sanitizeHtml } from '../../js/sanitize.js';
import { copyText, readClipboardText } from '../../js/clipboard.js';
import { openUrl } from '../../js/linkRouter.js';
import {
  detectLanguage, sniffLanguage, languageName, LANGUAGES, detectIndent, buildSearch, findAll,
  replacementFor, baseName, dirName,
} from './core.js';
import { createEditorView } from './view.js';

export const EDITOR_PLUGIN = 'editor';

const PREFS_KEY = 'editor.prefs';
const POLL_MS = 3000;
const SYNC_MS = 900;
const PREVIEW_MS = 250;
const FONT_MIN = 10;
const FONT_MAX = 28;
const MAX_TABS = 30;
/** Drafts above this size are not sent to the server (the save still works). */
const MAX_DRAFT = 8 * 1024 * 1024;
/** Find counts stop here on huge files. */
const MATCH_CAP = 20000;

let tileEl = null;
let stripEl = null;
let toolbarEl = null;
let findEl = null;
let bannerEl = null;
let bodyEl = null;
let editPane = null;
let viewsEl = null;
let emptyEl = null;
let previewPane = null;
let previewEl = null;
let previewTitleEl = null;
let statusEl = null;
let nav = null;
let buttons = {};
let tabs = [];
let activeId = null;
let untitledSeq = 0;
let prefs = readPrefs();
let pollTimer = 0;
let syncTimer = 0;
let previewTimer = 0;
let restoring = null;
let queuedOpens = [];
/** A new untitled tab asked for before the window was ready (widget hand-off). */
let queuedNew = false;
/** The last hand-offs taken: the pending copy and the focus event carry the same one. */
let handledNew = null;
let handledPath = { path: '', at: 0 };
let find = { open: false, replace: false, query: '', caseSensitive: false, wholeWord: false, regex: false, re: null, matches: [], index: -1, timer: 0 };
let findInput = null;
let replaceInput = null;
let findCountEl = null;
let findChips = {};
let replaceRow = null;

/* ── prefs ─────────────────────────────────────────────────── */

function readPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    return {
      wrap: !!p.wrap,
      fontSize: Math.max(FONT_MIN, Math.min(FONT_MAX, Number(p.fontSize) || 14)),
      preview: p.preview !== false,
    };
  } catch (_) {
    return { wrap: false, fontSize: 14, preview: true };
  }
}

function savePrefs() {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (_) { /* private mode */ }
}

/* ── api ───────────────────────────────────────────────────── */

const api = {
  read: (path, track = false) => apiFetch(`/api/editor/file?path=${encodeURIComponent(path)}${track ? '&track=1' : ''}`).then((r) => r.data),
  write: (body) => apiFetch('/api/editor/file', { method: 'PUT', body: JSON.stringify(body) }).then((r) => r.data),
  stat: (paths) => apiFetch('/api/editor/stat', { method: 'POST', body: JSON.stringify({ paths }) }).then((r) => r.data.files || []),
  recent: () => apiFetch('/api/editor/recent').then((r) => r.data.recent || []),
  forget: (path) => apiFetch(`/api/editor/recent${path ? `?path=${encodeURIComponent(path)}` : ''}`, { method: 'DELETE' }),
  session: () => apiFetch('/api/editor/session').then((r) => r.data.tabs || []),
  saveSession: (body) => apiFetch('/api/editor/session', { method: 'PUT', body: JSON.stringify(body) }),
  pending: () => apiFetch('/api/editor/pending').then((r) => r.data.open || []),
};

/* ── tabs ──────────────────────────────────────────────────── */

function activeTab() {
  return tabs.find((x) => x.id === activeId) || null;
}

function tabByPath(path) {
  return tabs.find((x) => x.path && x.path === path) || null;
}

function tabTitle(tab) {
  if (tab.path) return baseName(tab.path);
  return tab.untitled > 1
    ? t('plugin.editor.tab.untitledN', { n: tab.untitled }, 'Untitled {n}')
    : t('plugin.editor.tab.untitled', null, 'Untitled');
}

function newId() {
  return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function createTab({ id = newId(), path = null, text = '', language = null, mtime = null, eol = 'lf', encoding = 'utf-8', size = 0, dirty = false, savedText = null, untitled = null } = {}) {
  const lang = language || (path ? detectLanguage(path) : 'plain');
  const tab = {
    id,
    path,
    language: lang === 'plain' && text ? (sniffLanguage(text) || 'plain') : lang,
    mtime,
    eol,
    encoding,
    size,
    dirty,
    savedText: savedText ?? text,
    untitled: path ? null : (untitled || ++untitledSeq),
    external: null,
    version: 0,
    syncedVersion: dirty ? -1 : 0,
    cursor: { line: 1, column: 1, selected: 0, lines: 1 },
    previewScroll: 0,
    view: null,
  };
  if (tab.untitled) untitledSeq = Math.max(untitledSeq, tab.untitled);
  const view = createEditorView({
    label: tabTitle(tab),
    onChange: () => onViewChange(tab),
    onCursor: (info) => { tab.cursor = info; if (tab.id === activeId) renderStatus(); },
    onKey: (e) => onShortcut(e),
  });
  tab.view = view;
  view.setFontSize(prefs.fontSize);
  view.setWrap(prefs.wrap);
  view.setLanguage(tab.language);
  view.setIndentUnit(detectIndent(text, tab.language === 'yaml' || tab.language === 'json' ? '  ' : '    '));
  view.setText(text);
  view.el.hidden = true;
  viewsEl?.appendChild(view.el);
  tabs.push(tab);
  return tab;
}

function onViewChange(tab) {
  const text = tab.view.getText();
  const dirty = text.length !== tab.savedText.length || text !== tab.savedText;
  tab.version += 1;
  if (dirty !== tab.dirty) {
    tab.dirty = dirty;
    renderTabs();
  }
  if (tab.id === activeId) {
    renderStatus();
    if (find.open) scheduleFind();
    if (isPreviewing(tab)) schedulePreview();
  }
  scheduleSync();
}

function setActive(id, { focus = true } = {}) {
  const tab = tabs.find((x) => x.id === id);
  if (!tab) return;
  const prev = activeTab();
  if (prev && prev !== tab && prev.view) prev.view.el.hidden = true;
  activeId = id;
  tab.view.el.hidden = false;
  tab.view.refresh();
  renderTabs();
  renderChrome();
  if (find.open) runFind({ keepIndex: false });
  else tab.view.setSearch(null);
  if (focus) tab.view.focus();
  scheduleSync();
}

async function closeTab(id) {
  const tab = tabs.find((x) => x.id === id);
  if (!tab) return;
  if (tab.dirty) {
    const ok = await confirmDialog(t('plugin.editor.confirm.closeUnsaved', { name: tabTitle(tab) }, '{name} has unsaved changes. Close it and lose them?'));
    if (!ok) return;
  }
  const at = tabs.indexOf(tab);
  tabs.splice(at, 1);
  tab.view.destroy();
  if (activeId === id) {
    activeId = null;
    const next = tabs[Math.min(at, tabs.length - 1)];
    if (next) setActive(next.id);
  }
  renderTabs();
  renderChrome();
  scheduleSync();
}

function newTab() {
  if (tabs.length >= MAX_TABS) { toast(t('plugin.editor.toast.tooManyTabs', null, 'Close a tab first'), { type: 'error' }); return null; }
  const tab = createTab({});
  setActive(tab.id);
  return tab;
}

function renderTabs() {
  if (!stripEl) return;
  const nodes = tabs.map((tab) => {
    let leading;
    if (tab.dirty) {
      leading = document.createElement('span');
      leading.className = 'editor-dirty-dot';
      leading.setAttribute('aria-label', t('plugin.editor.tab.unsaved', null, 'Unsaved changes'));
    }
    const node = tabItem({
      label: tabTitle(tab),
      title: tab.path || tabTitle(tab),
      active: tab.id === activeId,
      onSelect: () => setActive(tab.id),
      onClose: () => void closeTab(tab.id),
      closeLabel: t('plugin.editor.tab.close', { name: tabTitle(tab) }, 'Close {name}'),
      leading,
      className: 'editor-tab',
    });
    node.addEventListener('auxclick', (e) => { if (e.button === 1) void closeTab(tab.id); });
    return node;
  });
  const add = iconButton({ icon: 'ui/plus', size: 'sm', label: t('plugin.editor.action.new', null, 'New file'), onClick: () => newTab() });
  add.classList.add('editor-newtab');
  nodes.push(add);
  stripEl.replaceChildren(...nodes);
}

/* ── opening files ─────────────────────────────────────────── */

async function openPath(path, { line = null, track = true, focus = true, flash = null } = {}) {
  if (!path) return null;
  if (!tileEl) { queuedOpens.push({ path, line, flash }); return null; }
  if (restoring) await restoring;
  const existing = tabByPath(path);
  if (existing) {
    setActive(existing.id, { focus });
    if (line) existing.view.goToLine(line, 1, { selectLine: true });
    if (flash) existing.view.flash(flash);
    return existing;
  }
  if (tabs.length >= MAX_TABS) { toast(t('plugin.editor.toast.tooManyTabs', null, 'Close a tab first'), { type: 'error' }); return null; }
  let file;
  try {
    file = await api.read(path, track);
  } catch (err) {
    toast(t('plugin.editor.toast.openFailed', { error: err.message || '' }, 'Could not open the file: {error}'), { type: 'error' });
    return null;
  }
  if (!tileEl) return null;
  // Reuse an untouched empty tab (the one a fresh window starts with).
  const blank = tabs.length === 1 && !tabs[0].path && !tabs[0].dirty && !tabs[0].view.getText() ? tabs[0] : null;
  const tab = createTab({
    path: file.path, text: file.content, mtime: file.mtime, eol: file.eol, encoding: file.encoding, size: file.size,
  });
  if (blank) {
    tabs.splice(tabs.indexOf(blank), 1);
    blank.view.destroy();
  }
  setActive(tab.id, { focus });
  if (line) tab.view.goToLine(line, 1, { selectLine: true });
  else tab.view.select(0, 0, { reveal: false, focus });
  if (flash) tab.view.flash(flash);
  return tab;
}

async function openDialog() {
  let picked = null;
  try { picked = await pickPaths({ multiple: true }); } catch (_) { picked = null; }
  if (picked === null) {
    const path = await promptDialog(t('plugin.editor.prompt.openPath', null, 'Path of the file in your home'), 'Documents/');
    if (path && path.trim()) await openPath(path.trim());
    return;
  }
  for (const entry of picked) {
    if (entry?.kind === 'dir') continue;
    await openPath(entry.path);
  }
}

/** Reload a tab from disk, keeping the caret and scroll where they were. */
async function reloadTab(tab, { flash = null } = {}) {
  if (!tab.path) return;
  let file;
  try {
    file = await api.read(tab.path);
  } catch (err) {
    toast(t('plugin.editor.toast.openFailed', { error: err.message || '' }, 'Could not open the file: {error}'), { type: 'error' });
    return;
  }
  const [s, e] = tab.view.selection();
  const top = tab.view.scrollTop;
  tab.view.setText(file.content);
  tab.savedText = file.content;
  tab.mtime = file.mtime;
  tab.eol = file.eol;
  tab.encoding = file.encoding;
  tab.size = file.size;
  tab.dirty = false;
  tab.external = null;
  tab.version += 1;
  tab.view.scrollTop = top;
  tab.view.select(s, e, { reveal: false, focus: tab.id === activeId });
  if (flash?.length) {
    tab.view.flash(flash);
    tab.view.revealOffset(tab.view.offsetOf(flash[0].start_line));
  }
  renderTabs();
  if (tab.id === activeId) renderChrome();
  scheduleSync();
}

/* ── saving ────────────────────────────────────────────────── */

async function saveTab(tab = activeTab(), { as = false } = {}) {
  if (!tab) return false;
  let path = tab.path;
  if (!path || as) {
    const suggestion = tab.path || `Documents/${tabTitle(tab).replace(/\s+/g, '-').toLowerCase()}.txt`;
    const answer = await promptDialog(t('plugin.editor.prompt.saveAs', null, 'Save as (path in your home)'), suggestion);
    if (!answer || !answer.trim()) return false;
    path = answer.trim().replace(/^~\//, '');
  }
  const content = tab.view.getText();
  const body = {
    path,
    content,
    eol: tab.eol,
    encoding: tab.encoding,
    base_mtime: path === tab.path ? tab.mtime : null,
    previous_path: tab.path && tab.path !== path ? tab.path : null,
    create_dirs: true,
  };
  let res;
  tab.saving = true;
  try {
    res = await api.write(body);
    if (res.conflict) {
      const message = res.conflict === 'exists'
        ? t('plugin.editor.confirm.overwrite', { name: baseName(path) }, '{name} already exists. Replace it?')
        : t('plugin.editor.confirm.changedOnDisk', { name: baseName(path) }, '{name} was changed outside the editor. Save anyway and replace those changes?');
      if (!(await confirmDialog(message))) return false;
      res = await api.write({ ...body, overwrite: true });
    }
  } catch (err) {
    toast(t('plugin.editor.toast.saveFailed', { error: err.message || '' }, 'Could not save: {error}'), { type: 'error' });
    return false;
  } finally {
    tab.saving = false;
  }
  const renamed = tab.path !== res.path;
  tab.path = res.path;
  tab.mtime = res.mtime;
  tab.size = res.size;
  tab.encoding = res.encoding || tab.encoding;
  tab.savedText = content;
  tab.external = null;
  tab.untitled = null;
  if (renamed) {
    const lang = detectLanguage(res.path);
    if (lang !== 'plain' || tab.language === 'plain') {
      tab.language = lang;
      tab.view.setLanguage(lang);
    }
  }
  onViewChange(tab);
  tab.dirty = false;
  renderTabs();
  renderChrome();
  window.dispatchEvent(new CustomEvent('files:changed', { detail: { dir: dirName(res.path), path: res.path } }));
  toast(t('plugin.editor.toast.saved', { name: baseName(res.path) }, 'Saved {name}'), { type: 'ok', duration: 1800 });
  return true;
}

async function saveAll() {
  for (const tab of tabs.filter((x) => x.dirty)) {
    setActive(tab.id, { focus: false });
    if (!(await saveTab(tab))) return;
  }
}

/* ── session (open tabs + drafts) ─────────────────────────── */

function scheduleSync() {
  if (restoring) return;
  window.clearTimeout(syncTimer);
  syncTimer = window.setTimeout(() => void syncSession(), SYNC_MS);
}

function sessionPayload() {
  return {
    active: activeId,
    tabs: tabs.map((tab) => {
      const entry = {
        id: tab.id,
        path: tab.path,
        title: tabTitle(tab),
        language: tab.language,
        dirty: tab.dirty,
        base_mtime: tab.mtime,
        cursor: tab.view ? tab.view.selection()[1] : 0,
        eol: tab.eol,
        encoding: tab.encoding,
      };
      if (!tab.dirty) entry.draft = null;
      else if (tab.syncedVersion !== tab.version) {
        const text = tab.view.getText();
        if (text.length <= MAX_DRAFT) entry.draft = text;
      }
      return entry;
    }),
  };
}

async function syncSession() {
  window.clearTimeout(syncTimer);
  if (restoring) return;
  const payload = sessionPayload();
  const versions = tabs.map((tab) => [tab, tab.version]);
  try {
    await api.saveSession(payload);
    for (const [tab, v] of versions) tab.syncedVersion = v;
  } catch (_) { /* retried on the next change */ }
}

async function restoreSession() {
  let saved = [];
  try { saved = await api.session(); } catch (_) { saved = []; }
  let active = null;
  for (const entry of saved) {
    if (!tileEl) return;
    let file = null;
    if (entry.path) {
      try { file = await api.read(entry.path); } catch (_) { file = null; }
    }
    const hasDraft = entry.dirty && typeof entry.draft === 'string';
    if (!file && !hasDraft) continue;
    const text = hasDraft ? entry.draft : file.content;
    const tab = createTab({
      id: entry.id,
      path: entry.path || null,
      text,
      language: entry.language || null,
      mtime: file ? file.mtime : entry.base_mtime,
      eol: file?.eol || entry.eol || 'lf',
      encoding: file?.encoding || entry.encoding || 'utf-8',
      size: file?.size || 0,
      dirty: hasDraft,
      savedText: file ? file.content : '',
    });
    tab.syncedVersion = tab.version;
    if (hasDraft && entry.path && !file) tab.external = 'deleted';
    else if (hasDraft && file && entry.base_mtime && file.mtime !== entry.base_mtime) tab.external = 'changed';
    if (hasDraft && file) tab.mtime = entry.base_mtime || file.mtime;
    if (Number.isFinite(entry.cursor)) tab.view.select(entry.cursor, entry.cursor, { focus: false });
    if (entry.active) active = tab.id;
  }
  if (!tabs.length) createTab({});
  setActive(active || tabs[tabs.length - 1].id, { focus: false });
}

/* ── outside changes ───────────────────────────────────────── */

async function pollExternal() {
  if (!tileEl || document.visibilityState === 'hidden' || restoring) return;
  const withPath = tabs.filter((x) => x.path);
  if (!withPath.length) return;
  const before = new Map(withPath.map((x) => [x, x.mtime]));
  let files;
  try { files = await api.stat(withPath.map((x) => x.path)); } catch (_) { return; }
  for (const info of files) {
    const tab = tabByPath(info.path);
    // Skip a tab saved or reloaded while the check was in flight.
    if (!tab || tab.saving || !before.has(tab) || before.get(tab) !== tab.mtime) continue;
    if (!info.exists) {
      if (tab.external !== 'deleted') { tab.external = 'deleted'; if (tab.id === activeId) renderBanner(); }
      continue;
    }
    if (info.mtime === tab.mtime) {
      if (tab.external === 'deleted') { tab.external = null; if (tab.id === activeId) renderBanner(); }
      continue;
    }
    if (!tab.dirty) {
      await reloadTab(tab);
      if (tab.id === activeId) toast(t('plugin.editor.toast.reloaded', { name: tabTitle(tab) }, '{name} changed on disk and was reloaded'), { duration: 2200 });
    } else if (tab.external !== 'changed') {
      tab.external = 'changed';
      if (tab.id === activeId) renderBanner();
    }
  }
}

function startPolling() {
  window.clearInterval(pollTimer);
  pollTimer = window.setInterval(() => void pollExternal(), POLL_MS);
}

function renderBanner() {
  if (!bannerEl) return;
  const tab = activeTab();
  bannerEl.replaceChildren();
  bannerEl.hidden = !tab?.external;
  if (!tab?.external) return;
  const text = element('span', 'editor-banner-text',
    tab.external === 'deleted'
      ? t('plugin.editor.banner.deleted', null, 'This file was deleted or moved outside the editor. Save to write it again.')
      : t('plugin.editor.banner.changed', null, 'This file was changed outside the editor while you have unsaved changes.'));
  const actions = [];
  if (tab.external === 'changed') {
    actions.push(toolButton('ui/refresh', t('plugin.editor.banner.reload', null, 'Reload and discard my changes'), async () => {
      if (await confirmDialog(t('plugin.editor.confirm.discard', null, 'Discard your unsaved changes and load the file from disk?'))) await reloadTab(tab);
    }));
  }
  actions.push(toolButton('ui/check', t('plugin.editor.banner.keep', null, 'Keep my version'), async () => {
    if (tab.path && tab.external === 'changed') {
      try {
        const [info] = await api.stat([tab.path]);
        if (info?.exists) tab.mtime = info.mtime;
      } catch (_) { /* keep the old base: the save will ask */ }
    }
    tab.external = null;
    renderBanner();
  }));
  bannerEl.append(element('span', 'editor-banner-icon'), text, ...actions);
}

/* ── find and replace ─────────────────────────────────────── */

function buildFindBar() {
  const bar = element('div', 'editor-findbar');
  bar.hidden = true;
  bar.setAttribute('role', 'search');
  const row = element('div', 'editor-find-row');
  const search = searchBar({
    placeholder: t('plugin.editor.find.placeholder', null, 'Find'),
    label: t('plugin.editor.find.placeholder', null, 'Find'),
    onInput: (v) => { find.query = v; scheduleFind(0); },
  });
  search.classList.add('editor-find-search');
  findInput = search.input;
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
    else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
  });
  const mkChip = (key, label, title) => {
    const c = chip({ label, active: find[key], onClick: () => { find[key] = !find[key]; c.setActive(find[key]); runFind({}); } });
    c.title = title;
    c.setAttribute('aria-label', title);
    c.classList.add('editor-find-chip');
    findChips[key] = c;
    return c;
  };
  findCountEl = element('span', 'editor-find-count');
  findCountEl.setAttribute('aria-live', 'polite');
  row.append(
    search,
    mkChip('caseSensitive', 'Aa', t('plugin.editor.find.matchCase', null, 'Match case')),
    mkChip('wholeWord', 'W', t('plugin.editor.find.wholeWord', null, 'Whole word')),
    mkChip('regex', '.*', t('plugin.editor.find.regex', null, 'Regular expression')),
    findCountEl,
    toolButton('ui/chevron-up', t('plugin.editor.find.previous', null, 'Previous match'), () => step(-1)),
    toolButton('ui/chevron-down', t('plugin.editor.find.next', null, 'Next match'), () => step(1)),
    (buttons.replaceToggle = toolButton('ui/pencil', t('plugin.editor.find.toggleReplace', null, 'Replace'), () => toggleReplace())),
    toolButton('ui/close', t('plugin.editor.find.close', null, 'Close find'), () => closeFind()),
  );
  buttons.replaceToggle.classList.add('editor-pressable');
  replaceRow = element('div', 'editor-find-row editor-replace-row');
  replaceRow.hidden = true;
  replaceInput = input({ placeholder: t('plugin.editor.find.replacePlaceholder', null, 'Replace with'), label: t('plugin.editor.find.replacePlaceholder', null, 'Replace with'), autocomplete: 'off' });
  replaceInput.classList.add('editor-replace-input');
  replaceInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); if (e.ctrlKey || e.metaKey) replaceAll(); else replaceOne(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
  });
  replaceRow.append(
    replaceInput,
    toolButton('ui/check', t('plugin.editor.find.replaceOne', null, 'Replace this match'), () => replaceOne()),
    toolButton('ui/select-all', t('plugin.editor.find.replaceAll', null, 'Replace all'), () => replaceAll()),
  );
  bar.append(row, replaceRow);
  return bar;
}

function openFind({ replace = false } = {}) {
  const tab = activeTab();
  if (!findEl || !tab) return;
  find.open = true;
  findEl.hidden = false;
  if (replace) setReplace(true);
  const [s, e] = tab.view.selection();
  const selected = tab.view.getText().slice(s, e);
  if (selected && !selected.includes('\n') && selected.length < 200) {
    findInput.value = selected;
    find.query = selected;
  }
  findInput.focus();
  findInput.select();
  runFind({ fromCaret: true });
}

function closeFind() {
  find.open = false;
  if (findEl) findEl.hidden = true;
  window.clearTimeout(find.timer);
  const tab = activeTab();
  tab?.view.setSearch(null);
  tab?.view.focus();
}

function setReplace(on) {
  find.replace = on;
  if (replaceRow) replaceRow.hidden = !on;
  buttons.replaceToggle?.setAttribute('aria-pressed', String(on));
}

function toggleReplace() {
  setReplace(!find.replace);
  if (find.replace) replaceInput?.focus();
}

function scheduleFind(delay = null) {
  window.clearTimeout(find.timer);
  const tab = activeTab();
  const big = (tab?.view.getText().length || 0) > 500000;
  find.timer = window.setTimeout(() => runFind({ fromCaret: true }), delay ?? (big ? 300 : 80));
}

function runFind({ fromCaret = false } = {}) {
  const tab = activeTab();
  if (!tab || !find.open) return;
  find.re = buildSearch(find.query, find);
  const text = tab.view.getText();
  find.matches = find.re ? findAll(text, find.re, MATCH_CAP) : [];
  if (fromCaret && find.matches.length) {
    const caret = tab.view.selection()[0];
    const at = find.matches.findIndex(([s]) => s >= caret);
    find.index = at < 0 ? 0 : at;
  } else if (find.index >= find.matches.length) {
    find.index = find.matches.length ? 0 : -1;
  } else if (find.index < 0 && find.matches.length) {
    find.index = 0;
  }
  if (!find.matches.length) find.index = -1;
  const cur = find.index >= 0 ? find.matches[find.index] : null;
  tab.view.setSearch(find.re, cur);
  if (cur && fromCaret) tab.view.revealOffset(cur[0]);
  renderFindCount();
}

function renderFindCount() {
  if (!findCountEl) return;
  findInput?.classList.toggle('is-invalid', !!find.query && find.regex && !find.re);
  if (!find.query) { findCountEl.textContent = ''; return; }
  if (!find.matches.length) { findCountEl.textContent = t('plugin.editor.find.none', null, 'No results'); return; }
  const total = find.matches.length >= MATCH_CAP ? `${MATCH_CAP}+` : String(find.matches.length);
  findCountEl.textContent = t('plugin.editor.find.count', { n: find.index + 1, total }, '{n} of {total}');
}

function step(dir) {
  const tab = activeTab();
  if (!tab) return;
  if (!find.open) { openFind(); return; }
  if (!find.matches.length) { runFind({}); if (!find.matches.length) return; }
  const [s, e] = tab.view.selection();
  let i;
  if (dir > 0) {
    i = find.matches.findIndex(([a]) => a >= e);
    if (i < 0) i = 0;
    if (find.matches[i] && find.matches[i][0] === s && find.matches[i][1] === e) i = (i + 1) % find.matches.length;
  } else {
    i = -1;
    for (let k = find.matches.length - 1; k >= 0; k -= 1) if (find.matches[k][1] <= s) { i = k; break; }
    if (i < 0) i = find.matches.length - 1;
  }
  find.index = i;
  const [a, b] = find.matches[i];
  tab.view.select(a, b, { focus: false });
  tab.view.setSearch(find.re, [a, b]);
  renderFindCount();
}

function replaceOne() {
  const tab = activeTab();
  if (!tab || !find.re) return;
  const [s, e] = tab.view.selection();
  const hit = find.matches.find(([a, b]) => a === s && b === e);
  if (!hit) { step(1); return; }
  const text = tab.view.getText().slice(s, e);
  const repl = replacementFor(text, find.re, replaceInput.value, find.regex);
  tab.view.replaceRange(s, e, repl, s + repl.length);
  runFind({});
  step(1);
}

function replaceAll() {
  const tab = activeTab();
  if (!tab || !find.re) return;
  const text = tab.view.getText();
  let count = 0;
  const repl = replaceInput.value;
  const next = text.replace(find.re, (...args) => {
    const m = args[0];
    if (!m.length) return m;
    count += 1;
    return find.regex ? replacementFor(m, find.re, repl, true) : repl;
  });
  if (!count) { toast(t('plugin.editor.find.none', null, 'No results')); return; }
  const [s] = tab.view.selection();
  tab.view.replaceRange(0, text.length, next, Math.min(s, next.length));
  runFind({});
  toast(t('plugin.editor.toast.replaced', { n: count }, 'Replacements: {n}'), { type: 'ok', duration: 2000 });
}

/* ── go to line ────────────────────────────────────────────── */

async function goToLine() {
  const tab = activeTab();
  if (!tab) return;
  const answer = await promptDialog(
    t('plugin.editor.prompt.goTo', { n: tab.cursor.lines }, 'Go to line (1 to {n}), optionally line:column'),
    String(tab.cursor.line),
  );
  const m = /^\s*(\d+)(?:\s*[:,]\s*(\d+))?\s*$/.exec(answer || '');
  if (!m) { tab.view.focus(); return; }
  tab.view.goToLine(Number(m[1]), Number(m[2] || 1));
}

/* ── view settings ─────────────────────────────────────────── */

function setWrap(on) {
  prefs.wrap = on;
  savePrefs();
  for (const tab of tabs) tab.view.setWrap(on);
  renderChrome();
}

function zoom(delta) {
  prefs.fontSize = Math.max(FONT_MIN, Math.min(FONT_MAX, prefs.fontSize + delta));
  savePrefs();
  for (const tab of tabs) tab.view.setFontSize(prefs.fontSize);
  renderStatus();
}

function setLanguage(tab, id) {
  tab.language = id;
  tab.view.setLanguage(id);
  renderChrome();
  scheduleSync();
}

/* ── Markdown preview ──────────────────────────────────────── */

function isMarkdown(tab) {
  return tab?.language === 'markdown';
}

function isPreviewing(tab) {
  return isMarkdown(tab) && prefs.preview && !!bodyEl?.classList.contains('has-preview');
}

function togglePreview() {
  const tab = activeTab();
  if (!isMarkdown(tab)) return;
  if (nav?.isStacked()) {
    if (nav.open().includes('preview')) nav.back();
    else { renderPreview(); nav.show('preview'); }
    return;
  }
  prefs.preview = !prefs.preview;
  savePrefs();
  renderChrome();
}

function schedulePreview() {
  window.clearTimeout(previewTimer);
  previewTimer = window.setTimeout(renderPreview, PREVIEW_MS);
}

async function renderPreview() {
  const tab = activeTab();
  if (!previewEl || !isMarkdown(tab)) return;
  try {
    await ensureMarked();
  } catch (_) {
    previewEl.textContent = t('plugin.editor.preview.failed', null, 'The preview could not be loaded');
    return;
  }
  const md = globalThis.marked;
  const html = typeof md?.parse === 'function' ? md.parse(tab.view.getText()) : '';
  previewEl.innerHTML = sanitizeHtml(html);
  if (previewTitleEl) previewTitleEl.textContent = tabTitle(tab);
}

function onPreviewClick(e) {
  const a = e.target.closest?.('a[href]');
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute('href') || '';
  if (/^https?:\/\//i.test(href)) { void openUrl(href); return; }
  if (href.startsWith('#')) {
    const target = previewEl.querySelector(`[id="${CSS.escape(href.slice(1))}"]`);
    target?.scrollIntoView({ block: 'start' });
    return;
  }
  // A relative link to another text file opens it in a tab.
  const tab = activeTab();
  if (tab?.path && !/^[a-z]+:/i.test(href)) {
    const base = dirName(tab.path);
    const parts = (base ? `${base}/${href}` : href).split('#')[0].split('/');
    const out = [];
    for (const p of parts) { if (p === '..') out.pop(); else if (p && p !== '.') out.push(p); }
    void openPath(out.join('/'));
  }
}

/* ── chrome ────────────────────────────────────────────────── */

function renderChrome() {
  const tab = activeTab();
  const md = isMarkdown(tab);
  const stacked = !!nav?.isStacked();
  bodyEl?.classList.toggle('has-preview', md && prefs.preview && !stacked);
  if (!md && nav?.open().includes('preview')) nav.back();
  for (const btn of [buttons.preview]) {
    if (!btn) continue;
    btn.hidden = !md;
    btn.setAttribute('aria-pressed', String(md && (stacked ? nav.open().includes('preview') : prefs.preview)));
  }
  for (const btn of [buttons.wrap]) btn?.setAttribute('aria-pressed', String(prefs.wrap));
  const empty = !tabs.length;
  if (emptyEl) emptyEl.hidden = !empty;
  if (buttons.save) buttons.save.disabled = empty;
  if (buttons.saveAs) buttons.saveAs.disabled = empty;
  if (md && (bodyEl?.classList.contains('has-preview') || nav?.open().includes('preview'))) schedulePreview();
  renderBanner();
  renderStatus();
}

function renderStatus() {
  if (!statusEl) return;
  const tab = activeTab();
  if (!tab) { statusEl.replaceChildren(); return; }
  const c = tab.cursor;
  const pos = c.selected
    ? t('plugin.editor.status.positionSelected', { line: c.line, column: c.column, n: c.selected }, 'Ln {line}, Col {column} ({n} selected)')
    : t('plugin.editor.status.position', { line: c.line, column: c.column }, 'Ln {line}, Col {column}');
  const left = element('span', 'editor-status-pos', pos);
  const lang = element('button', 'editor-status-lang', languageName(tab.language));
  lang.title = t('plugin.editor.status.language', null, 'Language');
  lang.addEventListener('click', (e) => {
    const r = lang.getBoundingClientRect();
    openContextMenu(Object.keys(LANGUAGES).map((id) => ({
      type: 'item',
      label: languageName(id),
      checked: id === tab.language,
      onClick: () => setLanguage(tab, id),
    })), r.left, r.top - 8 - Math.min(420, Object.keys(LANGUAGES).length * 30));
    e.stopPropagation();
  });
  const meta = element('span', 'editor-status-meta',
    [tab.eol === 'crlf' ? 'CRLF' : 'LF', tab.encoding === 'latin1' ? 'Latin-1' : 'UTF-8', `${prefs.fontSize}px`].join('  '));
  statusEl.replaceChildren(left, lang, meta);
}

function onShortcut(e) {
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  if (mod && !e.altKey) {
    if (key === 's' && e.shiftKey) { void saveTab(activeTab(), { as: true }); return true; }
    if (key === 's') { void saveTab(); return true; }
    if (key === 'o') { void openDialog(); return true; }
    if (key === 'f') { openFind(); return true; }
    if (key === 'h') { openFind({ replace: true }); return true; }
    if (key === 'g') { void goToLine(); return true; }
    if (key === '=' || key === '+') { zoom(1); return true; }
    if (key === '-') { zoom(-1); return true; }
    if (key === '0') { zoom(14 - prefs.fontSize); return true; }
    if (key === 'm' && e.shiftKey) { togglePreview(); return true; }
  }
  if (e.altKey && !mod && key === 'z') { setWrap(!prefs.wrap); return true; }
  if (e.key === 'F3') { step(e.shiftKey ? -1 : 1); return true; }
  if (e.key === 'Escape' && find.open) { closeFind(); return true; }
  return false;
}

function onTileKey(e) {
  if (e.defaultPrevented || e.target?.classList?.contains('editor-input')) return;
  if (findEl?.contains(e.target) && !(e.ctrlKey || e.metaKey) && e.key !== 'F3') return;
  if (onShortcut(e)) e.preventDefault();
}

async function showRecent(anchor) {
  let items = [];
  try { items = await api.recent(); } catch (_) { items = []; }
  const entries = items.length
    ? items.slice(0, 15).map((r) => ({
      type: 'item',
      label: baseName(r.path),
      hint: dirName(r.path) || '~',
      icon: 'ui/file',
      onClick: () => void openPath(r.path),
    }))
    : [{ type: 'item', label: t('plugin.editor.recent.empty', null, 'No recent files'), disabled: true }];
  if (items.length) {
    entries.push({ type: 'separator' });
    entries.push({ type: 'item', label: t('plugin.editor.recent.clear', null, 'Clear recent files'), icon: 'ui/trash', onClick: () => void api.forget(null).then(() => renderEmpty()) });
  }
  const r = anchor.getBoundingClientRect();
  openContextMenu(entries, r.left, r.bottom + 4);
}

function moreMenuEntries() {
  const tab = activeTab();
  return [
    { type: 'item', label: t('plugin.editor.action.new', null, 'New file'), icon: 'ui/plus', onClick: () => newTab() },
    { type: 'item', label: t('plugin.editor.action.saveAs', null, 'Save as'), icon: 'ui/download', disabled: !tab, onClick: () => void saveTab(tab, { as: true }) },
    { type: 'item', label: t('plugin.editor.action.saveAll', null, 'Save all'), icon: 'ui/save', disabled: !tabs.some((x) => x.dirty), onClick: () => void saveAll() },
    { type: 'item', label: t('plugin.editor.action.recent', null, 'Recent files'), icon: 'ui/history', onClick: () => void showRecent(buttons.more || tileEl) },
    { type: 'separator' },
    { type: 'item', label: t('plugin.editor.action.replace', null, 'Replace'), icon: 'ui/pencil', disabled: !tab, onClick: () => openFind({ replace: true }) },
    { type: 'item', label: t('plugin.editor.action.fontBigger', null, 'Larger text'), icon: 'ui/zoom-in', onClick: () => zoom(1) },
    { type: 'item', label: t('plugin.editor.action.fontSmaller', null, 'Smaller text'), icon: 'ui/zoom-out', onClick: () => zoom(-1) },
    { type: 'item', label: t('plugin.editor.action.reveal', null, 'Show in Files'), icon: 'ui/folder', disabled: !tab?.path, onClick: () => revealInFiles(dirName(tab.path)) },
  ];
}

/* ── empty state ───────────────────────────────────────────── */

async function renderEmpty() {
  if (!emptyEl) return;
  const actions = element('div', 'editor-empty-actions');
  actions.append(
    toolButton('ui/plus', t('plugin.editor.action.new', null, 'New file'), () => newTab()),
    toolButton('ui/folder-open', t('plugin.editor.action.open', null, 'Open'), () => void openDialog()),
  );
  const state = emptyState({
    icon: 'ui/doc',
    title: t('plugin.editor.empty.title', null, 'No open files'),
    action: actions,
  });
  const list = element('div', 'editor-empty-recent');
  emptyEl.replaceChildren(state, list);
  let items = [];
  try { items = await api.recent(); } catch (_) { items = []; }
  for (const r of items.slice(0, 8)) {
    list.appendChild(listItem({ leading: 'ui/file', title: baseName(r.path), subtitle: dirName(r.path) || '~', onClick: () => void openPath(r.path) }));
  }
}

/* ── build ─────────────────────────────────────────────────── */

function buildTile() {
  tileEl = document.createElement('section');
  tileEl.className = 'tile editor-tile';
  tileEl.dataset.plugin = EDITOR_PLUGIN;

  stripEl = tabStrip({ label: t('plugin.editor.tabs.label', null, 'Open files'), className: 'editor-tabstrip' });

  buttons.open = toolButton('ui/folder-open', t('plugin.editor.action.open', null, 'Open'), () => void openDialog());
  buttons.save = toolButton('ui/save', t('plugin.editor.action.save', null, 'Save'), () => void saveTab());
  buttons.save.dataset.keep = '';
  buttons.saveAs = toolButton('ui/download', t('plugin.editor.action.saveAs', null, 'Save as'), () => void saveTab(activeTab(), { as: true }));
  buttons.recent = toolButton('ui/history', t('plugin.editor.action.recent', null, 'Recent files'), () => void showRecent(buttons.recent));
  buttons.find = toolButton('ui/search', t('plugin.editor.action.find', null, 'Find'), () => openFind());
  buttons.goto = toolButton('ui/list-ordered', t('plugin.editor.action.goTo', null, 'Go to line'), () => void goToLine());
  buttons.wrap = toolButton('ui/align-left', t('plugin.editor.action.wrap', null, 'Word wrap'), () => setWrap(!prefs.wrap));
  buttons.smaller = toolButton('ui/zoom-out', t('plugin.editor.action.fontSmaller', null, 'Smaller text'), () => zoom(-1));
  buttons.bigger = toolButton('ui/zoom-in', t('plugin.editor.action.fontBigger', null, 'Larger text'), () => zoom(1));
  buttons.preview = toolButton('ui/eye', t('plugin.editor.action.preview', null, 'Markdown preview'), () => togglePreview());
  for (const b of [buttons.wrap, buttons.preview]) b.classList.add('editor-pressable');
  // A phone keeps the same bar with fewer icons: Save as, Recent and the
  // zoom pair go behind a More button that only a phone shows.
  for (const b of [buttons.saveAs, buttons.recent, buttons.smaller, buttons.bigger]) b.classList.add('editor-desktop-only');
  buttons.more = toolButton('ui/more', t('plugin.editor.action.more', null, 'More'), () => {
    const r = buttons.more.getBoundingClientRect();
    openContextMenu(moreMenuEntries(), r.left, r.bottom + 4);
  });
  buttons.more.classList.add('editor-phone-only');
  buttons.more.dataset.keep = '';
  toolbarEl = toolbar([
    buttons.open, buttons.save, buttons.saveAs, buttons.recent,
    element('span', 'editor-toolbar-gap'),
    buttons.find, buttons.goto,
    element('span', 'editor-toolbar-gap'),
    buttons.wrap, buttons.smaller, buttons.bigger, buttons.preview, buttons.more,
  ], { className: 'editor-toolbar', label: t('plugin.editor.toolbar.label', null, 'Editor actions') });
  compactToolbar(toolbarEl);

  findEl = buildFindBar();
  bannerEl = element('div', 'editor-banner');
  bannerEl.hidden = true;
  bannerEl.setAttribute('role', 'status');

  bodyEl = element('div', 'editor-body');
  editPane = element('div', 'editor-pane-edit');
  viewsEl = element('div', 'editor-views');
  emptyEl = element('div', 'editor-empty');
  emptyEl.hidden = true;
  editPane.append(viewsEl, emptyEl);
  previewPane = element('div', 'editor-pane-preview');
  const previewBar = element('div', 'editor-preview-bar');
  previewBar.setAttribute('data-pane-bar', '');
  previewTitleEl = element('span', 'editor-preview-title', '');
  previewBar.append(previewTitleEl);
  previewEl = element('article', 'editor-preview');
  previewEl.addEventListener('click', onPreviewClick);
  previewPane.append(previewBar, previewEl);
  bodyEl.append(editPane, previewPane);

  statusEl = element('div', 'editor-status');

  tileEl.append(stripEl, toolbarEl, findEl, bannerEl, bodyEl, statusEl);
  tileEl.addEventListener('keydown', onTileKey);

  nav = paneStack(bodyEl, {
    panes: [
      { id: 'edit', el: editPane },
      { id: 'preview', el: previewPane },
    ],
    onChange: () => renderChrome(),
  });
  return tileEl;
}

/* ── lifecycle ─────────────────────────────────────────────── */

/**
 * Core builds the window chrome and does not inject plugin stylesheets; the
 * editor surface (gutter, rows, syntax colours) is domain content, so the
 * window loads its own layout file, like the Browser does.
 */
function ensureStylesheet() {
  const id = 'editor-plugin-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = `/plugins/${EDITOR_PLUGIN}/plugin.css`;
  document.head.appendChild(link);
}

/** A new untitled tab, unless the window shows a blank one already. */
function openNewTab() {
  const tab = activeTab();
  if (tab && !tab.path && !tab.dirty && !tab.view.getText()) { setActive(tab.id); return; }
  newTab();
}

/**
 * `openPluginWith('editor', …)` hand-offs (the desktop widget): `{ path }`
 * opens a file, `{ new: token }` a new untitled tab, once per token. Before
 * the window is ready both wait for it (queuedOpens, queuedNew).
 */
function takeHandOff(d) {
  if (d?.name !== EDITOR_PLUGIN) return;
  const isPath = typeof d.path === 'string' && d.path
    && !(handledPath.path === d.path && Date.now() - handledPath.at < 3000);
  const isNew = !!d.new && d.new !== handledNew;
  if (!isPath && !isNew) return;
  if (window.__pendingPluginFocus?.name === EDITOR_PLUGIN) window.__pendingPluginFocus = null;
  if (d.ts && Date.now() - d.ts >= 60000) return;
  if (isPath) {
    handledPath = { path: d.path, at: Date.now() };
    void openPath(d.path);
  } else {
    handledNew = d.new;
    if (tileEl && !restoring) openNewTab();
    else queuedNew = true;
  }
}

export function mountEditorTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();
  buildTile();
  renderTabs();
  restoring = (async () => {
    await restoreSession();
  })().catch(() => {
    if (tileEl && !tabs.length) { createTab({}); setActive(tabs[0].id, { focus: false }); }
  }).finally(async () => {
    restoring = null;
    if (!tileEl) return;
    renderTabs();
    renderChrome();
    void renderEmpty();
    await drainOpens();
    startPolling();
  });
  // After `restoring` is set: a file waits for the session, a new tab is queued.
  takeHandOff(window.__pendingPluginFocus);
  return tileEl;
}

async function drainOpens() {
  const local = queuedOpens.splice(0);
  for (const o of local) await openPath(o.path, { line: o.line, flash: o.flash });
  if (queuedNew) {
    queuedNew = false;
    openNewTab();
  }
  let remote = [];
  try { remote = await api.pending(); } catch (_) { remote = []; }
  for (const o of remote) await openPath(o.path, { line: o.line, track: false });
}

export function unmountEditorTile() {
  // Keep the session (and drafts) before the views go.
  if (!restoring && tileEl) void syncSession();
  window.clearInterval(pollTimer);
  window.clearTimeout(syncTimer);
  window.clearTimeout(previewTimer);
  window.clearTimeout(find.timer);
  nav?.destroy();
  for (const tab of tabs) tab.view.destroy();
  tabs = [];
  activeId = null;
  untitledSeq = 0;
  tileEl = null;
  stripEl = null;
  toolbarEl = null;
  findEl = null;
  bannerEl = null;
  bodyEl = null;
  editPane = null;
  viewsEl = null;
  emptyEl = null;
  previewPane = null;
  previewEl = null;
  previewTitleEl = null;
  statusEl = null;
  nav = null;
  buttons = {};
  find = { open: false, replace: false, query: '', caseSensitive: false, wholeWord: false, regex: false, re: null, matches: [], index: -1, timer: 0 };
  findInput = null;
  replaceInput = null;
  findCountEl = null;
  findChips = {};
  replaceRow = null;
}

export function getEditorTileElement() {
  return tileEl;
}

/* ── assistant + Files ─────────────────────────────────────── */

function onAgentActions(e) {
  const actions = (e.detail || []).filter((a) => /^editor_/.test(a?.action || '') && a.result === 'ok');
  if (!actions.length) return;
  void (async () => {
    for (const a of actions) {
      const d = a.data || {};
      if (a.action === 'editor_open') {
        window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: EDITOR_PLUGIN } }));
        await openPath(d.path, { line: d.line || null, track: false });
      } else if ((a.action === 'editor_write' || a.action === 'editor_patch') && !d.dry_run && d.path) {
        if (!tileEl) continue;
        const tab = tabByPath(d.path);
        if (!tab) {
          await openPath(d.path, { track: false, focus: false, flash: d.changed || null });
          const opened = tabByPath(d.path);
          if (opened && d.changed?.length) opened.view.revealOffset(opened.view.offsetOf(d.changed[0].start_line));
        } else if (tab.dirty) {
          tab.external = 'changed';
          setActive(tab.id, { focus: false });
        } else {
          setActive(tab.id, { focus: false });
          await reloadTab(tab, { flash: d.changed || null });
        }
      }
    }
    if (tileEl && actions.some((a) => a.action === 'editor_open')) {
      try { await api.pending(); } catch (_) { /* already opened above */ }
    }
  })();
}

function onBeforeUnload(e) {
  if (!tileEl) return;
  const unsynced = tabs.some((x) => x.dirty && x.syncedVersion !== x.version);
  if (unsynced) {
    void syncSession();
    e.preventDefault();
    e.returnValue = '';
  }
}

let wired = false;
export function wireEditorEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('agent:actions', onAgentActions);
  window.addEventListener('beforeunload', onBeforeUnload);
  window.addEventListener('focus', () => { if (tileEl) void pollExternal(); });
  window.addEventListener('clipboard:paste', (event) => {
    const { text, focused } = event.detail || {};
    const tab = activeTab();
    if (focused !== EDITOR_PLUGIN || !text || !tab) return;
    const [s, e2] = tab.view.selection();
    tab.view.replaceRange(s, e2, text, s + text.length);
  });
  onOpenFromFiles(EDITOR_PLUGIN, ({ path }) => openPath(path));
  window.addEventListener('plugin:focus', (e) => takeHandOff(e.detail));
}

export function editorContextMenu() {
  const tab = activeTab();
  const has = !!tab;
  const [s, e] = tab ? tab.view.selection() : [0, 0];
  const selected = has && e > s;
  return [
    { type: 'item', label: t('plugin.editor.ctx.undo', null, 'Undo'), icon: 'ui/undo', disabled: !has, onClick: () => tab.view.undo() },
    { type: 'item', label: t('plugin.editor.ctx.redo', null, 'Redo'), icon: 'ui/redo', disabled: !has, onClick: () => tab.view.redo() },
    { type: 'separator' },
    { type: 'item', label: t('plugin.editor.ctx.cut', null, 'Cut'), icon: 'ui/scissors', disabled: !selected, onClick: () => {
      const text = tab.view.getText().slice(s, e);
      void copyText(text);
      tab.view.replaceRange(s, e, '', s);
    } },
    { type: 'item', label: t('plugin.editor.ctx.copy', null, 'Copy'), icon: 'ui/copy', disabled: !selected, onClick: () => void copyText(tab.view.getText().slice(s, e)) },
    { type: 'item', label: t('plugin.editor.ctx.paste', null, 'Paste'), icon: 'ui/clipboard', disabled: !has, onClick: async () => {
      const text = await readClipboardText().catch(() => '');
      if (text) tab.view.replaceRange(s, e, text, s + text.length);
    } },
    { type: 'item', label: t('plugin.editor.ctx.selectAll', null, 'Select all'), icon: 'ui/select-all', disabled: !has, onClick: () => tab.view.select(0, tab.view.getText().length, { reveal: false }) },
    { type: 'separator' },
    { type: 'item', label: t('plugin.editor.ctx.comment', null, 'Toggle comment'), icon: 'ui/message-circle', disabled: !has, onClick: () => tab.view.toggleComment() },
    { type: 'item', label: t('plugin.editor.ctx.indent', null, 'Indent'), icon: 'ui/indent', disabled: !has, onClick: () => tab.view.indent() },
    { type: 'item', label: t('plugin.editor.ctx.outdent', null, 'Outdent'), icon: 'ui/outdent', disabled: !has, onClick: () => tab.view.outdent() },
    { type: 'separator' },
    { type: 'item', label: t('plugin.editor.action.find', null, 'Find'), icon: 'ui/search', disabled: !has, onClick: () => openFind() },
    { type: 'item', label: t('plugin.editor.action.goTo', null, 'Go to line'), icon: 'ui/list-ordered', disabled: !has, onClick: () => void goToLine() },
    { type: 'item', label: t('plugin.editor.action.wrap', null, 'Word wrap'), icon: 'ui/align-left', checked: prefs.wrap, onClick: () => setWrap(!prefs.wrap) },
    ...(isMarkdown(tab) ? [{ type: 'item', label: t('plugin.editor.action.preview', null, 'Markdown preview'), icon: 'ui/eye', checked: prefs.preview, onClick: () => togglePreview() }] : []),
    { type: 'separator' },
    { type: 'item', label: t('plugin.editor.action.save', null, 'Save'), icon: 'ui/save', disabled: !has, onClick: () => void saveTab() },
    { type: 'item', label: t('plugin.editor.action.saveAs', null, 'Save as'), icon: 'ui/download', disabled: !has, onClick: () => void saveTab(tab, { as: true }) },
    { type: 'item', label: t('plugin.editor.ctx.closeTab', null, 'Close tab'), icon: 'ui/close', danger: true, disabled: !has, onClick: () => void closeTab(tab.id) },
  ];
}

export default {
  name: EDITOR_PLUGIN,
  icon: 'ui/doc',
  mount: mountEditorTile,
  unmount: unmountEditorTile,
  getElement: getEditorTileElement,
  wireEvents: wireEditorEvents,
  contextMenu: editorContextMenu,
};

// Exposed for the smoke test and the harness.
export const __test = { tabs: () => tabs, activeTab, openPath, saveTab, runFind, find: () => find, closeTab, newTab, step, replaceAll, onAgentActions };
