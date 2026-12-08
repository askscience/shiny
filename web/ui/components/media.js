import { element } from './element.js';
import { icon } from '../icon.js';
import { toolButton } from './button.js';

/** Selectable artwork card. Prefix classes are optional domain layout hooks. */
export function mediaCard({ title, subtitle, src, position, duration, onClick, className = '', prefix = 'ui-media-card' } = {}) {
  const cell = element('div', `ui-media-card ${className}`);
  cell.setAttribute('role', 'button');
  cell.tabIndex = 0;
  const num = element('span', `${prefix}-num`, String(position ?? '').padStart(2, '0'));
  const art = element('span', `${prefix}-art`);
  if (src) {
    const img = document.createElement('img');
    img.src = src; img.alt = ''; img.loading = 'lazy';
    img.onerror = () => img.remove();
    art.appendChild(img);
  }
  if (duration) art.appendChild(element('span', `${prefix}-dur`, duration));
  const meta = element('span', `${prefix}-meta`);
  meta.appendChild(element('span', `${prefix}-name`, title));
  if (subtitle) meta.appendChild(element('span', `${prefix}-channel`, subtitle));
  cell.append(num, art, meta);
  cell.addEventListener('click', onClick);
  cell.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick?.(e); }
  });
  return cell;
}

/* ── Showcase home: hero banner, shelves and shelf cards ─────────────── */


function art(src, className, fallbackIcon) {
  const box = element('span', className);
  const fallback = () => { if (fallbackIcon) box.appendChild(icon(fallbackIcon, { size: 22 })); };
  if (src) {
    const img = document.createElement('img');
    img.src = src; img.alt = ''; img.loading = 'lazy'; img.decoding = 'async';
    img.onerror = () => { img.remove(); box.classList.add('is-empty'); fallback(); };
    box.appendChild(img);
  } else {
    box.classList.add('is-empty');
    fallback();
  }
  return box;
}

function activate(el, onClick) {
  if (!onClick) return;
  el.setAttribute('role', 'button');
  el.tabIndex = 0;
  el.addEventListener('click', (e) => { if (!e.target.closest('.ui-shelf-card-more')) onClick(e); });
  el.addEventListener('keydown', (e) => {
    if (e.target !== el) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick(e); }
  });
}

/**
 * The big banner on top of a media home. `items` rotate (dots, swipe-free:
 * the dots and an 8 s timer that pauses on hover, focus and reduced motion).
 * Each item: { image, cover, kicker, kickerIcon, title, meta, actions:
 * [{ label, icon, primary, onClick }] }. `image` fills the banner; with
 * `cover` (square artwork, music) the banner shows the cover on a blurred copy
 * of it instead.
 */
export function heroBanner({ items = [], interval = 8000, className = '' } = {}) {
  const el = element('section', `ui-hero ${className}`);
  const stage = element('div', 'ui-hero-stage');
  const dots = element('div', 'ui-hero-dots');
  el.append(stage, dots);
  let at = 0;
  let timer = 0;
  let hold = false;

  const paint = () => {
    const it = items[at];
    stage.textContent = '';
    if (!it) return;
    el.classList.toggle('ui-hero--cover', !!it.cover);
    const bg = element('div', 'ui-hero-bg');
    const src = it.cover || it.image;
    if (src) {
      const img = document.createElement('img');
      img.src = src; img.alt = ''; img.decoding = 'async';
      if (it.fallback) img.onerror = () => { img.onerror = null; img.src = it.fallback; };
      bg.appendChild(img);
    }
    stage.appendChild(bg);
    if (it.cover) stage.appendChild(art(it.cover, 'ui-hero-cover'));
    const text = element('div', 'ui-hero-text');
    if (it.kicker) {
      const k = element('div', 'ui-hero-kicker');
      if (it.kickerIcon) k.appendChild(icon(it.kickerIcon, { size: 14 }));
      k.appendChild(element('span', '', it.kicker));
      text.appendChild(k);
    }
    text.appendChild(element('div', 'ui-hero-title', it.title || ''));
    if (it.meta) text.appendChild(element('div', 'ui-hero-meta', it.meta));
    if (it.actions?.length) {
      const row = element('div', 'ui-hero-actions');
      for (const a of it.actions) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `ui-hero-btn${a.primary ? ' is-primary' : ''}${a.label ? '' : ' is-round'}`;
        if (a.icon) b.appendChild(icon(a.icon, { size: 16 }));
        if (a.label) b.appendChild(element('span', '', a.label));
        else b.setAttribute('aria-label', a.title || '');
        if (a.title) b.title = a.title;
        b.addEventListener('click', (e) => { e.stopPropagation(); a.onClick?.(e); });
        row.appendChild(b);
      }
      text.appendChild(row);
    }
    stage.appendChild(text);
    [...dots.children].forEach((d, i) => d.classList.toggle('is-active', i === at));
  };

  const go = (i) => { at = (i + items.length) % items.length; paint(); };
  const tick = () => {
    window.clearTimeout(timer);
    if (items.length < 2 || !interval) return;
    timer = window.setTimeout(() => {
      if (!el.isConnected) return;
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      if (!hold && !reduced && document.visibilityState !== 'hidden') go(at + 1);
      tick();
    }, interval);
  };

  dots.hidden = items.length < 2;
  items.forEach((_, i) => {
    const d = document.createElement('button');
    d.type = 'button';
    d.className = 'ui-hero-dot';
    d.setAttribute('aria-label', String(i + 1));
    d.addEventListener('click', () => { go(i); tick(); });
    dots.appendChild(d);
  });
  el.addEventListener('pointerenter', () => { hold = true; });
  el.addEventListener('pointerleave', () => { hold = false; });
  el.addEventListener('focusin', () => { hold = true; });
  el.addEventListener('focusout', () => { hold = false; });
  go(0);
  tick();
  el.show = go;
  return el;
}

/**
 * A titled horizontal row of cards with previous/next buttons (the row also
 * scrolls by touch, wheel and keyboard). `items` are already-built nodes,
 * usually `shelfCard`s. `size` picks the card width: 'wide' (16:9), 'poster',
 * 'square' or 'round'.
 */
export function shelf({ title, items = [], size = 'wide', action = null, className = '' } = {}) {
  const el = element('section', `ui-shelf ui-shelf--${size} ${className}`);
  const head = element('div', 'ui-shelf-head');
  head.appendChild(element('h3', 'ui-shelf-title', title || ''));
  if (action) head.appendChild(action);
  const track = element('div', 'ui-shelf-track');
  track.append(...items);
  const step = (dir) => track.scrollBy({ left: dir * Math.max(track.clientWidth * 0.85, 200), behavior: 'smooth' });
  const prev = toolButton('ui/chevron-left', 'Previous', () => step(-1));
  const next = toolButton('ui/chevron-right', 'Next', () => step(1));
  prev.classList.add('ui-shelf-nav');
  next.classList.add('ui-shelf-nav');
  const nav = element('div', 'ui-shelf-arrows');
  nav.append(prev, next);
  head.appendChild(nav);
  const sync = () => {
    const max = track.scrollWidth - track.clientWidth;
    prev.disabled = track.scrollLeft <= 2;
    next.disabled = track.scrollLeft >= max - 2;
    nav.hidden = max <= 2;
  };
  track.addEventListener('scroll', sync, { passive: true });
  if (typeof ResizeObserver === 'function') new ResizeObserver(sync).observe(track);
  requestAnimationFrame(sync);
  el.append(head, track);
  el.track = track;
  return el;
}

/**
 * A card in a shelf: artwork (with an optional source badge, duration,
 * watch progress 0..1 or a "live" dot), a title and a subtitle line.
 * `onMenu(x, y)` adds a "more" button and the context menu.
 */
export function shelfCard({
  title, subtitle, src, badge, duration, progress, live = false, fallbackIcon = '',
  onClick, onMenu, current = false, className = '',
} = {}) {
  const el = element('div', `ui-shelf-card ${className}`);
  el.classList.toggle('is-current', !!current);
  const box = art(src, 'ui-shelf-card-art', fallbackIcon);
  if (badge) box.appendChild(element('span', 'ui-shelf-card-badge', badge));
  if (duration) box.appendChild(element('span', 'ui-shelf-card-dur', duration));
  if (live) box.appendChild(element('span', 'ui-shelf-card-live'));
  if (progress > 0) {
    const bar = element('span', 'ui-shelf-card-progress');
    const fill = element('span', '');
    fill.style.width = `${Math.min(100, Math.max(2, progress * 100))}%`;
    bar.appendChild(fill);
    box.appendChild(bar);
  }
  el.appendChild(box);
  const text = element('div', 'ui-shelf-card-text');
  text.appendChild(element('div', 'ui-shelf-card-title', title || ''));
  if (subtitle) text.appendChild(element('div', 'ui-shelf-card-sub', subtitle));
  el.appendChild(text);
  activate(el, onClick);
  if (onMenu) {
    const more = toolButton('ui/more', 'More', (e) => {
      e.stopPropagation();
      const r = more.getBoundingClientRect();
      onMenu(r.left, r.bottom);
    });
    more.classList.add('ui-shelf-card-more');
    box.appendChild(more);
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); onMenu(e.clientX, e.clientY); });
  }
  return el;
}
