/**
 * Scan & Print window: the printers and scanners of this computer, the
 * print queue, and scanning.
 *
 * Laid out like Music (docs/core/ui-components.md): the sections in the
 * window bar, no page title, panes stacked on a phone.
 *
 * - **Devices**: the CUPS queues (core `GET /api/print/printers`) with state
 *   and supplies, and the printers announcing themselves on the network that
 *   are not added yet (`GET /api/scanprint/discover`, a few seconds). A
 *   printer's pane: test page, default, pause, rename, location, its web
 *   page, remove. Adding and managing need an administrator (the routes are
 *   admin-only) and the server in the `lpadmin` group.
 * - **Queue**: the user's jobs (core `GET /api/print/jobs?done=1`), with
 *   pause, resume, cancel and print again.
 *
 * - **Scan**: `scan.js` (preview, crop, pages, save into Documents/Scans).
 *
 * Notifications about a job (core `services/print_watch.rs`) open the queue
 * on that job: `plugin:focus` with `{ section: 'queue', job }`.
 */

import {
  segmented, toolButton, iconButton, button, paneStack, emptyState, spinner, toast,
  confirmDialog, promptDialog, icon, badge, eyebrow, keyValue,
} from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t, getLocale } from '../../js/i18n.js';
import { printerStatus } from '../../js/printDialog.js';
import { openUrl } from '../../js/linkRouter.js';
import { openPluginWith } from '../../js/pluginNotify.js';
import { createScanSection } from './scan.js';

export const SCANPRINT_PLUGIN = 'scanprint';
const SECTIONS = ['devices', 'queue', 'scan'];
const m = (key, params, fallback) => t(`plugin.scanprint.${key}`, params, fallback);

let tileEl = null;
let barEl = null;
let sectionSwitch = null;
let refreshBtn = null;
let bodyEl = null;
let devicesEl = null;
let listEl = null;
let detailEl = null;
let queueEl = null;
let panes = null;
let pollTimer = 0;
let scan = null;

const ui = {
  section: 'devices',
  available: true,
  printers: [],
  found: [],
  searching: false,
  searched: false,
  selected: null,
  busy: new Set(),
  jobs: [],
  jobsLoaded: false,
  focusJob: null,
  scanners: null,
};

/* ── Helpers ────────────────────────────────────────────────── */

function isAdmin() {
  try { return !!JSON.parse(localStorage.getItem('traveler') || '{}').is_admin; } catch (_) { return false; }
}

function shownName(p) { return p?.info || p?.name || ''; }

/** A failed admin route's message, in the user's language when we know it. */
function errorText(err) {
  // The routes answer in English; the ones people meet are said here in
  // their language.
  const message = String(err?.message || '');
  if (err?.status === 403) {
    return m('error.notAllowed', null, 'Managing printers needs the printer administrators group. If you were just added to it, sign out and back in.');
  }
  if (/did not answer/i.test(message)) return m('error.unreachable', null, 'The printer did not answer. Check that it is on and on this network.');
  return message || m('error.failed', null, 'Something went wrong');
}

async function post(path, body) {
  return apiFetch(path, { method: 'POST', body: JSON.stringify(body || {}) });
}

function when(seconds) {
  if (!seconds) return '';
  const d = new Date(seconds * 1000);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return new Intl.DateTimeFormat(getLocale(), sameDay ? { hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(d);
}

/** The printer's web page, from its address (`ipp://host:port/...`). */
function webPage(p) {
  const uri = p?.device_uri || '';
  const match = /^ipps?:\/\/([^/]+)/i.exec(uri);
  if (!match) return null;
  const host = match[1].replace(/:(631|443)$/, '');
  return `http://${host}/`;
}

/* ── Data ───────────────────────────────────────────────────── */

async function loadPrinters() {
  try {
    const res = await apiFetch('/api/print/printers');
    ui.available = !!res?.data?.available;
    ui.printers = res?.data?.printers || [];
  } catch (_) {
    ui.available = false;
    ui.printers = [];
  }
  if (ui.selected && !ui.printers.some((p) => p.name === ui.selected)) ui.selected = null;
}

async function discover() {
  if (ui.searching) return;
  ui.searching = true;
  renderDevices();
  try {
    const res = await apiFetch('/api/scanprint/discover');
    ui.found = res?.data?.found || [];
  } catch (_) {
    ui.found = [];
  } finally {
    ui.searching = false;
    ui.searched = true;
    if (tileEl) renderDevices();
  }
}

async function loadJobs() {
  try {
    const res = await apiFetch('/api/print/jobs?done=1');
    ui.jobs = res?.data?.jobs || [];
  } catch (_) {
    ui.jobs = [];
  }
  ui.jobsLoaded = true;
}

/* ── Devices ────────────────────────────────────────────────── */

function printerRow(p) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'sp-device';
  row.classList.toggle('is-selected', p.name === ui.selected);
  const status = printerStatus(p);
  const glyph = document.createElement('span');
  glyph.className = 'sp-device-icon';
  glyph.appendChild(icon('ui/printer', { size: 20 }));
  const dot = document.createElement('span');
  dot.className = `sp-dot${status.problem ? ' is-problem' : p.state === 'printing' ? ' is-busy' : ''}`;
  glyph.appendChild(dot);
  const main = document.createElement('span');
  main.className = 'sp-device-main';
  const title = document.createElement('span');
  title.className = 'sp-device-title';
  title.textContent = shownName(p);
  const sub = document.createElement('span');
  sub.className = 'sp-device-sub';
  sub.textContent = [status.text, p.location].filter(Boolean).join(' · ');
  main.append(title, sub);
  row.append(glyph, main);
  if (p.is_default) row.appendChild(badge(m('devices.default', null, 'Default'), { tone: 'accent' }));
  row.addEventListener('click', () => {
    ui.selected = p.name;
    renderDevices();
    panes?.show('detail');
  });
  return row;
}

function foundRow(f) {
  const row = document.createElement('div');
  row.className = 'sp-device sp-device--found';
  const glyph = document.createElement('span');
  glyph.className = 'sp-device-icon';
  glyph.appendChild(icon(f.usb ? 'ui/usb-drive' : 'ui/network', { size: 20 }));
  const main = document.createElement('span');
  main.className = 'sp-device-main';
  const title = document.createElement('span');
  title.className = 'sp-device-title';
  title.textContent = f.name;
  const sub = document.createElement('span');
  sub.className = 'sp-device-sub';
  sub.textContent = [f.make_model, f.location, f.usb ? m('devices.usb', null, 'USB') : f.host].filter(Boolean).join(' · ');
  main.append(title, sub);
  row.append(glyph, main);
  if (isAdmin()) {
    const busy = ui.busy.has(f.uri);
    const add = button({
      label: busy ? m('devices.adding', null, 'Adding…') : m('devices.add', null, 'Add'),
      icon: busy ? null : 'ui/plus',
      variant: 'secondary',
      size: 'sm',
      loading: busy,
      disabled: busy,
      onClick: () => void addPrinter(f),
    });
    add.classList.add('sp-add');
    row.appendChild(add);
  }
  return row;
}

function scannerRow(sc) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'sp-device';
  const glyph = document.createElement('span');
  glyph.className = 'sp-device-icon';
  glyph.appendChild(icon('ui/scanner', { size: 20 }));
  const main = document.createElement('span');
  main.className = 'sp-device-main';
  const title = document.createElement('span');
  title.className = 'sp-device-title';
  title.textContent = sc.label;
  const sub = document.createElement('span');
  sub.className = 'sp-device-sub';
  sub.textContent = m('devices.scanHint', null, 'Scan with this scanner');
  main.append(title, sub);
  row.append(glyph, main, icon('ui/chevron-right', { size: 16 }));
  row.addEventListener('click', () => {
    scan?.focus({ scanner: sc.device });
    setSection('scan');
  });
  return row;
}

function renderList() {
  if (!listEl) return;
  listEl.textContent = '';
  if (!ui.available) {
    listEl.appendChild(emptyState({
      icon: 'ui/printer',
      title: m('devices.noService', null, 'Printing is not available'),
      body: m('devices.noServiceHint', null, 'The print service is not running on this computer.'),
    }));
    return;
  }
  for (const p of ui.printers) listEl.appendChild(printerRow(p));
  if (ui.found.length || ui.searching) {
    const head = document.createElement('div');
    head.className = 'sp-group';
    head.appendChild(eyebrow(m('devices.found', null, 'On the network')));
    if (ui.searching) head.appendChild(spinner({ size: 14 }));
    listEl.appendChild(head);
    for (const f of ui.found) listEl.appendChild(foundRow(f));
  }
  if (ui.scanners?.length) {
    const head = document.createElement('div');
    head.className = 'sp-group';
    head.appendChild(eyebrow(m('devices.scanners', null, 'Scanners')));
    listEl.appendChild(head);
    for (const sc of ui.scanners) listEl.appendChild(scannerRow(sc));
  }
  if (!ui.printers.length && !ui.found.length && !ui.searching && !ui.scanners?.length) {
    listEl.appendChild(emptyState({
      icon: 'ui/printer',
      title: m('devices.empty', null, 'No printers'),
      body: m('devices.emptyHint', null, 'Turn on a printer on this network or connect it with a USB cable, then look again.'),
      action: button({ label: m('action.lookAgain', null, 'Look for printers'), icon: 'ui/refresh', variant: 'secondary', size: 'sm', onClick: () => void discover() }),
    }));
  }
}

function supplies(p) {
  const wrap = document.createElement('div');
  wrap.className = 'sp-supplies';
  for (const mk of p.markers || []) {
    const row = document.createElement('div');
    row.className = 'sp-supply';
    const name = document.createElement('span');
    name.className = 'sp-supply-name';
    name.textContent = mk.name;
    const bar = document.createElement('span');
    bar.className = 'sp-supply-bar';
    const fill = document.createElement('span');
    fill.className = 'sp-supply-fill';
    const level = Number.isFinite(mk.level) && mk.level >= 0 ? Math.min(100, mk.level) : null;
    fill.style.width = `${level ?? 0}%`;
    const colour = (mk.color || '').split('#').filter(Boolean)[0];
    if (colour && /^[0-9a-f]{6}$/i.test(colour)) fill.style.background = `#${colour}`;
    if (level !== null && level <= 15) row.classList.add('is-low');
    bar.appendChild(fill);
    const value = document.createElement('span');
    value.className = 'sp-supply-value';
    value.textContent = level === null ? m('devices.levelUnknown', null, 'Unknown') : `${level}%`;
    row.append(name, bar, value);
    wrap.appendChild(row);
  }
  return wrap;
}

function paperLabel(p) {
  const id = p.media_default;
  return (p.media_options || []).find((o) => o.id === id)?.label || '';
}

function renderDetail() {
  if (!detailEl) return;
  detailEl.textContent = '';
  const p = ui.printers.find((x) => x.name === ui.selected);
  const head = document.createElement('div');
  head.className = 'sp-detail-head';
  head.dataset.paneBar = '';
  if (!p) {
    detailEl.append(head, emptyState({ icon: 'ui/printer', title: m('devices.pick', null, 'Choose a printer') }));
    return;
  }
  const title = document.createElement('div');
  title.className = 'sp-detail-title';
  title.textContent = shownName(p);
  head.appendChild(title);
  const status = printerStatus(p);
  const statusEl = document.createElement('p');
  statusEl.className = `sp-status${status.problem ? ' is-problem' : ''}`;
  statusEl.textContent = status.text;

  const actions = document.createElement('div');
  actions.className = 'sp-actions';
  const busy = ui.busy.has(p.name);
  actions.appendChild(button({
    label: m('action.testPage', null, 'Print a test page'), icon: 'ui/printer', variant: 'primary', size: 'sm',
    disabled: busy || !p.accepting, onClick: () => void testPage(p),
  }));
  if (isAdmin()) {
    if (!p.is_default) actions.appendChild(button({ label: m('action.makeDefault', null, 'Make default'), icon: 'ui/star', variant: 'secondary', size: 'sm', disabled: busy, onClick: () => void adminOp(p, 'default') }));
    const paused = p.state === 'stopped' || !p.accepting;
    actions.appendChild(button({
      label: paused ? m('action.resume', null, 'Resume') : m('action.pause', null, 'Pause'),
      icon: paused ? 'ui/play' : 'ui/pause', variant: 'secondary', size: 'sm', disabled: busy,
      onClick: () => void adminOp(p, paused ? 'resume' : 'pause'),
    }));
  }

  const facts = keyValue([
    [m('devices.model', null, 'Model'), p.make_model || '—'],
    [m('devices.location', null, 'Location'), p.location || '—'],
    [m('devices.paper', null, 'Paper'), paperLabel(p) || '—'],
    [m('devices.address', null, 'Address'), p.device_uri || '—'],
  ]);
  facts.classList.add('sp-facts');

  const scroll = document.createElement('div');
  scroll.className = 'sp-detail-scroll';
  scroll.append(statusEl, actions);
  if ((p.markers || []).length) {
    scroll.append(eyebrow(m('devices.supplies', null, 'Supplies')), supplies(p));
  }
  scroll.appendChild(facts);

  const more = document.createElement('div');
  more.className = 'sp-actions sp-actions--quiet';
  const page = webPage(p);
  if (page) more.appendChild(button({ label: m('action.webPage', null, 'Printer\'s web page'), icon: 'ui/link', variant: 'ghost', size: 'sm', onClick: () => openUrl(page) }));
  if (isAdmin()) {
    more.appendChild(button({ label: m('action.rename', null, 'Rename'), icon: 'ui/pencil', variant: 'ghost', size: 'sm', disabled: busy, onClick: () => void rename(p) }));
    more.appendChild(button({ label: m('action.location', null, 'Set location'), icon: 'ui/pin', variant: 'ghost', size: 'sm', disabled: busy, onClick: () => void relocate(p) }));
    const remove = button({ label: m('action.remove', null, 'Remove'), icon: 'ui/trash', variant: 'ghost', size: 'sm', disabled: busy, onClick: () => void removePrinter(p) });
    remove.classList.add('sp-danger');
    more.appendChild(remove);
  }
  if (more.childElementCount) scroll.appendChild(more);
  detailEl.append(head, scroll);
}

function renderDevices() {
  renderList();
  renderDetail();
}

async function addPrinter(f) {
  ui.busy.add(f.uri);
  renderList();
  try {
    const res = await post('/api/scanprint/printers', { uri: f.uri, name: f.name, location: f.location || '' });
    ui.found = ui.found.filter((x) => x.uri !== f.uri);
    await loadPrinters();
    ui.selected = res?.data?.queue || ui.selected;
    toast(m('devices.added', { name: f.name }, `${f.name} added`), { type: 'success' });
    panes?.show('detail');
  } catch (err) {
    toast(errorText(err), { type: 'error', duration: 6000 });
  } finally {
    ui.busy.delete(f.uri);
    if (tileEl) renderDevices();
  }
}

async function adminOp(p, op) {
  ui.busy.add(p.name);
  renderDetail();
  try {
    await post(`/api/scanprint/printers/${encodeURIComponent(p.name)}/${op}`);
    await loadPrinters();
    if (op === 'default') toast(m('devices.madeDefault', { name: shownName(p) }, `${shownName(p)} is now the default`), { type: 'success' });
  } catch (err) {
    toast(errorText(err), { type: 'error', duration: 6000 });
  } finally {
    ui.busy.delete(p.name);
    if (tileEl) renderDevices();
  }
}

async function testPage(p) {
  ui.busy.add(p.name);
  renderDetail();
  try {
    const stamp = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date());
    await post(`/api/scanprint/printers/${encodeURIComponent(p.name)}/test`, { when: stamp });
    toast(m('devices.testSent', { name: shownName(p) }, `Test page sent to ${shownName(p)}`), { type: 'success' });
  } catch (err) {
    toast(errorText(err), { type: 'error' });
  } finally {
    ui.busy.delete(p.name);
    if (tileEl) renderDetail();
  }
}

async function details(p, info, location) {
  ui.busy.add(p.name);
  try {
    await post(`/api/scanprint/printers/${encodeURIComponent(p.name)}/details`, { info, location });
    await loadPrinters();
  } catch (err) {
    toast(errorText(err), { type: 'error', duration: 6000 });
  } finally {
    ui.busy.delete(p.name);
    if (tileEl) renderDevices();
  }
}

async function rename(p) {
  const value = await promptDialog(m('action.renamePrompt', null, 'Printer name'), shownName(p));
  if (value == null || !String(value).trim() || String(value).trim() === shownName(p)) return;
  await details(p, String(value).trim(), p.location || '');
}

async function relocate(p) {
  const value = await promptDialog(m('action.locationPrompt', null, 'Where is it?'), p.location || '');
  if (value == null || String(value).trim() === (p.location || '')) return;
  await details(p, shownName(p), String(value).trim());
}

async function removePrinter(p) {
  const okToGo = await confirmDialog(m('action.removeConfirm', { name: shownName(p) }, `Remove ${shownName(p)}? Windows will no longer print to it.`));
  if (!okToGo) return;
  ui.busy.add(p.name);
  try {
    await apiFetch(`/api/scanprint/printers/${encodeURIComponent(p.name)}`, { method: 'DELETE' });
    ui.selected = null;
    await loadPrinters();
    toast(m('devices.removed', { name: shownName(p) }, `${shownName(p)} removed`), { type: 'info' });
    panes?.show('list');
  } catch (err) {
    toast(errorText(err), { type: 'error', duration: 6000 });
  } finally {
    ui.busy.delete(p.name);
    if (tileEl) renderDevices();
  }
}

/* ── Queue ──────────────────────────────────────────────────── */

const JOB_STATE = {
  pending: ['job.pending', 'Waiting'],
  held: ['job.held', 'Paused'],
  printing: ['job.printing', 'Printing'],
  stopped: ['job.stopped', 'Stopped'],
  canceled: ['job.canceled', 'Cancelled'],
  aborted: ['job.aborted', 'Failed'],
  completed: ['job.completed', 'Printed'],
};
const isFinal = (j) => ['canceled', 'aborted', 'completed'].includes(j.state);

function printerLabel(name) {
  return shownName(ui.printers.find((p) => p.name === name)) || name;
}

function jobRow(j) {
  const row = document.createElement('div');
  row.className = `sp-job sp-job--${j.state}`;
  row.dataset.job = String(j.id);
  if (ui.focusJob === j.id) row.classList.add('is-focused');
  const glyph = document.createElement('span');
  glyph.className = 'sp-job-icon';
  glyph.appendChild(icon(j.state === 'aborted' ? 'ui/warning' : j.state === 'completed' ? 'ui/check' : 'ui/doc', { size: 18 }));
  const main = document.createElement('div');
  main.className = 'sp-job-main';
  const title = document.createElement('div');
  title.className = 'sp-job-title';
  title.textContent = j.title || m('job.untitled', null, 'Document');
  const [key, fallback] = JOB_STATE[j.state] || JOB_STATE.pending;
  const sub = document.createElement('div');
  sub.className = 'sp-job-sub';
  sub.textContent = [
    m(key, null, fallback),
    printerLabel(j.printer),
    when(j.completed || j.created),
    j.pages ? m('job.pages', { count: j.pages }, `Pages: ${j.pages}`) : '',
  ].filter(Boolean).join(' · ');
  main.append(title, sub);
  const tools = document.createElement('div');
  tools.className = 'sp-job-tools';
  if (j.state === 'pending' || j.state === 'printing') {
    tools.appendChild(iconButton({ icon: 'ui/pause', label: m('action.hold', null, 'Pause'), size: 'sm', onClick: () => void jobOp(j, 'hold') }));
  }
  if (j.state === 'held') {
    tools.appendChild(iconButton({ icon: 'ui/play', label: m('action.release', null, 'Resume'), size: 'sm', onClick: () => void jobOp(j, 'release') }));
  }
  if (!isFinal(j)) {
    tools.appendChild(iconButton({ icon: 'ui/close', label: m('action.cancel', null, 'Cancel'), size: 'sm', onClick: () => void jobOp(j, 'cancel') }));
  } else {
    tools.appendChild(iconButton({ icon: 'ui/refresh', label: m('action.again', null, 'Print again'), size: 'sm', onClick: () => void jobOp(j, 'restart') }));
  }
  row.append(glyph, main, tools);
  return row;
}

function renderQueue() {
  if (!queueEl) return;
  queueEl.textContent = '';
  if (!ui.jobsLoaded) {
    queueEl.appendChild(spinner());
    return;
  }
  const active = ui.jobs.filter((j) => !isFinal(j));
  const done = ui.jobs.filter(isFinal).slice(0, 50);
  if (!active.length && !done.length) {
    queueEl.appendChild(emptyState({
      icon: 'ui/printer',
      title: m('queue.empty', null, 'Nothing in the queue'),
      body: m('queue.emptyHint', null, 'What you print appears here.'),
    }));
    return;
  }
  for (const [label, jobs] of [[m('queue.active', null, 'In progress'), active], [m('queue.done', null, 'Finished'), done]]) {
    if (!jobs.length) continue;
    const group = document.createElement('div');
    group.className = 'sp-group';
    group.appendChild(eyebrow(label));
    queueEl.appendChild(group);
    for (const j of jobs) queueEl.appendChild(jobRow(j));
  }
  if (ui.focusJob != null) {
    const hit = queueEl.querySelector(`[data-job="${ui.focusJob}"]`);
    hit?.scrollIntoView?.({ block: 'center' });
  }
}

async function jobOp(j, op) {
  try {
    await post(`/api/print/jobs/${j.id}/${op}`);
    if (op === 'restart') toast(m('queue.again', null, 'Printing again'), { type: 'success' });
  } catch (err) {
    toast(op === 'restart'
      ? m('queue.againGone', null, 'This document is no longer kept. Print it again from its window.')
      : errorText(err), { type: 'error' });
  }
  await loadJobs();
  if (tileEl) renderQueue();
}

/* ── Sections and polling ───────────────────────────────────── */

function schedule() {
  window.clearTimeout(pollTimer);
  if (!tileEl) return;
  const busy = ui.jobs.some((j) => !isFinal(j)) || ui.printers.some((p) => p.state === 'printing');
  pollTimer = window.setTimeout(() => void poll(), busy ? 3000 : 15000);
}

async function poll() {
  if (!tileEl) return;
  if (!document.hidden) {
    if (ui.section === 'queue') {
      await Promise.all([loadJobs(), loadPrinters()]);
      renderQueue();
    } else {
      await loadPrinters();
      renderDevices();
    }
  }
  schedule();
}

function setSection(section) {
  ui.section = SECTIONS.includes(section) ? section : 'devices';
  sectionSwitch?.setValue?.(ui.section, { silent: true });
  tileEl?.setAttribute('data-section', ui.section);
  devicesEl.hidden = ui.section !== 'devices';
  queueEl.hidden = ui.section !== 'queue';
  if (ui.section === 'scan') scan?.show(); else scan?.hide();
  const refreshLabel = {
    devices: m('action.lookAgain', null, 'Look for printers'),
    scan: m('scan.lookAgain', null, 'Look for scanners'),
  }[ui.section] || m('action.refresh', null, 'Refresh');
  refreshBtn.setAttribute('aria-label', refreshLabel);
  refreshBtn.title = refreshBtn.getAttribute('aria-label');
  if (ui.section === 'queue') {
    renderQueue();
    void loadJobs().then(() => { renderQueue(); schedule(); });
  } else if (ui.section === 'devices') {
    renderDevices();
  }
}

async function refresh() {
  if (ui.section === 'scan') {
    scan?.refresh();
  } else if (ui.section === 'devices') {
    await loadPrinters();
    renderDevices();
    void discover();
    scan?.refresh();
  } else {
    await loadJobs();
    renderQueue();
  }
}

/** A notification or another window asks for a section or a job. */
function focus(detail) {
  if (!detail || detail.name !== SCANPRINT_PLUGIN || !tileEl) return;
  if (window.__pendingPluginFocus?.name === SCANPRINT_PLUGIN) window.__pendingPluginFocus = null;
  if (detail.job != null) ui.focusJob = Number(detail.job);
  if (detail.section) setSection(SECTIONS.includes(detail.section) ? detail.section : 'devices');
  if (detail.scanner) {
    scan?.focus(detail);
    setSection('scan');
  }
  if (detail.printer) {
    ui.selected = String(detail.printer);
    setSection('devices');
    panes?.show('detail');
  }
}

/* ── Lifecycle ──────────────────────────────────────────────── */

function stylesheetUrl() {
  try {
    const here = new URL(import.meta.url);
    const url = new URL('./plugin.css', here);
    url.search = here.search;
    return url.pathname.endsWith('/plugin.css') ? url.href : '/plugins/scanprint/plugin.css';
  } catch (_) {
    return '/plugins/scanprint/plugin.css';
  }
}

function ensureStylesheet() {
  const id = 'scanprint-plugin-css';
  const href = stylesheetUrl();
  const old = document.getElementById(id);
  if (old && old.getAttribute?.('href') === href) return;
  old?.remove?.();
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = href;
  document.head?.appendChild(link);
}

export function mountScanPrintTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();
  tileEl = document.createElement('section');
  tileEl.className = 'tile sp-tile';
  tileEl.dataset.plugin = SCANPRINT_PLUGIN;

  barEl = document.createElement('div');
  barEl.className = 'sp-bar';
  barEl.dataset.windowBar = '';
  sectionSwitch = segmented({
    label: m('title', null, 'Scan & Print'),
    options: [
      { value: 'devices', label: m('section.devices', null, 'Devices'), icon: 'ui/printer' },
      { value: 'queue', label: m('section.queue', null, 'Queue'), icon: 'ui/list' },
      { value: 'scan', label: m('section.scan', null, 'Scan'), icon: 'ui/scanner' },
    ],
    value: ui.section,
    onChange: (v) => setSection(v),
  });
  sectionSwitch.classList.add('sp-sections');
  sectionSwitch.dataset.keep = '';
  const spacer = document.createElement('span');
  spacer.className = 'sp-bar-spacer';
  refreshBtn = toolButton('ui/refresh', m('action.lookAgain', null, 'Look for printers'), () => void refresh());
  scan = createScanSection({
    openFiles: (path) => void openPluginWith('files', { reveal: path }),
    onScanners: (list) => { ui.scanners = list; if (ui.section === 'devices') renderList(); },
  });
  barEl.append(sectionSwitch, spacer, ...scan.actions, refreshBtn);

  bodyEl = document.createElement('div');
  bodyEl.className = 'sp-body';
  devicesEl = document.createElement('div');
  devicesEl.className = 'sp-devices';
  listEl = document.createElement('div');
  listEl.className = 'sp-list';
  detailEl = document.createElement('div');
  detailEl.className = 'sp-detail';
  devicesEl.append(listEl, detailEl);
  queueEl = document.createElement('div');
  queueEl.className = 'sp-queue';
  queueEl.hidden = true;
  bodyEl.append(devicesEl, queueEl, scan.el);
  tileEl.append(barEl, bodyEl);

  panes = paneStack(devicesEl, {
    panes: [
      { id: 'list', el: listEl },
      { id: 'detail', el: detailEl },
    ],
  });

  setSection(ui.section);
  void loadPrinters().then(() => {
    if (!ui.selected && ui.printers.length) ui.selected = (ui.printers.find((p) => p.is_default) || ui.printers[0]).name;
    if (tileEl) renderDevices();
    schedule();
  });
  if (!ui.searched) void discover();
  scan.ensureScanners();
  if (window.__pendingPluginFocus?.name === SCANPRINT_PLUGIN) {
    const pending = window.__pendingPluginFocus;
    queueMicrotask(() => focus(pending));
  }
  return tileEl;
}

export function unmountScanPrintTile() {
  window.clearTimeout(pollTimer);
  pollTimer = 0;
  panes?.destroy?.();
  panes = null;
  scan?.destroy();
  scan = null;
  tileEl?.remove();
  tileEl = null;
  barEl = null;
  sectionSwitch = null;
  refreshBtn = null;
  bodyEl = null;
  devicesEl = null;
  listEl = null;
  detailEl = null;
  queueEl = null;
  ui.focusJob = null;
  ui.searched = false;
  ui.scanners = null;
}

export function getScanPrintTileElement() {
  return tileEl;
}

let wired = false;
export function wireScanPrintEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('plugin:focus', (e) => focus(e.detail));
  document.addEventListener('visibilitychange', () => { if (!document.hidden && tileEl) void poll(); });
}

export default {
  name: SCANPRINT_PLUGIN,
  icon: 'apps/scanprint',
  mount: mountScanPrintTile,
  unmount: unmountScanPrintTile,
  getElement: getScanPrintTileElement,
  wireEvents: wireScanPrintEvents,
};
