/**
 * printDialog.js — the shell's one print dialog.
 *
 * Every window prints through here: Browser, PDF, and later Word, Photos,
 * Files and Mail. The server does the printing (`/api/print*`, CUPS over
 * IPP in `crates/shiny-print`); this module only draws the choices and
 * sends them. Printers, their state and their paper names all come from the
 * server.
 *
 *   const result = await openPrintDialog({
 *     title: 'Report.pdf',
 *     source: { path: '/home/me/.cache/liteaura-print/….pdf' }, // a file in the home
 *     // or source: { blob, type: 'application/pdf' }           // bytes in memory
 *     preview: '/api/print/spool/….pdf',   // optional PDF to preview (API path)
 *     onSavePdf: () => saveCopy(),         // optional "Save as PDF" destination
 *   });
 *   // → { job, printer } | { saved: true } | null (cancelled)
 */

import { apiFetch } from './api.js';
import { floating, button, iconButton, emptyState, toast, select, segmented, toggleRow, input, field } from '../ui/index.js';
import { t } from './i18n.js';

const SAVE_PDF = '\u0000pdf';
const LAST_KEY = 'print.lastPrinter';

/** What a printer's state reasons mean for the user, worst first. */
const REASONS = [
  ['offline', 'print.reason.offline', 'Offline'],
  ['media-jam', 'print.reason.jam', 'Paper jam'],
  ['media-empty', 'print.reason.noPaper', 'Out of paper'],
  ['media-needed', 'print.reason.noPaper', 'Out of paper'],
  ['door-open', 'print.reason.door', 'A door is open'],
  ['cover-open', 'print.reason.door', 'A door is open'],
  ['toner-empty', 'print.reason.noInk', 'Out of ink'],
  ['marker-supply-empty', 'print.reason.noInk', 'Out of ink'],
  ['toner-low', 'print.reason.lowInk', 'Ink is low'],
  ['marker-supply-low', 'print.reason.lowInk', 'Ink is low'],
  ['media-low', 'print.reason.lowPaper', 'Paper is low'],
  ['paused', 'print.state.stopped', 'Paused'],
];

/** One line about a printer: its state, or the problem that matters. */
export function printerStatus(printer) {
  const reasons = printer?.reasons || [];
  for (const [reason, key, fallback] of REASONS) {
    if (reasons.includes(reason)) return { text: t(key, null, fallback), problem: reason !== 'toner-low' && reason !== 'marker-supply-low' && reason !== 'media-low' };
  }
  if (printer?.accepting === false) return { text: t('print.state.rejecting', null, 'Not accepting jobs'), problem: true };
  if (printer?.state === 'printing') return { text: t('print.state.printing', null, 'Printing'), problem: false };
  if (printer?.state === 'stopped') return { text: t('print.state.stopped', null, 'Paused'), problem: true };
  return { text: t('print.state.idle', null, 'Ready'), problem: false };
}

/** The printers the server knows: `{available, printers}`. */
export async function listPrinters() {
  try {
    const res = await apiFetch('/api/print/printers');
    return res?.data || { available: false, printers: [] };
  } catch {
    return { available: false, printers: [] };
  }
}

/** A fresh spool path a window can render a PDF into: `{path, name}`. */
export async function spoolPath() {
  const res = await apiFetch('/api/print/spool', { method: 'POST' });
  return res?.data;
}

let pdfjs = null;
async function loadPdfJs() {
  if (!pdfjs) {
    pdfjs = import('/vendor/pdfjs/pdf.min.mjs').then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
      return mod;
    }).catch((e) => { pdfjs = null; throw e; });
  }
  return pdfjs;
}

/**
 * Open the dialog. Resolves once: with `{job, printer}` after a job was
 * sent, `{saved: true}` after "Save as PDF", or `null` when closed.
 */
export function openPrintDialog({ title = '', source, preview = null, onSavePdf = null } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let printers = [];
    let pdfDoc = null;
    let page = 1;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      try { pdfDoc?.destroy?.(); } catch { /* already gone */ }
      resolve(value);
    };

    // ── Preview ──
    const previewEl = document.createElement('div');
    previewEl.className = 'print-preview';
    const canvas = document.createElement('canvas');
    canvas.className = 'print-preview-page';
    const previewNav = document.createElement('div');
    previewNav.className = 'print-preview-nav';
    const prevBtn = iconButton({ icon: 'ui/chevron-left', label: t('print.previousPage', null, 'Previous page'), size: 'sm' });
    const nextBtn = iconButton({ icon: 'ui/chevron-right', label: t('print.nextPage', null, 'Next page'), size: 'sm' });
    const pageLabel = document.createElement('span');
    pageLabel.className = 'print-preview-label';
    previewNav.append(prevBtn, pageLabel, nextBtn);
    previewEl.append(canvas, previewNav);
    previewEl.hidden = true;

    // ── Choices ──
    const form = document.createElement('div');
    form.className = 'print-form';

    const destination = select({ label: t('print.printer', null, 'Printer'), options: [] });
    const statusEl = document.createElement('p');
    statusEl.className = 'print-status';
    const destField = field({ label: t('print.printer', null, 'Printer'), control: destination });
    destField.appendChild(statusEl);

    const copies = input({ type: 'number', min: 1, max: 99, step: 1, value: 1, inputMode: 'numeric', label: t('print.copies', null, 'Copies') });
    copies.classList.add('print-copies');
    const copiesField = field({ label: t('print.copies', null, 'Copies'), control: copies });

    let pagesMode = 'all';
    const pagesInput = input({ placeholder: '1-3, 5', label: t('print.pageRange', null, 'Pages to print') });
    pagesInput.classList.add('print-pages-input');
    pagesInput.hidden = true;
    const pagesSeg = segmented({
      label: t('print.pages', null, 'Pages'),
      options: [
        { value: 'all', label: t('print.pagesAll', null, 'All') },
        { value: 'range', label: t('print.pagesRange', null, 'Some') },
      ],
      value: 'all',
      onChange: (value) => {
        pagesMode = value;
        pagesInput.hidden = value !== 'range';
        if (value === 'range') pagesInput.focus();
      },
    });
    const pagesWrap = document.createElement('div');
    pagesWrap.className = 'print-pages';
    pagesWrap.append(pagesSeg, pagesInput);
    const pagesField = field({ label: t('print.pages', null, 'Pages'), control: pagesWrap });

    let colorMode = 'color';
    const colorSeg = segmented({
      label: t('print.color', null, 'Colour'),
      options: [
        { value: 'color', label: t('print.colorOn', null, 'Colour') },
        { value: 'gray', label: t('print.colorOff', null, 'Black & white') },
      ],
      value: 'color',
      onChange: (value) => { colorMode = value; },
    });
    const colorField = field({ label: t('print.color', null, 'Colour'), control: colorSeg });

    const duplexRow = toggleRow({ label: t('print.twoSided', null, 'Print on both sides') });

    const paper = select({ label: t('print.paper', null, 'Paper'), options: [] });
    const paperField = field({ label: t('print.paper', null, 'Paper'), control: paper });

    const empty = document.createElement('div');
    empty.className = 'print-empty';
    empty.hidden = true;

    form.append(destField, copiesField, pagesField, colorField, paperField, duplexRow, empty);

    const layout = document.createElement('div');
    layout.className = 'print-layout';
    layout.append(previewEl, form);

    // ── Footer ──
    const footer = document.createElement('div');
    footer.className = 'print-actions';
    const summary = document.createElement('span');
    summary.className = 'print-summary';
    const cancelBtn = button({ label: t('common.cancel', null, 'Cancel'), icon: 'ui/close', variant: 'ghost', size: 'sm' });
    const printBtn = button({ label: t('print.print', null, 'Print'), icon: 'ui/printer', variant: 'primary', size: 'sm', disabled: true });
    footer.append(summary, cancelBtn, printBtn);

    const heading = t('print.title', null, 'Print');
    const dialog = floating({
      key: 'print-dialog',
      title: title ? `${heading} · ${title}` : heading,
      label: heading,
      wide: true,
      body: [layout, footer],
      removeOnClose: true,
      onClose: () => finish(null),
    });
    dialog.el.classList.add('print-dialog');

    const current = () => printers.find((p) => p.name === destination.select.value) || null;

    function refreshFields() {
      const value = destination.select.value;
      const toPdf = value === SAVE_PDF;
      const printer = current();
      const show = (el, on) => { el.hidden = !on; };
      show(copiesField, !!printer);
      show(pagesField, !!printer);
      show(colorField, !!printer?.color);
      show(duplexRow, !!printer?.duplex);
      show(paperField, !!printer && (printer.media_options || []).length > 1);
      if (printer) {
        const status = printerStatus(printer);
        statusEl.textContent = [status.text, printer.location].filter(Boolean).join(' · ');
        statusEl.classList.toggle('is-problem', status.problem);
        const options = (printer.media_options || []).map((m) => ({ value: m.id, label: m.label }));
        paper.setOptions(options);
        const preferred = printer.media_default && options.some((o) => o.value === printer.media_default) ? printer.media_default : options[0]?.value;
        if (preferred) paper.select.value = preferred;
      } else {
        statusEl.textContent = toPdf ? t('print.savePdfHint', null, 'Keep a PDF copy in your files') : '';
        statusEl.classList.remove('is-problem');
      }
      printBtn.querySelector('span:not(.ui-icon):last-child').textContent = toPdf ? t('print.save', null, 'Save') : t('print.print', null, 'Print');
      printBtn.disabled = !printer && !toPdf;
    }

    destination.select.addEventListener('change', refreshFields);

    async function load() {
      const { available, printers: list } = await listPrinters();
      printers = list || [];
      const options = printers.map((p) => {
        const status = printerStatus(p);
        return { value: p.name, label: status.problem ? `${p.info || p.name} (${status.text})` : (p.info || p.name) };
      });
      if (onSavePdf) options.push({ value: SAVE_PDF, label: t('print.savePdf', null, 'Save as PDF') });
      destination.setOptions(options);
      const last = localStorage.getItem(LAST_KEY);
      const pick = printers.find((p) => p.name === last) || printers.find((p) => p.is_default) || printers[0];
      destination.select.value = pick ? pick.name : (onSavePdf ? SAVE_PDF : '');
      if (!printers.length) {
        empty.hidden = false;
        empty.replaceChildren(emptyState({
          icon: 'ui/printer',
          title: available ? t('print.noPrinters', null, 'No printers') : t('print.noService', null, 'Printing is not available'),
          body: available
            ? t('print.noPrintersHint', null, 'Add a printer in Scan & Print.')
            : t('print.noServiceHint', null, 'The print service is not running on this computer.'),
        }));
        destField.hidden = !onSavePdf;
      }
      refreshFields();
    }

    async function renderPage() {
      if (!pdfDoc) return;
      const pdfPage = await pdfDoc.getPage(page);
      const box = previewEl.getBoundingClientRect();
      const base = pdfPage.getViewport({ scale: 1 });
      const width = Math.max(120, (box.width || 260) - 16);
      const scale = (width / base.width) * Math.min(2, window.devicePixelRatio || 1);
      const viewport = pdfPage.getViewport({ scale });
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      await pdfPage.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      pageLabel.textContent = t('print.pageOf', { page, total: pdfDoc.numPages }, `${page} of ${pdfDoc.numPages}`);
      previewNav.hidden = pdfDoc.numPages < 2;
      prevBtn.disabled = page <= 1;
      nextBtn.disabled = page >= pdfDoc.numPages;
    }

    async function loadPreview() {
      let blob = null;
      try {
        if (preview) blob = await apiFetch(preview, { responseType: 'blob' });
        else if (source?.blob && /pdf/i.test(source.type || source.blob.type || '')) blob = source.blob;
        if (!blob) return;
        const lib = await loadPdfJs();
        pdfDoc = await lib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
        if (settled) return;
        previewEl.hidden = false;
        summary.textContent = t('print.pageCount', { count: pdfDoc.numPages }, `Pages: ${pdfDoc.numPages}`);
        await renderPage();
      } catch {
        previewEl.hidden = true;
      }
    }
    prevBtn.addEventListener('click', () => { if (page > 1) { page -= 1; void renderPage(); } });
    nextBtn.addEventListener('click', () => { if (pdfDoc && page < pdfDoc.numPages) { page += 1; void renderPage(); } });

    function choices() {
      const printer = current();
      const params = {
        printer: printer.name,
        copies: Math.max(1, Math.min(99, parseInt(copies.value, 10) || 1)),
        title,
      };
      if (pagesMode === 'range' && pagesInput.value.trim()) params.pages = pagesInput.value.trim();
      if (printer.color) params.color = colorMode === 'color';
      if (printer.duplex) params.sides = duplexRow.toggle.isChecked() ? 'two-sided-long-edge' : 'one-sided';
      if (!paperField.hidden && paper.select.value) params.media = paper.select.value;
      return params;
    }

    async function submit() {
      if (destination.select.value === SAVE_PDF) {
        try { await onSavePdf?.(); } catch { /* the caller reports */ }
        finish({ saved: true });
        dialog.close();
        return;
      }
      const printer = current();
      if (!printer) return;
      const params = choices();
      printBtn.disabled = true;
      dialog.el.classList.add('is-busy');
      try {
        let res;
        if (source?.path) {
          res = await apiFetch('/api/print', { method: 'POST', body: JSON.stringify({ ...params, path: source.path }) });
        } else if (source?.blob) {
          const query = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
          res = await apiFetch(`/api/print/document?${query}`, {
            method: 'POST',
            body: source.blob,
            headers: { 'Content-Type': source.type || source.blob.type || 'application/pdf' },
          });
        } else {
          throw new Error('nothing to print');
        }
        localStorage.setItem(LAST_KEY, printer.name);
        toast(t('print.sent', { printer: printer.info || printer.name }, `Sent to ${printer.info || printer.name}`), { type: 'success', duration: 3000 });
        finish(res?.data || { printer: printer.name });
        dialog.close();
      } catch (err) {
        printBtn.disabled = false;
        dialog.el.classList.remove('is-busy');
        toast(err?.message || t('print.failed', null, 'Could not print'), { type: 'error' });
      }
    }

    cancelBtn.addEventListener('click', () => { finish(null); dialog.close(); });
    printBtn.addEventListener('click', () => void submit());
    pagesInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') void submit(); });

    dialog.open();
    void load();
    void loadPreview();
  });
}
