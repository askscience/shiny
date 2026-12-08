/**
 * files.js — desktop-style saving into the user's Shiny home folders.
 *
 * Exporting used to trigger a browser download. On this desktop, artifacts
 * land in the user's home folders (Documents / Pictures / Music / …) through
 * the Files plugin, so apps behave like a real desktop. If the Files plugin
 * isn't installed the upload route is absent and the helper falls back to an
 * ordinary browser download, so nothing breaks.
 */
import { apiFetch } from './api.js';
import { toast } from '../ui/index.js';
import { t } from './i18n.js';
import { pickFilesFromShell } from './filePicker.js';

/** Sensible default folder per content kind. */
export const FILES_FOLDER = {
  document: 'Documents',
  spreadsheet: 'Documents',
  presentation: 'Documents',
  pdf: 'Documents',
  image: 'Pictures',
  audio: 'Music',
  video: 'Videos',
  archive: 'Downloads',
  download: 'Downloads',
};

/** Keep a name usable as a single path component. */
export function safeFileName(name, fallback = 'file') {
  const base = String(name ?? '')
    .replace(/[\\/]+/g, '-')
    .replace(/[\u0000-\u001f]/g, ' ')
    .trim();
  return base || fallback;
}

/**
 * Write a Blob into the user's home via the Files plugin.
 * Resolves `{ ok: true, path, name, dir }` or `{ ok: false, error }`.
 */
export async function saveToFiles(blob, { name, dir = FILES_FOLDER.document } = {}) {
  const filename = safeFileName(name);
  const qs = new URLSearchParams({ path: dir, name: filename });
  try {
    const res = await apiFetch(`/api/files/upload?${qs.toString()}`, { method: 'POST', body: blob });
    const path = res?.data?.path || (dir ? `${dir}/${filename}` : filename);
    window.dispatchEvent(new CustomEvent('files:changed', { detail: { dir, path } }));
    return { ok: true, path, name: filename, dir };
  } catch (error) {
    return { ok: false, error };
  }
}

/** Classic browser download (the fallback when Files is unavailable). */
export function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeFileName(name);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return url;
}

/**
 * Desktop-style save: write into the home folder, notify, and reveal in the
 * Files window. Falls back to a browser download when the Files plugin is not
 * installed. Returns the saved relative path, or null when it downloaded.
 *
 *   await saveOrDownload(blob, { name: 'notes.odt', dir: 'Documents', app: 'Word' });
 */
export async function saveOrDownload(blob, { name, dir = FILES_FOLDER.document, app = null } = {}) {
  const filename = safeFileName(name);
  const res = await saveToFiles(blob, { name: filename, dir });
  if (res.ok) {
    toast(app
      ? t('files.appSavedTo', { app, path: res.path }, `${app} saved to ${res.path}`)
      : t('files.savedTo', { path: res.path }, `Saved to ${res.path}`), { type: 'ok' });
    return res.path;
  }
  downloadBlob(blob, filename);
  return null;
}

/**
 * Open a file picker and resolve with the chosen files (empty on cancel).
 *
 * The shell's own dialog comes first (`filePicker.js`, browsing the home through
 * the Files plugin): the kiosk's web engine shows no dialog for a classic
 * `<input type=file>`, so this is the only route that works there — and it works
 * for every plugin, including the Craft web apps, whose Open… goes through the
 * same picker (see `webAppSurface.js`). When the Files plugin is unavailable,
 * the old `<input type=file>` path stays as the fallback: WebKit only opens it
 * for a **connected and rendered** input, hence the off-screen but laid-out
 * element below.
 */
export async function pickFiles({ accept = '', multiple = false } = {}) {
  const picked = await pickFilesFromShell({ accept, multiple }).catch(() => null);
  if (picked !== null) return picked;
  return pickFilesWithInput({ accept, multiple });
}

/** The browser's own picker — the fallback when the Files plugin is absent. */
function pickFilesWithInput({ accept = '', multiple = false } = {}) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    // The engine's own dialog on purpose: this is the path taken when the
    // shell's picker is unavailable (see `installFileInputShim`).
    input.setAttribute('data-native-picker', '');
    if (accept) input.accept = accept;
    input.multiple = multiple;
    input.setAttribute('aria-hidden', 'true');
    input.tabIndex = -1;
    Object.assign(input.style, {
      position: 'fixed',
      left: '0',
      top: '0',
      width: '1px',
      height: '1px',
      opacity: '0',
      pointerEvents: 'none',
      zIndex: '-1',
    });

    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      const files = [...(input.files || [])];
      input.remove();
      resolve(files);
    };

    input.addEventListener('change', settle);
    // Safari/WebKit ≥ 16.4 cancels the picker without a `change`; fall back to
    // the window regaining focus when `cancel` is not supported.
    if ('oncancel' in input) {
      input.addEventListener('cancel', settle);
    } else {
      window.addEventListener('focus', () => setTimeout(settle, 300), { once: true });
    }

    document.body.appendChild(input);
    input.click();
  });
}

/** Focus the Files window, optionally at a folder. */
export function revealInFiles(dir = '') {
  window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: 'files', path: dir } }));
}

/* ── Open a file with the right app (desktop "double-click") ─────────────── */

/**
 * Drag payload type for a file dragged out of the Files window:
 * JSON `{ path, name }` (home-relative path). Fetch the bytes with
 * `fileFromHome(path, name)`.
 */
export const SHINY_FILE_MIME = 'application/x-shiny-file';

/** Extension → plugin that opens it. */
export const FILE_OPENERS = {
  odt: 'word',
  docx: 'word',
  rtf: 'word',
  ods: 'calc',
  xlsx: 'calc',
  csv: 'calc',
  odp: 'impress',
  pptx: 'impress',
  pdf: 'pdf',
  png: 'photos',
  jpg: 'photos',
  jpeg: 'photos',
  gif: 'photos',
  webp: 'photos',
  bmp: 'photos',
  ics: 'calendar',
  vcf: 'contacts',
  epub: 'reader',
  cbz: 'reader',
  // Audio the Music window can play (Chromium and QtWebEngine decode these).
  mp3: 'music', flac: 'music', ogg: 'music', oga: 'music', opus: 'music',
  m4a: 'music', aac: 'music', wav: 'music',
  // Video (the Videos window plays these, converting what the engine cannot;
  // without Videos installed the caller falls back to its own preview).
  mp4: 'videos', m4v: 'videos', webm: 'videos', mkv: 'videos', mov: 'videos',
  avi: 'videos', ogv: 'videos', wmv: 'videos', mpg: 'videos', mpeg: 'videos',
  m2ts: 'videos', flv: 'videos', '3gp': 'videos', // .ts stays TypeScript
  // Text and code (the Editor plugin). When the opener is not installed,
  // openWithPlugin fails and the caller falls back to its own preview.
  js: 'editor', mjs: 'editor', cjs: 'editor', jsx: 'editor', ts: 'editor',
  mts: 'editor', cts: 'editor', tsx: 'editor', json: 'editor',
  jsonc: 'editor', json5: 'editor', webmanifest: 'editor', rs: 'editor',
  py: 'editor', pyw: 'editor', pyi: 'editor', c: 'editor', h: 'editor',
  cc: 'editor', cpp: 'editor', cxx: 'editor', hpp: 'editor', hh: 'editor',
  hxx: 'editor', java: 'editor', kt: 'editor', kts: 'editor', go: 'editor',
  sh: 'editor', bash: 'editor', zsh: 'editor', fish: 'editor', ksh: 'editor',
  env: 'editor', sql: 'editor', toml: 'editor', ini: 'editor', cfg: 'editor',
  conf: 'editor', desktop: 'editor', service: 'editor', yaml: 'editor',
  yml: 'editor', css: 'editor', scss: 'editor', less: 'editor',
  html: 'editor', htm: 'editor', xhtml: 'editor', vue: 'editor',
  svelte: 'editor', xml: 'editor', plist: 'editor', xsl: 'editor',
  md: 'editor', markdown: 'editor', mdx: 'editor', diff: 'editor',
  patch: 'editor', txt: 'editor', text: 'editor', log: 'editor',
};

/** The plugin name that can open `name`, or null when none does. */
export function pluginForFile(name) {
  const ext = String(name || '').toLowerCase().split('.').pop();
  return FILE_OPENERS[ext] || null;
}

/**
 * Ask the app that owns this file type to open it. Activates the plugin (its
 * routes exist as soon as it's installed), wakes the desktop so its window
 * mounts, then hands it the file. If the app is already mounted it reacts to
 * `files:open`; if it mounts a moment later it drains `window.__pendingFileOpen`.
 */
/** Plugins that were folded into another: an open asked of the old name
 *  goes to its successor (an older plugin's code, a server reply). */
const RETIRED_OPENERS = { image: 'photos' };

export async function openWithPlugin({ plugin, path, name, dir = false }) {
  plugin = RETIRED_OPENERS[plugin] || plugin;
  if (!plugin || !path) return false;
  try {
    await apiFetch('/api/plugins/activate', { method: 'POST', body: JSON.stringify({ name: plugin }) });
  } catch (_) {
    // Not installed (or activation failed) — the caller can fall back to preview.
    return false;
  }
  // `dir`: a folder (the launcher's search), which Files opens instead of
  // revealing in its parent.
  const detail = dir ? { plugin, path, name, dir: true } : { plugin, path, name };
  window.__pendingFileOpen = { ...detail, ts: Date.now() };
  window.dispatchEvent(new CustomEvent('plugins:changed', { detail: { opened: plugin } }));
  window.dispatchEvent(new CustomEvent('files:open', { detail }));
  return true;
}

/**
 * Register an app as a file opener. Call once from the surface's `wireEvents`.
 * Drains a queued open (when the window wasn't mounted yet) and handles later
 * ones.
 */
export function onOpenFromFiles(plugin, handler) {
  const handle = (detail) => {
    if (!detail || detail.plugin !== plugin) return;
    const pending = window.__pendingFileOpen;
    if (pending && pending.plugin === plugin) window.__pendingFileOpen = null;
    try {
      Promise.resolve(handler(detail)).catch(() => {});
    } catch (_) { /* an opener must never break the caller */ }
  };
  window.addEventListener('files:open', (e) => handle(e.detail));
  const pending = window.__pendingFileOpen;
  if (pending && pending.plugin === plugin) handle(pending);
}

/** Fetch a home file's bytes and wrap them as a `File` for an import route. */
export async function fileFromHome(path, name, type = 'application/octet-stream') {
  const blob = await apiFetch(`/api/files/raw?path=${encodeURIComponent(path)}`, { responseType: 'blob' });
  return new File([blob], safeFileName(name, 'file'), { type });
}
