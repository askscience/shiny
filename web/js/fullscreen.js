/**
 * fullscreen.js — real (browser) fullscreen for plugin windows.
 *
 * The window title bar's fullscreen button, the window/tray context menus,
 * Alt+Enter and the AI's `desktop_fullscreen` all come through here.
 * Fullscreening a window does three things:
 *
 *   1. Moves it into a brand-new workspace, so the fullscreen app is isolated
 *      from the desktop it came from (desktop.js owns that half). That
 *      workspace is sealed while the app is fullscreen: nothing may be moved
 *      into it and the app may not be moved out of it. Several windows can own
 *      a screen this way at once, one workspace each, and each workspace
 *      remembers where its window came from (`ws.home`) — so a window is handed
 *      back to the right place even after a reload.
 *   2. Gives the window the screen: the desktop's fullscreen state goes to it
 *      and the chrome of the workspace it owns steps aside (`body.fs-active`) —
 *      the top bar goes away (even with `autohide_bar` off, one fullscreen app
 *      owns the screen) and comes back from the top edge once the pointer
 *      insists there. While it is up, the window slides down by the bar's height
 *      so the app's own top bar is never covered. The window gives up its own
 *      title-bar stripe; its close/exit-fullscreen controls move into a glass
 *      bubble on the left of the top bar (fullscreenBubble.js), so the way out
 *      rides the same top-edge reveal as the rest of the chrome. The other bar
 *      positions keep their desktop-wide behaviour.
 *   3. Asks the browser for real fullscreen on the document. That request is the
 *      enhancement, never the effect: one that is refused (an AI action, a
 *      browser without the API) leaves the in-app fullscreen standing, and a
 *      window fullscreened while the document already is requests nothing at all
 *      — leaving and re-requesting is a race the browser always wins, which is
 *      how two fullscreen windows used to fight over the screen. Real fullscreen
 *      is only given up when the last fullscreen window leaves.
 *
 * Leaving fullscreen — the button again, Escape, or the browser's own exit —
 * hands the window back to the workspace it came from and drops the dedicated
 * one, so the desktop is exactly as it was. Escape ends the fullscreen of the
 * window on screen; the fullscreen windows of other workspaces keep theirs.
 *
 * This module also owns the desktop-wide chrome reveal (Settings → Appearance
 * → Top bar & voice bar): bar position top/left/right/bottom/center/split, plus an independent
 * autohide switch for the bar and the voice bar. That behaviour is not
 * fullscreen-only — it
 * governs the whole desktop. fullscreen.css owns the actual hiding.
 */
import {
  getFocus, getFullscreen, toggleFullscreen, clearFullscreen,
  isolateInNewWorkspace, restoreFromNewWorkspace, hasFullscreenWindow,
} from './desktop.js';
import { effectiveImmersive as getImmersive, applyImmersive, effectiveOrbPosition, orbIsAttached } from './preferences.js';
import { isPluginActive } from './activePlugins.js';

const EDGE_ZONE = 120;     // px from the edge that keeps the bar up once shown
const REVEAL_ZONE = 4;     // …but only the very edge summons it (nativeOccluders EDGE_STRIP)
const BAR_DWELL_MS = 700;  // the pointer must *stay* in the reveal zone this long
const ORB_ZONE = 200;      // px from the bottom edge that reveals the voice bar…
const ORB_HALF = 340;      // …within this many px either side of centre
const ENTER_HOLD_MS = 1600; // show the chrome briefly after entering

const body = document.body;

let browserFullscreen = false;  // the browser's last reported state (edge detection)
let ownExit = false;            // we asked the browser to leave; that exit is ours
let surfaceProvider = () => []; // active window names (set by tiles.js)
let initialized = false;
let immersive = null;           // cached chrome settings (bar pos + autohide)

let revealUntil = 0;            // timestamp: keep chrome up until then
let revealTimer = null;
let lastX = -1;
let lastY = -1;
/** The edge the pointer has insisted at: `bar` for a bar on one edge, `top`
 *  or `bottom` for a split bar's halves (each comes back on its own), '' for
 *  none. */
let edgeDwell = '';
let edgeDwellFor = '';          // the edge the running dwell timer is counting for
let edgeDwellTimer = null;

/** The chrome settings, cached: this runs on every pointer move. */
function immersiveCfg() {
  if (!immersive) immersive = getImmersive();
  return immersive;
}

/* ── Public state ───────────────────────────────────────────── */

/** True while the browser is actually in fullscreen. */
export function isAppFullscreen() {
  return !!(document.fullscreenElement || document.webkitFullscreenElement);
}

/** True when the document root itself owns the screen: there is no fullscreen
 *  request left to make (and a second one would be rejected). */
function documentIsFullscreen() {
  return (document.fullscreenElement || document.webkitFullscreenElement)
    === document.documentElement;
}

/** The window that owns the screen of the workspace on view, or null. The
 *  desktop's per-workspace fullscreen state is the truth; the browser's is only
 *  an enhancement, so this needs no session of its own. */
export function fullscreenWindow() {
  return getFullscreen();
}

export function setFullscreenSurfaceProvider(fn) {
  surfaceProvider = typeof fn === 'function' ? fn : () => [];
}

/* ── Enter / exit ───────────────────────────────────────────── */

function requestFullscreen(el) {
  const fn = el.requestFullscreen || el.webkitRequestFullscreen;
  if (!fn) return Promise.reject(new Error('Fullscreen is not supported'));
  try {
    const out = fn.call(el, { navigationUI: 'hide' });
    return out && typeof out.then === 'function' ? out : Promise.resolve();
  } catch (err) {
    return Promise.reject(err);
  }
}

function leaveFullscreen() {
  const fn = document.exitFullscreen || document.webkitExitFullscreen;
  if (!fn) return Promise.resolve();
  try {
    const out = fn.call(document);
    return out && typeof out.then === 'function' ? out : Promise.resolve();
  } catch (_) {
    return Promise.resolve();
  }
}

/** Tell the chrome — and the fullscreen bubble — that the state changed.
 *  `fullscreen` is the browser's state, `plugin` the window on screen's. */
function announce() {
  window.dispatchEvent(new CustomEvent('fullscreen:change', {
    detail: { fullscreen: isAppFullscreen(), plugin: fullscreenWindow() },
  }));
}

/**
 * The chrome takeover follows the window that owns the workspace on view — never
 * the browser's answer, which is only an enhancement. Switching to a workspace
 * with no fullscreen window gives the desktop its chrome back.
 */
function syncFullscreenChrome() {
  body.classList.toggle('fs-active', !!getFullscreen());
  if (!getFullscreen()) body.classList.remove('fs-media');
  evalReveal();
}

export function enterWindowFullscreen(name) {
  if (!name) return false;
  if (getFullscreen() === name) return true; // already owns this screen

  // A brand-new workspace for the fullscreen app, whose record doubles as the
  // in-app fullscreen state. On a vertical phone screen there is no workspace
  // system to isolate in, so the window simply fills the single column.
  if (!isolateInNewWorkspace(name)) toggleFullscreen(name, true);
  syncFullscreenChrome();
  // The state is already live: show the top-bar bubble now, before the browser
  // transition (or its refusal) round-trips through an event.
  announce();
  holdReveal(ENTER_HOLD_MS);
  nudgeResize();

  // Ask the browser for the real thing — but only when it does not have it
  // already. A window fullscreened while the document is fullscreen needs no
  // request at all, and leaving to re-request is a race the browser always wins:
  // the exit lands after the request, which is how two fullscreen windows ended
  // up fighting over the screen. Must be called synchronously from the user
  // gesture; a rejection is not an error — the in-app fullscreen stands.
  if (!documentIsFullscreen()) {
    requestFullscreen(document.documentElement).catch(() => announce());
  }
  return true;
}

export function exitWindowFullscreen() {
  const name = getFullscreen();
  if (!name) return false;
  // Hand the workspace back (a phone has none to hand back).
  if (!restoreFromNewWorkspace(name)) clearFullscreen();
  syncFullscreenChrome();
  dismissChrome();
  // Real fullscreen is only given up when the last fullscreen window leaves, so
  // exiting one of several never drops another window's screen. `ownExit` marks
  // the event that follows as ours: it must never touch a window fullscreened in
  // the meantime (see `onFullscreenChange`).
  if (!hasFullscreenWindow() && isAppFullscreen()) {
    ownExit = true;
    void leaveFullscreen();
  }
  announce();
  nudgeResize();
  return true;
}

/** Toggle fullscreen for a window. Defaults to the focused one and falls back to
 *  the first open window, matching the old Alt+Enter. */
export function toggleWindowFullscreen(name) {
  if (name == null) name = getFocus() || surfaceProvider()[0] || null;
  if (!name) return false;
  if (getFullscreen() === name) return exitWindowFullscreen(), false;
  return enterWindowFullscreen(name);
}

export function toggleWindowFullscreenActive() {
  return toggleWindowFullscreen(getFocus() || surfaceProvider()[0] || null);
}

/* ── Chrome reveal (pointer at the docking edge / bottom centre) ── */

/** `fs-top` shows the bar (the top half of a split one), `fs-dock` the split
 *  bar's bottom dock, `fs-orb` a voice bar holding its own edge. */
function setReveal(top, orb, dock = top) {
  body.classList.toggle('fs-top', !!top);
  body.classList.toggle('fs-dock', !!dock);
  body.classList.toggle('fs-orb', !!orb);
}

/* ── Intellihide: the bar steps away only while a window covers it ── */

/** The box a bar piece takes when it is shown: its children's rects with the
 *  slide-away transform of `root` taken back out, so a hidden bar measures
 *  where it would come back. Null when nothing in it is laid out. */
function homeRect(root) {
  if (!root) return null;
  let box = null;
  for (const el of root.children) {
    if (el.classList.contains('hidden')) continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    box = box
      ? { l: Math.min(box.l, r.left), t: Math.min(box.t, r.top), r: Math.max(box.r, r.right), b: Math.max(box.b, r.bottom) }
      : { l: r.left, t: r.top, r: r.right, b: r.bottom };
  }
  if (!box) return null;
  // The `transform` slide applies after the bar's `scale`, so it moves the
  // box by the translation times that scale.
  const style = getComputedStyle(root);
  const m = style.transform && style.transform !== 'none' ? new DOMMatrixReadOnly(style.transform) : null;
  const k = Number.parseFloat(style.scale) || 1;
  const dx = m ? m.m41 * k : 0;
  const dy = m ? m.m42 * k : 0;
  return { l: box.l - dx, t: box.t - dy, r: box.r - dx, b: box.b - dy };
}

/** The windows on screen: laid out, not hidden, on the workspace on view. */
function windowRects() {
  const out = [];
  for (const tile of document.querySelectorAll('#tile-grid .tile')) {
    if (tile.classList.contains('hidden')) continue;
    const r = tile.getBoundingClientRect();
    if (r.width && r.height) out.push(r);
  }
  return out;
}

/** A small margin, so a window touching the bar counts as covering it. */
const COVER_SLACK = 4;

function covers(rects, box) {
  if (!box) return false;
  return rects.some((r) => r.left < box.r + COVER_SLACK && r.right > box.l - COVER_SLACK
    && r.top < box.b + COVER_SLACK && r.bottom > box.t - COVER_SLACK);
}

/** Which halves of the bar a window covers right now: the bar's own pieces
 *  (rail, workspaces, bubble) and, on a split bar, the dock with its voice bar. */
function coveredBars(cfg) {
  const rects = windowRects();
  if (!rects.length) return { top: false, dock: false };
  const header = homeRect(document.getElementById('hud-header'));
  const dock = cfg.bar_position === 'split' ? homeRect(document.getElementById('hud-dock')) : null;
  return { top: covers(rects, header), dock: covers(rects, dock) };
}

/** The hiding mode of each half: a split bar's bottom dock has its own,
 *  every other position is one bar with one mode. */
function hideModes(cfg) {
  return {
    top: cfg.bar_hide,
    dock: cfg.bar_position === 'split' ? cfg.dock_hide : cfg.bar_hide,
  };
}

/** Re-check what covers the bar when windows move, open, close or resize —
 *  once per frame at most, and only while one half uses intellihide. */
let coverFrame = 0;
let coverSettle = null;
/** Longer than a window's animation, short enough to feel at once. */
const COVER_SETTLE_MS = 700;
function scheduleCoverCheck() {
  const modes = hideModes(immersiveCfg());
  if (modes.top !== 'intelli' && modes.dock !== 'intelli') return;
  // …and once more when the layout has come to rest (see initFullscreen).
  clearTimeout(coverSettle);
  coverSettle = setTimeout(evalReveal, COVER_SETTLE_MS);
  if (coverFrame) return;
  coverFrame = requestAnimationFrame(() => {
    coverFrame = 0;
    evalReveal();
  });
}

/**
 * How much of the bottom edge is already spoken for by the voice bar: reaching
 * the bar that is *there* is reaching the edge, so the strip starts at its top
 * instead of at the screen's. Zero unless the voice bar shares that edge.
 */
function bottomVoiceBarGap(cfg) {
  const onBottom = effectiveOrbPosition(cfg).startsWith('bottom')
    || (orbIsAttached(cfg) && cfg.bar_position === 'bottom');
  if (!onBottom) return 0;
  const rect = document.getElementById('sphere-container')?.getBoundingClientRect();
  if (!rect || !rect.height) return 0;
  return Math.max(0, window.innerHeight - rect.top);
}

/**
 * The narrow strip along the edge the bar docks to. Only reaching this close
 * summons the bar: a plugin window's own top bar lives at the very top of a
 * fullscreen app, so resting on its buttons must not be enough. The pointer has
 * to insist here (see [`armEdgeDwell`]) before the chrome comes back. At the
 * bottom the strip covers the voice bar too — it sits on that edge, and the
 * pointer lands on it long before it reaches the screen's last pixels.
 */
function barRevealProximity() {
  return barEdgeWithin(REVEAL_ZONE);
}

/**
 * Which edge the pointer is within `zone` of: `bar` for a bar on one edge,
 * `top` or `bottom` for a split bar (each edge brings back only its own
 * half), '' when it is not near one.
 */
function barEdgeWithin(zone) {
  const cfg = immersiveCfg();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (lastX < 0 || lastY < 0) return '';
  const near = (hit) => (hit ? 'bar' : '');
  if (cfg.bar_position === 'left') return near(lastX <= zone);
  if (cfg.bar_position === 'right') return near(vw - lastX <= zone);
  if (cfg.bar_position === 'bottom') return near(vh - lastY <= zone + bottomVoiceBarGap(cfg));
  if (cfg.bar_position === 'split') {
    if (lastY <= zone) return 'top';
    // A video in its own fullscreen keeps its controls: the dock stays away.
    if (body.classList.contains('fs-media')) return '';
    return vh - lastY <= zone ? 'bottom' : '';
  }
  return near(lastY <= zone);
}

/**
 * The wider band along the same edge that keeps a *shown* bar up, so the user
 * can move from the edge onto the bar itself (and a little past it) without the
 * chrome vanishing mid-reach.
 */
function barKeepProximity() {
  return barEdgeWithin(EDGE_ZONE);
}

/**
 * Arm, or cancel, the dwell timer. The bar only appears after the pointer has
 * insisted in the reveal strip for [`BAR_DWELL_MS`]; leaving the wider keep band
 * forgets the insistence entirely, so brushing the top while reaching for a
 * window's own toolbar never summons the chrome.
 */
function armEdgeDwell(atEdge, nearEdge) {
  // Leaving the band, or crossing to the other half's edge, forgets it.
  const moved = (edgeDwell && edgeDwell !== nearEdge) || (edgeDwellTimer && edgeDwellFor !== nearEdge);
  if (!nearEdge || moved) {
    clearTimeout(edgeDwellTimer);
    edgeDwellTimer = null;
    edgeDwellFor = '';
    if (edgeDwell) {
      edgeDwell = '';
      evalReveal();
    }
    if (!nearEdge) return;
  }
  if (edgeDwell || edgeDwellTimer) return; // already up, or already counting down
  if (atEdge !== nearEdge) return;         // in the band, but not at the very edge
  edgeDwellFor = nearEdge;
  edgeDwellTimer = setTimeout(() => {
    edgeDwellTimer = null;
    edgeDwell = edgeDwellFor;
    edgeDwellFor = '';
    evalReveal();
  }, BAR_DWELL_MS);
}

/**
 * The bar and the voice bar hide and reveal on the whole desktop, not only in
 * fullscreen — the immersion settings are desktop-wide. Each piece is
 * independent, so an always-on bar can sit next to an autohiding voice bar —
 * except a voice bar riding the top bar's row: that one is part of the bar and
 * hides and reveals with it.
 *
 * The bar only reveals once the pointer has insisted at its docking edge
 * (`edgeDwell`), so brushing past the top while reaching for a window's own
 * toolbar does not summon it. A fullscreen window still overrides the bar's
 * autohide whatever edge it docks to — top or bottom — because the app owns the
 * screen while it is fullscreen, so the bar is away until the pointer insists
 * at that edge however the setting reads. The window rides the same reveal:
 * fullscreen.css shifts it down by the bar's height so the chrome never covers
 * it.
 */
function evalReveal() {
  const cfg = immersiveCfg();
  const held = Date.now() < revealUntil;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const fsActive = body.classList.contains('fs-active');

  // The bar comes back from whichever edge it docks to — only after the
  // pointer has insisted there (or when held up around entering fullscreen).
  // A split bar's halves each answer only to their own edge.
  const nearTop = edgeDwell === 'bar' || edgeDwell === 'top';
  const nearDock = edgeDwell === 'bar' || edgeDwell === 'bottom';

  // The voice bar keeps its own hot zone only on the edge it holds alone; a
  // free bar docks to a corner of the bottom strip.
  const orbPos = effectiveOrbPosition(cfg);
  const attached = orbIsAttached(cfg);
  const nearOrb = lastY >= 0 && lastY >= vh - ORB_ZONE
    && (orbPos === 'bottom-left'
      ? lastX >= 0 && lastX <= ORB_HALF
      : orbPos === 'bottom-right'
        ? lastX >= 0 && vw - lastX <= ORB_HALF
        : Math.abs(lastX - vw / 2) <= ORB_HALF);

  // A fullscreen window hides the bar of its workspace no matter what the
  // desktop-wide autohide preference says — at every edge it can dock to.
  // Otherwise each half follows its own mode (a split bar's dock has one of
  // its own): intellihide keeps a half up while no window covers it.
  const modes = hideModes(cfg);
  const covered = !fsActive && (modes.top === 'intelli' || modes.dock === 'intelli')
    ? coveredBars(cfg)
    : { top: false, dock: false };
  const shown = (mode, isCovered, near) => {
    const summoned = held || near;
    if (fsActive) return summoned;
    if (mode === 'auto') return summoned;
    if (mode === 'intelli') return summoned || !isCovered;
    return true;
  };
  const showBar = shown(modes.top, covered.top, nearTop);
  // A page's own fullscreen (a video) never brings the dock up: reaching for
  // the player's controls at the bottom must not shrink the video.
  const showDock = !body.classList.contains('fs-media') && shown(modes.dock, covered.dock, nearDock);
  // The voice bar riding the bar goes with the half that carries it.
  const orbWithBar = cfg.bar_position === 'split' ? showDock : showBar;
  setReveal(showBar, attached ? orbWithBar : (!cfg.autohide_orb || held || nearOrb), showDock);
}

function holdReveal(ms) {
  revealUntil = Date.now() + ms;
  evalReveal();
  clearTimeout(revealTimer);
  revealTimer = setTimeout(() => {
    revealUntil = 0;
    evalReveal();
  }, ms + 40);
}

function dismissChrome() {
  clearTimeout(revealTimer);
  revealUntil = 0;
  clearTimeout(edgeDwellTimer);
  edgeDwellTimer = null;
  edgeDwellFor = '';
  edgeDwell = '';
  body.classList.remove('fs-top', 'fs-orb');
  // A bar/voice bar the user pinned open must not be dismissed with the rest.
  evalReveal();
}

function onPointerMove(e) {
  // Touch/pen have no hover: fullscreen.css keeps the chrome visible there.
  if (e.pointerType === 'touch') return;
  lastX = e.clientX;
  lastY = e.clientY;
  armEdgeDwell(barRevealProximity(), barKeepProximity());
  evalReveal();
}

/**
 * The pointer left this document without a last move to read: it went onto a
 * web app's iframe (`relatedTarget` is the frame) or onto a Browser page, a
 * native view the shell draws above the app that sends the app no pointer
 * events at all (`relatedTarget` is null). The last position is then stale —
 * it was taken on the way out, often still inside the band that keeps the bar
 * up — so the bar would stay stuck over the app. Treat the pointer as gone:
 * the chrome steps away, and the edge (a mask hole over a native page, see
 * nativeOccluders.js) brings it back.
 */
function onPointerOut(e) {
  if (e.pointerType === 'touch') return;
  const to = e.relatedTarget;
  if (to && to.tagName !== 'IFRAME') return;
  pointerGone();
}

/**
 * The pointer over a Browser page: the shell says where it is a few times a
 * second (`native:pointer`, client pixels), since the page sends this
 * document nothing, not always even a last `pointerout` on the way there.
 * Read like a move of our own, so a bar brought up from the edge steps away
 * once the pointer is off it and stays while it rests there.
 */
function onNativePointer(e) {
  const at = e.detail;
  if (!at || !Number.isFinite(at.x) || !Number.isFinite(at.y)) {
    pointerGone();
    return;
  }
  lastX = at.x;
  lastY = at.y;
  armEdgeDwell(barRevealProximity(), barKeepProximity());
  evalReveal();
}

/** The pointer is over something that sends this document no events. */
function pointerGone() {
  lastX = -1;
  lastY = -1;
  armEdgeDwell('', '');
  evalReveal();
}

/* ── Browser fullscreen state ───────────────────────────────── */

function onFullscreenChange() {
  const on = isAppFullscreen();
  // Browsers fire the prefixed and the standard event for one transition (and may
  // repeat it): only a real edge is a change, or the trailing event would act on
  // a window fullscreened in the meantime.
  if (on === browserFullscreen) return;
  browserFullscreen = on;
  body.classList.toggle('fullscreen-active', on);

  if (on) {
    ownExit = false; // the document is fullscreen again: a pending exit is moot
    announce();
    holdReveal(ENTER_HOLD_MS);
    nudgeResize();
    return;
  }

  // The browser left fullscreen: Escape, the browser's own chrome, or our exit.
  const mine = ownExit;
  ownExit = false;
  if (mine) {
    // Already handled at the moment we asked, and a new window may own the
    // screen by now — that one keeps its chrome.
    if (!hasFullscreenWindow()) dismissChrome();
  } else if (fullscreenWindow()) {
    // Escape: the window on screen gives up its screen. The fullscreen windows of
    // other workspaces keep theirs — they never depended on the browser.
    exitWindowFullscreen();
  } else {
    dismissChrome();
  }
  announce();
  nudgeResize();
}

/** A full-bleed window changes the map's box; Leaflet needs an invalidateSize. */
function nudgeResize() {
  window.dispatchEvent(new Event('map:resize'));
  requestAnimationFrame(() => window.dispatchEvent(new Event('map:resize')));
  setTimeout(() => window.dispatchEvent(new Event('map:resize')), 220);
}

export function initFullscreen() {
  if (initialized) return;
  initialized = true;
  // Publish the immersion settings (bar position + autohide) to :root before
  // the first reveal is ever evaluated.
  applyImmersive();
  immersive = getImmersive();
  browserFullscreen = isAppFullscreen();
  // `fullscreenchange` is standard; the webkit alias covers older Safari.
  document.addEventListener('fullscreenchange', onFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onFullscreenChange);
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  document.addEventListener('pointerout', onPointerOut, { passive: true });
  window.addEventListener('native:pointer', onNativePointer);
  window.addEventListener('resize', evalReveal);
  // Intellihide follows the windows: opening, closing, moving and resizing
  // one all touch the grid's subtree (inline geometry, classes, children).
  const grid = document.getElementById('tile-grid');
  if (grid && typeof MutationObserver === 'function') {
    new MutationObserver(scheduleCoverCheck).observe(grid, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['style', 'class'],
    });
  }
  window.addEventListener('windows:changed', scheduleCoverCheck);
  // A window opens, closes and tiles with an animation: no mutation marks its
  // end, and a check taken on the way finds the window not yet over the bar,
  // which would leave the bar up over it for good. Look again once it rests.
  if (grid) {
    grid.addEventListener('transitionend', scheduleCoverCheck);
    grid.addEventListener('animationend', scheduleCoverCheck);
  }
  // Alt+Enter lives in desktop.js; it only announces the gesture.
  window.addEventListener('app:fullscreen-toggle', () => toggleWindowFullscreenActive());
  // The AI's `desktop_fullscreen` asks for exactly what the window button does,
  // so the AI and the user can never disagree about what fullscreen means. The
  // request may lack the gesture the browser wants — the state does not depend
  // on the browser's answer.
  window.addEventListener('app:fullscreen-window', (e) => {
    const { name, on, media } = e.detail || {};
    if (!name) return;
    if (on === false) {
      body.classList.remove('fs-media');
      if (fullscreenWindow() === name) exitWindowFullscreen();
    } else {
      // `media`: the window went fullscreen for a page's own fullscreen (a
      // video player's button). Only the top bar comes back then, over the
      // video's edge; the dock and its edge strip stay away.
      body.classList.toggle('fs-media', !!media);
      if (fullscreenWindow() !== name) enterWindowFullscreen(name);
      else evalReveal();
    }
  });
  // Settings changed (Settings page → Desktop): re-reveal under the new rules.
  window.addEventListener('desktop:immersive', (e) => {
    immersive = e.detail || getImmersive();
    evalReveal();
  });
  // Alt-tabbing away is not a hover: put the chrome back out of the way.
  window.addEventListener('blur', dismissChrome);
  // A workspace switch moves the takeover — and the bubble — to the window that
  // owns the screen there, or gives the desktop its chrome back.
  window.addEventListener('desktop:changed', () => {
    syncFullscreenChrome();
    announce();
    scheduleCoverCheck();
  });
  // A fullscreen app that gets deactivated (the tray, the Plugins page, the AI)
  // is gone: leaving fullscreen hands its workspace back rather than leaving
  // the desktop sealed around an empty screen. Closing the window instead goes
  // through closePluginWindow, which exits fullscreen itself; a dedicated
  // workspace whose window is deactivated off screen is dropped when the
  // windows are reconciled (desktop.js).
  window.addEventListener('plugins:changed', () => {
    const name = fullscreenWindow();
    if (name && !isPluginActive(name)) exitWindowFullscreen();
  });
  // The state restored from storage is live by now (tiles.js — and with it
  // initDesktop — runs first): take over the chrome for a workspace that came
  // back fullscreen, and hand the bubble its window.
  syncFullscreenChrome();
  announce();
  // Show the chrome briefly on load, so an autohidden bar/voice bar is not a
  // mystery the first time the desktop appears.
  holdReveal(2600);
}
