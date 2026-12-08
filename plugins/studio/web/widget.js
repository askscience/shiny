/**
 * widget.js: Studio's desktop widget (see docs/core/widgets.md for the
 * contract and widgets.json for its sizes).
 *
 *   projects  2x2  the last projects, one line each (name, length, when
 *                  edited), the last render's play button in the head
 *             4x2  the last render on the left (play/pause, its name, a
 *                  progress bar), the projects on the right
 *
 * Projects are the saved arrangements (`GET /api/studio/arrangement`, newest
 * first); a row opens its project in the window (`plugin:focus` with
 * `{ project: id }`, the same hand-off as the launcher's search). The last
 * render is the newest WAV under `Music/Studio/` (`GET
 * /api/studio/audio/library`), what the window's export writes; play fetches
 * it once (`GET /api/studio/audio/file`) and plays it here, nothing is
 * rendered. Reloads every minute while visible and on a `studio_*`
 * assistant action; playback stops when the widget goes away.
 */
import { iconButton, widgetAction, widgetEmpty, widgetHead, widgetMeter, widgetRow, widgetStylesheet, fitRows } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t } from '../../js/i18n.js';

const REFRESH_MS = 60000;
const RENDER_DIR = 'Music/Studio/';

const w = (key, params, fallback) => t(`plugin.studio.widget.${key}`, params, fallback);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** `m:ss` for seconds. */
function clock(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** SQLite's `YYYY-MM-DD HH:MM:SS` (UTC) as a Date. */
function sqlDate(text) {
  if (!text) return null;
  const d = new Date(`${String(text).replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "5 minutes ago", "yesterday", in the user's language. */
function ago(date, now = Date.now()) {
  if (!date) return '';
  const secs = Math.round((date.getTime() - now) / 1000);
  const abs = Math.abs(secs);
  let rtf;
  try { rtf = new Intl.RelativeTimeFormat(getLocale(), { numeric: 'auto' }); } catch (_) { return ''; }
  if (abs < 60) return rtf.format(0, 'second');
  if (abs < 3600) return rtf.format(Math.round(secs / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(secs / 3600), 'hour');
  if (abs < 86400 * 30) return rtf.format(Math.round(secs / 86400), 'day');
  try { return date.toLocaleDateString(getLocale(), { day: 'numeric', month: 'short' }); } catch (_) { return ''; }
}

function projectLength(p) {
  const beats = Number(p.length_beats) || 0;
  const bpm = Number(p.bpm) || 0;
  return beats > 0 && bpm > 0 ? (beats * 60) / bpm : 0;
}

function renderName(file) {
  return String(file?.name || '').replace(/\.wav$/i, '');
}

const projects = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'studio-widget-css');
    root.classList.add('studio-w');
    let size = ctx.size;
    let list = [];
    let render = null;
    let loaded = false;
    let failed = false;
    let timer = 0;
    let gen = 0;
    let dead = false;
    // The last render's playback.
    let audio = null;
    let audioUrl = '';
    let audioPath = '';
    let playing = false;
    let fetching = false;
    let meter = null;
    let timeLabel = null;

    async function load() {
      const my = ++gen;
      try {
        const [arr, lib] = await Promise.all([
          apiFetch('/api/studio/arrangement', { authRedirect: false }),
          apiFetch('/api/studio/audio/library', { authRedirect: false }).catch(() => null),
        ]);
        if (my !== gen) return;
        list = arr?.data?.arrangements || [];
        const files = lib?.data?.files || [];
        render = files
          .filter((f) => String(f.path || '').startsWith(RENDER_DIR))
          .sort((a, b) => (Number(b.modified) || 0) - (Number(a.modified) || 0))[0] || null;
        failed = false;
      } catch (_) {
        if (my !== gen) return;
        failed = !loaded;
      }
      loaded = true;
      draw();
    }

    function stopAudio() {
      if (audio) {
        try { audio.pause(); } catch (_) { /* gone */ }
        audio.src = '';
      }
      if (audioUrl) URL.revokeObjectURL?.(audioUrl);
      audio = null;
      audioUrl = '';
      audioPath = '';
      playing = false;
    }

    function progress() {
      if (!audio || !meter) return;
      const d = Number(audio.duration) || 0;
      meter.set(d ? audio.currentTime / d : 0);
      if (timeLabel) timeLabel.textContent = d ? `${clock(audio.currentTime)} / ${clock(d)}` : '';
    }

    async function togglePlay() {
      if (!render || fetching) return;
      if (audio && audioPath === render.path) {
        if (playing) audio.pause(); else void audio.play().catch(() => {});
        return;
      }
      stopAudio();
      fetching = true;
      draw();
      try {
        const blob = await apiFetch(`/api/studio/audio/file?path=${encodeURIComponent(render.path)}`, { authRedirect: false, responseType: 'blob' });
        if (dead) return;
        audioUrl = URL.createObjectURL(blob);
        audioPath = render.path;
        audio = new Audio(audioUrl);
        audio.addEventListener('play', () => { playing = true; draw(); });
        audio.addEventListener('pause', () => { playing = false; draw(); });
        audio.addEventListener('ended', () => { playing = false; audio.currentTime = 0; draw(); });
        audio.addEventListener('timeupdate', progress);
        await audio.play();
      } catch (_) {
        stopAudio();
      } finally {
        fetching = false;
        if (!dead) draw();
      }
    }

    function playLabel() {
      return playing ? w('pause', null, 'Pause') : w('playRender', null, 'Play the last render');
    }

    function rows(box, max) {
      const now = Date.now();
      for (const p of list.slice(0, max)) {
        const len = projectLength(p);
        const when = ago(sqlDate(p.updated_at), now);
        const sub = [len ? clock(len) : '', when].filter(Boolean).join(' · ');
        box.append(widgetRow({
          icon: 'apps/studio',
          title: p.title || w('untitled', null, 'Untitled'),
          subtitle: sub,
          className: 'studio-w-row',
          onClick: () => ctx.open({ project: p.id }),
        }));
      }
    }

    function renderCard() {
      const card = el('div', 'studio-w-render');
      const btn = widgetAction({ icon: playing ? 'ui/pause' : 'ui/play', label: playLabel(), onClick: () => void togglePlay() });
      if (fetching) btn.classList.add('is-busy');
      card.append(btn);
      const text = el('div', 'studio-w-render-text');
      text.append(el('span', 'studio-w-render-eyebrow', w('lastRender', null, 'Last render')));
      text.append(el('span', 'studio-w-render-name', renderName(render)));
      const when = render.modified ? ago(new Date(Number(render.modified) * 1000)) : '';
      meter = widgetMeter(0);
      timeLabel = el('span', 'studio-w-render-time', when);
      text.append(meter, timeLabel);
      card.append(text);
      progress();
      if (!audio && timeLabel) timeLabel.textContent = when;
      return card;
    }

    function draw() {
      if (dead) return;
      root.textContent = '';
      meter = null;
      timeLabel = null;
      root.dataset.size = `${size.w}x${size.h}`;
      const wide = size.w >= 4;
      let trailing = null;
      if (render && !wide && loaded && !failed) {
        trailing = iconButton({ icon: playing ? 'ui/pause' : 'ui/play', label: playLabel(), className: 'studio-w-mini', onClick: (e) => { e?.stopPropagation?.(); void togglePlay(); } });
      }
      root.append(widgetHead({ icon: 'apps/studio', label: w('title', null, 'Studio'), trailing }));
      if (!loaded) return;
      if (failed || !list.length) {
        root.append(widgetEmpty({
          icon: 'apps/studio',
          text: failed ? w('unavailable', null, 'Studio not available') : w('empty', null, 'No projects yet'),
          action: failed ? null : { label: w('open', null, 'Open Studio'), onClick: () => ctx.open() },
        }));
        return;
      }
      const body = el('div', 'studio-w-body');
      if (wide && render) {
        body.classList.add('has-render');
        body.append(renderCard());
      }
      const box = el('div', 'studio-w-list');
      rows(box, 6);
      body.append(box);
      root.append(body);
      fitRows(box);
    }

    function tick() {
      clearTimeout(timer);
      void load();
      timer = setTimeout(tick, REFRESH_MS);
    }

    const onAgent = (e) => {
      if ((e.detail || []).some((a) => /^studio_/.test(a?.action || '')) && ctx.visible()) void load();
    };
    window.addEventListener('agent:actions', onAgent);
    const off = ctx.onVisible((on) => { if (on) tick(); else clearTimeout(timer); });
    draw();
    if (ctx.visible()) tick(); else void load();

    return {
      resize(next) { size = next; draw(); },
      unmount() {
        dead = true;
        gen += 1;
        clearTimeout(timer);
        timer = 0;
        off();
        window.removeEventListener('agent:actions', onAgent);
        stopAudio();
      },
    };
  },
};

export default { projects };
