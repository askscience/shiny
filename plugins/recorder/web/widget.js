/**
 * widget.js: Recorder's desktop widget (see web/js/widgets/widgetHost.js
 * for the contract and widgets.json for its sizes).
 *
 *   record  1x1  the big red record button only (stop while recording)
 *          2x2  the button, then the time while recording (with pause) or
 *               the last voice memo with play
 *          4x2  the button on the left; on the right the time, the state
 *               and pause, or the last memo (title, date and length, play
 *               with a progress bar)
 *
 * The window owns the microphone (plugin.js). While it is open it
 * publishes the recording as `recorder:live` (also `window.__recorderLive`)
 * and takes the buttons as `recorder:command`; with the window closed the
 * record button opens it with `{ record: true }`, which starts recording at
 * once. The last memo comes from `GET /api/recorder/recordings` (reloaded
 * every minute while visible and on `recorder:changed`) and plays right in
 * the card from `/recordings/:id/audio`; its title opens it in the window
 * (`{ memo: id }`).
 */
import { iconButton, widgetAction, widgetHead, widgetMeter, widgetStylesheet } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t } from '../../js/i18n.js';
import { formatDuration } from './model.js';

const API = '/api/recorder';
const REFRESH_MS = 60000;
const TICK_MS = 500;
const enc = encodeURIComponent;

const w = (key, params, fallback) => t(`plugin.recorder.widget.${key}`, params, fallback);
const act = (key, fallback) => t(`plugin.recorder.action.${key}`, null, fallback);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** The window's last snapshot, or "closed and idle". */
function liveState() {
  return window.__recorderLive || { mounted: false, state: 'idle', title: '', elapsed: 0, at: 0 };
}

const isLive = (s) => s.state === 'recording' || s.state === 'paused';
const isBusy = (s) => s.state === 'starting' || s.state === 'saving';

function elapsedOf(s) {
  if (s.state !== 'recording') return s.elapsed || 0;
  return (s.elapsed || 0) + Math.max(0, Date.now() - (s.at || Date.now())) / 1000;
}

/** "14:03" today, "5 Dec" another day. */
function whenLabel(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const locale = getLocale?.() || undefined;
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString(locale, { day: 'numeric', month: 'short' });
}

function send(command) {
  window.dispatchEvent(new CustomEvent('recorder:command', { detail: { command } }));
}

const record = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'recorder-widget-css');
    root.classList.add('recorder-w');
    let size = ctx.size;
    let state = liveState();
    let last = null;
    let loaded = false;
    let failed = false;
    let gen = 0;
    let refreshTimer = 0;
    let tickTimer = 0;
    let timeEl = null;
    let meter = null;
    let player = null;
    let playerId = '';

    async function load() {
      const my = ++gen;
      try {
        const res = await apiFetch(`${API}/recordings?limit=6`, { authRedirect: false });
        if (my !== gen) return;
        last = (res?.data?.recordings || []).find((r) => r.state === 'ready') || null;
        failed = false;
      } catch (_) {
        if (my !== gen) return;
        failed = !loaded;
      }
      loaded = true;
      draw();
    }

    /* ── Playing the last memo in the card ── */

    function stopAudio() {
      if (player && !player.paused) player.pause();
    }

    function togglePlay() {
      if (!last) return;
      if (!player) {
        player = new Audio();
        player.preload = 'none';
        player.addEventListener('timeupdate', () => {
          const d = Number.isFinite(player.duration) && player.duration > 0 ? player.duration : last?.duration || 0;
          meter?.set(d ? player.currentTime / d : 0);
        });
        for (const type of ['play', 'pause', 'ended']) player.addEventListener(type, () => draw());
      }
      if (playerId !== last.id) {
        player.src = `${API}/recordings/${enc(last.id)}/audio?v=${enc(last.updated_at || '')}`;
        playerId = last.id;
      }
      if (player.paused) {
        const p = player.play();
        if (p?.catch) p.catch(() => draw());
      } else {
        player.pause();
      }
    }

    /* ── The record button ── */

    function press() {
      const s = liveState();
      if (isBusy(s)) return;
      if (isLive(s)) {
        send('stop');
        return;
      }
      stopAudio();
      if (s.mounted) send('record');
      else ctx.open({ record: true });
    }

    function action() {
      const live = isLive(state);
      const btn = widgetAction({
        icon: live ? 'ui/stop' : 'ui/record',
        label: live ? act('stop', 'Stop and save') : act('record', 'Record'),
        tone: 'danger',
        onClick: press,
      });
      btn.classList.add('recorder-w-rec');
      btn.classList.toggle('is-live', state.state === 'recording');
      btn.disabled = isBusy(state);
      return btn;
    }

    function smallButton(name, label, onClick, extra = '') {
      return iconButton({
        icon: name,
        label,
        iconSize: 16,
        className: `recorder-w-btn${extra ? ` ${extra}` : ''}`,
        onClick: (e) => { e?.stopPropagation?.(); onClick(); },
      });
    }

    function pauseButton() {
      const paused = state.state === 'paused';
      return smallButton(paused ? 'ui/play' : 'ui/pause', paused ? act('resume', 'Resume') : act('pause', 'Pause'), () => send('pause'));
    }

    function stateLine() {
      const line = el('span', 'recorder-w-state');
      line.append(el('span', 'recorder-w-dot'));
      const label = state.state === 'paused' ? w('paused', null, 'Paused')
        : state.state === 'saving' ? t('plugin.recorder.status.saving', null, 'Saving')
          : state.state === 'starting' ? w('starting', null, 'Starting')
            : t('plugin.recorder.state.recording', null, 'Recording');
      line.append(el('span', '', label));
      return line;
    }

    function timeText() {
      return formatDuration(elapsedOf(state));
    }

    /** The last memo: play, title (opens it), date and length, progress. */
    function lastMemo({ withMeter = false } = {}) {
      const box = el('div', 'recorder-w-last');
      if (!loaded) return box;
      if (failed || !last) {
        box.append(el('span', 'recorder-w-sub', failed
          ? w('unavailable', null, 'Recordings not available')
          : w('empty', null, 'No recordings yet')));
        return box;
      }
      const playing = !!player && !player.paused && playerId === last.id;
      const row = el('div', 'recorder-w-row');
      row.append(smallButton(playing ? 'ui/pause' : 'ui/play', playing ? w('pause', null, 'Pause') : w('play', null, 'Play the last recording'), togglePlay, 'is-play'));
      const text = el('button', 'recorder-w-text');
      text.type = 'button';
      text.title = w('open', null, 'Open in Recorder');
      text.addEventListener('click', (e) => {
        e.stopPropagation();
        stopAudio();
        ctx.open({ memo: last.id });
      });
      text.append(el('span', 'recorder-w-title', last.title || w('untitled', null, 'Voice memo')));
      text.append(el('span', 'recorder-w-sub', [whenLabel(last.created_at), formatDuration(last.duration)].filter(Boolean).join(' · ')));
      row.append(text);
      box.append(row);
      if (withMeter) {
        meter = widgetMeter(0);
        if (playerId === last.id && player) {
          const d = Number.isFinite(player.duration) && player.duration > 0 ? player.duration : last.duration || 0;
          meter.set(d ? player.currentTime / d : 0);
        }
        box.append(meter);
      }
      return box;
    }

    function liveBlock() {
      const box = el('div', 'recorder-w-live');
      const top = el('div', 'recorder-w-live-top');
      timeEl = el('span', 'recorder-w-time', timeText());
      timeEl.setAttribute('role', 'timer');
      top.append(timeEl);
      if (isLive(state)) top.append(pauseButton());
      box.append(top);
      return box;
    }

    function draw() {
      const key = `${size.w}x${size.h}`;
      root.textContent = '';
      root.dataset.size = key;
      timeEl = null;
      meter = null;
      const live = isLive(state) || isBusy(state);
      root.classList.toggle('is-live', live);
      root.classList.toggle('is-paused', state.state === 'paused');

      if (size.w <= 1 || size.h <= 1) {
        const btn = action();
        if (live) btn.title = `${btn.title} · ${timeText()}`;
        root.append(btn);
        return;
      }

      const main = el('div', 'recorder-w-main');
      main.append(action());

      if (size.w >= 4) {
        const info = el('div', 'recorder-w-info');
        if (live) {
          info.append(stateLine(), liveBlock());
          if (state.title) info.append(el('span', 'recorder-w-sub', state.title));
        } else {
          info.append(widgetHead({ icon: 'ui/mic', label: w('last', null, 'Last recording') }));
          info.append(lastMemo({ withMeter: true }));
        }
        root.append(main, info);
        return;
      }

      root.append(widgetHead({ icon: 'ui/mic', label: t('plugin.recorder.recorder', null, 'Recorder'), trailing: live ? stateLine() : null }));
      root.append(main);
      root.append(live ? liveBlock() : lastMemo());
    }

    /* ── Timers ── */

    function tick() {
      clearTimeout(tickTimer);
      tickTimer = 0;
      if (state.state !== 'recording' || !ctx.visible()) return;
      if (timeEl) timeEl.textContent = timeText();
      tickTimer = setTimeout(tick, TICK_MS);
    }

    function refresh() {
      clearTimeout(refreshTimer);
      void load();
      refreshTimer = setTimeout(refresh, REFRESH_MS);
    }

    const onLive = (e) => {
      const was = state;
      state = e.detail || liveState();
      draw();
      tick();
      // A recording just ended (saved or discarded): the last memo changed.
      if ((isLive(was) || isBusy(was)) && state.state === 'idle') void load();
    };
    const onChanged = () => { if (ctx.visible()) void load(); };
    window.addEventListener('recorder:live', onLive);
    window.addEventListener('recorder:changed', onChanged);
    const off = ctx.onVisible((on) => {
      if (on) { refresh(); tick(); } else { clearTimeout(refreshTimer); clearTimeout(tickTimer); }
    });

    draw();
    if (ctx.visible()) { refresh(); tick(); } else void load();

    return {
      resize(next) { size = next; draw(); },
      unmount() {
        gen += 1;
        clearTimeout(refreshTimer);
        clearTimeout(tickTimer);
        off();
        window.removeEventListener('recorder:live', onLive);
        window.removeEventListener('recorder:changed', onChanged);
        if (player) {
          player.pause();
          player.removeAttribute?.('src');
          player = null;
        }
      },
    };
  },
};

export default { record };
