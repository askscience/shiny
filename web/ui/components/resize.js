/**
 * resizeHandle — drag the edge between two columns to resize the first.
 *
 * A window that lays its panes out in a CSS grid sizes a column with a
 * custom property (`grid-template-columns: var(--rail) …`). This adds a thin
 * vertical handle on the end edge of `pane`; dragging it sets `prop` on
 * `root` in px, clamped to `min`…`max`, and remembers it in localStorage
 * under `key` when one is given.
 *
 *   resizeHandle({ root: shell, pane: rail, prop: '--mail-rail', min: 160, max: 420, key: 'mail.rail' });
 *
 * The handle lives in `root` (absolutely placed over the edge, so a pane
 * that scrolls does not carry it away) and follows the edge as the layout
 * changes. It is hidden while `root` is a stacked paneStack and while
 * `pane` takes no room. Double-click puts the column back to its CSS width;
 * with focus, the arrow keys move it 16 px (role="separator").
 * `max` may be a function of the root's width, for a column that must
 * leave room for the next one. Returns `{ el, reset(), destroy() }`.
 */

import { t } from '../../js/i18n.js';

const STEP = 16;

function readStored(key) {
  if (!key) return null;
  try {
    const n = Number(localStorage.getItem(key));
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch (_) {
    return null;
  }
}

function store(key, value) {
  if (!key) return;
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(Math.round(value)));
  } catch (_) { /* private mode: not remembered */ }
}

export function resizeHandle({ root, pane, prop, min = 120, max = 640, key = null, label = null, onResize = null } = {}) {
  if (!root || !pane || !prop) throw new Error('resizeHandle needs root, pane and prop');
  if (getComputedStyle(root).position === 'static') root.style.position = 'relative';

  const el = document.createElement('div');
  el.className = 'ui-resize-handle';
  el.tabIndex = 0;
  el.setAttribute('role', 'separator');
  el.setAttribute('aria-orientation', 'vertical');
  el.setAttribute('aria-label', label || t('ui.resize', null, 'Resize'));
  if (pane.dataset.pane) el.dataset.for = pane.dataset.pane;
  root.appendChild(el);

  // Before the root is laid out (width 0) a function `max` means nothing yet.
  const limit = () => {
    const lim = typeof max === 'function' ? (root.clientWidth ? max(root.clientWidth) : Infinity) : max;
    return Number.isFinite(lim) || lim === Infinity ? lim : Infinity;
  };
  const clamp = (w) => Math.round(Math.max(min, Math.min(Math.max(min, limit()), w)));

  function apply(width, { save = true } = {}) {
    if (width == null) {
      root.style.removeProperty(prop);
    } else {
      root.style.setProperty(prop, `${clamp(width)}px`);
    }
    if (save) store(key, width == null ? null : clamp(width));
    place();
    onResize?.(width == null ? null : clamp(width));
  }

  function place() {
    const width = pane.offsetWidth;
    const hidden = !width || root.classList.contains('is-stacked');
    el.hidden = hidden;
    if (hidden) return;
    el.style.left = `${pane.offsetLeft + width}px`;
    el.setAttribute('aria-valuenow', String(Math.round(width)));
  }

  let start = null;
  function onDown(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    start = { x: e.clientX, width: pane.getBoundingClientRect().width };
    el.setPointerCapture(e.pointerId);
    el.classList.add('is-dragging');
    root.classList.add('ui-resizing');
  }
  function onMove(e) {
    if (!start) return;
    apply(start.width + (e.clientX - start.x), { save: false });
  }
  function onUp(e) {
    if (!start) return;
    start = null;
    try { el.releasePointerCapture(e.pointerId); } catch (_) { /* already released */ }
    el.classList.remove('is-dragging');
    root.classList.remove('ui-resizing');
    store(key, pane.getBoundingClientRect().width);
  }
  function onKey(e) {
    const dir = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    if (!dir) return;
    e.preventDefault();
    apply(pane.getBoundingClientRect().width + dir * STEP);
  }

  el.addEventListener('pointerdown', onDown);
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerup', onUp);
  el.addEventListener('pointercancel', onUp);
  el.addEventListener('dblclick', () => apply(null));
  el.addEventListener('keydown', onKey);

  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null;
  observer?.observe(root);
  observer?.observe(pane);
  // A class change (a column appearing, the stack folding) moves the edge
  // without resizing the root.
  const mutations = typeof MutationObserver === 'function' ? new MutationObserver(place) : null;
  mutations?.observe(root, { attributes: true, attributeFilter: ['class'] });

  const saved = readStored(key);
  if (saved) root.style.setProperty(prop, `${clamp(saved)}px`);
  requestAnimationFrame(place);

  return {
    el,
    reset: () => apply(null),
    destroy() {
      observer?.disconnect();
      mutations?.disconnect();
      el.remove();
    },
  };
}
