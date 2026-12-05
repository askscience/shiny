import {
  element, toolbar, toolButton, button, segmented, searchBar, paneStack, actionBar,
  confirmDialog, toast, emptyState, spinner, badge, keyValue, controlButton, icon,
} from '../../ui/index.js';
/**
 * plugin.js: the Monitor window.
 *
 * Two views on one window bar: Overview (cards for CPU, memory, GPUs,
 * temperatures and fans, disks, network, battery, local AI on the GPU and
 * the busiest processes, each with a live sparkline) and Processes (a
 * sortable, searchable list or tree; a row opens its detail pane, where the
 * user can end it after a confirmation).
 *
 * Readings come from the plugin's routes (`/api/monitor/overview`,
 * `/api/monitor/processes`), which read /proc and /sys on request. The
 * window polls only while it is mounted, visible and not paused, about
 * once a second for the overview and every two seconds for the list: a
 * closed or hidden window costs nothing. Ending a process posts to
 * `/api/monitor/kill`; the server runs its own guard (LiteAura, the
 * session, system and other users' processes are refused) and the window
 * only greys out what the guard would refuse anyway.
 *
 * The assistant's `monitor_kill` is confirmed by hud.js, so the question
 * reaches the user even when this window is closed.
 */

import { apiFetch } from '../../js/api.js';
import { t, getLocale } from '../../js/i18n.js';
import {
  formatBytes, formatRate, formatPercent, formatMhz, formatTemp, formatMinutes, formatNumber,
  scaleMax, sparkPath, nearestIndex, compareProcs, defaultDir, buildTree, flatRows,
} from './model.js';

export const MONITOR_PLUGIN = 'monitor';

const OVERVIEW_MS = 1000;
const PROCESSES_MS = 2000;
const VIEW_KEY = 'monitor.view';
const SORT_KEY = 'monitor.sort';
const TREE_KEY = 'monitor.tree';
const SVG_NS = 'http://www.w3.org/2000/svg';

let tileEl = null;
let barEl = null;
let viewSwitch = null;
let pauseBtn = null;
let overviewEl = null;
let procsEl = null;
let listEl = null;
let listHeadEl = null;
let detailEl = null;
let countEl = null;
let treeBtn = null;
let searchEl = null;
let nav = null;

let view = 'overview';
let paused = false;
let timer = 0;
let inflight = false;
let overview = null;
let processes = [];
let procMeta = { total: 0, cpu_count: 1, mem_total: 0 };
let query = '';
let sort = { key: 'cpu', dir: -1 };
let tree = false;
let selected = null;        // { pid, start }
let showAllSensors = false;

const loc = () => getLocale();

/* ── Data ──────────────────────────────────────────────────── */

async function fetchOverview() {
  const res = await apiFetch('/api/monitor/overview');
  overview = res?.data || null;
}

async function fetchProcesses() {
  const res = await apiFetch('/api/monitor/processes?limit=5000');
  const d = res?.data || {};
  processes = d.processes || [];
  procMeta = { total: d.total || processes.length, cpu_count: d.cpu_count || 1, mem_total: d.mem_total || 0 };
}

/** A tile that is not on screen (another workspace, minimised) is not
 *  painted, so it need not be fed either. */
function visible() {
  return !!tileEl?.isConnected && !document.hidden && tileEl.getClientRects().length > 0;
}

function schedule(ms) {
  clearTimeout(timer);
  if (!tileEl || paused) return;
  timer = setTimeout(tick, ms);
}

async function tick() {
  if (!tileEl) return;
  if (!visible() || inflight) {
    schedule(view === 'overview' ? OVERVIEW_MS : PROCESSES_MS);
    return;
  }
  inflight = true;
  try {
    if (view === 'overview') {
      await fetchOverview();
      renderOverview();
    } else {
      await fetchProcesses();
      renderProcesses();
    }
  } catch (_) {
    renderError();
  } finally {
    inflight = false;
  }
  schedule(view === 'overview' ? OVERVIEW_MS : PROCESSES_MS);
}

function refreshNow() {
  clearTimeout(timer);
  void tick();
}

/* ── Small builders ────────────────────────────────────────── */

function svg(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

/**
 * A live sparkline: one series, the window's accent, a soft area under the
 * line, and a readout of the value under the pointer. `format` renders a
 * value for the readout.
 */
function sparkline(label, format) {
  const wrap = element('div', 'monitor-spark');
  wrap.setAttribute('role', 'img');
  wrap.setAttribute('aria-label', label);
  const chart = svg('svg', { viewBox: '0 0 100 32', preserveAspectRatio: 'none', 'aria-hidden': 'true', focusable: 'false' });
  const area = svg('path', { class: 'monitor-spark-area' });
  const line = svg('path', { class: 'monitor-spark-line', 'vector-effect': 'non-scaling-stroke' });
  const cross = svg('line', { class: 'monitor-spark-cross', x1: 0, x2: 0, y1: 0, y2: 32, 'vector-effect': 'non-scaling-stroke' });
  chart.append(area, line, cross);
  const tip = element('span', 'monitor-spark-tip');
  tip.hidden = true;
  wrap.append(chart, tip);
  let values = [];
  let xs = [];
  const hover = (e) => {
    const box = wrap.getBoundingClientRect();
    if (!box.width || !xs.length) return;
    const x = ((e.clientX - box.left) / box.width) * 100;
    const i = nearestIndex(xs, x);
    if (i < 0) return;
    cross.setAttribute('x1', xs[i]);
    cross.setAttribute('x2', xs[i]);
    cross.classList.add('is-on');
    tip.hidden = false;
    tip.textContent = format(values[i]);
    tip.style.left = `${Math.min(100, Math.max(0, xs[i]))}%`;
  };
  const leave = () => { tip.hidden = true; cross.classList.remove('is-on'); };
  wrap.addEventListener('pointermove', hover);
  wrap.addEventListener('pointerleave', leave);
  wrap.update = (next, max) => {
    values = (next || []).slice();
    const g = sparkPath(values, { max });
    xs = g.xs;
    line.setAttribute('d', g.line);
    area.setAttribute('d', g.area);
  };
  return wrap;
}

/** A thin horizontal meter (memory, VRAM, a disk). `tone` marks it full. */
function meter(frac, label, { warnFull = true } = {}) {
  const el = element('div', 'monitor-meter');
  el.setAttribute('role', 'meter');
  el.setAttribute('aria-valuemin', '0');
  el.setAttribute('aria-valuemax', '100');
  const pct = Math.max(0, Math.min(1, frac || 0)) * 100;
  el.setAttribute('aria-valuenow', String(Math.round(pct)));
  if (label) el.setAttribute('aria-label', label);
  const fill = element('span', 'monitor-meter-fill');
  fill.style.width = `${pct}%`;
  if (warnFull && pct >= 90) el.classList.add('is-full');
  el.append(fill);
  return el;
}

/** One overview card: a mono kicker, a big figure, a sparkline slot and a
 *  body. Cards are rebuilt in place by key so sparklines keep their
 *  hover state between readings. */
const cards = new Map();

function card(key, title) {
  let c = cards.get(key);
  if (c && c.el.isConnected) return c;
  const el = element('section', 'monitor-card');
  el.dataset.card = key;
  const head = element('header', 'monitor-card-head');
  const kicker = element('h3', 'monitor-card-title', title);
  const figure = element('div', 'monitor-card-figure');
  head.append(kicker, figure);
  const chart = element('div', 'monitor-card-chart');
  const body = element('div', 'monitor-card-body');
  el.append(head, chart, body);
  c = { el, kicker, figure, chart, body, sparks: new Map() };
  cards.set(key, c);
  return c;
}

function setFigure(c, value, unit = '', tone = '') {
  c.figure.textContent = '';
  const v = element('span', 'monitor-figure-value', value);
  c.figure.append(v);
  if (unit) c.figure.append(element('span', 'monitor-figure-unit', unit));
  c.figure.dataset.tone = tone;
}

/** A named sparkline inside a card's chart slot (created once). */
function cardSpark(c, id, label, format, values, max) {
  let s = c.sparks.get(id);
  if (!s) {
    const holder = element('div', 'monitor-spark-row');
    const name = element('span', 'monitor-spark-name', label);
    s = sparkline(label, format);
    holder.append(name, s);
    c.chart.append(holder);
    c.sparks.set(id, s);
  }
  s.update(values, max);
}

function row(label, value, extra) {
  const r = element('div', 'monitor-row');
  r.append(element('span', 'monitor-row-label', label));
  if (extra) r.append(extra);
  r.append(element('span', 'monitor-row-value', value));
  return r;
}

function tempTone(c) {
  if (c == null) return '';
  if (c >= 90) return 'hot';
  if (c >= 80) return 'warm';
  return '';
}

/* ── Overview ──────────────────────────────────────────────── */

function categoryLabel(cat) {
  switch (cat) {
    case 'cpu': return t('plugin.monitor.temp.cpu', null, 'Processor');
    case 'gpu': return t('plugin.monitor.temp.gpu', null, 'Graphics');
    case 'storage': return t('plugin.monitor.temp.storage', null, 'SSD');
    case 'battery': return t('plugin.monitor.temp.battery', null, 'Battery');
    case 'skin': return t('plugin.monitor.temp.skin', null, 'Surface');
    case 'board': return t('plugin.monitor.temp.board', null, 'Chipset');
    default: return t('plugin.monitor.temp.misc', null, 'Other');
  }
}

function renderOverview() {
  if (!overviewEl) return;
  const d = overview;
  if (!d) return;
  overviewEl.querySelector(':scope > .ui-spinner, :scope > .ui-empty')?.remove();
  const L = loc();
  const h = d.history || {};
  const order = [];

  /* CPU */
  {
    const c = card('cpu', t('plugin.monitor.temp.cpu', null, 'Processor'));
    setFigure(c, formatNumber(d.cpu.usage, L), '%');
    cardSpark(c, 'cpu', t('plugin.monitor.chart.usage', null, 'Usage'), (v) => formatPercent(v, L), h.cpu, 100);
    c.body.textContent = '';
    if (d.cpu.model) c.body.append(element('p', 'monitor-sub', d.cpu.model));
    const cores = element('div', 'monitor-cores');
    cores.setAttribute('role', 'list');
    cores.setAttribute('aria-label', t('plugin.monitor.cores', null, 'Cores'));
    d.cpu.cores.forEach((core, i) => {
      const bar = element('span', 'monitor-core');
      bar.setAttribute('role', 'listitem');
      const label = t('plugin.monitor.coreTip', { n: i, pct: formatPercent(core.usage, L), mhz: formatMhz(core.mhz, L) }, `Core ${i}: ${formatPercent(core.usage, L)} at ${formatMhz(core.mhz, L)}`);
      bar.title = label;
      bar.setAttribute('aria-label', label);
      const fill = element('span', 'monitor-core-fill');
      fill.style.height = `${Math.max(2, core.usage)}%`;
      bar.append(fill);
      cores.append(bar);
    });
    c.body.append(cores);
    const freq = d.cpu.mhz ? `${formatMhz(d.cpu.mhz, L)}${d.cpu.max_mhz ? ` / ${formatMhz(d.cpu.max_mhz, L)}` : ''}` : '';
    if (freq) c.body.append(row(t('plugin.monitor.clock', null, 'Clock'), freq));
    c.body.append(row(t('plugin.monitor.load', null, 'Load'), d.cpu.load.map((v) => formatNumber(v, L, 2)).join('  ')));
    order.push(c.el);
  }

  /* Memory */
  {
    const m = d.memory;
    const pct = m.total ? (m.used / m.total) * 100 : 0;
    const c = card('mem', t('plugin.monitor.card.memory', null, 'Memory'));
    setFigure(c, formatNumber(pct, L), '%', pct >= 90 ? 'hot' : '');
    cardSpark(c, 'mem', t('plugin.monitor.used', null, 'Used'), (v) => formatPercent(v, L), h.mem, 100);
    c.body.textContent = '';
    c.body.append(
      row(t('plugin.monitor.used', null, 'Used'), `${formatBytes(m.used, L)} / ${formatBytes(m.total, L)}`),
      meter(pct / 100, t('plugin.monitor.card.memory', null, 'Memory')),
      row(t('plugin.monitor.cache', null, 'Cache'), formatBytes(m.cached, L)),
    );
    if (m.swap_total > 0) {
      c.body.append(
        row(t('plugin.monitor.swap', null, 'Swap'), `${formatBytes(m.swap_used, L)} / ${formatBytes(m.swap_total, L)}`),
        meter(m.swap_used / m.swap_total, t('plugin.monitor.swap', null, 'Swap')),
      );
    }
    order.push(c.el);
  }

  /* GPUs */
  const gpuChartAt = Math.max(0, (d.gpus || []).findIndex((g) => g.busy != null && !g.busy_estimated));
  (d.gpus || []).forEach((g, i) => {
    const c = card(`gpu-${g.card || i}`, g.name || t('plugin.monitor.temp.gpu', null, 'Graphics'));
    c.kicker.textContent = g.name || t('plugin.monitor.temp.gpu', null, 'Graphics');
    if (g.busy != null) setFigure(c, formatNumber(g.busy, L), '%');
    else setFigure(c, formatTemp(g.temp, L), '', tempTone(g.temp));
    // The history holds the busiest card's use; it is drawn once, on the
    // card with a real busy counter (or the first one).
    if (i === gpuChartAt && h.gpu?.length) {
      cardSpark(c, 'gpu', t('plugin.monitor.chart.busy', null, 'Busy'), (v) => formatPercent(v, L), h.gpu, 100);
    }
    c.body.textContent = '';
    if (g.vram_total) {
      c.body.append(
        row(t('plugin.monitor.vram', null, 'Video memory'), `${formatBytes(g.vram_used, L)} / ${formatBytes(g.vram_total, L)}`),
        meter(g.vram_used / g.vram_total, t('plugin.monitor.vram', null, 'Video memory')),
      );
    }
    if (g.temp != null) c.body.append(row(t('plugin.monitor.temperature', null, 'Temperature'), formatTemp(g.temp, L)));
    if (g.freq_mhz) c.body.append(row(t('plugin.monitor.clock', null, 'Clock'), formatMhz(g.freq_mhz, L)));
    if (g.power_w != null) c.body.append(row(t('plugin.monitor.power', null, 'Power'), `${formatNumber(g.power_w, L, 1)} W`));
    if (g.busy_estimated) c.body.append(element('p', 'monitor-note', t('plugin.monitor.gpuEstimated', null, 'Busy time summed from your own processes')));
    order.push(c.el);
  });

  /* Temperatures and fans */
  if (d.temps?.length || d.fans?.length) {
    const temps = d.temps || [];
    const rank = ['cpu', 'gpu', 'storage', 'battery'];
    const primary = temps.filter((x) => x.primary)
      .sort((a, b) => (rank.indexOf(a.category) + 1 || 9) - (rank.indexOf(b.category) + 1 || 9));
    const cpuT = primary.find((x) => x.category === 'cpu');
    const hottest = temps.reduce((a, b) => (!a || b.celsius > a.celsius ? b : a), null);
    const lead = cpuT || hottest;
    const c = card('temps', t('plugin.monitor.card.temps', null, 'Temperatures'));
    if (lead) setFigure(c, formatNumber(lead.celsius, L), '°C', tempTone(lead.celsius));
    if (h.cpu_temp?.length) {
      cardSpark(c, 'temp', categoryLabel('cpu'), (v) => formatTemp(v, L), h.cpu_temp, scaleMax(h.cpu_temp, { floor: 100 }));
    }
    c.body.textContent = '';
    for (const x of primary) {
      const r = row(categoryLabel(x.category), formatTemp(x.celsius, L));
      r.dataset.tone = tempTone(x.celsius);
      c.body.append(r);
    }
    for (const f of d.fans || []) {
      c.body.append(row(fanLabel(f.label), `${formatNumber(f.rpm, L)} rpm`));
    }
    if (temps.length > primary.length) {
      const more = button({
        variant: 'ghost',
        size: 'sm',
        icon: showAllSensors ? 'ui/chevron-up' : 'ui/chevron-down',
        label: showAllSensors
          ? t('plugin.monitor.sensors.hide', null, 'Fewer sensors')
          : t('plugin.monitor.sensors.show', { n: temps.length }, `All sensors (${temps.length})`),
        onClick: () => { showAllSensors = !showAllSensors; renderOverview(); },
      });
      more.classList.add('monitor-more');
      more.setAttribute('aria-expanded', String(showAllSensors));
      c.body.append(more);
      if (showAllSensors) {
        const all = element('div', 'monitor-sensors');
        const sorted = temps.slice().sort((a, b) => b.celsius - a.celsius);
        for (const x of sorted) {
          const r = row(x.label, formatTemp(x.celsius, L));
          r.title = `${x.chip} · ${categoryLabel(x.category)}`;
          r.dataset.tone = tempTone(x.celsius);
          all.append(r);
        }
        c.body.append(all);
      }
    }
    order.push(c.el);
  }

  /* Disks */
  if (d.mounts?.length || d.disks?.length) {
    const c = card('disks', t('plugin.monitor.card.disks', null, 'Disks'));
    const read = (d.disks || []).reduce((s, x) => s + x.rx, 0);
    const write = (d.disks || []).reduce((s, x) => s + x.tx, 0);
    setFigure(c, formatRate(read + write, L));
    const rmax = scaleMax([...(h.disk_read || []), ...(h.disk_write || [])], { floor: 1024 * 1024 });
    cardSpark(c, 'read', t('plugin.monitor.read', null, 'Read'), (v) => formatRate(v, L), h.disk_read, rmax);
    cardSpark(c, 'write', t('plugin.monitor.write', null, 'Write'), (v) => formatRate(v, L), h.disk_write, rmax);
    c.body.textContent = '';
    for (const m of d.mounts || []) {
      c.body.append(
        row(m.mount, t('plugin.monitor.freeOf', { free: formatBytes(m.free, L), total: formatBytes(m.total, L) }, `${formatBytes(m.free, L)} free of ${formatBytes(m.total, L)}`)),
        meter(m.total ? m.used / m.total : 0, m.mount),
      );
    }
    for (const x of d.disks || []) {
      c.body.append(row(x.name, `↓ ${formatRate(x.rx, L)}  ↑ ${formatRate(x.tx, L)}`));
    }
    order.push(c.el);
  }

  /* Network */
  const ifaces = (d.net || []).filter((n) => n.up || n.rx > 0 || n.tx > 0);
  if (ifaces.length) {
    const c = card('net', t('plugin.monitor.card.network', null, 'Network'));
    const rx = ifaces.reduce((s, x) => s + x.rx, 0);
    const tx = ifaces.reduce((s, x) => s + x.tx, 0);
    setFigure(c, formatRate(rx + tx, L));
    const nmax = scaleMax([...(h.net_rx || []), ...(h.net_tx || [])], { floor: 64 * 1024 });
    cardSpark(c, 'rx', t('plugin.monitor.download', null, 'Download'), (v) => formatRate(v, L), h.net_rx, nmax);
    cardSpark(c, 'tx', t('plugin.monitor.upload', null, 'Upload'), (v) => formatRate(v, L), h.net_tx, nmax);
    c.body.textContent = '';
    for (const n of ifaces) c.body.append(row(n.name, `↓ ${formatRate(n.rx, L)}  ↑ ${formatRate(n.tx, L)}`));
    order.push(c.el);
  }

  /* Battery */
  for (const b of d.batteries || []) {
    const c = card(`bat-${b.name}`, t('plugin.monitor.temp.battery', null, 'Battery'));
    setFigure(c, formatNumber(b.percent, L), '%', b.status === 'Discharging' && b.percent <= 15 ? 'hot' : '');
    c.body.textContent = '';
    c.body.append(meter(b.percent / 100, t('plugin.monitor.temp.battery', null, 'Battery'), { warnFull: false }));
    c.body.append(row(t('plugin.monitor.state', null, 'State'), batteryStatus(b.status)));
    if (b.watts != null) c.body.append(row(t('plugin.monitor.power', null, 'Power'), `${formatNumber(b.watts, L, 1)} W`));
    if (b.minutes_left != null) {
      c.body.append(row(
        b.status === 'Charging' ? t('plugin.monitor.toFull', null, 'Until full') : t('plugin.monitor.left', null, 'Time left'),
        formatMinutes(b.minutes_left),
      ));
    }
    if (b.health != null) c.body.append(row(t('plugin.monitor.health', null, 'Health'), `${formatNumber(b.health, L)}%`));
    order.push(c.el);
  }

  /* Local AI on the GPU */
  if (d.heavy_gpu?.length) {
    const c = card('ai', t('plugin.monitor.card.ai', null, 'Local AI and heavy GPU use'));
    const vram = d.heavy_gpu.reduce((s, p) => s + (p.gpu_mem || 0), 0);
    setFigure(c, vram ? formatBytes(vram, L) : String(d.heavy_gpu.length));
    c.body.textContent = '';
    for (const p of d.heavy_gpu) c.body.append(procLine(p, true));
    c.el.classList.add('monitor-card--wide');
    order.push(c.el);
  }

  /* Busiest processes */
  {
    const c = card('top', t('plugin.monitor.card.top', null, 'Busiest processes'));
    setFigure(c, formatNumber(d.process_count, L));
    c.figure.title = t('plugin.monitor.processes', null, 'Processes');
    c.body.textContent = '';
    for (const p of d.top || []) c.body.append(procLine(p, false));
    c.el.classList.add('monitor-card--wide');
    order.push(c.el);
  }

  // Keep the cards in order without rebuilding them.
  const grid = overviewEl.querySelector('.monitor-grid');
  order.forEach((el, i) => {
    if (grid.children[i] !== el) grid.insertBefore(el, grid.children[i] || null);
  });
  while (grid.children.length > order.length) grid.lastElementChild.remove();
}

/** The server names unlabelled fans "Fan 1" and a card's fan "GPU". */
function fanLabel(label) {
  const n = /^Fan (\d+)$/.exec(label || '');
  if (n) return t('plugin.monitor.fanN', { n: n[1] }, `Fan ${n[1]}`);
  if (label === 'GPU') return t('plugin.monitor.fanGpu', null, 'Graphics fan');
  return label;
}

function batteryStatus(s) {
  switch (s) {
    case 'Charging': return t('plugin.monitor.battery.charging', null, 'Charging');
    case 'Discharging': return t('plugin.monitor.battery.discharging', null, 'On battery');
    case 'Full': return t('plugin.monitor.battery.full', null, 'Full');
    case 'Not charging': return t('plugin.monitor.battery.notCharging', null, 'Plugged in, not charging');
    default: return t('plugin.monitor.battery.unknown', null, 'Unknown');
  }
}

/** A process as a compact row of the overview; it opens in Processes. */
function procLine(p, gpu) {
  const L = loc();
  const r = controlButton();
  r.classList.add('monitor-proc-line');
  const name = element('span', 'monitor-proc-line-name', p.name);
  const lead = element('span', 'monitor-proc-line-main');
  lead.append(name);
  if (p.ai) lead.append(badge(p.ai, { tone: 'accent' }));
  const meta = gpu
    ? [p.gpu_mem ? `${t('plugin.monitor.vramShort', null, 'VRAM')} ${formatBytes(p.gpu_mem, L)}` : '', `${t('plugin.monitor.ramShort', null, 'RAM')} ${formatBytes(p.mem, L)}`, p.gpu_busy != null ? `${t('plugin.monitor.gpuShort', null, 'GPU')} ${formatPercent(p.gpu_busy, L)}` : '']
    : [`${t('plugin.monitor.col.cpu', null, 'CPU')} ${formatPercent(p.cpu, L)}`, formatBytes(p.mem, L)];
  r.append(lead, element('span', 'monitor-proc-line-meta', meta.filter(Boolean).join(' · ')));
  r.title = p.cmd || p.name;
  r.addEventListener('click', () => openProcess(p));
  return r;
}

function openProcess(p) {
  selected = { pid: p.pid, start: p.start };
  setView('processes');
  nav?.show('detail');
}

/* ── Processes ─────────────────────────────────────────────── */

function columns() {
  return [
    { key: 'name', label: t('plugin.monitor.col.name', null, 'Name') },
    { key: 'user', label: t('plugin.monitor.col.user', null, 'User') },
    { key: 'cpu', label: t('plugin.monitor.col.cpu', null, 'CPU') },
    { key: 'mem', label: t('plugin.monitor.card.memory', null, 'Memory') },
    { key: 'pid', label: t('plugin.monitor.col.pid', null, 'PID') },
  ];
}

function renderHead() {
  listHeadEl.textContent = '';
  for (const col of columns()) {
    const b = controlButton();
    b.classList.add('monitor-col', `monitor-col--${col.key}`);
    b.dataset.textOk = '';
    b.append(element('span', '', col.label));
    if (sort.key === col.key) {
      b.classList.add('is-sorted');
      b.append(icon(sort.dir < 0 ? 'ui/chevron-down' : 'ui/chevron-up', { size: 12 }));
      b.setAttribute('aria-sort', sort.dir < 0 ? 'descending' : 'ascending');
    }
    b.title = t('plugin.monitor.sortBy', { col: col.label }, `Sort by ${col.label}`);
    b.addEventListener('click', () => {
      sort = sort.key === col.key ? { key: col.key, dir: -sort.dir } : { key: col.key, dir: defaultDir(col.key) };
      try { localStorage.setItem(SORT_KEY, JSON.stringify(sort)); } catch (_) { /* private mode */ }
      renderHead();
      renderProcesses();
    });
    listHeadEl.append(b);
  }
}

function renderProcesses() {
  if (!listEl) return;
  const L = loc();
  const cmp = compareProcs(sort.key, sort.dir);
  const rows = tree ? buildTree(processes, cmp, query) : flatRows(processes, cmp, query);
  countEl.textContent = t('plugin.monitor.countOf', { shown: formatNumber(rows.length, L), total: formatNumber(procMeta.total, L) }, `${rows.length} of ${procMeta.total}`);
  const scroll = listEl.scrollTop;
  const frag = document.createDocumentFragment();
  if (!rows.length) {
    listEl.textContent = '';
    listEl.append(emptyState({ icon: 'ui/search', title: t('plugin.monitor.noMatch', null, 'No process matches') }));
  } else {
    for (const { proc: p, depth } of rows) {
      const r = controlButton();
      r.classList.add('monitor-proc');
      r.setAttribute('role', 'row');
      r.dataset.pid = String(p.pid);
      if (selected && selected.pid === p.pid) {
        r.classList.add('is-selected');
        r.setAttribute('aria-selected', 'true');
      }
      if (p.protected) r.classList.add('is-protected');
      const name = element('span', 'monitor-cell monitor-cell--name');
      if (depth) name.style.setProperty('--depth', String(Math.min(depth, 10)));
      const nameText = element('span', 'monitor-proc-name', p.name);
      name.append(nameText);
      if (p.ai) name.append(badge(p.ai, { tone: 'accent' }));
      const sub = element('span', 'monitor-proc-sub', `${p.user} · ${p.pid}`);
      name.append(sub);
      const cpu = element('span', 'monitor-cell monitor-cell--cpu', formatPercent(p.cpu, L));
      if (p.cpu >= 80) cpu.dataset.tone = 'hot';
      r.append(
        name,
        element('span', 'monitor-cell monitor-cell--user', p.user),
        cpu,
        element('span', 'monitor-cell monitor-cell--mem', formatBytes(p.mem, L)),
        element('span', 'monitor-cell monitor-cell--pid', String(p.pid)),
      );
      r.title = p.cmd || p.name;
      r.addEventListener('click', () => {
        selected = { pid: p.pid, start: p.start };
        listEl.querySelectorAll('.monitor-proc.is-selected').forEach((x) => { x.classList.remove('is-selected'); x.removeAttribute('aria-selected'); });
        r.classList.add('is-selected');
        r.setAttribute('aria-selected', 'true');
        renderDetail();
        nav?.show('detail');
      });
      frag.append(r);
    }
    listEl.textContent = '';
    listEl.append(frag);
    listEl.scrollTop = scroll;
  }
  renderDetail();
}

function currentProc() {
  if (!selected) return null;
  return processes.find((p) => p.pid === selected.pid && p.start === selected.start) || null;
}

function protectedText(code) {
  switch (code) {
    case 'system': return t('plugin.monitor.protected.system', null, 'PID 1 and the kernel cannot be ended.');
    case 'kernel': return t('plugin.monitor.protected.kernel', null, 'A kernel thread cannot be ended.');
    case 'liteaura': return t('plugin.monitor.protected.liteaura', null, 'Part of LiteAura or of the session that runs it.');
    case 'session': return t('plugin.monitor.protected.session', null, 'Keeps the desktop session alive.');
    case 'root': return t('plugin.monitor.protected.root', null, 'A system process.');
    case 'other_user': return t('plugin.monitor.protected.otherUser', null, 'Belongs to another user.');
    case 'gone': return t('plugin.monitor.protected.gone', null, 'The process has already exited.');
    default: return t('plugin.monitor.protected.unknown', null, 'This process cannot be ended.');
  }
}

function renderDetail() {
  if (!detailEl) return;
  const body = detailEl.querySelector('.monitor-detail-body');
  const title = detailEl.querySelector('.monitor-detail-title');
  const p = currentProc();
  body.textContent = '';
  if (!p) {
    title.textContent = t('plugin.monitor.detail.title', null, 'Process');
    body.append(emptyState({
      icon: 'ui/list',
      title: selected
        ? t('plugin.monitor.detail.gone', null, 'This process has exited')
        : t('plugin.monitor.detail.pick', null, 'Pick a process'),
    }));
    return;
  }
  const L = loc();
  title.textContent = p.name;
  if (p.cmd) body.append(element('p', 'monitor-cmd', p.cmd));
  const rows = [
    [t('plugin.monitor.col.pid', null, 'PID'), String(p.pid)],
    [t('plugin.monitor.parent', null, 'Parent'), String(p.ppid)],
    [t('plugin.monitor.col.user', null, 'User'), p.user],
    [t('plugin.monitor.state', null, 'State'), stateLabel(p.state)],
    [t('plugin.monitor.col.cpu', null, 'CPU'), formatPercent(p.cpu, L)],
    [t('plugin.monitor.card.memory', null, 'Memory'), `${formatBytes(p.mem, L)} (${formatPercent(p.mem_pct, L)})`],
    [t('plugin.monitor.threads', null, 'Threads'), formatNumber(p.threads, L)],
  ];
  if (p.gpu_mem) rows.push([t('plugin.monitor.vram', null, 'Video memory'), formatBytes(p.gpu_mem, L)]);
  if (p.gpu_busy != null) rows.push([t('plugin.monitor.gpuShort', null, 'GPU'), formatPercent(p.gpu_busy, L)]);
  if (p.ai) rows.push([t('plugin.monitor.aiKind', null, 'Local AI'), p.ai]);
  body.append(keyValue(rows));
  if (p.cpu > 100) {
    body.append(element('p', 'monitor-note', t('plugin.monitor.cpuNote', { n: formatNumber(procMeta.cpu_count, L) }, `CPU is a share of one core: 100% is one core busy, out of ${procMeta.cpu_count}.`)));
  }
  const actions = element('div', 'monitor-detail-actions');
  const end = button({ variant: 'ghost', icon: 'ui/stop', label: t('plugin.monitor.end', null, 'End process'), onClick: () => void endProcess(p, 'term') });
  const force = button({ variant: 'ghost', icon: 'ui/close', label: t('plugin.monitor.force', null, 'Force quit'), onClick: () => void endProcess(p, 'kill') });
  force.classList.add('monitor-danger');
  end.disabled = !!p.protected;
  force.disabled = !!p.protected;
  actions.append(end, force);
  body.append(actions);
  if (p.protected) body.append(element('p', 'monitor-note', protectedText(p.protected)));
}

function stateLabel(s) {
  switch (s) {
    case 'running': return t('plugin.monitor.stateName.running', null, 'Running');
    case 'sleeping': return t('plugin.monitor.stateName.sleeping', null, 'Sleeping');
    case 'waiting': return t('plugin.monitor.stateName.waiting', null, 'Waiting for disk');
    case 'zombie': return t('plugin.monitor.stateName.zombie', null, 'Zombie');
    case 'stopped': return t('plugin.monitor.stateName.stopped', null, 'Stopped');
    case 'idle': return t('plugin.monitor.stateName.idle', null, 'Idle');
    default: return s;
  }
}

/** Confirm, then ask the server to end the process. */
async function endProcess(p, signal) {
  const ok = await confirmDialog(signal === 'kill'
    ? t('plugin.monitor.confirm.kill', { name: p.name, pid: p.pid }, `Force quit ${p.name} (${p.pid})? Unsaved work in it is lost.`)
    : t('plugin.monitor.confirm.term', { name: p.name, pid: p.pid }, `End ${p.name} (${p.pid})?`));
  if (!ok) return;
  try {
    await apiFetch('/api/monitor/kill', {
      method: 'POST',
      body: JSON.stringify({ pid: p.pid, start: p.start, signal }),
    });
    toast(signal === 'kill'
      ? t('plugin.monitor.toast.killed', { name: p.name }, `${p.name} was stopped`)
      : t('plugin.monitor.toast.ended', { name: p.name }, `${p.name} was asked to quit`), { type: 'success' });
  } catch (err) {
    toast(t('plugin.monitor.toast.failed', { name: p.name }, `Could not end ${p.name}`), { type: 'error' });
  }
  setTimeout(refreshNow, 400);
}

/* ── Views ─────────────────────────────────────────────────── */

function renderError() {
  if (view === 'overview' && overviewEl && !overview) {
    overviewEl.querySelector(':scope > .ui-spinner')?.remove();
    if (!overviewEl.querySelector(':scope > .ui-empty')) {
      overviewEl.prepend(emptyState({ icon: 'ui/warning', title: t('plugin.monitor.error', null, 'Readings unavailable') }));
    }
  }
}

function setView(next) {
  view = next === 'processes' ? 'processes' : 'overview';
  try { localStorage.setItem(VIEW_KEY, view); } catch (_) { /* private mode */ }
  if (viewSwitch && viewSwitch.value !== view) viewSwitch.setValue?.(view, { silent: true });
  overviewEl.hidden = view !== 'overview';
  procsEl.hidden = view !== 'processes';
  tileEl.dataset.view = view;
  if (view === 'processes') {
    renderHead();
    renderProcesses();
  } else {
    renderOverview();
  }
  refreshNow();
}

function setPaused(on) {
  paused = on;
  const label = paused ? t('plugin.monitor.resume', null, 'Resume') : t('plugin.monitor.pause', null, 'Pause');
  for (const b of [pauseBtn, tileEl?.querySelector('.monitor-actionbar-pause')]) {
    if (!b) continue;
    b.textContent = '';
    b.append(icon(paused ? 'ui/play' : 'ui/pause', { size: 16 }));
    b.setAttribute('aria-label', label);
    b.title = label;
    b.setAttribute('aria-pressed', String(paused));
  }
  if (paused) clearTimeout(timer);
  else refreshNow();
}

function setTree(on) {
  tree = on;
  try { localStorage.setItem(TREE_KEY, tree ? '1' : '0'); } catch (_) { /* private mode */ }
  treeBtn?.setAttribute('aria-pressed', String(tree));
  treeBtn?.classList.toggle('is-active', tree);
  renderProcesses();
}

/* ── Mount ─────────────────────────────────────────────────── */

function ensureStylesheet() {
  const id = 'monitor-plugin-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = '/plugins/monitor/plugin.css';
  document.head.appendChild(link);
}

function restorePrefs() {
  try {
    view = localStorage.getItem(VIEW_KEY) === 'processes' ? 'processes' : 'overview';
    const s = JSON.parse(localStorage.getItem(SORT_KEY) || 'null');
    if (s && ['name', 'user', 'cpu', 'mem', 'pid'].includes(s.key) && (s.dir === 1 || s.dir === -1)) sort = s;
    tree = localStorage.getItem(TREE_KEY) === '1';
  } catch (_) { /* private mode */ }
}

export function mountMonitorTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();
  restorePrefs();

  tileEl = element('section', 'tile monitor-tile');
  tileEl.dataset.plugin = MONITOR_PLUGIN;

  /* Window bar: the view switch, then pause. */
  viewSwitch = segmented({
    label: t('plugin.monitor.view', null, 'View'),
    value: view,
    options: [
      { value: 'overview', label: t('plugin.monitor.overview', null, 'Overview'), icon: 'ui/monitor' },
      { value: 'processes', label: t('plugin.monitor.processes', null, 'Processes'), icon: 'ui/list' },
    ],
    onChange: (v) => setView(v),
  });
  viewSwitch.dataset.foldable = '';
  pauseBtn = toolButton('ui/pause', t('plugin.monitor.pause', null, 'Pause'), () => setPaused(!paused));
  pauseBtn.dataset.keep = '';
  const spacer = element('span', 'monitor-bar-spacer');
  barEl = toolbar([viewSwitch, spacer, pauseBtn], { className: 'monitor-bar', label: t('plugin.monitor.title', null, 'Monitor') });
  barEl.dataset.windowBar = '';
  tileEl.append(barEl);

  const body = element('div', 'monitor-body');

  /* Overview */
  overviewEl = element('div', 'monitor-overview');
  overviewEl.append(spinner({ size: 22 }));
  overviewEl.append(element('div', 'monitor-grid'));

  /* Processes: list pane and detail pane. */
  procsEl = element('div', 'monitor-procs');
  const listPane = element('div', 'monitor-list-pane');
  searchEl = searchBar({
    placeholder: t('plugin.monitor.search', null, 'Search processes'),
    onInput: (value) => { query = value; renderProcesses(); },
    onClear: () => { query = ''; renderProcesses(); },
  });
  searchEl.classList.add('monitor-search');
  treeBtn = toolButton('ui/layers', t('plugin.monitor.tree', null, 'Tree'), () => setTree(!tree));
  treeBtn.setAttribute('aria-pressed', String(tree));
  treeBtn.classList.toggle('is-active', tree);
  countEl = element('span', 'monitor-count ui-meta');
  const tools = element('div', 'monitor-list-tools');
  tools.append(searchEl, treeBtn, countEl);
  listHeadEl = element('div', 'monitor-list-head');
  listHeadEl.setAttribute('role', 'row');
  listEl = element('div', 'monitor-list');
  listEl.setAttribute('role', 'grid');
  listEl.setAttribute('aria-label', t('plugin.monitor.processes', null, 'Processes'));
  listPane.append(tools, listHeadEl, listEl);

  detailEl = element('div', 'monitor-detail-pane');
  const detailBar = element('div', 'monitor-detail-bar');
  detailBar.dataset.paneBar = '';
  detailBar.append(element('h3', 'monitor-detail-title', t('plugin.monitor.detail.title', null, 'Process')));
  detailEl.append(detailBar, element('div', 'monitor-detail-body'));
  procsEl.append(listPane, detailEl);

  body.append(overviewEl, procsEl);
  tileEl.append(body);

  const barPause = toolButton('ui/pause', t('plugin.monitor.pause', null, 'Pause'), () => setPaused(!paused));
  barPause.classList.add('monitor-actionbar-pause');
  const barRefresh = toolButton('ui/refresh', t('plugin.monitor.refresh', null, 'Refresh'), () => refreshNow());
  tileEl.append(actionBar([barRefresh, barPause], { label: t('plugin.monitor.title', null, 'Monitor') }));

  nav = paneStack(procsEl, {
    panes: [{ id: 'list', el: listPane }, { id: 'detail', el: detailEl }],
  });

  overviewEl.hidden = view !== 'overview';
  procsEl.hidden = view !== 'processes';
  tileEl.dataset.view = view;
  renderHead();
  renderDetail();
  setPaused(false);
  return tileEl;
}

export function unmountMonitorTile() {
  clearTimeout(timer);
  timer = 0;
  nav?.destroy?.();
  viewSwitch?.destroy?.();
  tileEl?.remove();
  tileEl = null;
  barEl = null;
  viewSwitch = null;
  pauseBtn = null;
  overviewEl = null;
  procsEl = null;
  listEl = null;
  listHeadEl = null;
  detailEl = null;
  countEl = null;
  treeBtn = null;
  searchEl = null;
  nav = null;
  overview = null;
  processes = [];
  cards.clear();
  inflight = false;
}

export function getMonitorTileElement() {
  return tileEl;
}

let wired = false;
function onChanged() { if (tileEl) refreshNow(); }
function onVisibility() { if (tileEl && !document.hidden && !paused) refreshNow(); }

export function wireMonitorEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('monitor:changed', onChanged);
  document.addEventListener('visibilitychange', onVisibility);
}

export function monitorContextMenu() {
  return [
    {
      type: 'item',
      label: view === 'overview' ? t('plugin.monitor.processes', null, 'Processes') : t('plugin.monitor.overview', null, 'Overview'),
      icon: view === 'overview' ? 'ui/list' : 'ui/monitor',
      onClick: () => setView(view === 'overview' ? 'processes' : 'overview'),
    },
    {
      type: 'item',
      label: paused ? t('plugin.monitor.resume', null, 'Resume') : t('plugin.monitor.pause', null, 'Pause'),
      icon: paused ? 'ui/play' : 'ui/pause',
      onClick: () => setPaused(!paused),
    },
    { type: 'separator' },
    {
      type: 'item',
      label: t('plugin.monitor.refresh', null, 'Refresh'),
      icon: 'ui/refresh',
      onClick: () => refreshNow(),
    },
  ];
}

export default {
  name: MONITOR_PLUGIN,
  icon: 'ui/monitor',
  mount: mountMonitorTile,
  unmount: unmountMonitorTile,
  getElement: getMonitorTileElement,
  wireEvents: wireMonitorEvents,
  contextMenu: monitorContextMenu,
};
