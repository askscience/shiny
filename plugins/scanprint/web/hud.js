/**
 * hud.js: Scan & Print's always-loaded half. It has no chip: it asks the
 * user before the assistant prints anything.
 *
 * `print_file` (src/tools.rs) never prints. It checks the file and the
 * printer and returns `{ pending: true, path, printer, copies, … }`; this
 * module asks (whether or not the window is open) and only a "yes" sends it
 * to the core's `POST /api/print`, which also follows the job and notifies
 * when it is printed. A scan (`scan_document`) needs no question: it saves a
 * file and spends nothing, so it only gets a toast with the file.
 */

import { confirmDialog, toast } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t } from '../../js/i18n.js';

const m = (key, params, fallback) => t(`plugin.scanprint.${key}`, params, fallback);

/** Requests already asked about: `agent:actions` can be delivered twice
 *  (tiles.js re-sends the last actions to freshly mounted windows). */
const asked = new Set();

export function confirmText(d) {
  const params = { name: d.title || '?', printer: d.printer_label || d.printer, copies: d.copies || 1 };
  return Number(d.copies) > 1
    ? m('agent.confirmCopies', params, `The assistant wants to print ${params.name} on ${params.printer}, ${params.copies} copies. Go ahead?`)
    : m('agent.confirm', params, `The assistant wants to print ${params.name} on ${params.printer}. Go ahead?`);
}

async function confirmPrint(d) {
  const ok = await confirmDialog(confirmText(d));
  if (!ok) return;
  const body = { path: d.path, printer: d.printer, copies: d.copies || 1, title: d.title };
  if (d.pages) body.pages = d.pages;
  if (d.two_sided) body.sides = 'two-sided-long-edge';
  if (d.grey) body.color = false;
  try {
    await apiFetch('/api/print', { method: 'POST', body: JSON.stringify(body) });
    toast(m('agent.sent', { name: d.title, printer: d.printer_label || d.printer }, `Sent ${d.title} to ${d.printer_label || d.printer}`), { type: 'success' });
    window.dispatchEvent(new CustomEvent('scanprint:changed'));
  } catch (err) {
    toast(err?.message || m('agent.failed', { name: d.title }, `Could not print ${d.title}`), { type: 'error' });
  }
}

function onAgentActions(e) {
  for (const a of e.detail || []) {
    if (a?.result !== 'ok') continue;
    const d = a.data || {};
    if (a.action === 'print_file' && d.pending && d.path && d.printer && d.request) {
      const key = `print:${d.request}`;
      if (asked.has(key)) continue;
      asked.add(key);
      void confirmPrint(d);
    } else if (a.action === 'scan_document' && Array.isArray(d.files) && d.files.length) {
      const key = d.files.join('|');
      if (asked.has(key)) continue;
      asked.add(key);
      toast(m('scan.savedToast', { folder: d.folder || 'Documents/Scans' }, `Saved to ${d.folder || 'Documents/Scans'}`), { type: 'success', duration: 3000 });
    }
  }
}

let installed = false;

export function install() {
  if (installed) return;
  installed = true;
  window.addEventListener('agent:actions', onAgentActions);
}

export function uninstall() {
  installed = false;
  window.removeEventListener('agent:actions', onAgentActions);
}

export default { install, uninstall };
