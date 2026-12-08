/**
 * widget.js — Monitor's desktop widget (see web/js/widgets/widgetHost.js
 * for the contract and widgets.json for its sizes).
 *
 *   system  2x1  CPU and memory: the figure and a meter
 *           4x1  the figures beside a bar sparkline of the last minute
 *           4x2  taller sparklines, plus disk, temperature, network and
 *                battery when the machine has them
 *
 * Reads `/api/monitor/overview` every three seconds while the desktop is
 * visible; the sparkline history lives in memory (seeded from the
 * sampler's own history on the first reading). A tap opens the window.
 */
import { icon, widgetMeter } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t } from '../../js/i18n.js';
import { formatBytes, formatNumber, formatRate, formatTemp } from './model.js';

const POLL_MS = 3000;
const KEEP = 32;

function ensureCss() {
  const id = 'monitor-widget-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = new URL('./widget.css', import.meta.url).href;
  document.head.appendChild(link);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const clampPct = (v) => Math.max(0, Math.min(100, Number(v) || 0));

function tone(pct) {
  if (pct >= 90) return 'high';
  if (pct >= 75) return 'warm';
  return '';
}

function batteryIcon(b) {
  if (/^charging$/i.test(b.status || '')) return 'hud/battery-charging';
  const p = Number(b.percent) || 0;
  return `hud/battery-${Math.max(0, Math.min(4, Math.round(p / 25)))}`;
}

/** The figures under the sparklines at 4x2, the ones this machine has. */
function extras(d, L) {
  const out = [];
  const root = (d.mounts || []).find((m) => m.mount === '/') || (d.mounts || [])[0];
  if (root?.total) {
    out.push({
      icon: 'ui/drive',
      value: `${formatNumber((root.used / root.total) * 100, L)}%`,
      label: t('plugin.monitor.widget.disk', null, 'Disk'),
      title: `${formatBytes(root.used, L)} / ${formatBytes(root.total, L)}`,
    });
  }
  const temps = d.temps || [];
  const temp = temps.find((x) => x.primary && x.category === 'cpu')
    || temps.reduce((a, b) => (!a || b.celsius > a.celsius ? b : a), null);
  if (temp) {
    out.push({
      icon: 'ui/burn',
      value: formatTemp(temp.celsius, L),
      label: temp.category === 'cpu' ? t('plugin.monitor.widget.cpu', null, 'CPU') : t('plugin.monitor.temperature', null, 'Temperature'),
      title: t('plugin.monitor.temperature', null, 'Temperature'),
      tone: temp.celsius >= 90 ? 'high' : temp.celsius >= 80 ? 'warm' : '',
    });
  }
  const nets = (d.net || []).filter((n) => n.up !== false);
  if (nets.length) {
    const rx = nets.reduce((s, n) => s + (Number(n.rx) || 0), 0);
    const tx = nets.reduce((s, n) => s + (Number(n.tx) || 0), 0);
    out.push({
      icon: 'ui/network',
      value: `↓ ${formatRate(rx, L)}`,
      label: `↑ ${formatRate(tx, L)}`,
      title: t('plugin.monitor.card.network', null, 'Network'),
    });
  }
  const bat = (d.batteries || [])[0];
  if (bat && bat.percent != null) {
    out.push({
      icon: batteryIcon(bat),
      value: `${formatNumber(bat.percent, L)}%`,
      label: t('plugin.monitor.widget.battery', null, 'Battery'),
    });
  } else {
    const gpu = (d.gpus || []).find((g) => g.busy != null);
    if (gpu) {
      out.push({
        icon: 'ui/monitor',
        value: `${formatNumber(gpu.busy, L)}%`,
        label: t('plugin.monitor.widget.gpu', null, 'GPU'),
        title: gpu.name || '',
      });
    }
  }
  return out.slice(0, 4);
}

const system = {
  mount(root, ctx) {
    ensureCss();
    root.classList.add('monitor-w');
    let size = ctx.size;
    let data = null;
    let failed = false;
    let timer = 0;
    let gen = 0;
    const hist = { cpu: [], mem: [] };

    function push(key, v) {
      const h = hist[key];
      h.push(clampPct(v));
      if (h.length > KEEP) h.splice(0, h.length - KEEP);
    }

    async function poll() {
      const my = ++gen;
      try {
        const res = await apiFetch('/api/monitor/overview', { authRedirect: false });
        if (my !== gen) return;
        data = res?.data || null;
        failed = !data;
        if (data) {
          const mem = data.memory?.total ? (data.memory.used / data.memory.total) * 100 : 0;
          if (!hist.cpu.length && data.history?.cpu?.length > 1) {
            // Seed from the sampler: the bars are full from the start.
            hist.cpu = data.history.cpu.slice(-KEEP).map(clampPct);
            hist.mem = (data.history.mem || []).slice(-KEEP).map(clampPct);
          } else {
            push('cpu', data.cpu?.usage);
            push('mem', mem);
          }
        }
      } catch (_) {
        if (my !== gen) return;
        failed = true;
      }
      draw();
    }

    function bars(values, slots) {
      const box = el('div', 'monitor-w-bars');
      const pad = Math.max(0, slots - values.length);
      for (let i = 0; i < slots; i += 1) {
        const b = el('span', 'monitor-w-bar');
        const v = i < pad ? null : values[values.length - slots + i];
        if (v == null) b.classList.add('is-empty');
        else b.style.setProperty('--v', `${Math.max(4, v)}%`);
        box.append(b);
      }
      return box;
    }

    function gauge(key, label, iconName, pct, title) {
      const g = el('div', 'monitor-w-gauge');
      const tn = tone(pct);
      if (tn) g.dataset.tone = tn;
      g.title = title || '';
      const head = el('div', 'monitor-w-label');
      head.append(icon(iconName, { size: 13 }), el('span', '', label));
      g.append(head);
      const num = el('div', 'monitor-w-num', `${formatNumber(pct, getLocale())}%`);
      if (size.w < 4) {
        g.append(num, widgetMeter(pct / 100));
      } else {
        const line = el('div', 'monitor-w-line');
        line.append(num, bars(hist[key], size.h >= 2 ? 24 : 14));
        g.append(line);
      }
      return g;
    }

    function draw() {
      const L = getLocale();
      root.textContent = '';
      root.dataset.size = `${size.w}x${size.h}`;
      if (!data) {
        if (failed) {
          const msg = el('div', 'monitor-w-error');
          msg.append(icon('ui/warning', { size: 16 }), el('span', '', t('plugin.monitor.error', null, 'Readings unavailable')));
          root.append(msg);
        }
        return;
      }
      const cpu = clampPct(data.cpu?.usage);
      const memTotal = Number(data.memory?.total) || 0;
      const memUsed = Number(data.memory?.used) || 0;
      const mem = memTotal ? (memUsed / memTotal) * 100 : 0;
      const row = el('div', 'monitor-w-gauges');
      row.append(
        gauge('cpu', t('plugin.monitor.widget.cpu', null, 'CPU'), 'ui/monitor', cpu, data.cpu?.model || ''),
        gauge('mem', t('plugin.monitor.widget.ram', null, 'RAM'), 'ui/layers', mem,
          memTotal ? `${formatBytes(memUsed, L)} / ${formatBytes(memTotal, L)}` : ''),
      );
      root.append(row);
      if (size.h >= 2) {
        const list = extras(data, L);
        if (list.length) {
          const strip = el('div', 'monitor-w-extras');
          for (const x of list) {
            const cell = el('div', 'monitor-w-extra');
            if (x.tone) cell.dataset.tone = x.tone;
            if (x.title) cell.title = x.title;
            cell.append(icon(x.icon, { size: 16 }));
            const text = el('div', 'monitor-w-extra-text');
            text.append(el('span', 'monitor-w-extra-value', x.value), el('span', 'monitor-w-extra-label', x.label));
            cell.append(text);
            strip.append(cell);
          }
          root.append(strip);
        }
      }
    }

    function tick() {
      clearTimeout(timer);
      void poll();
      timer = setTimeout(tick, POLL_MS);
    }

    root.addEventListener('click', () => ctx.open());
    const off = ctx.onVisible((on) => { if (on) tick(); else clearTimeout(timer); });
    if (ctx.visible()) tick(); else void poll();

    return {
      resize(next) { size = next; draw(); },
      unmount() {
        gen += 1;
        clearTimeout(timer);
        off();
      },
    };
  },
};

export default { system };
