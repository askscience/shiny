/**
 * widget.js — the pieces of a desktop widget's content (a plugin's
 * `web/widget.js` builds its widgets from these; the desktop draws the card
 * around them, see web/js/widgets/widgetHost.js and docs/core/widgets.md).
 *
 *   widgetHead({ icon, label, trailing })   small caps line with an icon
 *   widgetMeter(value)                       thin progress bar, `.set(v)`
 *   widgetEmpty({ icon, text, action })      centred icon + line (+ button)
 *   widgetRow({ art, icon, title, subtitle, trailing, onClick })
 *
 * The card's body has `.ui-widget`; a widget that fills it with a picture
 * adds `ui-widget--bleed` (no padding) and puts its text in a
 * `.ui-widget-scrim` at the bottom.
 */
import { icon } from '../icon.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export function widgetHead({ icon: name = null, label = '', trailing = null } = {}) {
  const head = el('div', 'ui-widget-head');
  if (name) head.appendChild(icon(name, { size: 13 }));
  head.appendChild(el('span', 'ui-widget-head-label', label));
  if (trailing) {
    const tail = typeof trailing === 'string' ? el('span', 'ui-widget-head-tail', trailing) : trailing;
    tail.classList.add('ui-widget-head-tail');
    head.appendChild(tail);
  }
  return head;
}

export function widgetMeter(value = 0) {
  const bar = el('div', 'ui-widget-meter');
  const fill = el('span', '');
  bar.appendChild(fill);
  bar.set = (v) => {
    const n = Math.max(0, Math.min(1, Number(v) || 0));
    fill.style.width = `${(n * 100).toFixed(2)}%`;
  };
  bar.set(value);
  return bar;
}

export function widgetEmpty({ icon: name = 'ui/info', text = '', action = null } = {}) {
  const box = el('div', 'ui-widget-empty');
  box.appendChild(icon(name, { size: 22 }));
  box.appendChild(el('span', 'ui-widget-empty-text', text));
  if (action?.label) {
    const btn = el('button', 'ui-widget-empty-action', action.label);
    btn.type = 'button';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      action.onClick?.(e);
    });
    box.appendChild(btn);
  }
  return box;
}

export function widgetRow({ art = null, icon: name = null, title = '', subtitle = '', trailing = null, onClick = null, className = '' } = {}) {
  const row = el(onClick ? 'button' : 'div', `ui-widget-row${className ? ` ${className}` : ''}`);
  if (onClick) {
    row.type = 'button';
    row.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick(e);
    });
  }
  if (art) {
    const box = el('span', 'ui-widget-row-art');
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.src = art;
    img.onerror = () => { img.remove(); if (name) box.appendChild(icon(name, { size: 16 })); };
    box.appendChild(img);
    row.appendChild(box);
  } else if (name) {
    const box = el('span', 'ui-widget-row-art is-icon');
    box.appendChild(icon(name, { size: 16 }));
    row.appendChild(box);
  }
  const text = el('span', 'ui-widget-row-text');
  text.appendChild(el('span', 'ui-widget-row-title', title));
  if (subtitle) text.appendChild(el('span', 'ui-widget-row-sub', subtitle));
  row.appendChild(text);
  if (trailing) row.appendChild(trailing);
  return row;
}
