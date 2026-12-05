import { toolButton, toolbar, icon } from '../../ui/index.js';
import { apiFetch, getVoiceLang } from '../../js/api.js';
import { t, getLocale } from '../../js/i18n.js';
import { openContextMenu } from '../../js/contextMenu.js';
import { getTtsVoice, getTtsSpeed, getEffectiveTtsEngine } from '../../js/preferences.js';
import { ENGINE_DEFAULT_VOICE } from '../../js/voiceShared.js';
import {
  ttsLang, speechUnits, chunkUnits, unitAt, chunkOf, voiceAt, playbackRate, parseSpeed,
  speedChoices, formatSpeed, meaningfulAlt, mathSpeech, TTS_SLEEP_MINUTES,
} from './model.js';

/**
 * readaloud.js — the Reader's "read aloud" (audiobook) mode.
 *
 * The chapter on the page is cut into speech units (sentences, see
 * model.js `speechUnits`) straight from its DOM, so a unit's range is the
 * same `chapter:offset` the rest of the window uses. Units are grouped into
 * short chunks (one or two sentences) and each chunk is one POST /api/tts
 * with the desktop's voice choices (engine, voice and speed from Settings,
 * the book's language). The chunk being played and the two after it are
 * fetched ahead, never more than two requests at a time, so there is no gap
 * between sentences; stopping or jumping aborts what is in flight.
 *
 * The player's speed is applied as the audio's playback rate over the speed
 * the voice was synthesized at (the Settings speed), so a change is heard at
 * once without fetching again. The sentence being read is highlighted (CSS
 * Custom Highlight API, or a mark where it is missing) and kept in view: a
 * page turns when the voice passes it, scroll mode scrolls smoothly. The end
 * of a chapter loads the next one (prefetched from its HTML, so the voice
 * goes on without a pause). The Media Session API puts the book on the lock
 * screen and the media keys.
 *
 * Playback lives in the window: closing the Reader stops it.
 */

const HIGHLIGHT_NAME = 'reader-tts';
const AHEAD = 2;            // chunks fetched past the one playing
const MAX_INFLIGHT = 2;     // /api/tts requests at the same time
const STATUS_TTL = 30_000;  // how long a voice status answer is trusted
const BLOCK_TAGS = new Set(['P', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'DIV', 'SECTION', 'ARTICLE', 'ASIDE', 'FIGURE', 'FIGCAPTION', 'TD', 'TH', 'DT', 'DD', 'PRE', 'CAPTION', 'HEADER', 'FOOTER', 'NAV', 'TABLE', 'TR', 'UL', 'OL', 'DL', 'BODY', 'MAIN', 'CENTER', 'ADDRESS', 'HGROUP']);
const NOTE_BODY = '[data-epub-type*="footnote"],[data-epub-type*="endnote"],[data-epub-type*="rearnote"],[role="doc-footnote"],[role="doc-endnote"],[data-epub-type*="pagebreak"],[role="doc-pagebreak"]';
const NOTE_MARK = 'a[data-epub-type*="noteref"],[role="doc-noteref"],rt,rp';

let statusCache = null;

/** Whether the voice chosen in Settings can speak (GET /api/voice/status), cached briefly. */
export async function ttsAvailable(lang) {
  const engine = getEffectiveTtsEngine();
  const now = Date.now();
  if (statusCache && statusCache.engine === engine && now - statusCache.at < STATUS_TTL) return statusCache.ok;
  let ok = false;
  try {
    const s = await apiFetch(`/api/voice/status?lang=${encodeURIComponent(lang || getVoiceLang())}`);
    const status = s?.data && typeof s.data === 'object' && !('supertonic' in s) ? s.data : s;
    ok = engine === 'qwen' ? status?.qwen === 'ready' : status?.supertonic === 'ready';
  } catch (_) {
    ok = false;
  }
  statusCache = { engine, at: now, ok };
  return ok;
}

/**
 * The paragraphs of a chapter for `speechUnits`, from its DOM (`root` is the
 * page or a parsed copy of the chapter's HTML: both count the same
 * characters). Footnote markers are `skip` ranges, note bodies and page-break
 * labels are skipped whole, a meaningful image description becomes an `alt`
 * block (with `img`, the picture's index, to highlight it).
 */
export function chapterBlocks(root) {
  const blocks = [];
  if (!root) return blocks;
  const doc = root.ownerDocument || document;
  const walker = doc.createTreeWalker(root, 0x1 | 0x4); // elements and text
  let offset = 0;
  let cur = null;
  let imgIndex = -1;
  let math = null;         // the formula being walked: its text is said as `say`, once
  const blockOf = (node) => {
    let e = node.parentElement;
    while (e && e !== root && !BLOCK_TAGS.has(e.tagName)) e = e.parentElement;
    return e || root;
  };
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === 1) {
      if (String(n.tagName).toLowerCase() === 'math' && !(math && math.el.contains(n))) {
        // A short formula is said; a displayed one too long to say is
        // announced with one word; a long inline one is skipped.
        const say = mathSpeech(n.getAttribute('alttext') || '')
          || (n.getAttribute('display') === 'block' ? t('plugin.reader.tts.formula', null, 'formula') : '');
        math = { el: n, say, first: true };
      }
      if (n.tagName === 'IMG' || n.tagName === 'image') {
        imgIndex += 1;
        const alt = n.getAttribute('alt') || n.getAttribute('aria-label') || '';
        if (meaningfulAlt(alt) && !n.closest(NOTE_BODY)) {
          blocks.push({ start: offset, text: alt, alt: true, img: imgIndex });
          cur = null;
        }
      }
      continue;
    }
    const len = n.data.length;
    if (!len) continue;
    const el = n.parentElement;
    const block = blockOf(n);
    if (!cur || cur.el !== block) {
      cur = { el: block, start: offset, text: '', skip: [] };
      blocks.push(cur);
    }
    cur.text += n.data;
    if (math && !math.el.contains(n)) math = null;
    if (math) {
      // A formula: its glyphs and TeX annotation are not read; a short
      // formula is said once in their place (alttext), a long one skipped.
      cur.skip.push(math.first ? [offset, offset + len, math.say] : [offset, offset + len]);
      math.first = false;
      offset += len;
      continue;
    }
    const sup = el?.closest('sup');
    if (el && (el.closest(NOTE_BODY) || el.closest(NOTE_MARK) || (sup && sup.textContent.trim().length <= 4))) {
      const last = cur.skip[cur.skip.length - 1];
      if (last && last[1] === offset) last[1] = offset + len; else cur.skip.push([offset, offset + len]);
    }
    offset += len;
  }
  return blocks.map(({ el: _el, ...b }) => b);
}

/** A plan for one chapter: its units and chunks. */
function planFor(chapter, root, lang) {
  const units = speechUnits(chapterBlocks(root), lang);
  return { chapter, units, chunks: chunkUnits(units) };
}

/**
 * The read-aloud controller. `host` gives access to the window:
 * `book()`, `chapter()`, `chapterTitle()`, `chapterCount()`, `page()` (the
 * page element), `viewport()`, `paged()`, `pageIndex()`, `currentOffset()`,
 * `offsetVisible(offset)`, `showOffset(offset)`, `pointAt(offset)`,
 * `loadChapter(i, { offset })`, `fetchChapter(i)`, `scheduleSave()`,
 * `onChange()` (state changed: refresh the window's button).
 */
export function createReadAloud(host) {
  const audio = new Audio();
  audio.preload = 'auto';
  try { audio.preservesPitch = true; } catch (_) { /* old engine */ }

  let active = false;      // the player is open
  let playing = false;     // audio wanted (not paused by the user)
  let loading = false;     // waiting for a chunk
  let lang = 'en';
  let synthSpeed = 1;      // the speed chunks are synthesized at (Settings)
  let speed = null;        // the player's speed (null: the Settings speed)
  let plans = new Map();   // chapter -> plan
  let pos = { chapter: 0, chunk: 0 };
  let unit = -1;           // unit being spoken (index in the current plan)
  let voiceOffset = null;  // chapter offset the voice is at
  let cache = new Map();   // `${chapter}:${chunk}` -> { controller, promise, url, done }
  let playToken = 0;
  let navigating = false;  // the controller itself is loading a chapter
  let followPage = null;   // page / scroll position the voice last put on screen
  let lastFollow = 0;
  let sleepAt = 0;         // ms timestamp, 0 = off
  let sleepChapter = false;
  let sleepDue = false;
  let sleepTimer = 0;
  let failures = 0;
  let destroyed = false;

  /* ── Bar ─────────────────────────────────────────────────── */

  const el = document.createElement('div');
  el.className = 'reader-tts';
  el.hidden = true;
  const prevBtn = toolButton('ui/skip-previous', t('plugin.reader.tts.previous', null, 'Previous sentence'), () => prev());
  const playBtn = toolButton('ui/pause', t('plugin.reader.tts.pause', null, 'Pause'), () => toggle());
  playBtn.classList.add('reader-tts-play');
  const nextBtn = toolButton('ui/skip-next', t('plugin.reader.tts.next', null, 'Next sentence'), () => next());
  const speedBtn = toolButton('ui/metronome', t('plugin.reader.tts.speed', null, 'Speed'), (e) => openSpeedMenu(e.currentTarget));
  speedBtn.classList.add('reader-tts-speed');
  const speedOut = document.createElement('span');
  speedOut.className = 'reader-tts-readout';
  speedOut.setAttribute('aria-hidden', 'true');
  const sleepBtn = toolButton('ui/suspend', t('plugin.reader.tts.sleep', null, 'Sleep timer'), (e) => openSleepMenu(e.currentTarget));
  sleepBtn.classList.add('reader-tts-sleep');
  const closeBtn = toolButton('ui/close', t('plugin.reader.tts.close', null, 'Stop reading aloud'), () => stop());
  const spacer = document.createElement('span');
  spacer.className = 'reader-spacer';
  const bar = toolbar([prevBtn, playBtn, nextBtn, spacer, speedOut, speedBtn, sleepBtn, closeBtn], {
    className: 'reader-tts-bar',
    label: t('plugin.reader.tts.player', null, 'Read aloud'),
    compact: true,
  });
  el.appendChild(bar);

  function setIcon(btn, name) {
    btn.querySelector('.ui-icon')?.replaceWith(icon(name, { size: 16 }));
  }

  function currentSpeed() {
    return speed ?? synthSpeed;
  }

  function render() {
    el.hidden = !active;
    const label = playing
      ? t('plugin.reader.tts.pause', null, 'Pause')
      : t('plugin.reader.tts.play', null, 'Play');
    setIcon(playBtn, playing ? 'ui/pause' : 'ui/play');
    playBtn.setAttribute('aria-label', label);
    playBtn.title = label;
    el.classList.toggle('is-loading', loading && playing);
    playBtn.setAttribute('aria-busy', loading && playing ? 'true' : 'false');
    speedOut.textContent = formatSpeed(currentSpeed());
    const speedLabel = `${t('plugin.reader.tts.speed', null, 'Speed')} ${formatSpeed(currentSpeed())}`;
    speedBtn.setAttribute('aria-label', speedLabel);
    speedBtn.title = speedLabel;
    const sleeping = sleepAt > 0 || sleepChapter;
    sleepBtn.classList.toggle('is-active', sleeping);
    sleepBtn.setAttribute('aria-pressed', sleeping ? 'true' : 'false');
    let sleepLabel = t('plugin.reader.tts.sleep', null, 'Sleep timer');
    if (sleepChapter) sleepLabel = t('plugin.reader.tts.sleepChapterOn', null, 'Stops at the end of the chapter');
    else if (sleepAt) {
      const min = Math.max(1, Math.ceil((sleepAt - Date.now()) / 60000));
      sleepLabel = t('plugin.reader.tts.sleepLeft', { min }, `Stops in ${min} min`);
    }
    sleepBtn.setAttribute('aria-label', sleepLabel);
    sleepBtn.title = sleepLabel;
    updateMediaState();
    host.onChange?.();
  }

  /* ── Plans and fetching ──────────────────────────────────── */

  function plan(chapter = pos.chapter) {
    return plans.get(chapter) || null;
  }

  function planFromPage() {
    const p = planFor(host.chapter(), host.page(), lang);
    plans.set(p.chapter, p);
    return p;
  }

  /** The next chapter's plan, built from its HTML so the voice can carry on. */
  async function prepareNext(chapter) {
    const nextCh = chapter + 1;
    if (nextCh >= host.chapterCount() || plans.has(nextCh)) return;
    plans.set(nextCh, null); // pending
    try {
      const data = await host.fetchChapter(nextCh);
      if (destroyed || !active) return;
      const tpl = document.createElement('template');
      tpl.innerHTML = data?.html || '';
      plans.set(nextCh, planFor(nextCh, tpl.content, lang));
      pump();
    } catch (_) {
      plans.delete(nextCh);
    }
  }

  /** The `n` chunks from the current one on, across the chapter's end. */
  function upcoming(n) {
    const out = [];
    let ch = pos.chapter;
    let i = pos.chunk;
    let p = plans.get(ch);
    while (p && out.length < n) {
      if (i < p.chunks.length) { out.push({ chapter: ch, chunk: i, text: p.chunks[i].text }); i += 1; continue; }
      if (sleepChapter) break;
      ch += 1;
      i = 0;
      if (ch >= host.chapterCount()) break;
      p = plans.get(ch);
      if (p === undefined) { void prepareNext(ch - 1); break; }
    }
    return out;
  }

  function inflight() {
    let n = 0;
    for (const e of cache.values()) if (!e.done) n += 1;
    return n;
  }

  function request(item) {
    const key = `${item.chapter}:${item.chunk}`;
    let entry = cache.get(key);
    if (entry) return entry;
    const controller = new AbortController();
    const engine = getEffectiveTtsEngine();
    entry = { controller, url: null, done: false };
    entry.promise = apiFetch('/api/tts', {
      method: 'POST',
      body: JSON.stringify({
        text: item.text,
        lang,
        engine,
        voice: getTtsVoice(engine) || ENGINE_DEFAULT_VOICE[engine],
        speed: synthSpeed,
      }),
      responseType: 'blob',
      signal: controller.signal,
    }).then((blob) => {
      entry.url = URL.createObjectURL(blob);
      return entry.url;
    }).finally(() => {
      entry.done = true;
      if (!destroyed) queueMicrotask(pump);
    });
    entry.promise.catch(() => {});
    cache.set(key, entry);
    return entry;
  }

  /** Keep the current chunk and the next AHEAD fetched, MAX_INFLIGHT at a time. */
  function pump() {
    if (!active || destroyed) return;
    const want = upcoming(AHEAD + 1);
    for (const item of want) {
      if (cache.has(`${item.chapter}:${item.chunk}`)) continue;
      if (inflight() >= MAX_INFLIGHT) break;
      request(item);
    }
    // Drop audio left behind (a jump back, an old chapter).
    const keep = new Set(want.map((w) => `${w.chapter}:${w.chunk}`));
    for (const [key, e] of cache) {
      if (keep.has(key)) continue;
      dropEntry(key, e);
    }
    const last = want[want.length - 1];
    if (last && plan(last.chapter) && last.chunk >= plan(last.chapter).chunks.length - AHEAD) void prepareNext(last.chapter);
  }

  function dropEntry(key, e) {
    if (!e.done) e.controller.abort();
    if (e.url) URL.revokeObjectURL(e.url);
    cache.delete(key);
  }

  function clearCache() {
    for (const [key, e] of [...cache]) {
      if (!e.done) e.controller.abort();
      if (e.url) URL.revokeObjectURL(e.url);
      cache.delete(key);
    }
  }

  /* ── Playing ─────────────────────────────────────────────── */

  async function playCurrent() {
    const token = ++playToken;
    const p = plan();
    if (!p) return;
    if (pos.chunk >= p.chunks.length) { await chapterEnd(); return; }
    const chunk = p.chunks[pos.chunk];
    setUnit(chunk.from, chunk.start, { follow: true });
    if (!playing) { pump(); render(); return; }
    loading = true;
    render();
    pump();
    const item = { chapter: pos.chapter, chunk: pos.chunk, text: chunk.text };
    let url;
    try {
      url = await request(item).promise;
    } catch (e) {
      if (token !== playToken || !active) return;
      cache.delete(`${item.chapter}:${item.chunk}`);
      failures += 1;
      if (failures <= 1) { void playCurrent(); return; }
      failed();
      return;
    }
    if (token !== playToken || !active) return;
    failures = 0;
    loading = false;
    audio.src = url;
    audio.playbackRate = playbackRate(currentSpeed(), synthSpeed);
    render();
    if (!playing) return;
    try {
      await audio.play();
      // A src change resets the rate in some engines.
      audio.playbackRate = playbackRate(currentSpeed(), synthSpeed);
    } catch (e) {
      if (token !== playToken) return;
      // Autoplay refused (no gesture yet): wait for the user's Play.
      playing = false;
      render();
    }
  }

  function failed() {
    stop();
    window.dispatchEvent(new CustomEvent('app:toast', {
      detail: { message: t('plugin.reader.tts.failed', null, 'Reading aloud stopped: the voice did not answer'), type: 'error' },
    }));
  }

  function onEnded() {
    if (!active) return;
    const key = `${pos.chapter}:${pos.chunk}`;
    const e = cache.get(key);
    if (e) { if (e.url) URL.revokeObjectURL(e.url); cache.delete(key); }
    if (sleepDue) {
      sleepDue = false;
      sleepAt = 0;
      pos.chunk += 1;
      const p = plan();
      if (p && pos.chunk < p.chunks.length) setUnit(p.chunks[pos.chunk].from, p.chunks[pos.chunk].start);
      pause();
      return;
    }
    pos.chunk += 1;
    void playCurrent();
  }

  async function chapterEnd() {
    const nextCh = pos.chapter + 1;
    if (sleepChapter || nextCh >= host.chapterCount()) {
      sleepChapter = false;
      if (nextCh >= host.chapterCount()) { stop(); return; }
      // Stop at the chapter's end, ready to go on from the next one.
      await goChapter(nextCh);
      pause();
      return;
    }
    await goChapter(nextCh);
    if (active) void playCurrent();
  }

  async function goChapter(ch) {
    navigating = true;
    try { await host.loadChapter(ch, { offset: 0 }); } finally { navigating = false; }
    if (!active) return;
    if (host.chapter() !== ch) return;
    // The page's own plan (the same text the prefetch parsed).
    if (!plan(ch)) planFromPage();
    for (const k of [...plans.keys()]) if (k < ch) plans.delete(k);
    pos = { chapter: ch, chunk: 0 };
    updateMetadata();
  }

  /* ── Highlight and follow ────────────────────────────────── */

  function rangeFor(start, end) {
    const a = host.pointAt(start);
    const b = host.pointAt(end);
    if (!a || !b) return null;
    const r = document.createRange();
    try {
      r.setStart(a.node, Math.min(a.local, a.node.data.length));
      r.setEnd(b.node, Math.min(b.local, b.node.data.length));
    } catch (_) { return null; }
    return r;
  }

  function clearHighlight() {
    try { globalThis.CSS?.highlights?.delete(HIGHLIGHT_NAME); } catch (_) { /* none */ }
    const page = host.page();
    if (!page) return;
    for (const m of page.querySelectorAll('mark.reader-tts-mark')) {
      const parent = m.parentNode;
      while (m.firstChild) parent.insertBefore(m.firstChild, m);
      parent.removeChild(m);
      parent.normalize();
    }
    for (const i of page.querySelectorAll('.reader-tts-img')) i.classList.remove('reader-tts-img');
  }

  function paint(u) {
    clearHighlight();
    if (!u || host.chapter() !== pos.chapter) return;
    const page = host.page();
    if (u.alt) {
      const img = page?.querySelectorAll('img, image')[u.img ?? -1];
      img?.classList.add('reader-tts-img');
      return;
    }
    const range = rangeFor(u.start, u.end);
    if (!range) return;
    if (globalThis.CSS?.highlights && typeof globalThis.Highlight === 'function') {
      globalThis.CSS.highlights.set(HIGHLIGHT_NAME, new globalThis.Highlight(range));
      return;
    }
    // No Highlight API: wrap the sentence's text nodes in marks.
    const nodes = [];
    const walker = document.createTreeWalker(range.commonAncestorContainer.nodeType === 3 ? range.commonAncestorContainer.parentNode : range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (range.intersectsNode(n)) nodes.push(n);
    for (const n of nodes) {
      let node = n;
      const from = node === range.startContainer ? range.startOffset : 0;
      const to = node === range.endContainer ? range.endOffset : node.data.length;
      if (to <= from) continue;
      if (to < node.data.length) node.splitText(to);
      if (from > 0) node = node.splitText(from);
      const m = document.createElement('mark');
      m.className = 'reader-tts-mark';
      node.parentNode.insertBefore(m, node);
      m.appendChild(node);
    }
  }

  function setUnit(index, offset, { follow = false } = {}) {
    const p = plan();
    const u = p?.units[index];
    const changed = index !== unit;
    unit = index;
    voiceOffset = offset ?? u?.start ?? null;
    if (changed) {
      paint(u);
      host.scheduleSave();
      keepInView(u ? u.start : voiceOffset, true);
    } else if (follow) {
      keepInView(voiceOffset, false);
    }
  }

  function viewMark() {
    return host.paged() ? host.pageIndex() : Math.round(host.viewport()?.scrollTop || 0);
  }

  /**
   * Bring the voice's offset on screen. On a new sentence always; while a
   * sentence plays only if the user has not moved the page meanwhile (so a
   * look ahead is not snatched back mid-sentence).
   */
  function keepInView(offset, force) {
    if (offset == null || host.chapter() !== pos.chapter || !host.page()) return;
    if (!force && followPage != null && Math.abs(viewMark() - followPage) > (host.paged() ? 0 : 6)) return;
    if (host.paged()) {
      if (!host.offsetVisible(offset)) host.showOffset(offset);
      followPage = viewMark();
      return;
    }
    const vp = host.viewport();
    const u = plan()?.units[unit];
    const r = u && !u.alt ? rangeFor(u.start, Math.max(u.start + 1, u.end)) : rangeFor(offset, offset + 1);
    const rect = r?.getBoundingClientRect();
    if (!rect || !vp) return;
    const box = vp.getBoundingClientRect();
    const margin = Math.min(80, box.height * 0.15);
    if (rect.top < box.top + margin * 0.5 || rect.bottom > box.bottom - margin) {
      const top = Math.max(0, vp.scrollTop + rect.top - box.top - box.height * 0.3);
      vp.scrollTo({ top, behavior: 'smooth' });
      followPage = Math.round(top);
    } else {
      followPage = viewMark();
    }
  }

  function onTime() {
    if (!active || !audio.duration || !Number.isFinite(audio.duration)) return;
    const now = performance.now();
    if (now - lastFollow < 200) return;
    lastFollow = now;
    const p = plan();
    const chunk = p?.chunks[pos.chunk];
    if (!chunk) return;
    const v = voiceAt(chunk, p.units, audio.currentTime / audio.duration);
    setUnit(v.unit, v.offset, { follow: true });
  }

  audio.addEventListener('ended', onEnded);
  audio.addEventListener('timeupdate', onTime);
  audio.addEventListener('error', () => {
    if (!active || !audio.src) return;
    // A broken chunk: skip it rather than stop the book.
    onEnded();
  });

  /* ── Media Session ───────────────────────────────────────── */

  function mediaSession() {
    return typeof navigator !== 'undefined' && navigator.mediaSession ? navigator.mediaSession : null;
  }

  function updateMetadata() {
    const ms = mediaSession();
    const b = host.book();
    if (!ms || !b || typeof globalThis.MediaMetadata !== 'function') return;
    const artwork = [];
    if (b.cover_url) {
      try { artwork.push({ src: new URL(b.cover_url, location.href).href }); } catch (_) { /* relative */ }
    }
    try {
      ms.metadata = new globalThis.MediaMetadata({
        title: b.title || '',
        artist: (b.authors || []).join(', '),
        album: host.chapterTitle() || '',
        artwork,
      });
    } catch (_) { /* engine without artwork support */ }
  }

  function updateMediaState() {
    const ms = mediaSession();
    if (!ms) return;
    try { ms.playbackState = active ? (playing ? 'playing' : 'paused') : 'none'; } catch (_) { /* read-only */ }
  }

  const MEDIA_ACTIONS = {
    play: () => resume(),
    pause: () => pause(),
    stop: () => stop(),
    previoustrack: () => prev(),
    nexttrack: () => next(),
    seekbackward: () => prev(),
    seekforward: () => next(),
  };

  function bindMedia(on) {
    const ms = mediaSession();
    if (!ms) return;
    for (const [action, fn] of Object.entries(MEDIA_ACTIONS)) {
      try { ms.setActionHandler(action, on ? fn : null); } catch (_) { /* unsupported action */ }
    }
    if (!on) {
      try { ms.metadata = null; } catch (_) { /* none */ }
    }
  }

  /* ── Sleep timer ─────────────────────────────────────────── */

  function setSleep(value) {
    window.clearInterval(sleepTimer);
    sleepTimer = 0;
    sleepDue = false;
    sleepAt = 0;
    sleepChapter = false;
    if (value === 'chapter') sleepChapter = true;
    else {
      const min = Number(value);
      if (Number.isFinite(min) && min > 0) {
        sleepAt = Date.now() + Math.min(600, min) * 60000;
        sleepTimer = window.setInterval(() => {
          if (!sleepAt) return;
          if (Date.now() >= sleepAt) {
            window.clearInterval(sleepTimer);
            sleepTimer = 0;
            // Finish the sentence, then pause.
            if (playing && !audio.paused) sleepDue = true;
            else { sleepAt = 0; pause(); }
          }
          render();
        }, 15_000);
      }
    }
    render();
  }

  function openSleepMenu(anchor) {
    const r = anchor.getBoundingClientRect();
    const items = TTS_SLEEP_MINUTES.map((min) => ({
      type: 'item',
      label: t('plugin.reader.tts.sleepMinutes', { min }, `${min} minutes`),
      checked: false,
      onClick: () => setSleep(min),
    }));
    items.push({ type: 'item', label: t('plugin.reader.tts.sleepChapter', null, 'End of chapter'), checked: sleepChapter, onClick: () => setSleep('chapter') });
    if (sleepAt || sleepChapter) {
      items.push({ type: 'separator' });
      items.push({ type: 'item', label: t('plugin.reader.tts.sleepOff', null, 'Timer off'), onClick: () => setSleep(null) });
    }
    openContextMenu(items, r.left, r.top - 4);
  }

  function setSpeed(value) {
    const s = parseSpeed(value);
    if (s == null) return;
    speed = s;
    audio.playbackRate = playbackRate(currentSpeed(), synthSpeed);
    render();
  }

  function openSpeedMenu(anchor) {
    const r = anchor.getBoundingClientRect();
    const cur = currentSpeed();
    openContextMenu(speedChoices(synthSpeed).map((s) => ({
      type: 'item',
      label: formatSpeed(s),
      checked: Math.abs(s - cur) < 0.001,
      onClick: () => setSpeed(s),
    })), r.left, r.top - 4);
  }

  /* ── Public actions ──────────────────────────────────────── */

  /**
   * Start reading at `offset` of the chapter on the page (default: the first
   * character shown). Resolves false when the voice is not available.
   */
  async function start({ offset = null } = {}) {
    const b = host.book();
    if (!b || !host.page()) return false;
    lang = ttsLang(b.language, getVoiceLang() || getLocale());
    if (!active) {
      if (!(await ttsAvailable(lang))) return false;
      if (destroyed) return false;
    }
    synthSpeed = getTtsSpeed();
    const ch = host.chapter();
    clearCache();
    plans = new Map();
    const p = planFromPage();
    const at = offset ?? host.currentOffset();
    const ui = unitAt(p.units, at);
    pos = { chapter: ch, chunk: Math.max(0, chunkOf(p.chunks, ui)) };
    unit = -1;
    failures = 0;
    followPage = null;
    if (!active) {
      active = true;
      bindMedia(true);
    }
    playing = true;
    updateMetadata();
    render();
    if (!p.chunks.length) { await chapterEnd(); return true; }
    void playCurrent();
    return true;
  }

  function pause() {
    if (!active) return;
    playing = false;
    loading = false;
    try { audio.pause(); } catch (_) { /* none */ }
    host.scheduleSave();
    render();
  }

  function resume() {
    if (!active) return;
    playing = true;
    const key = `${pos.chapter}:${pos.chunk}`;
    const e = cache.get(key);
    if (e?.url && audio.src === e.url && audio.currentTime > 0 && !audio.ended) {
      render();
      audio.playbackRate = playbackRate(currentSpeed(), synthSpeed);
      audio.play().catch(() => { playing = false; render(); });
      return;
    }
    void playCurrent();
  }

  function toggle() {
    if (playing) pause(); else resume();
  }

  /** Jump to unit `index` of the current chapter. */
  function jumpUnit(index) {
    const p = plan();
    if (!p || !p.units.length) return;
    const i = Math.max(0, Math.min(p.units.length - 1, index));
    const c = chunkOf(p.chunks, i);
    try { audio.pause(); } catch (_) { /* none */ }
    // A jump into the middle of a two-sentence chunk starts that chunk.
    pos.chunk = Math.max(0, c);
    unit = -1;
    void playCurrent();
  }

  function next() {
    const p = plan();
    if (!p) return;
    const chunk = p.chunks[pos.chunk];
    const nextUnit = chunk ? chunk.to : unit + 1;
    if (nextUnit >= p.units.length) {
      try { audio.pause(); } catch (_) { /* none */ }
      pos.chunk = p.chunks.length;
      void playCurrent();
      return;
    }
    jumpUnit(nextUnit);
  }

  function prev() {
    const p = plan();
    if (!p) return;
    const chunk = p.chunks[pos.chunk];
    // Two seconds into a sentence, "previous" restarts it.
    if (chunk && audio.currentTime > 2) { jumpUnit(chunk.from); return; }
    const from = chunk ? chunk.from : unit;
    if (from <= 0 && pos.chapter > 0) {
      void (async () => {
        try { audio.pause(); } catch (_) { /* none */ }
        const ch = pos.chapter - 1;
        navigating = true;
        try { await host.loadChapter(ch, { offset: 0 }); } finally { navigating = false; }
        if (!active || host.chapter() !== ch) return;
        const pp = planFromPage();
        pos = { chapter: ch, chunk: Math.max(0, pp.chunks.length - 1) };
        unit = -1;
        updateMetadata();
        void playCurrent();
      })();
      return;
    }
    jumpUnit(from - 1);
  }

  /** Jump to the sentence at a chapter offset (a tap on the text). */
  function seek(offset) {
    if (!active) return;
    const p = plan(host.chapter()) || planFromPage();
    if (host.chapter() !== pos.chapter) {
      pos = { chapter: host.chapter(), chunk: 0 };
    }
    playing = true;
    jumpUnit(unitAt(p.units, offset));
  }

  function stop() {
    if (!active) return;
    const saveAt = voiceOffset;
    active = false;
    playing = false;
    loading = false;
    playToken += 1;
    try { audio.pause(); } catch (_) { /* none */ }
    audio.removeAttribute('src');
    try { audio.load(); } catch (_) { /* none */ }
    clearCache();
    clearHighlight();
    setSleep(null);
    bindMedia(false);
    plans = new Map();
    unit = -1;
    voiceOffset = null;
    render();
    if (saveAt != null && host.chapter() === pos.chapter) {
      // Leave the page where the voice was, and save it there.
      if (!host.offsetVisible(saveAt)) host.showOffset(saveAt);
      host.scheduleSave();
    }
  }

  /**
   * The page now shows chapter `i`. Called by the window after any chapter
   * load: a chapter the user opened while reading (contents, a link) moves
   * the voice there.
   */
  function chapterShown(i) {
    if (!active || navigating) return;
    if (i === pos.chapter) {
      // The same chapter re-rendered (highlights, layout): repaint.
      const p = plan();
      paint(p?.units[unit]);
      return;
    }
    plans = new Map();
    clearCache();
    const p = planFromPage();
    pos = { chapter: i, chunk: Math.max(0, chunkOf(p.chunks, unitAt(p.units, host.currentOffset()))) };
    unit = -1;
    updateMetadata();
    if (playing) void playCurrent(); else setUnit(p.chunks[pos.chunk]?.from ?? 0);
  }

  /** The page was re-laid out: the highlight's nodes may have changed. */
  function repaint() {
    if (!active) return;
    paint(plan()?.units[unit]);
  }

  /** The chapter offset the voice is at while reading (null when off or elsewhere). */
  function offset() {
    if (!active || voiceOffset == null || host.chapter() !== pos.chapter) return null;
    return voiceOffset;
  }

  function destroy() {
    stop();
    destroyed = true;
    audio.removeEventListener('ended', onEnded);
    audio.removeEventListener('timeupdate', onTime);
    el.remove();
  }

  return {
    el,
    start,
    stop,
    pause,
    resume,
    toggle,
    next,
    prev,
    seek,
    setSpeed,
    setSleep,
    chapterShown,
    repaint,
    offset,
    destroy,
    isActive: () => active,
    isPlaying: () => playing,
    state: () => ({ active, playing, loading, chapter: pos.chapter, chunk: pos.chunk, unit, offset: voiceOffset, speed: currentSpeed(), sleepAt, sleepChapter }),
  };
}
