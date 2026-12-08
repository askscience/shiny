/**
 * widget.js: the Updates desktop widget (see web/js/widgets/widgetHost.js
 * for the contract and widgets.json for its sizes).
 *
 *   updates  1x1  the number of updates waiting (a green check when there
 *                 are none), the install button in the corner
 *            2x1  the number, "Updates", when the list was checked, and the
 *                 install button
 *            2x2  the same, bigger, with a head line
 *
 * The count is the plugin's `GET /api/updates/status?summary=true` (served
 * from its 5-minute cache, like the top-bar chip), reloaded every five
 * minutes while the desktop is visible and whenever core announces a new
 * count (`plugin:badge` for `updates`). A job that runs (an install started
 * here, in the Plugins window or by the assistant) shows its percent from
 * `GET /api/updates/jobs`, polled every two seconds until it ends.
 *
 * The install button uses the Plugins window's own flow: it opens the
 * window on its Updates section (where the progress and the log live) and
 * calls core's `updateSystem()`, which asks for the administrator password
 * and starts the job, exactly like "Update all" there; the server still
 * refuses installs from remote clients. A tap anywhere else opens the
 * section too. Updates has no window of its own.
 */
import { icon, iconButton, widgetEmpty, widgetHead, widgetMeter, widgetStat, widgetStylesheet } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t, tp } from '../../js/i18n.js';
import { openCoreWindowSection } from '../../js/tiles.js';
import { updateSystem } from '../../js/systemUpdates.js';

const STATUS_MS = 5 * 60 * 1000;
const JOB_MS = 2000;

const T = (key, vars, fallback) => t(`plugin.updates.widget.${key}`, vars, fallback);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** "Checked 10:42" today, "Checked 3 Dec" before. */
function checkedText(secs) {
  if (!Number.isFinite(secs) || secs <= 0) return '';
  const d = new Date(secs * 1000);
  const today = new Date().toDateString() === d.toDateString();
  let when;
  try {
    when = new Intl.DateTimeFormat(getLocale() || 'en', today ? { hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short' }).format(d);
  } catch {
    when = d.toISOString().slice(today ? 11 : 0, today ? 16 : 10);
  }
  return T('checked', { time: when }, 'Checked {time}');
}

/** Open the Plugins window on its Updates section. */
function openSection() {
  return openCoreWindowSection('plugins', 'updates');
}

const updates = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'updates-widget-css');
    root.classList.add('updates-w');
    let size = ctx.size;
    let status = null;
    let job = null;          // { kind, percent } while one runs
    let loaded = false;
    let failed = false;
    let gen = 0;
    let statusTimer = 0;
    let jobTimer = 0;
    let starting = false;
    let alive = true;

    /* ── Data ─────────────────────────────────────────────── */

    async function loadStatus() {
      const my = ++gen;
      try {
        const res = await apiFetch('/api/updates/status?summary=true', { authRedirect: false });
        if (my !== gen) return;
        status = res?.data || null;
        failed = !status;
      } catch (_) {
        if (my !== gen) return;
        failed = !status;
      }
      loaded = true;
      draw();
      void loadJob();
    }

    /** The running job, if any (`from` skips its log: only the numbers). */
    async function loadJob() {
      clearTimeout(jobTimer);
      jobTimer = 0;
      let data = null;
      try {
        data = (await apiFetch('/api/updates/jobs?from=1000000000', { authRedirect: false }))?.data || null;
      } catch (_) { /* keep what we had */ }
      if (!alive) return;
      const running = !!(data?.job && !data.done);
      const was = !!job;
      job = running ? {
        kind: String(data.kind || ''),
        percent: Number(data.progress?.overall ?? data.progress?.percent ?? 0) || 0,
      } : null;
      if (running || was) draw();
      if (running && ctx.visible()) jobTimer = setTimeout(() => void loadJob(), JOB_MS);
      // A job just ended: the count changed.
      else if (was && !running) void loadStatus();
    }

    async function install() {
      if (starting) return;
      starting = true;
      try {
        await openSection();
        // The window's flow: the password dialog, then the job, followed in
        // the section. Our job poll picks the percent up.
        const started = updateSystem();
        setTimeout(() => void loadJob(), 1500);
        await started;
      } catch (_) { /* the section shows what went wrong */ }
      starting = false;
      void loadJob();
    }

    /* ── Drawing ──────────────────────────────────────────── */

    const count = () => (status && !status.error ? Number(status.count) || 0 : 0);
    const unavailable = () => failed || !!status?.error || status?.distro?.supported === false;

    function installButton(n) {
      const label = tp('plugin.updates.widget.available', n, null, '{count} updates available');
      const b = iconButton({
        icon: 'ui/download',
        label: `${T('install', null, 'Install updates')} (${label})`,
        size: 'sm',
        variant: 'primary',
        className: 'updates-w-install',
        onClick: (e) => {
          e.stopPropagation();
          void install();
        },
      });
      b.title = T('install', null, 'Install updates');
      return b;
    }

    function drawJob() {
      const pct = Math.round(Math.max(0, Math.min(100, job.percent)));
      const working = /ollama|refresh/.test(job.kind) ? T('working', null, 'Working…') : T('installing', null, 'Installing updates');
      if (size.h >= 2) root.append(widgetHead({ icon: 'ui/download', label: T('label', null, 'Updates') }));
      const box = el('div', 'updates-w-job');
      box.append(el('span', 'updates-w-pct', `${pct}%`));
      if (size.w >= 2) box.append(el('span', 'updates-w-line', working));
      root.append(box, widgetMeter(pct / 100));
      root.title = `${working} ${pct}%`;
    }

    function drawUpToDate() {
      root.classList.add('is-current');
      const box = el('div', 'updates-w-ok');
      const mark = el('span', 'updates-w-check');
      mark.append(icon('ui/check', { size: size.h >= 2 ? 22 : 16 }));
      box.append(mark);
      const text = el('span', 'updates-w-ok-text');
      text.append(el('span', 'updates-w-ok-title', T('upToDate', null, 'Up to date')));
      const checked = checkedText(status?.checked_at);
      if (checked && size.w >= 2) text.append(el('span', 'updates-w-line', checked));
      box.append(text);
      root.append(box);
      root.title = T('upToDate', null, 'Up to date');
    }

    function drawPending(n) {
      if (size.h >= 2) root.append(widgetHead({ icon: 'ui/download', label: T('label', null, 'Updates') }));
      const box = el('div', 'updates-w-pending');
      const stat = widgetStat({ value: n > 999 ? '999+' : String(n), label: T('label', null, 'Updates') });
      box.append(stat, installButton(n));
      root.append(box);
      const checked = checkedText(status?.checked_at);
      if (checked && size.w >= 2) root.append(el('span', 'updates-w-line updates-w-checked', checked));
      root.title = tp('plugin.updates.widget.available', n, null, '{count} updates available');
    }

    function draw() {
      root.textContent = '';
      root.classList.remove('is-current');
      root.dataset.size = `${size.w}x${size.h}`;
      root.title = '';
      if (!loaded) return;
      if (job) drawJob();
      else if (unavailable()) {
        root.append(widgetEmpty({ icon: 'ui/download', text: size.w >= 2 ? T('unavailable', null, 'Updates unavailable') : '' }));
        root.title = T('unavailable', null, 'Updates unavailable');
      } else if (count() > 0) drawPending(count());
      else drawUpToDate();
    }

    /* ── Timers and events ────────────────────────────────── */

    function statusLoop() {
      clearTimeout(statusTimer);
      void loadStatus();
      statusTimer = setTimeout(statusLoop, STATUS_MS);
    }

    function stop() {
      clearTimeout(statusTimer);
      clearTimeout(jobTimer);
      statusTimer = 0;
      jobTimer = 0;
    }

    // Core reloaded the status (the Plugins window, after a job): follow it.
    const onBadge = (e) => {
      if (e.detail?.name !== 'updates' || !ctx.visible()) return;
      void loadStatus();
    };
    window.addEventListener('plugin:badge', onBadge);
    root.addEventListener('click', () => void openSection());
    const off = ctx.onVisible((on) => {
      if (on) statusLoop();
      else stop();
    });

    draw();
    if (ctx.visible()) statusLoop(); else void loadStatus();

    return {
      resize(next) {
        size = next;
        draw();
      },
      unmount() {
        alive = false;
        gen += 1;
        stop();
        off();
        window.removeEventListener('plugin:badge', onBadge);
      },
    };
  },
};

export default { updates };
