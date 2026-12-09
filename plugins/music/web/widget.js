/**
 * widget.js — the Music plugin's desktop widget, "Now playing" (see
 * docs/window.md, Widget, and web/js/widgets/widgetHost.js for the contract).
 *
 * Sizes: 1x1 the cover with play/pause; 2x2 the cover full-bleed with the
 * title and play; 4x2 cover, title, artist (or the station and its ICY
 * title), progress, previous/play/next and the favourite star; 4x4 the same
 * with the next tracks of the queue (a station, or an empty queue, draws the
 * cover full-bleed instead).
 *
 * Playback lives in the Music window (plugin.js owns the <audio>). While it
 * is open the window publishes a snapshot on every render as the
 * `music:player` window event (the latest also on `window.__musicPlayer`,
 * `live: true`) and takes the widget's buttons as `music:command` events
 * (`{ command: 'toggle' | 'next' | 'previous' | 'favorite' }`). With the
 * window closed the widget shows what the window reported last
 * (GET /api/music/state, else the newest of GET /api/music/recent), and its
 * play, previous and next drive the plugin's own player without the window:
 * the widget loads the window's module (tiles.js `loadPluginModule`) and
 * calls its `widgetControl`, so the window opened later finds the same
 * player. A shell without `loadPluginModule` opens the window with
 * `{ resume: 'track' | 'station', track }` instead, as before.
 */
import { icon, iconButton, widgetHead, widgetMeter, widgetEmpty, widgetRow, widgetStylesheet } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t } from '../../js/i18n.js';

const m = (key, params, fallback) => t(`plugin.music.${key}`, params, fallback);
const w = (key, params, fallback) => m(`widget.${key}`, params, fallback);

async function get(path) {
  const res = await apiFetch(path);
  return res?.data ?? res;
}

function div(className, text) {
  const el = document.createElement('div');
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

/** The window's saved queue (ids, index), to show what comes next while it is closed. */
function savedQueue() {
  try {
    const q = JSON.parse(localStorage.getItem('music.queue') || 'null');
    return Array.isArray(q?.ids) ? q : null;
  } catch (_) { return null; }
}

/** What played last, from the server (the window is closed). */
async function loadSaved() {
  let st = await get('/api/music/state').catch(() => null);
  if (!st || st.kind === 'none' || (st.kind === 'track' && !st.track_id) || (st.kind === 'station' && !st.station)) {
    const recent = await get('/api/music/recent').catch(() => null);
    const tr = recent?.tracks?.[0];
    if (!tr) return null;
    st = {
      kind: 'track', track_id: tr.id, title: tr.title, artist: tr.artist, cover_url: tr.cover_url || null,
      position_s: 0, duration_s: (tr.duration_ms || 0) / 1000, favorite: !!tr.favorite,
    };
  }
  const snap = { ...st, live: false, playing: false, upcoming: [], at: Date.now() };
  if (snap.kind === 'track') {
    const q = savedQueue();
    const at = q ? q.ids.indexOf(snap.track_id) : -1;
    const next = at >= 0 ? q.ids.slice(at + 1, at + 4) : [];
    try {
      const ids = [snap.track_id, ...next];
      const data = await get(`/api/music/tracks?ids=${encodeURIComponent(ids.join(','))}`);
      const byId = new Map((data?.tracks || []).map((x) => [x.id, x]));
      const cur = byId.get(snap.track_id);
      if (cur) {
        snap.favorite = !!cur.favorite;
        snap.cover_url = snap.cover_url || cur.cover_url || null;
        if (!snap.duration_s) snap.duration_s = (cur.duration_ms || 0) / 1000;
      }
      snap.upcoming = next.map((id) => byId.get(id)).filter(Boolean)
        .map((x) => ({ id: x.id, title: x.title, artist: x.artist || '', cover_url: x.cover_url || null }));
    } catch (_) { /* the item alone */ }
  }
  return snap;
}

function liveSnapshot() {
  const s = window.__musicPlayer;
  return s?.live && s.kind !== 'none' ? s : null;
}

function position(s) {
  const dur = Number(s.duration_s) || 0;
  let pos = Number(s.position_s) || 0;
  if (s.live && s.playing) pos += (Date.now() - (s.at || Date.now())) / 1000;
  return dur > 0 ? Math.min(1, Math.max(0, pos / dur)) : 0;
}

function texts(s) {
  if (s.kind === 'station') {
    const title = s.title || s.station || '';
    const sub = s.title ? [s.artist, s.station].filter(Boolean).join(' · ') : w('radio', null, 'Radio');
    return { title, sub };
  }
  return { title: s.title || '', sub: s.artist || m('unknown.artist', null, 'Unknown artist') };
}

function art(s, className, iconSize) {
  const box = div(`music-w-art ${className || ''}`);
  const fallback = () => box.append(icon(s.kind === 'station' ? 'ui/broadcast' : 'ui/music', { size: iconSize }));
  if (s.cover_url) {
    const img = document.createElement('img');
    img.alt = '';
    img.src = s.cover_url;
    img.onerror = () => { img.remove(); box.classList.add('is-empty'); fallback(); };
    box.append(img);
  } else {
    box.classList.add('is-empty');
    fallback();
  }
  return box;
}

const nowPlaying = {
  mount(el, ctx) {
    widgetStylesheet(import.meta.url, 'music-widget-css');
    let size = ctx.size;
    let saved = null;
    let loaded = false;
    let loading = null;
    let key = '';
    let meter = null;
    let tick = 0;

    const current = () => liveSnapshot() || saved;

    function btn(name, label, className, onClick, disabled = false) {
      const b = iconButton({
        icon: name,
        label,
        className: `music-w-btn ${className}`,
        iconSize: className.includes('is-main') ? 20 : 16,
        onClick: (e) => { e.stopPropagation(); onClick(); },
        disabled,
      });
      return b;
    }

    async function command(name) {
      const s = current();
      if (!s) { ctx.open({}); return; }
      if (s.live) {
        window.dispatchEvent(new CustomEvent('music:command', { detail: { command: name } }));
        return;
      }
      // The window is closed: drive the plugin's own player without it.
      const mod = await import('../../js/tiles.js')
        .then((tiles) => tiles.loadPluginModule?.('music'))
        .catch(() => null);
      if (mod?.widgetControl) {
        await mod.widgetControl(name, { kind: s.kind, track: s.track_id || '' });
        return;
      }
      // A shell that cannot load it: play opens the window, which plays.
      if (name === 'toggle') ctx.open({ resume: s.kind === 'station' ? 'station' : 'track', track: s.track_id || '' });
    }

    async function toggleFavorite() {
      const s = current();
      if (!s) return;
      if (s.live) { command('favorite'); return; }
      if (s.kind !== 'track' || !s.track_id) return;
      const on = !s.favorite;
      try {
        await apiFetch('/api/music/favorites', { method: 'POST', body: JSON.stringify({ track_ids: [s.track_id], on }) });
        if (saved === s) { saved = { ...s, favorite: on }; draw(); }
      } catch (_) { /* unchanged */ }
    }

    function playBtn(s, className) {
      const label = s.playing ? m('action.pause', null, 'Pause') : m('action.play', null, 'Play');
      return btn(s.playing ? 'ui/pause' : 'ui/play', label, className, () => command('toggle'));
    }

    function favBtn(s) {
      const label = s.favorite ? m('action.unfavorite', null, 'Remove from favourites') : m('action.favorite', null, 'Favourite');
      const b = btn('ui/star', label, `music-w-fav${s.favorite ? ' is-on' : ''}`, () => void toggleFavorite());
      b.setAttribute('aria-pressed', String(!!s.favorite));
      return b;
    }

    function controls(s, { fav = true } = {}) {
      const row = div('music-w-controls');
      const track = s.kind === 'track';
      if (track) {
        row.append(btn('ui/skip-previous', m('action.previous', null, 'Previous'), 'is-soft', () => command('previous')));
      }
      row.append(playBtn(s, 'is-main'));
      if (track) {
        row.append(btn('ui/skip-next', m('action.next', null, 'Next'), 'is-soft', () => command('next')));
      }
      // A station's star needs the window (it saves the station itself).
      if (fav && (s.live || track)) {
        row.append(div('music-w-spacer'), favBtn(s));
      }
      return row;
    }

    function head(s) {
      const label = s.live ? w('nowPlaying', null, 'Now playing') : w('lastPlayed', null, 'Last played');
      return widgetHead({ icon: s.kind === 'station' ? 'ui/broadcast' : 'ui/music', label });
    }

    function textBlock(s) {
      const { title, sub } = texts(s);
      const box = div('music-w-text');
      const ti = div('music-w-title', title);
      ti.title = title;
      box.append(ti, div('music-w-sub', sub));
      return box;
    }

    function drawEmpty() {
      el.classList.remove('ui-widget--bleed');
      if (size.w < 2) {
        const b = btn('ui/music', w('open', null, 'Open Music'), 'is-main music-w-only', () => ctx.open({}));
        el.append(b);
        return;
      }
      el.append(widgetEmpty({
        icon: 'ui/music',
        text: size.h > 1 ? w('empty', null, 'Nothing played yet') : '',
        action: { label: w('open', null, 'Open Music'), onClick: () => ctx.open({}) },
      }));
    }

    function drawBleed(s, { full = false } = {}) {
      el.classList.add('ui-widget--bleed');
      el.append(art(s, 'is-bleed', size.w > 1 ? 40 : 24));
      if (size.w === 1) {
        el.append(playBtn(s, 'is-float'));
        return;
      }
      const scrim = div('ui-widget-scrim music-w-scrim');
      if (full) scrim.append(head(s));
      const line = div('music-w-scrim-row');
      line.append(textBlock(s));
      if (!full) line.append(playBtn(s, 'is-float'));
      scrim.append(line);
      if (full) {
        if (s.kind === 'track') {
          meter = widgetMeter(position(s));
          scrim.append(meter);
        }
        scrim.append(controls(s));
      }
      el.append(scrim);
    }

    function drawWide(s) {
      el.classList.remove('ui-widget--bleed');
      const top = div('music-w-top');
      const info = div('music-w-info');
      info.append(head(s), textBlock(s));
      const tall = size.h >= 4;
      if (s.kind === 'track') {
        meter = widgetMeter(position(s));
        if (!tall) info.append(meter);
      }
      info.append(controls(s));
      top.append(art(s, 'is-square', 32), info);
      el.append(top);
      if (!tall) return;
      if (meter) el.append(meter);
      el.append(widgetHead({ icon: 'ui/list-ordered', label: w('upNext', null, 'Up next') }));
      const list = div('music-w-queue');
      for (const x of s.upcoming.slice(0, 3)) {
        list.append(widgetRow({ art: x.cover_url, icon: 'ui/music', title: x.title, subtitle: x.artist }));
      }
      el.append(list);
    }

    function draw() {
      const s = current();
      const nextKey = JSON.stringify([size.w, size.h, loaded, s && [
        s.live, s.kind, s.playing, s.favorite, s.title, s.artist, s.station, s.cover_url, s.track_id,
        (s.upcoming || []).map((x) => x.id),
      ]]);
      if (nextKey === key) { updateMeter(); return; }
      key = nextKey;
      el.textContent = '';
      meter = null;
      el.classList.add('music-w');
      el.dataset.size = `${size.w}x${size.h}`;
      el.dataset.kind = s?.kind || 'none';
      if (!s) {
        if (loaded) drawEmpty();
        return;
      }
      if (size.w === 1 || (size.w === 2 && size.h === 2)) drawBleed(s);
      else if (size.h >= 4 && !(s.kind === 'track' && s.upcoming?.length)) drawBleed(s, { full: true });
      else drawWide(s);
      runTick();
    }

    function updateMeter() {
      const s = current();
      if (meter && s) meter.set(position(s));
    }

    function runTick() {
      window.clearInterval(tick);
      tick = 0;
      const s = current();
      if (meter && s?.live && s.playing && ctx.visible()) tick = window.setInterval(updateMeter, 1000);
    }

    function refresh() {
      if (liveSnapshot()) { draw(); return; }
      if (loading) return;
      loading = loadSaved().then((snap) => {
        saved = snap;
        loaded = true;
        loading = null;
        draw();
      }, () => { loaded = true; loading = null; draw(); });
    }

    const onPlayer = (e) => {
      if (e.detail && !e.detail.live) {
        // The window closed: what it reported last comes from the server.
        window.setTimeout(refresh, 800);
        return;
      }
      draw();
    };
    window.addEventListener('music:player', onPlayer);
    el.addEventListener('click', () => ctx.open({}));
    const off = ctx.onVisible((on) => { if (on) refresh(); else runTick(); });
    refresh();

    return {
      resize(next) { size = next; key = ''; draw(); },
      unmount() {
        window.clearInterval(tick);
        off();
        window.removeEventListener('music:player', onPlayer);
      },
    };
  },
};

export default { 'now-playing': nowPlaying };
