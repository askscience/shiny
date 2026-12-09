import { controlButton } from './button.js';
import { icon } from '../icon.js';
import { transition, disposeMotion } from '../motion.js';
import { createResources } from '../../js/resources.js';

/**
 * Small labeled choices with a moving indicator and roving keyboard focus.
 * An option with an `icon` shows it before its label; on a phone the label
 * steps back and the icon stands alone (ui/responsive.css), the text staying
 * its accessible name. An option's `badge` (a count) shows as a small pill after
 * the label, also on a phone; `node.setBadge(value, text)` changes it later.
 */
export function segmented({ label, options = [], value, onChange } = {}) {
  const node = document.createElement('div');
  node.className = 'ui-segmented';
  node.setAttribute('role', 'radiogroup');
  if (label) node.setAttribute('aria-label', label);
  const indicator = document.createElement('span');
  indicator.className = 'ui-selection-indicator';
  indicator.setAttribute('aria-hidden', 'true');
  node.appendChild(indicator);
  const resources = createResources();
  let selected = value ?? options[0]?.value;
  const buttons = options.map(option => {
    const button = controlButton();
    if (option.icon) {
      button.classList.add('has-icon');
      button.appendChild(typeof option.icon === 'string' ? icon(option.icon, { size: option.iconSize || 16 }) : option.icon);
      const text = document.createElement('span');
      text.textContent = option.label;
      button.appendChild(text);
      button.setAttribute('aria-label', option.label);
      button.title = option.label;
    } else {
      button.textContent = option.label;
    }
    const badge = document.createElement('b');
    badge.className = 'ui-segmented-badge';
    badge.hidden = !option.badge;
    badge.textContent = option.badge ? String(option.badge) : '';
    button.appendChild(badge);
    button.badge = badge;
    button.setAttribute('role', 'radio');
    button.disabled = !!option.disabled;
    resources.on(button, 'click', () => { if (!button.disabled) node.setValue(option.value); });
    node.appendChild(button);
    return button;
  });
  function paint(animate = false) {
    const previous = indicator.getBoundingClientRect();
    buttons.forEach((button, index) => {
      const active = options[index].value === selected;
      button.setAttribute('aria-checked', String(active));
      button.tabIndex = active ? 0 : -1;
    });
    const target = buttons[options.findIndex(option => option.value === selected)];
    if (!target) return;
    indicator.style.left = `${target.offsetLeft || 0}px`;
    indicator.style.top = `${target.offsetTop || 0}px`;
    indicator.style.width = `${target.offsetWidth || 0}px`;
    indicator.style.height = `${target.offsetHeight || 0}px`;
    if (animate && previous.width) {
      const current = indicator.getBoundingClientRect();
      transition(indicator, [{ transform: `translateX(${previous.left - current.left}px) scaleX(${previous.width / (current.width || 1)})` }, { transform: 'none' }], { kind: 'connect' });
    }
  }
  node.setValue = (next, { silent = false } = {}) => {
    if (!options.some(option => option.value === next && !option.disabled)) return;
    const changed = next !== selected;
    selected = next; paint(changed);
    if (changed && !silent) onChange?.(next);
  };
  Object.defineProperty(node, 'value', { get: () => selected });
  node.setBadge = (value, text) => {
    const button = buttons[options.findIndex(option => option.value === value)];
    if (!button) return;
    const next = text ? String(text) : '';
    if (button.badge.textContent === next) return;
    button.badge.textContent = next;
    button.badge.hidden = !next;
    paint();
  };
  resources.on(node, 'keydown', event => {
    if (!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(event.key)) return;
    event.preventDefault();
    const enabled = options.map((option,index) => ({ option,index })).filter(({ option }) => !option.disabled);
    if (!enabled.length) return;
    const position = enabled.findIndex(({ option }) => option.value === selected);
    const rtl = document.documentElement.dir === 'rtl';
    const forward = event.key === 'ArrowDown' || event.key === (rtl ? 'ArrowLeft' : 'ArrowRight');
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? enabled.length - 1 : (position + (forward ? 1 : -1) + enabled.length) % enabled.length;
    node.setValue(enabled[next].option.value); buttons[enabled[next].index].focus();
  });
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(() => paint()); observer.observe(node);
    resources.add(() => observer.disconnect());
  }
  paint();
  resources.add(() => disposeMotion(node));
  node.destroy = () => resources.dispose();
  return node;
}

/**
 * A row of colours to pick one from: round swatches with roving keyboard
 * focus, like `segmented` for values that are best shown, not named. Each
 * option is `{ value, color, label }`; an option without a `color` is the
 * "none" choice and shows as an empty ring with a stroke through it. The
 * `label` is the swatch's accessible name and tooltip.
 */
export function swatches({ label, options = [], value, onChange } = {}) {
  const node = document.createElement('div');
  node.className = 'ui-swatches';
  node.setAttribute('role', 'radiogroup');
  if (label) node.setAttribute('aria-label', label);
  const resources = createResources();
  let selected = value ?? options[0]?.value;
  const buttons = options.map(option => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `ui-swatch${option.color ? '' : ' ui-swatch--none'}`;
    button.setAttribute('role', 'radio');
    if (option.color) button.style.setProperty('--swatch', option.color);
    if (option.label) { button.setAttribute('aria-label', option.label); button.title = option.label; }
    resources.on(button, 'click', () => node.setValue(option.value));
    node.appendChild(button);
    return button;
  });
  function paint() {
    buttons.forEach((button, index) => {
      const active = options[index].value === selected;
      button.setAttribute('aria-checked', String(active));
      button.tabIndex = active ? 0 : -1;
    });
  }
  node.setValue = (next, { silent = false } = {}) => {
    if (!options.some(option => option.value === next)) return;
    const changed = next !== selected;
    selected = next; paint();
    if (changed && !silent) onChange?.(next);
  };
  Object.defineProperty(node, 'value', { get: () => selected });
  node.setBadge = (value, text) => {
    const button = buttons[options.findIndex(option => option.value === value)];
    if (!button) return;
    const next = text ? String(text) : '';
    if (button.badge.textContent === next) return;
    button.badge.textContent = next;
    button.badge.hidden = !next;
    paint();
  };
  resources.on(node, 'keydown', event => {
    if (!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(event.key)) return;
    event.preventDefault();
    const position = options.findIndex(option => option.value === selected);
    const rtl = document.documentElement.dir === 'rtl';
    const forward = event.key === 'ArrowDown' || event.key === (rtl ? 'ArrowLeft' : 'ArrowRight');
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (position + (forward ? 1 : -1) + options.length) % options.length;
    node.setValue(options[next].value); buttons[next].focus();
  });
  paint();
  node.destroy = () => resources.dispose();
  return node;
}
