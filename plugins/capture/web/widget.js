/**
 * widget.js: Capture's desktop widget (see web/js/widgets/widgetHost.js
 * for the contract and widgets.json for its sizes).
 *
 *   rec  2x2  idle: the last video's thumbnail (tap plays it) over its
 *             length and the red record button. Recording or live: the
 *             state, the big time, pause and stop.
 *        4x2  idle: the thumbnail on the left; on the right its name,
 *             length, size and date, and record. Recording or live: the
 *             engine's composed frame on the left (`preview.jpg`), the
 *             state (Live on …), the time, pause and stop on the right.
 *
 * The state is `GET /api/capture/status`: every second while something
 * records and the desktop is visible (as the top-bar chip), every 15 s
 * otherwise, and at once on `capture:changed`. Record starts the screen
 * straight from here (`POST /api/capture/start` with the window's saved
 * settings) when the source is the whole screen without the webcam; a
 * window, a region or the webcam bubble need the window, so it opens with
 * `{ record: true }` and starts there. Stop and pause are
 * `/api/capture/stop` and `/pause`. The last video is the newest of
 * `GET /api/capture/recordings` (thumbnail from `/media/thumbs?n=1`); a tap
 * opens the window and plays it (`{ play: id }`).
 */
import { iconButton, toast, widgetAction, widgetHead, formatTimecode, widgetStylesheet } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t } from '../../js/i18n.js';

const ACTIVE_MS = 1000;
const IDLE_MS = 15000;
const PREVIEW_MS = 2000;
const QUALITY_QP = { high: 18, balanced: 22, small: 27 };
const enc = encodeURIComponent;

const w = (key, params, fallback) => t(`plugin.capture.widget.${key}`, params, fallback);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function dateLabel(ms) {
  const d = new Date(Number(ms) || 0);
  if (!ms || Number.isNaN(d.getTime())) return '';
  const locale = getLocale?.() || undefined;
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString(locale, { day: 'numeric', month: 'short' });
}

const sizeLabel = (bytes) => `${((Number(bytes) || 0) / 1048576).toFixed(1)} MB`;
const lengthOf = (r) => (r?.meta?.duration_us ? formatTimecode(r.meta.duration_us / 1e6) : '');

/**
 * The start body for the whole screen with the window's saved settings, or
 * null when the source or the webcam need the window (exported for tests).
 */
export function directStartBody(settings = {}) {
  const s = settings || {};
  if ((s.source && s.source !== 'screen') || s.camera) return null;
  return {
    source: 'screen',
    rect: null,
    window_title: null,
    fps: s.fps || 30,
    cursor: s.cursor !== false,
    mic: s.mic === false ? null : s.micDevice || 'default',
    desktop: s.desktop === false ? null : s.desktopDevice || 'default',
    camera: null,
    record: true,
    live: [],
    quality: QUALITY_QP[s.quality] ?? QUALITY_QP.high,
  };
}

const rec = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'capture-widget-css');
    root.classList.add('capture-w');
    let size = ctx.size;
    let status = { active: false };
    let last = null;
    let loaded = false;
    let failed = false;
    let busy = false;
    let gen = 0;
    let statusTimer = 0;
    let previewTimer = 0;
    let previewImg = null;
    let dead = false;
    let drawnKey = '';
    let timeEl = null;
    let stateTexts = [];

    async function loadStatus() {
      const my = gen;
      try {
        const res = await apiFetch('/api/capture/status', { authRedirect: false });
        if (my !== gen) return;
        const was = !!status.active;
        status = res?.data || { active: false };
        failed = false;
        if (was && !status.active) void loadLast();
      } catch (_) {
        if (my !== gen) return;
        if (!loaded) failed = true;
      }
      loaded = true;
      draw();
    }

    async function loadLast() {
      const my = gen;
      try {
        const res = await apiFetch('/api/capture/recordings', { authRedirect: false });
        if (my !== gen) return;
        const list = Array.isArray(res?.data) ? res.data : [];
        last = list[0] || null;
      } catch (_) { /* keep what we had */ }
      draw();
    }

    /* ── Actions ── */

    async function record() {
      if (busy || status.active) return;
      busy = true;
      draw();
      try {
        let settings = {};
        try { settings = (await apiFetch('/api/capture/settings', { authRedirect: false }))?.data || {}; } catch (_) { /* defaults */ }
        const body = directStartBody(settings);
        if (!body) {
          ctx.open({ record: true });
          return;
        }
        await apiFetch('/api/capture/start', { method: 'POST', body: JSON.stringify(body), authRedirect: false });
        window.dispatchEvent(new CustomEvent('capture:changed'));
      } catch (e) {
        toast(e?.message || w('startFailed', null, 'The recording could not start'), { type: 'error' });
      } finally {
        busy = false;
        void loadStatus();
      }
    }

    async function post(path) {
      try {
        await apiFetch(path, { method: 'POST', body: '{}', authRedirect: false });
      } catch (_) { /* the next status says what happened */ }
      window.dispatchEvent(new CustomEvent('capture:changed'));
      void loadStatus();
    }

    /* ── Drawing ── */

    function stateLabel() {
      if (status.live) {
        const names = (status.live_labels || []).join(', ');
        return names ? w('liveOn', { names }, `Live on ${names}`) : w('live', null, 'Live');
      }
      return status.paused ? w('paused', null, 'Paused') : w('recording', null, 'Recording');
    }

    function stateLine() {
      const line = el('span', 'capture-w-state');
      const text = el('span', 'capture-w-state-text', stateLabel());
      stateTexts.push(text);
      line.append(el('span', 'capture-w-dot'), text);
      return line;
    }

    function timeText() {
      return formatTimecode((status.elapsed_us || 0) / 1e6);
    }

    function recordAction() {
      const btn = widgetAction({
        icon: 'ui/record',
        label: w('record', null, 'Record the screen'),
        tone: 'danger',
        onClick: () => void record(),
      });
      btn.classList.add('capture-w-rec');
      btn.disabled = busy || failed;
      return btn;
    }

    function liveControls() {
      const row = el('div', 'capture-w-controls');
      if (!status.live) {
        row.append(iconButton({
          icon: status.paused ? 'ui/play' : 'ui/pause',
          label: status.paused ? w('resume', null, 'Resume') : w('pause', null, 'Pause'),
          iconSize: 16,
          className: 'capture-w-btn',
          onClick: (e) => { e?.stopPropagation?.(); void post('/api/capture/pause'); },
        }));
      }
      const stop = widgetAction({ icon: 'ui/stop', label: w('stop', null, 'Stop'), tone: 'danger', onClick: () => void post('/api/capture/stop') });
      stop.classList.add('capture-w-rec', 'capture-w-stop');
      row.append(stop);
      return row;
    }

    function thumb() {
      const box = el(last ? 'button' : 'div', 'capture-w-thumb');
      if (!last) {
        box.classList.add('is-empty');
        if (loaded) {
          box.append(el('span', 'capture-w-empty', failed
            ? w('unavailable', null, 'Capture not available')
            : w('empty', null, 'No videos yet')));
        }
        return box;
      }
      box.type = 'button';
      const label = w('play', null, 'Play the last video');
      box.title = label;
      box.setAttribute('aria-label', label);
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.src = `/api/capture/media/thumbs?id=${enc(last.id)}&n=1`;
      img.onerror = () => img.remove();
      box.append(img);
      const len = lengthOf(last);
      if (len) box.append(el('span', 'capture-w-badge', len));
      const id = last.id;
      box.addEventListener('click', (e) => {
        e.stopPropagation();
        ctx.open({ play: id });
      });
      return box;
    }

    function preview() {
      const box = el('div', 'capture-w-thumb capture-w-preview');
      previewImg = document.createElement('img');
      previewImg.alt = '';
      previewImg.onerror = () => { previewImg.hidden = true; };
      previewImg.onload = () => { previewImg.hidden = false; };
      previewImg.src = `/api/capture/preview.jpg?t=${Date.now()}`;
      box.append(previewImg);
      return box;
    }

    function draw() {
      // While recording the status comes every second: only the time and
      // the state change, so the preview is not rebuilt each time.
      const key = [size.w, size.h, !!status.active, !!status.live, !!status.paused, busy, failed, loaded, last?.id || ''].join('|');
      if (key === drawnKey && status.active && timeEl) {
        timeEl.textContent = timeText();
        for (const x of stateTexts) x.textContent = stateLabel();
        return;
      }
      drawnKey = key;
      root.textContent = '';
      root.dataset.size = `${size.w}x${size.h}`;
      previewImg = null;
      timeEl = null;
      stateTexts = [];
      const active = !!status.active;
      root.classList.toggle('is-active', active);
      root.classList.toggle('is-live', !!status.live);
      root.classList.toggle('is-paused', !!status.paused);
      const wide = size.w >= 4;

      if (active) {
        const info = el('div', 'capture-w-info');
        if (!wide) info.append(widgetHead({ icon: 'ui/video', label: w('title', null, 'Capture'), trailing: stateLine() }));
        else info.append(stateLine());
        timeEl = el('span', 'capture-w-time', timeText());
        timeEl.setAttribute('role', 'timer');
        info.append(timeEl, liveControls());
        if (wide) root.append(preview());
        root.append(info);
        schedulePreview();
        return;
      }

      if (wide) {
        const info = el('div', 'capture-w-info');
        info.append(widgetHead({ icon: 'ui/video', label: w('title', null, 'Capture') }));
        const text = el('div', 'capture-w-text');
        if (last) {
          text.append(el('span', 'capture-w-title', last.id.replace(/\.[^.]+$/, '')));
          text.append(el('span', 'capture-w-sub', [lengthOf(last), sizeLabel(last.bytes), dateLabel(last.modified)].filter(Boolean).join(' · ')));
        }
        info.append(text, recordAction());
        root.append(thumb(), info);
        return;
      }

      root.append(widgetHead({ icon: 'ui/video', label: w('title', null, 'Capture'), trailing: last ? dateLabel(last.modified) : null }));
      const row = el('div', 'capture-w-row');
      row.append(thumb(), recordAction());
      root.append(row);
    }

    /* ── Timers ── */

    function scheduleStatus() {
      clearTimeout(statusTimer);
      statusTimer = 0;
      if (dead || !ctx.visible()) return;
      statusTimer = setTimeout(async () => {
        statusTimer = 0;
        await loadStatus();
        scheduleStatus();
      }, status.active ? ACTIVE_MS : IDLE_MS);
    }

    function schedulePreview() {
      clearTimeout(previewTimer);
      previewTimer = 0;
      if (dead || !status.active || size.w < 4 || !ctx.visible()) return;
      previewTimer = setTimeout(() => {
        if (previewImg) previewImg.src = `/api/capture/preview.jpg?t=${Date.now()}`;
        schedulePreview();
      }, PREVIEW_MS);
    }

    async function start() {
      await Promise.all([loadStatus(), loadLast()]);
      scheduleStatus();
    }

    const onChanged = () => {
      if (!ctx.visible()) return;
      void loadStatus().then(scheduleStatus);
    };
    window.addEventListener('capture:changed', onChanged);
    const off = ctx.onVisible((on) => {
      if (on) { void start(); schedulePreview(); }
      else { clearTimeout(statusTimer); clearTimeout(previewTimer); }
    });

    draw();
    if (ctx.visible()) void start(); else { void loadStatus(); void loadLast(); }

    return {
      resize(next) { size = next; draw(); },
      unmount() {
        dead = true;
        gen += 1;
        clearTimeout(statusTimer);
        clearTimeout(previewTimer);
        statusTimer = 0;
        previewTimer = 0;
        off();
        window.removeEventListener('capture:changed', onChanged);
      },
    };
  },
};

export default { rec };
