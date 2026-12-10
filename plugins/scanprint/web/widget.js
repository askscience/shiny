/**
 * widget.js — Scan & Print's desktop widget (see web/js/widgets/widgetHost.js
 * for the contract and widgets.json for its sizes).
 *
 *   printer  2x1  the default printer and its state in words
 *            2x2  plus ink and toner levels and how many jobs are printing
 *            4x2  plus the jobs printing now and a Scan button
 *
 * Reads the core's `/api/print/printers` and `/api/print/jobs` while the
 * desktop is visible: every 5 seconds while a job runs, else every 30. A tap
 * opens the window (the Queue while something prints, else Devices).
 */
import { icon, widgetHead, widgetEmpty, widgetMeter, widgetRow, widgetAction, widgetStylesheet } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t } from '../../js/i18n.js';
import { printerStatus } from '../../js/printDialog.js';

const m = (key, params, fallback) => t(`plugin.scanprint.${key}`, params, fallback);
const FINAL = ['canceled', 'aborted', 'completed'];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function shownName(p) { return p?.info || p?.name || ''; }

const printer = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'scanprint-widget-css');
    let size = ctx.size;
    let data = null; // { available, printers, jobs }
    let failed = false;
    let timer = 0;
    root.classList.add('sp-w');

    async function poll() {
      try {
        const [p, j] = await Promise.all([
          apiFetch('/api/print/printers'),
          apiFetch('/api/print/jobs').catch(() => null),
        ]);
        data = {
          available: p?.data?.available !== false,
          printers: p?.data?.printers || [],
          jobs: (j?.data?.jobs || []).filter((x) => !FINAL.includes(x.state)),
        };
        failed = false;
      } catch (_) {
        failed = true;
      }
      draw();
    }

    function schedule() {
      clearTimeout(timer);
      if (!ctx.visible()) return;
      timer = setTimeout(tick, data?.jobs?.length ? 5000 : 30000);
    }

    async function tick() {
      await poll();
      schedule();
    }

    function inks(p, max) {
      const box = el('div', 'sp-w-inks');
      for (const mk of (p.markers || []).filter((x) => x.level != null).slice(0, max)) {
        const line = el('div', 'sp-w-ink');
        const meter = widgetMeter((mk.level || 0) / 100);
        const colour = String(mk.color || '').split('#').filter(Boolean)[0];
        if (colour) meter.style.setProperty('--sp-w-ink', `#${colour}`);
        if ((mk.level || 0) <= 15) line.classList.add('is-low');
        line.append(el('span', 'sp-w-ink-name', mk.name), meter);
        box.append(line);
      }
      return box;
    }

    function draw() {
      root.textContent = '';
      root.dataset.size = `${size.w}x${size.h}`;
      if (failed || data?.available === false) {
        root.append(widgetEmpty({ icon: 'ui/printer', text: m('widget.unavailable', null, 'Printing is not available') }));
        return;
      }
      if (!data) return;
      const def = data.printers.find((p) => p.is_default) || data.printers[0];
      if (!def) {
        root.append(widgetEmpty({
          icon: 'ui/printer',
          text: m('devices.empty', null, 'No printers'),
          action: { label: m('devices.add', null, 'Add'), onClick: () => ctx.open({ section: 'devices' }) },
        }));
        return;
      }
      const status = printerStatus(def);
      const jobs = data.jobs;
      root.append(widgetHead({
        icon: 'ui/printer',
        label: m('widget.title', null, 'Printer'),
        trailing: jobs.length ? m('widget.jobs', { count: jobs.length }, `Jobs: ${jobs.length}`) : null,
      }));
      const main = el('div', 'sp-w-main');
      const name = el('div', 'sp-w-name', shownName(def));
      const state = el('div', `sp-w-state${status.problem ? ' is-problem' : def.state === 'printing' ? ' is-busy' : ''}`);
      state.append(el('span', 'sp-w-dot'), el('span', '', status.text));
      main.append(name, state);
      root.append(main);
      if (size.h >= 2) {
        const body = el('div', 'sp-w-body');
        if (size.w >= 4 && jobs.length) {
          const list = el('div', 'sp-w-jobs');
          for (const j of jobs.slice(0, 2)) {
            list.append(widgetRow({
              icon: 'ui/doc',
              title: j.title || m('job.untitled', null, 'Untitled'),
              subtitle: m(`job.${j.state}`, null, j.state),
              onClick: () => ctx.open({ section: 'queue', job: j.id }),
            }));
          }
          body.append(list);
        } else {
          const levels = inks(def, size.w >= 4 ? 4 : 2);
          if (levels.childElementCount) body.append(levels);
          else body.append(el('div', 'sp-w-note', jobs.length ? m('widget.jobs', { count: jobs.length }, `Jobs: ${jobs.length}`) : m('queue.empty', null, 'Nothing in the queue')));
        }
        if (size.w >= 4) {
          body.append(widgetAction({
            icon: 'ui/scanner',
            label: m('scan.scan', null, 'Scan'),
            tone: 'neutral',
            onClick: () => ctx.open({ section: 'scan' }),
          }));
        }
        root.append(body);
      }
    }

    root.addEventListener('click', () => ctx.open(data?.jobs?.length ? { section: 'queue' } : { section: 'devices' }));
    const off = ctx.onVisible((on) => { if (on) void tick(); else clearTimeout(timer); });
    void tick();
    return {
      resize(next) { size = next; draw(); },
      unmount() { clearTimeout(timer); off?.(); },
    };
  },
};

export default { printer };
