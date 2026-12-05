import { avatar } from './data.js';
import { placePopover } from '../popover.js';

let nextId = 0;

/**
 * Suggestions under a text input as the user types (a combobox): Mail's
 * recipients, any field that completes from a list the owner fetches.
 *
 *   const ac = autocomplete(inputEl, {
 *     source: async (query, { signal }) => [...],   // the matches, best first
 *     render: (item) => ({ title, sub, avatar: { name, src } }),
 *     onPick: (item) => { ... },                     // the owner edits the input
 *     query: (input) => input.value,                 // the text to complete
 *   });
 *
 * The lookup is debounced and a slower, older answer never replaces a newer
 * one. ArrowDown/ArrowUp move through the list (the first match is active),
 * Enter or Tab picks the active one, Escape closes the list without closing
 * the dialog around the field. A pointer pick keeps the focus in the input.
 * The list is a body-level `listbox` placed with `placePopover`, above
 * modals. A source that throws or answers nothing simply shows no list.
 *
 * Returns `{ close, refresh, isOpen, destroy }`.
 */
export function autocomplete(field, {
  source,
  render = (item) => ({ title: String(item) }),
  onPick,
  query = (input) => input.value,
  debounce = 150,
  minChars = 1,
  label = '',
  className = '',
} = {}) {
  const listId = `ui-autocomplete-${++nextId}`;
  const list = document.createElement('div');
  list.className = `ui-autocomplete ${className}`.trim();
  list.id = listId;
  list.setAttribute('role', 'listbox');
  if (label) list.setAttribute('aria-label', label);

  field.setAttribute('role', 'combobox');
  field.setAttribute('aria-autocomplete', 'list');
  field.setAttribute('aria-expanded', 'false');
  field.setAttribute('aria-controls', listId);
  field.setAttribute('autocomplete', 'off');

  let items = [];
  let options = [];
  let active = -1;
  let open = false;
  let timer = null;
  let seq = 0;
  let controller = null;
  let blurTimer = null;

  const setActive = (index, scroll = false) => {
    active = index;
    options.forEach((opt, i) => {
      opt.classList.toggle('is-active', i === active);
      opt.setAttribute('aria-selected', String(i === active));
    });
    if (active >= 0 && options[active]) {
      field.setAttribute('aria-activedescendant', options[active].id);
      if (scroll) options[active].scrollIntoView?.({ block: 'nearest' });
    } else {
      field.removeAttribute?.('aria-activedescendant');
    }
  };

  const close = () => {
    controller?.abort?.();
    controller = null;
    if (timer) clearTimeout(timer);
    timer = null;
    seq += 1;
    if (!open) return;
    open = false;
    list.remove();
    field.setAttribute('aria-expanded', 'false');
    field.removeAttribute?.('aria-activedescendant');
    items = [];
    options = [];
    active = -1;
  };

  const pick = (index) => {
    const item = items[index];
    if (item === undefined) return;
    close();
    onPick?.(item, field);
    field.focus?.();
  };

  const show = (found) => {
    items = found;
    options = [];
    list.textContent = '';
    if (!items.length) { close(); return; }
    items.forEach((item, i) => {
      const view = render(item) || {};
      const opt = document.createElement('div');
      opt.className = 'ui-autocomplete-option';
      opt.id = `${listId}-${i}`;
      opt.setAttribute('role', 'option');
      if (view.avatar) {
        const a = avatar({ name: view.avatar.name || view.title, src: view.avatar.src || '', size: 28 });
        a.classList.add('ui-autocomplete-avatar');
        opt.appendChild(a);
      }
      const text = document.createElement('span');
      text.className = 'ui-autocomplete-text';
      const title = document.createElement('span');
      title.className = 'ui-autocomplete-title';
      title.textContent = view.title || '';
      text.appendChild(title);
      if (view.sub) {
        const sub = document.createElement('span');
        sub.className = 'ui-autocomplete-sub';
        sub.textContent = view.sub;
        text.appendChild(sub);
      }
      opt.appendChild(text);
      // Keep the caret in the input: the pick happens on click.
      opt.addEventListener('pointerdown', (e) => e.preventDefault());
      opt.addEventListener('mousedown', (e) => e.preventDefault());
      opt.addEventListener('click', (e) => { e.preventDefault?.(); pick(i); });
      options.push(opt);
      list.appendChild(opt);
    });
    if (!open) {
      open = true;
      document.body.appendChild(list);
      field.setAttribute('aria-expanded', 'true');
    }
    setActive(0);
    placePopover(list, field);
  };

  const lookup = async () => {
    timer = null;
    const text = String(query(field) ?? '').trim();
    const mine = ++seq;
    controller?.abort?.();
    controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (text.length < minChars) { close(); return; }
    let found = [];
    try {
      found = await source(text, { signal: controller?.signal });
    } catch (_) {
      found = [];
    }
    if (mine !== seq) return;
    show(Array.isArray(found) ? found : []);
  };

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { void lookup(); }, debounce);
  };

  const onInput = () => schedule();
  const onKeyDown = (e) => {
    if (!open) {
      if (e.key === 'ArrowDown' && String(query(field) ?? '').trim().length >= minChars) {
        e.preventDefault();
        if (timer) clearTimeout(timer);
        void lookup();
      }
      return;
    }
    switch (e.key) {
      case 'ArrowDown': setActive((active + 1) % options.length, true); break;
      case 'ArrowUp': setActive((active - 1 + options.length) % options.length, true); break;
      case 'Enter':
      case 'Tab':
        if (active < 0) { close(); return; }
        e.preventDefault();
        e.stopPropagation?.();
        pick(active);
        return;
      case 'Escape':
        // Close the list, not the dialog the field sits in.
        e.preventDefault();
        e.stopPropagation?.();
        close();
        return;
      default: return;
    }
    e.preventDefault();
  };
  const onBlur = () => {
    if (blurTimer) clearTimeout(blurTimer);
    blurTimer = setTimeout(() => { blurTimer = null; close(); }, 120);
  };
  const onFocus = () => {
    if (blurTimer) clearTimeout(blurTimer);
    blurTimer = null;
  };

  field.addEventListener('input', onInput);
  field.addEventListener('keydown', onKeyDown);
  field.addEventListener('blur', onBlur);
  field.addEventListener('focus', onFocus);

  return {
    close,
    isOpen: () => open,
    /** Look up the current text now (no debounce). */
    refresh: () => lookup(),
    destroy() {
      close();
      if (blurTimer) clearTimeout(blurTimer);
      field.removeEventListener('input', onInput);
      field.removeEventListener('keydown', onKeyDown);
      field.removeEventListener('blur', onBlur);
      field.removeEventListener('focus', onFocus);
    },
  };
}
