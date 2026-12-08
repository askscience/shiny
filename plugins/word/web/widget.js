/**
 * widget.js: Word's desktop widget, "Recent documents" (see docs/window.md,
 * Widget, and web/js/widgets/widgetHost.js for the contract).
 *
 *   recent  2x2  the latest documents, one line each (icon, name, when)
 *           4x2  the same in two columns (one on a narrow phone card)
 *           4x4  the latest document big (its first page, rendered by the
 *                plugin) with the others listed under it
 *
 * Documents come from GET /api/documents (newest first); the 4x4 page is
 * GET /api/documents/:id/page/1. A tap opens the document in the window
 * (`{ doc_id }` hand-off); the + in the head opens the window on a new
 * document (`{ new }` hand-off, see plugin.js). Reloads every minute while
 * visible and on a `doc_*` assistant action.
 */
import { widgetRecent, widgetTime } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t } from '../../js/i18n.js';

/* ── Word ─────────────────────────────────────────────────────────── */

const w = (key, fallback) => t(`plugin.word.widget.${key}`, null, fallback);
const enc = encodeURIComponent;

const recent = widgetRecent({
  prefix: 'word-w',
  styles: import.meta.url,
  appIcon: 'apps/word',
  label: () => w('label', 'Documents'),
  newLabel: () => w('new', 'New document'),
  emptyText: () => w('empty', 'No documents yet'),
  failText: () => w('unavailable', 'Not available right now'),
  agent: /^doc_/,
  async load() {
    const res = await apiFetch('/api/documents', { authRedirect: false });
    const untitled = t('plugin.word.toolbar.titlePlaceholder', null, 'Untitled');
    return (Array.isArray(res?.data) ? res.data : []).map((d) => ({
      key: `${d.id}@${d.updated_at}`,
      id: d.id,
      title: d.title || untitled,
      edited: widgetTime(d.updated_at),
      open: { doc_id: d.id },
    }));
  },
  // The first page, drawn by the plugin (WordCraft) at about 480 px wide.
  preview(item) {
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    img.className = 'word-w-page';
    img.src = `/api/documents/${enc(item.id)}/page/1?scale=0.8`;
    return img;
  },
  create: () => ({ new: Date.now() }),
});

export default { recent };
