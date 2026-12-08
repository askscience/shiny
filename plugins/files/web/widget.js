/**
 * widget.js: Files' desktop widget (see web/js/widgets/widgetHost.js for
 * the contract and widgets.json for its sizes).
 *
 *   recent  2x2  the latest files, one line each (thumbnail or icon, name,
 *                folder), the free space at the bottom
 *           4x2  a strip of thumbnails with the names, the free space
 *           4x4  the folders those files are in, then the files with their
 *                folder and time, the free space
 *
 * Files come from `GET /api/files/recent` (the newest files of the classic
 * folders, the same list as the window's Recent place and the launcher's);
 * the disk from `GET /api/files/space` (the filesystem of the home; the meter
 * is hidden when the server is older and does not have the route). A file
 * opens in the app that owns its type, else in Files' quick look; a folder
 * opens in Files (both through `openWithPlugin`, as the launcher does).
 * Reloads every two minutes while visible, on `files:changed` and on a
 * `file_*` assistant action.
 */
import { icon, widgetEmpty, widgetHead, widgetMeter, widgetRow, widgetStylesheet } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t } from '../../js/i18n.js';
import { openWithPlugin, pluginForFile } from '../../js/files.js';

const REFRESH_MS = 120000;
const LIMIT = 24;
/** Free space under this share of the disk is shown as low. */
const LOW_FREE = 0.1;

const PLACES = {
  desktop: ['plugin.files.place.desktop', 'Desktop', 'ui/folder-desktop'],
  documents: ['plugin.files.place.documents', 'Documents', 'ui/folder-documents'],
  downloads: ['plugin.files.place.downloads', 'Downloads', 'ui/folder-downloads'],
  music: ['plugin.files.place.music', 'Music', 'ui/folder-music'],
  pictures: ['plugin.files.place.pictures', 'Pictures', 'ui/folder-pictures'],
  public: ['plugin.files.place.public', 'Public', 'ui/folder-public'],
  templates: ['plugin.files.place.templates', 'Templates', 'ui/folder-templates'],
  videos: ['plugin.files.place.videos', 'Videos', 'ui/folder-videos'],
};

const enc = encodeURIComponent;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function parentOf(path) {
  const i = String(path || '').lastIndexOf('/');
  return i > 0 ? path.slice(0, i) : '';
}

/** A folder's name as the sidebar shows it (the classic ones translated). */
function folderLabel(dir) {
  if (!dir) return t('plugin.files.place.home', null, 'Home');
  const name = dir.split('/').pop();
  const place = !dir.includes('/') && PLACES[name.toLowerCase()];
  return place ? t(place[0], null, place[1]) : name;
}

function folderIcon(dir) {
  if (!dir) return 'ui/home';
  return PLACES[dir.split('/').pop().toLowerCase()]?.[2] || 'ui/folder';
}

function entryIcon(e) {
  if (e.is_image) return 'ui/image';
  if (e.is_video) return 'ui/video';
  if (e.is_audio) return 'ui/music';
  if (e.is_pdf || e.is_office || e.is_text) return 'ui/doc';
  if (e.is_archive) return 'ui/archive';
  return 'ui/file';
}

function thumbOf(e, size) {
  return e.is_image || e.is_video ? `/api/files/thumb?path=${enc(e.path)}&size=${size}` : null;
}

function formatBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let v = Number(n) || 0;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1024; i += 1; }
  let num;
  try {
    num = new Intl.NumberFormat(getLocale(), { maximumFractionDigits: v < 10 && i > 0 ? 1 : 0 }).format(v);
  } catch (_) {
    num = v < 10 && i > 0 ? v.toFixed(1) : String(Math.round(v));
  }
  return `${num} ${units[i]}`;
}

function when(secs) {
  if (!secs) return '';
  const d = new Date(secs * 1000);
  const now = new Date();
  const locale = getLocale();
  try {
    if (d.toDateString() === now.toDateString()) {
      return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(d);
    }
    return new Intl.DateTimeFormat(locale, d.getFullYear() === now.getFullYear()
      ? { day: 'numeric', month: 'short' }
      : { day: 'numeric', month: 'short', year: 'numeric' }).format(d);
  } catch (_) {
    return d.toLocaleDateString();
  }
}

/** Open a file in its app (Files' quick look when that app is missing). */
function openFile(e) {
  const plugin = pluginForFile(e.name) || 'files';
  const file = { path: e.path, name: e.name };
  void Promise.resolve(openWithPlugin({ plugin, ...file })).then((ok) => {
    if (!ok && plugin !== 'files') void openWithPlugin({ plugin: 'files', ...file });
  });
}

function openFolder(dir) {
  void openWithPlugin({ plugin: 'files', path: dir || '.', name: folderLabel(dir), dir: true });
}

/** The newest folders of the recent files, each once. */
function recentFolders(entries, max) {
  const out = [];
  for (const e of entries) {
    const dir = parentOf(e.path);
    if (!out.includes(dir)) out.push(dir);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * A square thumbnail with the name under it (local piece; a generic
 * "picture tile" for web/ui: widgetTiles draws round faces for people).
 */
function fileTile(e, onClick) {
  const b = el('button', 'files-w-tile');
  b.type = 'button';
  b.title = `${e.name}\n${folderLabel(parentOf(e.path))}`;
  b.setAttribute('aria-label', e.name);
  b.addEventListener('click', (ev) => {
    ev.stopPropagation();
    onClick(e);
  });
  const face = el('span', 'files-w-tile-face');
  const fallback = () => face.append(icon(entryIcon(e), { size: 22 }));
  const src = thumbOf(e, 192);
  if (src) {
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.src = src;
    img.onerror = () => { img.remove(); fallback(); };
    face.append(img);
    if (e.is_video) {
      const badge = el('span', 'files-w-tile-badge');
      badge.append(icon('ui/play', { size: 10 }));
      face.append(badge);
    }
  } else {
    face.classList.add('is-icon');
    fallback();
  }
  b.append(face, el('span', 'files-w-tile-name', e.name));
  return b;
}

function folderChip(dir) {
  const b = el('button', 'files-w-chip');
  b.type = 'button';
  b.title = dir || folderLabel('');
  b.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openFolder(dir);
  });
  b.append(icon(folderIcon(dir), { size: 15 }), el('span', 'files-w-chip-text', folderLabel(dir)));
  return b;
}

/** Drop the children that do not fit (the box clips; no half rows). */
function fit(box, { wide = false } = {}) {
  const kids = [...box.children];
  const over = () => box.scrollHeight > box.clientHeight + 1 || (wide && box.scrollWidth > box.clientWidth + 1);
  while (kids.length > 1 && over()) kids.pop().remove();
}

const recent = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'files-widget-css');
    root.classList.add('files-w');
    let size = ctx.size;
    let entries = [];
    let space = null;
    let loaded = false;
    let failed = false;
    let timer = 0;
    let gen = 0;

    async function load() {
      const my = ++gen;
      const [rec, sp] = await Promise.allSettled([
        apiFetch(`/api/files/recent?limit=${LIMIT}`, { authRedirect: false }),
        apiFetch('/api/files/space', { authRedirect: false }),
      ]);
      if (my !== gen) return;
      if (rec.status === 'fulfilled') {
        entries = (rec.value?.data?.entries || []).filter((e) => e && e.kind !== 'dir');
        failed = false;
      } else {
        failed = !loaded;
      }
      if (sp.status === 'fulfilled' && sp.value?.data?.total > 0) space = sp.value.data;
      else if (sp.status === 'rejected') space = null;
      loaded = true;
      draw();
    }

    function disk() {
      if (!space) return null;
      const box = el('div', 'files-w-disk');
      const free = Math.max(0, Number(space.free) || 0);
      const total = Math.max(1, Number(space.total) || 1);
      const low = free / total < LOW_FREE;
      if (low) box.classList.add('is-low');
      const line = el('div', 'files-w-disk-line');
      line.append(icon('ui/drive', { size: 13 }));
      line.append(el('span', 'files-w-disk-free', t('plugin.files.widget.free', { size: formatBytes(free) }, `${formatBytes(free)} free`)));
      if (size.w >= 4) line.append(el('span', 'files-w-disk-total', t('plugin.files.widget.ofTotal', { size: formatBytes(total) }, `of ${formatBytes(total)}`)));
      box.append(line, widgetMeter(1 - free / total));
      box.title = t('plugin.files.widget.diskTitle', { free: formatBytes(free), total: formatBytes(total) }, `${formatBytes(free)} free of ${formatBytes(total)}`);
      return box;
    }

    function rows(list, { detail }) {
      const box = el('div', 'files-w-rows');
      for (const e of list) {
        const dir = parentOf(e.path);
        const sub = detail ? [folderLabel(dir), when(e.modified)].filter(Boolean).join(' · ') : folderLabel(dir);
        box.append(widgetRow({
          art: thumbOf(e, 96),
          icon: entryIcon(e),
          title: e.name,
          subtitle: sub,
          onClick: () => openFile(e),
          className: 'files-w-row',
        }));
      }
      return box;
    }

    function draw() {
      root.textContent = '';
      root.dataset.size = `${size.w}x${size.h}`;
      const label = t('plugin.files.widget.recent.name', null, 'Recent');
      const headBtn = el('button', 'files-w-head');
      headBtn.type = 'button';
      headBtn.title = t('plugin.files.widget.openFiles', null, 'Open Files');
      headBtn.addEventListener('click', (ev) => { ev.stopPropagation(); ctx.open(); });
      headBtn.append(widgetHead({ icon: 'ui/history', label }));
      root.append(headBtn);
      if (!loaded) return;
      if (failed || !entries.length) {
        root.append(widgetEmpty({
          icon: failed ? 'ui/warning' : 'ui/history',
          text: failed
            ? t('plugin.files.widget.unavailable', null, 'Files not available')
            : t('plugin.files.widget.empty', null, 'No recent files'),
          action: failed ? null : { label: t('plugin.files.widget.openFiles', null, 'Open Files'), onClick: () => ctx.open() },
        }));
        const d = disk();
        if (d && !failed) root.append(d);
        return;
      }
      if (size.w >= 4 && size.h < 4) {
        const strip = el('div', 'files-w-strip');
        for (const e of entries.slice(0, 8)) strip.append(fileTile(e, openFile));
        root.append(strip);
        const d = disk();
        if (d) root.append(d);
        fit(strip, { wide: true });
        return;
      }
      let chips = null;
      if (size.h >= 4) {
        chips = el('div', 'files-w-chips');
        for (const dir of recentFolders(entries, 4)) chips.append(folderChip(dir));
        root.append(chips);
      }
      const box = rows(entries, { detail: size.w >= 4 });
      root.append(box);
      const d = disk();
      if (d) root.append(d);
      fit(box);
      if (chips) fit(chips, { wide: true });
    }

    function tick() {
      clearTimeout(timer);
      void load();
      timer = setTimeout(tick, REFRESH_MS);
    }

    const onChanged = () => { if (ctx.visible()) void load(); };
    const onAgent = (e) => {
      if ((e.detail || []).some((a) => /^file_/.test(a?.action || ''))) onChanged();
    };
    window.addEventListener('files:changed', onChanged);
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
        window.removeEventListener('files:changed', onChanged);
        window.removeEventListener('agent:actions', onAgent);
      },
    };
  },
};

export default { recent };
