/**
 * Trophies on a child's account: reporting what the child did, the little
 * celebration when a trophy is earned, the child's Trophies page and the
 * parent's "Give a trophy" sheet.
 *
 * Draws and calls only. Which trophy is earned, and when, is decided in Rust
 * (`crates/shiny-users-helper/src/trophies.rs`) from the events pages report
 * through `POST /api/family/event` and the ones the server sees itself.
 * Rules: never reward screen time, no streaks, no "come back" nudges, no
 * rankings, rewards are cosmetic only.
 *
 * Plugins report through a dynamic import, so an older host simply has none:
 *   import('../../js/familyTrophies.js').then((m) => m.familyEvent('song')).catch(() => {});
 */

import { apiFetch } from './api.js';
import {
  button, eyebrow, formDialog, icon, iconButton, modal, notify, toast, toggleRow,
} from '../ui/index.js';
import { t, getLocale } from './i18n.js';

const tr = (key, params, fallback) => t(`trophies.${key}`, params, fallback);

/** Picture and colour of each catalogue trophy (ids from `trophies.rs`). */
const ART = {
  birthday: 'ui/gift', explorer: 'ui/compass', navigator: 'ui/flag', house_keys: 'ui/key', diploma: 'ui/medal',
  switched_off: 'ui/power', some_left: 'ui/history', bedtime_on_time: 'ui/moon', wise: 'ui/shield',
  free_day: 'ui/sun', rested_eyes: 'ui/eye', weekend_out: 'ui/bike',
  fridge_gallery: 'ui/printer', archivist: 'ui/scanner', cartographer: 'ui/route', writer: 'ui/pencil',
  composer: 'ui/music', why: 'ui/message-circle', polyglot: 'ui/type',
  champion_password: 'ui/lock', web_agent: 'ui/shield',
  thanks: 'ui/heart', birthday_card: 'ui/send', team: 'ui/users',
  astronaut: 'ui/rocket', globetrotter: 'ui/globe', world_musician: 'ui/broadcast', nature_watcher: 'ui/flower',
  bookworm: 'ui/book',
  planner: 'ui/check', tidy: 'ui/broom',
  first_snow: 'ui/snowflake', halloween: 'ui/ghost', earth_day: 'ui/tree', holidays: 'ui/sun',
  detective: 'ui/search', quick_change: 'ui/palette', computer_birthday: 'ui/monitor', wise_owl: 'ui/owl',
  shooting_stars: 'ui/star', school_day: 'ui/backpack',
};

const GROUPS = ['growing', 'rules', 'balance', 'create', 'safe', 'kindness', 'world', 'organised', 'seasons', 'surprise'];

/** The pictures a parent picks from (`GIVEN_ICONS` in `trophies.rs`). */
export const GIVEN_ICONS = [
  'star', 'heart', 'trophy', 'medal', 'crown', 'rocket', 'book', 'pencil', 'music', 'palette', 'sun', 'moon',
  'flower', 'tree', 'paw', 'ball', 'bike', 'home', 'broom', 'tooth', 'chef', 'gift', 'smile', 'rainbow',
];

/** Ready-made ideas on top of the sheet: picture and name in one tap. */
const SUGGESTIONS = [
  { key: 'homework', icon: 'pencil', fallback: 'Homework done' },
  { key: 'tidy', icon: 'broom', fallback: 'Room tidy' },
  { key: 'helped', icon: 'heart', fallback: 'Helped at home' },
  { key: 'read', icon: 'book', fallback: 'Read a book' },
  { key: 'dentist', icon: 'tooth', fallback: 'Brave at the dentist' },
  { key: 'taught', icon: 'star', fallback: 'Taught me something' },
];

let childPromise = null;

/** Is this a child's account? Asked once per page. */
export function isChild() {
  if (!childPromise) {
    childPromise = apiFetch('/api/family/me', { authRedirect: false })
      .then((r) => !!r?.data?.child)
      .catch(() => false);
  }
  return childPromise;
}

/**
 * Report something the child did (an event the server accepts from pages,
 * `PAGE_EVENTS` in `src/services/family.rs`). Nothing for an adult.
 */
export async function familyEvent(event, value = '') {
  if (!(await isChild())) return;
  try {
    const r = await apiFetch('/api/family/event', {
      method: 'POST',
      authRedirect: false,
      body: JSON.stringify({ event, value: String(value ?? '') }),
    });
    celebrate(r?.data?.trophies);
  } catch (_) { /* a trophy is never worth an error */ }
}

export function trophyTitle(id) {
  return tr(`${id}.title`, null, id);
}

export function trophyText(id) {
  return tr(`${id}.text`, null, '');
}

/** A round badge: a catalogue trophy (`id`) or a parent's one (`given`);
 * a hidden trophy not found yet shows a question mark. */
export function trophyBadge({ id = null, group = '', given = null, earned = true, size = 'md' } = {}) {
  const b = document.createElement('span');
  b.className = `trophy-badge trophy-badge--${size}${earned ? '' : ' is-locked'}`;
  b.dataset.group = given ? 'given' : (group || GROUP_OF[id] || '');
  const name = given ? `ui/${given.icon}` : (id ? ART[id] : null);
  if (name) b.appendChild(icon(name, { size: size === 'lg' ? 30 : size === 'sm' ? 18 : 22 }));
  else b.appendChild(document.createTextNode('?'));
  return b;
}

const shown = new Set();

/** The small celebration for newly earned trophies (`fresh` ids). */
export function celebrate(ids) {
  for (const id of ids || []) {
    if (shown.has(id) || id.startsWith('given:')) continue;
    shown.add(id);
    const group = GROUP_OF[id] || '';
    notify({
      title: tr('newTitle', null, 'New trophy!'),
      body: trophyTitle(id),
      icon: trophyBadge({ id, group, size: 'sm' }),
      timeout: 6000,
      onOpen: () => openTrophies(),
      history: false,
    });
  }
}

const GROUP_OF = {
  birthday: 'growing', explorer: 'growing', navigator: 'growing', house_keys: 'growing', diploma: 'growing',
  switched_off: 'rules', some_left: 'rules', bedtime_on_time: 'rules', wise: 'rules',
  free_day: 'balance', rested_eyes: 'balance', weekend_out: 'balance',
  fridge_gallery: 'create', archivist: 'create', cartographer: 'create', writer: 'create', composer: 'create',
  why: 'create', polyglot: 'create', champion_password: 'safe', web_agent: 'safe',
  thanks: 'kindness', birthday_card: 'kindness', team: 'kindness',
  astronaut: 'world', globetrotter: 'world', world_musician: 'world', nature_watcher: 'world', bookworm: 'world',
  planner: 'organised', tidy: 'organised',
  first_snow: 'seasons', halloween: 'seasons', earth_day: 'seasons', holidays: 'seasons',
  detective: 'surprise', quick_change: 'surprise', computer_birthday: 'surprise', wise_owl: 'surprise',
  shooting_stars: 'surprise', school_day: 'surprise',
};

function dateText(at) {
  if (!at) return '';
  try {
    return new Date(at * 1000).toLocaleDateString(getLocale() || 'en', { day: 'numeric', month: 'long', year: 'numeric' });
  } catch (_) {
    return '';
  }
}

function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text != null) n.textContent = text;
  return n;
}

/** One card of the grid. */
function card({ id, group, earned, at, count }, onPick) {
  const c = el('button', `trophy-card${earned ? ' is-earned' : ''}`);
  c.type = 'button';
  c.appendChild(trophyBadge({ id, group, earned }));
  const title = id ? trophyTitle(id) : tr('surprise', null, 'A surprise');
  c.appendChild(el('span', 'trophy-card-title', title));
  if (earned && count > 1) c.appendChild(el('span', 'trophy-card-count', `×${count}`));
  c.addEventListener('click', () => onPick({ id, group, earned, at, count }));
  return c;
}

function givenCard(g, onPick) {
  const c = el('button', 'trophy-card is-earned');
  c.type = 'button';
  c.appendChild(trophyBadge({ given: g }));
  c.appendChild(el('span', 'trophy-card-title', g.name));
  if (g.count > 1) c.appendChild(el('span', 'trophy-card-count', `×${g.count}`));
  c.addEventListener('click', () => onPick(g));
  return c;
}

function itemTitle(item) {
  if (item.icon != null) return item.name;
  return item.id ? trophyTitle(item.id) : tr('surprise', null, 'A surprise');
}

/** The picked trophy, on its own small card. */
function detail(node, item) {
  node.textContent = '';
  if (!item) return;
  const given = item.icon != null;
  node.appendChild(trophyBadge(given ? { given: item, size: 'lg' } : { id: item.id, group: item.group, earned: item.earned, size: 'lg' }));
  const text = el('div', 'trophy-detail-text');
  if (given) {
    if (item.message) text.appendChild(el('p', 'trophy-detail-message', item.message));
    text.appendChild(el('p', 'ui-hint', tr('fromParent', { date: dateText(item.last_at || item.at) }, 'From your parent, {date}')));
  } else if (!item.id) {
    text.appendChild(el('p', 'ui-hint', tr('surpriseText', null, 'Some trophies are a secret until you find them.')));
  } else {
    text.appendChild(el('p', '', trophyText(item.id)));
    if (item.earned) text.appendChild(el('p', 'ui-hint', tr('earnedOn', { date: dateText(item.at) }, 'Earned on {date}')));
  }
  node.appendChild(text);
}

/**
 * Gradients a child unlocks with trophies (looks only, never time). Each is
 * offered in Appearance › Gradient once its trophy is earned.
 */
const REWARD_GRADIENTS = [
  { id: 'trophy-meadow', garden: 5, angle: 160, stops: ['#d7f2c4', '#7cc576', '#2f8f5b'] },
  { id: 'trophy-sunset', trophy: 'free_day', angle: 135, stops: ['#ffcf71', '#f78ca0', '#7a5ad8'] },
  { id: 'trophy-space', trophy: 'astronaut', angle: 145, stops: ['#0b1d4f', '#3a2c8f', '#8e4bd6'] },
  { id: 'trophy-ocean', trophy: 'globetrotter', angle: 120, stops: ['#a8edea', '#38a3d1', '#1b4f8f'] },
  { id: 'trophy-rainbow', trophy: 'quick_change', angle: 90, stops: ['#ff6b6b', '#ffd93d', '#6bcb77', '#4d96ff', '#9b5de5'] },
  { id: 'trophy-snow', trophy: 'first_snow', angle: 180, stops: ['#ffffff', '#dbe9f9', '#9cc3ec'] },
  { id: 'trophy-pumpkin', trophy: 'halloween', angle: 135, stops: ['#ffb347', '#e8590c', '#4b2a6b'] },
];

/** The reward gradients this child has unlocked (none for an adult). */
export async function rewardGradients() {
  if (!(await isChild())) return [];
  let data = null;
  try {
    data = (await apiFetch('/api/family/trophies', { authRedirect: false }))?.data;
  } catch (_) { return []; }
  const earned = new Set((data?.trophies || []).filter((x) => x.earned && x.id).map((x) => x.id));
  return REWARD_GRADIENTS
    .filter((g) => (g.trophy ? earned.has(g.trophy) : (data?.garden || 0) >= g.garden))
    .map((g) => ({
      id: g.id,
      angle: g.angle,
      stops: g.stops,
      label: tr('reward', { name: g.trophy ? trophyTitle(g.trophy) : tr('gardenReward', null, 'Your garden') }, 'From your trophies: {name}'),
    }));
}

/** The child's Trophies page. */
export async function openTrophies() {
  const body = el('div', 'trophy-page');
  const dialog = modal({ title: tr('title', null, 'Trophies'), body, wide: true, removeOnClose: true });
  dialog.open();
  let data = null;
  try {
    data = (await apiFetch('/api/family/trophies'))?.data || null;
  } catch (_) { data = null; }
  if (!data || data.child === false) {
    body.appendChild(el('p', 'ui-hint', tr('none', null, 'Trophies are for children\'s accounts.')));
    return dialog;
  }
  // A picked trophy opens on its own small card, wherever the grid was scrolled.
  const pick = (item) => {
    const info = el('div', 'trophy-detail');
    detail(info, item);
    modal({ title: itemTitle(item), body: info, removeOnClose: true }).open();
  };
  const head = el('div', 'trophy-head');
  head.appendChild(el('p', 'trophy-count', tr('count', { n: data.earned_count, total: data.total }, '{n} of {total}')));
  head.appendChild(el('p', 'ui-hint', tr('intro', null, 'Trophies are for things you do, not for time on the computer.')));
  body.appendChild(head);
  if (data.garden > 0) {
    body.appendChild(el('p', 'trophy-garden', tr('garden', { n: data.garden }, 'Flowers in your garden: {n}. One for each day you stopped before the time was up.')));
  }
  if (data.given?.length) {
    const grid = el('div', 'trophy-grid');
    for (const g of [...data.given].sort((a, b) => (b.last_at || 0) - (a.last_at || 0))) grid.appendChild(givenCard(g, pick));
    body.append(eyebrow(tr('fromParents', null, 'From your parents')), grid);
  }
  for (const group of GROUPS) {
    const items = (data.trophies || []).filter((x) => x.group === group);
    if (!items.length) continue;
    const grid = el('div', 'trophy-grid');
    for (const item of items) grid.appendChild(card(item, pick));
    body.append(eyebrow(tr(`group.${group}`, null, group)), grid);
  }
  body.appendChild(toggleRow({
    label: tr('share', null, 'Let my parent see my trophies'),
    checked: !!data.share,
    onChange: async (checked) => {
      try {
        await apiFetch('/api/family/trophies/share', { method: 'POST', body: JSON.stringify({ share: !!checked }) });
      } catch (e) {
        toast(e?.message || String(e), { type: 'error' });
      }
    },
  }));
  // What was new has now been seen.
  if (data.fresh?.length) apiFetch('/api/family/trophies/seen', { method: 'POST', body: '{}' }).catch(() => {});
  return dialog;
}

/**
 * The parent's trophies section in a child's Family pane.
 * `change(path, method, body)` runs a change with the padlock's password.
 */
export function parentTrophies({ base, name, data, change, unlock, reload }) {
  const wrap = el('div', 'trophy-parent');
  const add = iconButton({
    icon: 'ui/plus',
    label: tr('give', null, 'Give a trophy'),
    onClick: () => giveSheet({ base, name, change, unlock, reload }),
  });
  add.classList.add('trophy-give-button');
  wrap.appendChild(add);
  const given = data?.given || [];
  if (given.length) {
    const grid = el('div', 'trophy-grid trophy-grid--small');
    for (const g of [...given].sort((a, b) => (b.last_at || 0) - (a.last_at || 0))) {
      const c = givenCard(g, async () => {
        if (!(await unlock())) return;
        const r = await change(`${base}/give-again`, 'POST', { id: g.id });
        if (!r.ok) toast(r.error, { type: 'error' });
        else undoToast({ base, id: g.id, change, reload, title: g.name });
        await reload();
      });
      c.title = tr('giveAgain', { name: g.name }, 'Give "{name}" again');
      grid.appendChild(c);
    }
    wrap.appendChild(grid);
  } else {
    wrap.appendChild(el('p', 'ui-hint', tr('noneGiven', null, 'Make a trophy for something your child did: it is given at once.')));
  }
  if (Array.isArray(data?.trophies)) {
    const earned = data.trophies.filter((x) => x.earned);
    const grid = el('div', 'trophy-grid trophy-grid--small');
    for (const item of earned) grid.appendChild(card(item, () => {}));
    wrap.append(el('p', 'settings-family-label', tr('earnedByChild', { n: earned.length }, 'Earned: {n}')), grid);
  } else {
    wrap.appendChild(el('p', 'ui-hint', tr('notShared', null, 'Earned trophies show here when your child chooses to share them.')));
  }
  return wrap;
}

/** A short "Undo" after giving (the banner's action comes back as an event). */
function undoToast({ base, id, change, reload, title }) {
  const action = `trophy-undo-${id}-${Date.now()}`;
  const onAction = async (e) => {
    if (e.detail?.action !== action) return;
    window.removeEventListener('app:notification-action', onAction);
    const r = await change(`${base}/take-back`, 'POST', { id });
    if (!r.ok) toast(r.error, { type: 'error' });
    await reload();
  };
  window.addEventListener('app:notification-action', onAction);
  setTimeout(() => window.removeEventListener('app:notification-action', onAction), 30000);
  notify({
    title: tr('given', null, 'Trophy given'),
    body: title,
    icon: 'ui/trophy',
    timeout: 8000,
    history: false,
    actions: [{ label: tr('undo', null, 'Undo'), action }],
  });
}

/**
 * The sheet: suggestions, 24 pictures, a name, an optional message, Give.
 * Everything on one screen; no rules or dates to set.
 */
async function giveSheet({ base, name, change, unlock, reload }) {
  if (!(await unlock())) return;
  let picked = 'star';
  const picker = el('div', 'trophy-icons');
  const buttons = new Map();
  const select = (n) => {
    picked = n;
    for (const [k, b] of buttons) b.classList.toggle('is-selected', k === n);
  };
  for (const n of GIVEN_ICONS) {
    const b = el('button', 'trophy-icon-choice');
    b.type = 'button';
    b.setAttribute('aria-label', tr(`icon.${n}`, null, n));
    b.appendChild(icon(`ui/${n}`, { size: 26 }));
    b.addEventListener('click', () => select(n));
    buttons.set(n, b);
    picker.appendChild(b);
  }
  select(picked);
  let controls = null;
  const chips = el('div', 'trophy-suggestions');
  for (const s of SUGGESTIONS) {
    const label = tr(`suggest.${s.key}`, null, s.fallback);
    const chip = button({ label, icon: `ui/${s.icon}`, size: 'sm', variant: 'secondary' });
    chip.dataset.textOk = '1';
    chip.addEventListener('click', () => {
      select(s.icon);
      if (controls?.name) {
        controls.name.value = label;
        controls.name.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    chips.appendChild(chip);
  }
  const values = await formDialog({
    title: tr('giveTitle', { name }, 'A trophy for {name}'),
    className: 'trophy-sheet',
    before: [chips, picker],
    fields: [
      { name: 'name', label: tr('name', null, 'Name'), maxlength: 40, autocomplete: 'off' },
      { name: 'message', label: tr('message', null, 'Message (optional)'), maxlength: 200, autocomplete: 'off' },
    ],
    submit: { label: tr('giveAction', null, 'Give'), icon: 'ui/trophy' },
    onOpen: (c) => { controls = c; },
    onSubmit: async (v) => {
      if (!v.name.trim()) return tr('needName', null, 'Give the trophy a name.');
      const r = await change(`${base}/give`, 'POST', { icon: picked, name: v.name.trim(), message: v.message.trim() });
      return r.ok ? null : r.error;
    },
  });
  if (values) {
    await reload();
    const fresh = await apiFetch(`${base}/trophies`).catch(() => null);
    const g = (fresh?.data?.given || []).find((x) => x.name === values.name.trim() && x.icon === picked);
    if (g) undoToast({ base, id: g.id, change, reload, title: g.name });
  }
}
