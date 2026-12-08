/**
 * widget.js: Editor's desktop widget, "Recent files" (see docs/window.md,
 * Widget, and web/js/widgets/widgetHost.js for the contract).
 *
 *   recent  2x2  the files opened last, one line each (icon, name, when)
 *           4x2  the same in two columns, with the folder (one column on a
 *                narrow phone card)
 *           4x4  the latest file's first lines big, with the others under it
 *
 * Files come from GET /api/editor/recent (the order they were opened in);
 * POST /api/editor/stat gives when each was last changed on disk and drops
 * the ones that are gone. The 4x4 text is GET /api/editor/file (not
 * tracked, files up to 256 KB). A tap opens the file in the window
 * (`{ path }` hand-off, see plugin.js); the + in the head opens a new
 * untitled tab (`{ new }`). Reloads every minute while visible, on
 * `files:changed` and on an `editor_*` assistant action.
 */
import { widgetRecent, widgetTime } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t } from '../../js/i18n.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/* ── Editor ───────────────────────────────────────────────────────── */

const w = (key, fallback) => t(`plugin.editor.widget.${key}`, null, fallback);
const PREVIEW_MAX_BYTES = 256 * 1024;
const PREVIEW_LINES = 24;

const baseName = (path) => String(path).split('/').filter(Boolean).pop() || String(path);
function folderOf(path) {
  const parts = String(path).split('/').filter(Boolean);
  parts.pop();
  return parts.length ? `~/${parts.join('/')}` : '~';
}

/** The first lines of the latest file, as the window would show them. */
async function textPreview(item) {
  if (!(item.size >= 0) || item.size > PREVIEW_MAX_BYTES) return null;
  const res = await apiFetch(`/api/editor/file?path=${encodeURIComponent(item.path)}`, { authRedirect: false });
  const content = String(res?.data?.content ?? '');
  if (!content.trim()) return null;
  const lines = content.split(/\r\n|\r|\n/, PREVIEW_LINES).map((l) => l.replace(/\t/g, '  ').slice(0, 160));
  return el('pre', 'editor-w-code', lines.join('\n'));
}

const recent = widgetRecent({
  prefix: 'editor-w',
  styles: import.meta.url,
  appIcon: 'apps/editor',
  label: () => w('label', 'Files'),
  newLabel: () => w('new', 'New file'),
  emptyText: () => w('empty', 'No recent files'),
  failText: () => w('unavailable', 'Not available right now'),
  agent: /^editor_/,
  events: ['files:changed'],
  async load() {
    const res = await apiFetch('/api/editor/recent', { authRedirect: false });
    const recentFiles = (res?.data?.recent || []).slice(0, RECENT_MAX);
    if (!recentFiles.length) return [];
    let stats = new Map();
    try {
      const st = await apiFetch('/api/editor/stat', {
        method: 'POST',
        authRedirect: false,
        body: JSON.stringify({ paths: recentFiles.map((r) => r.path) }),
      });
      stats = new Map((st?.data?.files || []).map((f) => [f.path, f]));
    } catch (_) { /* no times: keep the list */ }
    return recentFiles
      .filter((r) => stats.get(r.path)?.exists !== false)
      .map((r) => {
        const st = stats.get(r.path) || {};
        return {
          key: `${r.path}@${st.mtime ?? r.opened_at}`,
          path: r.path,
          size: st.size,
          title: baseName(r.path),
          detail: folderOf(r.path),
          edited: widgetTime(st.mtime ?? r.opened_at),
          open: { path: r.path },
        };
      });
  },
  preview: textPreview,
  create: () => ({ new: Date.now() }),
});

export default { recent };
