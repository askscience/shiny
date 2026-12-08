/**
 * nativeOccluders.js — core surfaces that must be cut out of a native page.
 *
 * The Browser plugin renders each page in a native WebEngine item in the
 * shell's scene (crates/liteaura), above the whole app webview. HTML can only stay
 * visible over a page when the plugin lists the surface's rect in
 * `liteaura:view:setMask`; otherwise the page paints over it.
 *
 * This module owns the core half of that list. The Browser adds its own
 * popovers and any higher floating window. Keep the selector in step with new
 * fixed chrome; the watcher only signals that the geometry may have changed.
 */

/** Core HTML surfaces that can be painted over a native page. */
export const NATIVE_OCCLUDER_SELECTOR = [
  // Shared popups and transient surfaces.
  '.ctx-menu',
  '.ui-hud-menu-popup:not(.hidden)',
  '.ui-select-menu',
  '.ui-modal:not(.hidden)',
  '.ui-sheet:not(.hidden)',
  '.ui-floating:not(.hidden)',
  '.ui-toast-container',
  '.ui-notification-container',
  // The Screenshot plugin's region and window picker covers the whole
  // screen, native pages included.
  '.shot-overlay',
  // Chat: the overlay itself is a transparent full-screen layer; only the
  // conversation panel is opaque and interactive.
  '#compose-mode:not(.hidden) .compose-conversation',
  // Fixed or modal desktop chrome. Persistent, non-modal overlays (the voice
  // bar, the artifact dock, insight cards, the voice transcript) stay out: a
  // mask hole disables page input, so only surfaces the user is actively
  // working in may take the page's pointer.
  '.hud-header-main',
  '#workspace-bar:not(.hidden)',
  '#fullscreen-bubble:not(.hidden)',
  '#keyboard-bar.visible',
  // Navigation and travel.
  '#nav-hud:not(.hidden) #nav-strip',
  '#nav-hud:not(.hidden) #nav-speed-chip',
  '#nav-puck:not(.hidden)',
  '#travel-panel:not(.hidden)',
  '#travel-panel-backdrop.visible',
  // Full-window artifact overlay.
  '#tile-overlay:not(.hidden)',
].join(', ');

/** Roots whose class/style changes move or reveal a hole. */
const WATCH_ROOTS = [
  '#compose-mode',
  '#keyboard-bar',
  '#nav-hud',
  '#nav-puck',
  '#travel-panel',
  '#travel-panel-backdrop',
  '#tile-overlay',
  '#fullscreen-bubble',
  '#workspace-bar',
  '.ui-modal',
  '.ui-sheet',
  '.ui-floating',
  '.ui-hud-menu-popup',
  '.ctx-menu',
  '.ui-select-menu',
  '.ui-toast-container',
  '.ui-notification-container',
].join(', ');

/** Thickness of the strip kept open along the edge a hidden bar comes back
 *  from: enough for the pointer resting at the screen's edge to reach the app. */
export const EDGE_STRIP = 4;

/**
 * The edges a hidden bar comes back from. A native page sends the app no
 * pointer events, so without a hole there the pointer could never insist at the
 * edge and the bar (autohide, intellihide, a fullscreen window) would stay away
 * for good. Each strip is a `{left, top, right, bottom}` rect; none while the
 * bar is up (its own rail is a hole then) or on a phone.
 */
export function hiddenBarEdges() {
  const root = document.documentElement;
  const body = document.body;
  if (!root || !body || root.dataset.phone === '1' || root.dataset.mobile === '1') return [];
  const fsActive = body.classList.contains('fs-active');
  const pos = root.dataset.barPos || 'top';
  // A split bar's bottom dock hides on its own terms (`data-autohide-dock`).
  const barHides = root.dataset.autohideBar === '1' || fsActive;
  // A page's own fullscreen (a video) keeps the dock away for good
  // (`fs-media`, fullscreen.js): no strip, so nothing cuts the bottom of it.
  const dockHides = pos === 'split' && !body.classList.contains('fs-media')
    && (root.dataset.autohideDock === '1' || fsActive);
  if (!barHides && !dockHides) return [];
  const w = window.innerWidth;
  const h = window.innerHeight;
  const strips = [];
  const top = { left: 0, top: 0, right: w, bottom: EDGE_STRIP };
  const bottom = { left: 0, top: h - EDGE_STRIP, right: w, bottom: h };
  if (barHides && !body.classList.contains('fs-top')) {
    if (pos === 'left') strips.push({ left: 0, top: 0, right: EDGE_STRIP, bottom: h });
    else if (pos === 'right') strips.push({ left: w - EDGE_STRIP, top: 0, right: w, bottom: h });
    else if (pos === 'bottom') strips.push(bottom);
    else strips.push(top);
  }
  if (dockHides && !body.classList.contains('fs-dock')) strips.push(bottom);
  return strips;
}

/**
 * The holes a page must show through, in the same client-pixel space as the
 * viewport rect the plugin sends with `setBounds`.
 */
export function nativeOccluderHoles(viewport) {
  if (!viewport) return [];
  const dpr = viewport.dpr || 1;
  const right = viewport.x + viewport.w;
  const bottom = viewport.y + viewport.h;
  const holes = [];
  for (const strip of hiddenBarEdges()) {
    const l = Math.max(strip.left, viewport.x);
    const t = Math.max(strip.top, viewport.y);
    const r = Math.min(strip.right, right);
    const b = Math.min(strip.bottom, bottom);
    if (r - l >= 1 && b - t >= 1) holes.push({ x: l, y: t, w: r - l, h: b - t, dpr, edge: true });
  }
  for (const el of document.querySelectorAll(NATIVE_OCCLUDER_SELECTOR)) {
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width < 1 || rect.height < 1) continue;
    if (rect.right <= viewport.x || rect.left >= right) continue;
    if (rect.bottom <= viewport.y || rect.top >= bottom) continue;
    holes.push({ x: rect.left, y: rect.top, w: rect.width, h: rect.height, dpr });
  }
  return holes;
}

/**
 * Call `onChange` when a core surface is added, removed, or toggles a visibility
 * class. The Browser uses it to refresh the mask at once instead of waiting for
 * the 1 s bounds fallback.
 */
export function watchNativeOccluders(onChange) {
  if (typeof MutationObserver !== 'function' || !document.body) return () => {};

  const observer = new MutationObserver(() => {
    attach();
    onChange();
  });
  const seen = new WeakSet();

  function attach() {
    for (const el of document.querySelectorAll(WATCH_ROOTS)) {
      if (seen.has(el)) continue;
      seen.add(el);
      observer.observe(el, { attributes: true, attributeFilter: ['class', 'style'] });
    }
  }

  attach();
  // Menus, modals, floating windows and feedback containers are appended
  // directly to <body>, so watching its children catches surfaces created
  // after the Browser window mounted. Its classes carry the bar's reveal
  // (`fs-top`, `fs-dock`, `fs-active`), which moves the bar's holes and the
  // edge strips; <html> carries the bar's settings.
  observer.observe(document.body, { childList: true, attributes: true, attributeFilter: ['class'] });
  if (document.documentElement) {
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-bar-pos', 'data-autohide-bar', 'data-autohide-dock'],
    });
  }
  // The bar slides in and out: its rect is only final once the slide ends.
  const settled = (e) => {
    if (e.target.closest?.('#hud-header, #hud-dock')) onChange();
  };
  document.addEventListener?.('transitionend', settled);
  return () => {
    observer.disconnect();
    document.removeEventListener?.('transitionend', settled);
  };
}
