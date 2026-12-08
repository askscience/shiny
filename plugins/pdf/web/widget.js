/**
 * widget.js: PDF's desktop widget, "Recent PDFs" (see docs/window.md,
 * Widget, and web/js/widgets/widgetHost.js for the contract).
 *
 *   recent  2x2  the latest PDFs, one line each (icon, name, when)
 *           4x2  the same in two columns, with the page count (one column
 *                on a narrow phone card)
 *           4x4  the latest PDF's first page big, with the others under it
 *
 * PDFs come from GET /api/pdfs (newest first); the 4x4 page is drawn here
 * with the vendored pdf.js from GET /api/pdfs/:id/file, as the window does.
 * A tap opens the PDF in the window (`{ pdf_id }` hand-off). PDFs are only
 * imported, never created, so there is no + button. Reloads every minute
 * while visible and on a `pdf_*` assistant action.
 */
import { widgetRecent, widgetTime } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t, tp } from '../../js/i18n.js';

/* ── PDF ──────────────────────────────────────────────────────────── */

const w = (key, fallback) => t(`plugin.pdf.widget.${key}`, null, fallback);
const PREVIEW_WIDTH = 480;
const PDFJS_OPTS = { cMapUrl: '/vendor/pdfjs/cmaps/', cMapPacked: true, standardFontDataUrl: '/vendor/pdfjs/standard_fonts/' };

let pdfjsLoading = null;
function loadPdfJs() {
  if (!pdfjsLoading) {
    pdfjsLoading = import('../../vendor/pdfjs/pdf.min.mjs').then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
      return mod;
    }).catch((e) => {
      pdfjsLoading = null;
      throw e;
    });
  }
  return pdfjsLoading;
}

/** The first page, drawn about 480 px wide. */
async function firstPage(item) {
  const pdfjs = await loadPdfJs();
  const doc = await pdfjs.getDocument({ url: `/api/pdfs/${encodeURIComponent(item.id)}/file`, ...PDFJS_OPTS }).promise;
  try {
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: PREVIEW_WIDTH / base.width });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    canvas.className = 'pdf-w-page';
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    return canvas;
  } finally {
    void doc.destroy();
  }
}

const recent = widgetRecent({
  prefix: 'pdf-w',
  styles: import.meta.url,
  appIcon: 'apps/pdf',
  label: () => w('label', 'PDFs'),
  emptyText: () => w('empty', 'No PDFs yet'),
  failText: () => w('unavailable', 'Not available right now'),
  agent: /^pdf_/,
  async load() {
    const res = await apiFetch('/api/pdfs', { authRedirect: false });
    const untitled = t('plugin.pdf.toolbar.titlePlaceholder', null, 'Untitled');
    return (Array.isArray(res?.data) ? res.data : []).map((d) => ({
      key: `${d.pdf_id}@${d.updated_at}`,
      id: d.pdf_id,
      title: d.title || untitled,
      detail: d.page_count > 0 ? tp('plugin.pdf.composer.pages', d.page_count, null, `${d.page_count} pages`) : '',
      edited: widgetTime(d.updated_at),
      open: { pdf_id: d.pdf_id },
    }));
  },
  preview: firstPage,
});

export default { recent };
