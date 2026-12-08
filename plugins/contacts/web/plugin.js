import {
  avatar, button, chip, confirmDialog, controlButton, emptyState, field, hairlineList, hairlineRow,
  icon, input, metaLine, modal, paneStack, promptDialog, pullRefresh, searchBar,
  segmented, selectControl, slider, textarea, toast, toggleRow, toolButton, checkbox, spinner,
} from '../../ui/index.js';
/**
 * plugin.js — the Contacts window: the address book.
 *
 * A list pane (search in the window bar, a strip of filters: everyone,
 * favourites and each group; alphabetical sections with an A to Z index)
 * and a detail pane (the contact, or its editor). The two are a paneStack:
 * side by side while wide, the detail sliding over the list in a narrow
 * window or on a phone, where a bottom action bar carries "New contact".
 *
 * The list loads once (`GET /api/contacts`, light rows with a folded
 * search key) and filters on the client, so typing is instant and accents
 * do not matter. Details, edits, photos, groups, merges, vCard import and
 * export, birthdays and CardDAV accounts go through `/api/contacts/*`
 * (docs/routes.md). The same operations are agent tools; their outcomes
 * arrive as `agent:actions` and the window reloads and opens the contact
 * the assistant touched.
 */

import { apiFetch } from '../../js/api.js';
import { t, tp, getLocale } from '../../js/i18n.js';
import * as M from './model.js';

export const CONTACTS_PLUGIN = 'contacts';
const PREF_VCARD = 'contacts.vcardVersion';
const SYNC_STALE_MS = 15 * 60 * 1000;

/* ── State ──────────────────────────────────────────────────── */

let contacts = [];
let settings = { birthday_reminders: true, sort_order: 'family' };
let accounts = [];
let query = '';
let filter = 'all';
let selectedId = null;
let detail = null;          // the full contact shown
let mode = 'view';          // 'view' | 'edit' | 'new'
let selecting = false;
const selection = new Set();
let loading = false;
let loadedOnce = false;

/* ── DOM ────────────────────────────────────────────────────── */

let tileEl = null;
let searchEl = null;
let selectBtn = null;
let filtersEl = null;
let selBarEl = null;
let selCountEl = null;
let scrollEl = null;
let listEl = null;
let indexEl = null;
let detailPane = null;
let detailBarEl = null;
let detailTitleEl = null;
let detailActionsEl = null;
let detailBodyEl = null;
let nav = null;
let releasePull = null;
let fileInput = null;
let renderFrame = 0;
let editor = null;          // the open editor's controls

/* ── Helpers ────────────────────────────────────────────────── */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function labelText(label) {
  const l = String(label || '').trim();
  if (!l) return '';
  const known = ['home', 'work', 'mobile', 'main', 'fax', 'pager', 'other', 'school'];
  if (known.includes(l.toLowerCase())) {
    const key = l.toLowerCase();
    const fallback = { home: 'Home', work: 'Work', mobile: 'Mobile', main: 'Main', fax: 'Fax', pager: 'Pager', other: 'Other', school: 'School' }[key];
    return t(`plugin.contacts.label.${key === 'other' ? 'misc' : key}`, null, fallback);
  }
  return l;
}

function contactAvatar(c, size) {
  const a = avatar({ name: c.display_name, src: c.photo_url || '', size });
  if (!c.photo_url) a.textContent = M.initials(c.display_name);
  a.classList.add('contacts-avatar');
  if (size > 48) a.style.fontSize = `${Math.round(size * 0.36)}px`;
  return a;
}

function displayName(c) {
  return c.display_name || t('plugin.contacts.noName', null, 'No name');
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast(t('plugin.contacts.toast.copied', null, 'Copied'), { type: 'info', duration: 1500 });
  } catch (_) {
    toast(t('plugin.contacts.toast.copyFailed', null, 'Could not copy'), { type: 'error' });
  }
}

function errorToast(e, fallback) {
  toast((e && e.message) || fallback, { type: 'error' });
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** A server UTC timestamp ("2026-12-05 10:00:00") in local time. */
function formatSync(stamp) {
  const d = new Date(`${String(stamp).replace(' ', 'T')}Z`);
  if (Number.isNaN(d.getTime())) return stamp;
  try { return new Intl.DateTimeFormat(getLocale() || undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(d); } catch { return stamp; }
}

function ensureStylesheet() {
  const id = 'contacts-plugin-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = '/plugins/contacts/plugin.css';
  document.head.appendChild(link);
}

/* ── API ────────────────────────────────────────────────────── */

/** Tell other views (the Favorites widget) that the address book changed. */
function changed(value) {
  window.dispatchEvent(new CustomEvent('contacts:changed', { detail: { source: 'window' } }));
  return value;
}

const api = {
  list: () => apiFetch('/api/contacts').then((r) => r?.data || {}),
  get: (id) => apiFetch(`/api/contacts/${encodeURIComponent(id)}`).then((r) => r?.data),
  create: (body) => apiFetch('/api/contacts', { method: 'POST', body: JSON.stringify(body) }).then((r) => changed(r?.data)),
  update: (id, body) => apiFetch(`/api/contacts/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }).then((r) => changed(r?.data)),
  remove: (id) => apiFetch(`/api/contacts/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(changed),
  removeMany: (ids) => apiFetch('/api/contacts/delete', { method: 'POST', body: JSON.stringify({ ids }) }).then((r) => changed(r?.data)),
  photo: (id, data) => apiFetch(`/api/contacts/${encodeURIComponent(id)}/photo`, data
    ? { method: 'PUT', body: JSON.stringify({ data }) }
    : { method: 'DELETE' }).then((r) => changed(r?.data)),
  assign: (ids, group, add = true) => apiFetch('/api/contacts/groups/assign', { method: 'POST', body: JSON.stringify({ ids, group, add }) }),
  renameGroup: (from, to) => apiFetch('/api/contacts/groups/rename', { method: 'POST', body: JSON.stringify({ from, to }) }),
  duplicates: () => apiFetch('/api/contacts/duplicates').then((r) => r?.data?.groups || []),
  merge: (ids) => apiFetch('/api/contacts/merge', { method: 'POST', body: JSON.stringify({ ids }) }).then((r) => changed(r?.data)),
  importVcf: (vcf) => apiFetch('/api/contacts/import', { method: 'POST', body: JSON.stringify({ vcf }) }).then((r) => changed(r?.data)),
  exportVcf: (body) => apiFetch('/api/contacts/export', { method: 'POST', body: JSON.stringify(body), responseType: 'blob' }),
  birthdays: (days) => apiFetch(`/api/contacts/birthdays?days=${days}`).then((r) => r?.data?.birthdays || []),
  saveSettings: (body) => apiFetch('/api/contacts/settings', { method: 'PUT', body: JSON.stringify(body) }).then((r) => r?.data),
  accounts: () => apiFetch('/api/contacts/accounts').then((r) => r?.data?.accounts || []),
  addAccount: (body) => apiFetch('/api/contacts/accounts', { method: 'POST', body: JSON.stringify(body) }).then((r) => r?.data),
  removeAccount: (id, keep) => apiFetch(`/api/contacts/accounts/${encodeURIComponent(id)}?keep=${keep ? 1 : 0}`, { method: 'DELETE' }),
  sync: (id) => apiFetch(`/api/contacts/accounts/${encodeURIComponent(id)}/sync`, { method: 'POST' }).then((r) => changed(r?.data)),
};

/* ── Loading ────────────────────────────────────────────────── */

async function reload({ keepDetail = true } = {}) {
  if (loading) return;
  loading = true;
  try {
    const data = await api.list();
    contacts = data.contacts || [];
    if (data.settings) settings = data.settings;
    loadedOnce = true;
  } catch (e) {
    errorToast(e, t('plugin.contacts.toast.loadFailed', null, 'Could not load contacts'));
  } finally {
    loading = false;
  }
  for (const id of [...selection]) if (!contacts.some((c) => c.contact_id === id)) selection.delete(id);
  scheduleRender();
  if (keepDetail && selectedId && mode === 'view') {
    if (contacts.some((c) => c.contact_id === selectedId)) await openContact(selectedId, { show: false });
    else { selectedId = null; detail = null; renderDetail(); }
  } else if (!selectedId && mode === 'view') {
    renderDetail();
  }
}

async function loadAccounts() {
  try { accounts = await api.accounts(); } catch (_) { accounts = []; }
  return accounts;
}

/** Sync accounts whose last sync is older than a quarter of an hour. */
async function syncStale() {
  await loadAccounts();
  const stale = accounts.filter((a) => {
    const last = a.last_sync ? Date.parse(`${a.last_sync.replace(' ', 'T')}Z`) : 0;
    return !last || Date.now() - last > SYNC_STALE_MS;
  });
  if (!stale.length) return;
  for (const a of stale) {
    try { await api.sync(a.account_id); } catch (_) { /* shown in Settings */ }
  }
  await reload();
}

/* ── List ───────────────────────────────────────────────────── */

function scheduleRender() {
  if (renderFrame) return;
  const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
  renderFrame = raf(() => { renderFrame = 0; renderFilters(); renderList(); renderSelBar(); });
}

function renderFilters() {
  if (!filtersEl) return;
  filtersEl.textContent = '';
  const groups = M.groupCounts(contacts);
  if (filter.startsWith('group:') && !groups.some((g) => M.fold(g.name) === M.fold(filter.slice(6)))) filter = 'all';
  const add = (value, label, iconName) => {
    const c = chip({ label, icon: iconName, active: filter === value, onClick: () => { filter = value; scheduleRender(); } });
    c.classList.add('contacts-filter');
    filtersEl.appendChild(c);
    return c;
  };
  add('all', t('plugin.contacts.filter.all', null, 'All'), 'ui/user');
  if (contacts.some((c) => c.favorite)) add('favorites', t('plugin.contacts.filter.favorites', null, 'Favourites'), 'ui/star');
  for (const g of groups) {
    const c = add(`group:${g.name}`, `${g.name} · ${g.count}`, null);
    c.addEventListener('contextmenu', (e) => { e.preventDefault(); void groupMenu(g.name); });
  }
}

async function groupMenu(name) {
  const next = await promptDialog(t('plugin.contacts.group.renamePrompt', { name }, 'Rename the group "{name}" (empty removes it from everyone)'), name);
  if (next === null || next.trim() === name) return;
  try {
    await api.renameGroup(name, next.trim());
    if (filter === `group:${name}`) filter = next.trim() ? `group:${next.trim()}` : 'all';
    await reload();
  } catch (e) { errorToast(e, t('plugin.contacts.toast.saveFailed', null, 'Could not save')); }
}

function visibleContacts() {
  return M.filterContacts(contacts, query, filter);
}

function renderList() {
  if (!listEl) return;
  listEl.textContent = '';
  const shown = visibleContacts();
  if (!shown.length) {
    indexEl.hidden = true;
    if (!loadedOnce) { listEl.appendChild(el('div', 'contacts-loading')).appendChild(spinner()); return; }
    const empty = contacts.length
      ? emptyState({ icon: 'ui/search', title: t('plugin.contacts.empty.noMatch', null, 'No contacts match') })
      : emptyState({
        icon: 'ui/user',
        title: t('plugin.contacts.empty.title', null, 'No contacts yet'),
        body: t('plugin.contacts.empty.body', null, 'Add a contact, import a vCard file or ask the assistant.'),
      });
    listEl.appendChild(empty);
    return;
  }
  const secs = M.sections(shown, { withFavorites: !query && filter === 'all' });
  for (const sec of secs) {
    const head = el('div', 'contacts-letter', sec.key === 'favorites' ? t('plugin.contacts.filter.favorites', null, 'Favourites') : sec.letter);
    head.dataset.letter = sec.letter;
    head.setAttribute('role', 'presentation');
    listEl.appendChild(head);
    const group = el('div', 'contacts-group');
    group.setAttribute('role', 'list');
    for (const c of sec.items) group.appendChild(row(c));
    listEl.appendChild(group);
  }
  const letters = new Set(secs.map((s) => s.letter));
  indexEl.hidden = !!query || shown.length < 12;
  for (const b of indexEl.children) b.classList.toggle('is-empty', !letters.has(b.dataset.letter));
}

function row(c) {
  const r = controlButton();
  r.className = 'contacts-row';
  r.setAttribute('role', 'listitem');
  r.dataset.id = c.contact_id;
  if (c.contact_id === selectedId && !selecting) r.classList.add('is-selected');
  if (selecting) {
    const box = el('span', 'contacts-check');
    box.setAttribute('aria-hidden', 'true');
    if (selection.has(c.contact_id)) { box.classList.add('is-checked'); box.appendChild(icon('ui/check', { size: 14 })); }
    r.appendChild(box);
    r.setAttribute('aria-pressed', String(selection.has(c.contact_id)));
  }
  r.appendChild(contactAvatar(c, 36));
  const main = el('span', 'contacts-row-main');
  main.appendChild(el('span', 'contacts-row-name', displayName(c)));
  const sub = c.company || c.email || c.phone;
  if (sub && sub !== c.display_name) main.appendChild(el('span', 'contacts-row-sub', sub));
  r.appendChild(main);
  if (c.favorite) {
    const star = icon('ui/star', { size: 14 });
    star.classList.add('contacts-row-star');
    star.setAttribute('aria-label', t('plugin.contacts.filter.favorites', null, 'Favourites'));
    r.appendChild(star);
  }
  r.addEventListener('click', () => {
    if (selecting) {
      if (selection.has(c.contact_id)) selection.delete(c.contact_id); else selection.add(c.contact_id);
      scheduleRender();
      return;
    }
    void openContact(c.contact_id);
  });
  return r;
}

function jumpTo(letter) {
  const heads = [...listEl.querySelectorAll('.contacts-letter')].filter((h) => h.dataset.letter !== '★');
  const order = M.INDEX_LETTERS;
  const target = heads.find((h) => order.indexOf(h.dataset.letter) >= order.indexOf(letter)) || heads[heads.length - 1];
  if (target) scrollEl.scrollTop = target.offsetTop - listEl.offsetTop;
}

/* ── Selection ──────────────────────────────────────────────── */

function setSelecting(on) {
  selecting = on;
  if (!on) selection.clear();
  selectBtn?.classList.toggle('is-active', on);
  selectBtn?.setAttribute('aria-pressed', String(on));
  scheduleRender();
}

function renderSelBar() {
  if (!selBarEl) return;
  selBarEl.hidden = !selecting;
  // "All" alone filters nothing: the row shows once there is a choice.
  filtersEl.hidden = selecting || filtersEl.children.length < 2;
  if (!selecting) return;
  selCountEl.textContent = tp('plugin.contacts.count.selected', selection.size, null, `${selection.size} selected`);
  for (const b of selBarEl.querySelectorAll('[data-needs]')) {
    b.disabled = selection.size < Number(b.dataset.needs);
  }
}

function buildSelBar() {
  selBarEl = el('div', 'contacts-selbar');
  selBarEl.hidden = true;
  selCountEl = el('span', 'contacts-selbar-count');
  const needs = (btn, n) => { btn.dataset.needs = String(n); return btn; };
  selBarEl.append(
    toolButton('ui/close', t('plugin.contacts.select.done', null, 'Done'), () => setSelecting(false)),
    selCountEl,
    toolButton('ui/select-all', t('plugin.contacts.select.all', null, 'Select all'), () => {
      const shown = visibleContacts();
      const all = shown.every((c) => selection.has(c.contact_id));
      for (const c of shown) { if (all) selection.delete(c.contact_id); else selection.add(c.contact_id); }
      scheduleRender();
    }),
    needs(toolButton('ui/star', t('plugin.contacts.action.favorite', null, 'Add to favourites'), () => void bulkFavorite()), 1),
    needs(toolButton('ui/layers', t('plugin.contacts.action.addToGroup', null, 'Add to group'), () => void bulkGroup()), 1),
    needs(toolButton('ui/download', t('plugin.contacts.action.exportSelected', null, 'Export selected'), () => void exportContacts([...selection])), 1),
    needs(toolButton('ui/link', t('plugin.contacts.action.merge', null, 'Merge'), () => void mergeSelected()), 2),
    needs(toolButton('ui/trash', t('plugin.contacts.action.deleteSelected', null, 'Delete selected'), () => void bulkDelete(), { danger: true }), 1),
  );
  return selBarEl;
}

async function bulkFavorite() {
  const ids = [...selection];
  try {
    for (const id of ids) await api.update(id, { favorite: true });
    await reload();
  } catch (e) { errorToast(e, t('plugin.contacts.toast.saveFailed', null, 'Could not save')); }
}

async function bulkGroup() {
  const name = await promptDialog(t('plugin.contacts.group.addPrompt', null, 'Group name'), filter.startsWith('group:') ? filter.slice(6) : '');
  if (!name || !name.trim()) return;
  try {
    await api.assign([...selection], name.trim(), true);
    await reload();
    toast(t('plugin.contacts.toast.grouped', { name: name.trim() }, 'Added to {name}'), { type: 'info' });
  } catch (e) { errorToast(e, t('plugin.contacts.toast.saveFailed', null, 'Could not save')); }
}

async function bulkDelete() {
  const n = selection.size;
  if (!await confirmDialog(tp('plugin.contacts.confirm.deleteMany', n, null, `Delete ${n} contacts?`))) return;
  try {
    await api.removeMany([...selection]);
    if (selection.has(selectedId)) { selectedId = null; detail = null; renderDetail(); }
    setSelecting(false);
    await reload();
  } catch (e) { errorToast(e, t('plugin.contacts.toast.deleteFailed', null, 'Could not delete')); }
}

async function mergeSelected() {
  const ids = [...selection];
  if (ids.length < 2) return;
  const names = ids.map((id) => displayName(contacts.find((c) => c.contact_id === id) || {})).join(', ');
  if (!await confirmDialog(t('plugin.contacts.confirm.merge', { names }, 'Merge {names} into one contact?'))) return;
  await doMerge(ids);
  setSelecting(false);
}

async function doMerge(ids) {
  try {
    const merged = await api.merge(ids);
    toast(t('plugin.contacts.toast.merged', null, 'Contacts merged'), { type: 'info' });
    await reload({ keepDetail: false });
    if (merged?.contact_id) await openContact(merged.contact_id);
    return true;
  } catch (e) {
    errorToast(e, t('plugin.contacts.toast.mergeFailed', null, 'Could not merge'));
    return false;
  }
}

/* ── Detail ─────────────────────────────────────────────────── */

async function openContact(id, { show = true } = {}) {
  selectedId = id;
  mode = 'view';
  editor = null;
  try {
    detail = await api.get(id);
  } catch (e) {
    detail = null;
    errorToast(e, t('plugin.contacts.toast.loadFailed', null, 'Could not load contacts'));
  }
  renderDetail();
  for (const r of listEl?.querySelectorAll('.contacts-row') || []) r.classList.toggle('is-selected', r.dataset.id === id);
  if (show) nav?.show('detail');
}

function setDetailBar(title, actions) {
  detailTitleEl.textContent = title || '';
  detailActionsEl.textContent = '';
  detailActionsEl.append(...actions);
}

function renderDetail() {
  if (!detailBodyEl) return;
  detailBodyEl.textContent = '';
  detailBodyEl.scrollTop = 0;
  if (mode === 'edit' || mode === 'new') { renderEditor(); return; }
  if (!detail) {
    setDetailBar('', []);
    detailBodyEl.appendChild(emptyState({
      icon: 'ui/user',
      title: contacts.length ? t('plugin.contacts.empty.pick', null, 'Pick a contact') : t('plugin.contacts.empty.title', null, 'No contacts yet'),
    }));
    return;
  }
  const c = detail;
  const favLabel = c.favorite ? t('plugin.contacts.action.unfavorite', null, 'Remove from favourites') : t('plugin.contacts.action.favorite', null, 'Add to favourites');
  const favBtn = toolButton('ui/star', favLabel, () => void toggleFavorite());
  favBtn.classList.toggle('is-active', !!c.favorite);
  favBtn.setAttribute('aria-pressed', String(!!c.favorite));
  setDetailBar(displayName(c), [
    favBtn,
    toolButton('ui/pencil', t('plugin.contacts.action.edit', null, 'Edit'), () => startEdit()),
    toolButton('ui/download', t('plugin.contacts.action.exportOne', null, 'Export vCard'), () => void exportContacts([c.contact_id])),
    toolButton('ui/trash', t('plugin.contacts.action.delete', null, 'Delete'), () => void deleteCurrent(), { danger: true }),
  ]);

  const head = el('header', 'contacts-hero');
  head.appendChild(contactAvatar(c, 96));
  const names = el('div', 'contacts-hero-text');
  names.appendChild(el('h2', 'contacts-hero-name', displayName(c)));
  const work = [c.title, [c.company, c.department].filter(Boolean).join(', ')].filter(Boolean);
  if (c.nickname && c.nickname !== c.display_name) work.unshift(`"${c.nickname}"`);
  if (work.length) names.appendChild(metaLine(work, 'contacts-hero-meta'));
  if (c.groups?.length) {
    const g = el('div', 'contacts-hero-groups');
    for (const name of c.groups) {
      const ch = chip({ label: name, onClick: () => { filter = `group:${name}`; scheduleRender(); nav?.back(); } });
      g.appendChild(ch);
    }
    names.appendChild(g);
  }
  head.appendChild(names);
  detailBodyEl.appendChild(head);

  const section = (title, rows) => {
    if (!rows.length) return;
    const s = el('section', 'contacts-section');
    s.appendChild(el('h3', 'contacts-section-title', title));
    const list = hairlineList('contacts-section-rows');
    for (const r of rows) list.appendChild(r);
    s.appendChild(list);
    detailBodyEl.appendChild(s);
  };
  const valueRow = (label, value, { copy = true, href = null } = {}) => {
    const lead = el('span', 'contacts-row-label', labelText(label) || ' ');
    const trail = copy ? toolButton('ui/copy', t('plugin.contacts.action.copy', null, 'Copy'), () => void copyText(value)) : null;
    const r = hairlineRow({ lead, title: value, trail });
    if (href) {
      const titleEl = r.querySelector('.ui-hairline-title');
      const a = el('a', 'contacts-link', value);
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      titleEl.textContent = '';
      titleEl.appendChild(a);
    }
    return r;
  };

  section(t('plugin.contacts.field.phones', null, 'Phone'), (c.phones || []).map((p) => valueRow(p.label, p.value)));
  section(t('plugin.contacts.field.emails', null, 'Email'), (c.emails || []).map((e) => valueRow(e.label, e.value)));
  section(t('plugin.contacts.field.addresses', null, 'Address'), (c.addresses || []).map((a) => {
    const text = [a.street, [a.postal_code, a.city].filter(Boolean).join(' '), a.region, a.country].filter(Boolean).join('\n');
    const r = valueRow(a.label, text);
    r.classList.add('contacts-address');
    return r;
  }));
  section(t('plugin.contacts.field.urls', null, 'Website'), (c.urls || []).map((u) => {
    const href = /^https?:\/\//i.test(u.value) ? u.value : `https://${u.value}`;
    return valueRow(u.label, u.value, { href });
  }));
  if (c.birthday) {
    const p = M.birthdayParts(c.birthday);
    const rows = [valueRow('', M.formatBirthday(c.birthday, getLocale()), { copy: false })];
    if (p?.year) {
      const now = new Date();
      let age = now.getFullYear() - p.year;
      if (now.getMonth() + 1 < p.month || (now.getMonth() + 1 === p.month && now.getDate() < p.day)) age -= 1;
      rows[0].appendChild(el('span', 'ui-meta', tp('plugin.contacts.age', age, null, `${age} years`)));
    }
    section(t('plugin.contacts.field.birthday', null, 'Birthday'), rows);
  }
  if (c.notes) {
    const s = el('section', 'contacts-section');
    s.appendChild(el('h3', 'contacts-section-title', t('plugin.contacts.field.notes', null, 'Notes')));
    s.appendChild(el('p', 'contacts-notes', c.notes));
    detailBodyEl.appendChild(s);
  }
  if (c.account_id) {
    const acc = accounts.find((a) => a.account_id === c.account_id);
    detailBodyEl.appendChild(metaLine([t('plugin.contacts.syncedWith', { name: acc?.label || 'CardDAV' }, 'Synced with {name}')], 'contacts-account-line'));
  }
}

async function toggleFavorite() {
  if (!detail) return;
  try {
    detail = await api.update(detail.contact_id, { favorite: !detail.favorite });
    renderDetail();
    await reload({ keepDetail: false });
  } catch (e) { errorToast(e, t('plugin.contacts.toast.saveFailed', null, 'Could not save')); }
}

async function deleteCurrent() {
  if (!detail) return;
  if (!await confirmDialog(t('plugin.contacts.confirm.delete', { name: displayName(detail) }, 'Delete {name}?'))) return;
  try {
    await api.remove(detail.contact_id);
    selectedId = null;
    detail = null;
    renderDetail();
    nav?.back();
    await reload({ keepDetail: false });
    toast(t('plugin.contacts.toast.deleted', null, 'Contact deleted'), { type: 'info' });
  } catch (e) { errorToast(e, t('plugin.contacts.toast.deleteFailed', null, 'Could not delete')); }
}

/* ── Editor ─────────────────────────────────────────────────── */

function startNew() {
  mode = 'new';
  detail = null;
  selectedId = null;
  for (const r of listEl?.querySelectorAll('.contacts-row.is-selected') || []) r.classList.remove('is-selected');
  renderDetail();
  nav?.show('detail');
  editor?.focus?.();
}

function startEdit() {
  if (!detail) return;
  mode = 'edit';
  renderDetail();
}

function cancelEdit() {
  const wasNew = mode === 'new';
  mode = 'view';
  editor = null;
  renderDetail();
  if (wasNew && !detail) nav?.back();
}

function labelSelect(kind, value) {
  const std = M.LABELS[kind];
  const options = std.map((l) => ({ value: l, label: labelText(l) }));
  const cur = String(value || '');
  if (cur && !std.includes(cur.toLowerCase())) options.push({ value: cur, label: cur });
  options.push({ value: '__custom', label: t('plugin.contacts.label.custom', null, 'Custom label') });
  const sel = selectControl({
    options,
    value: cur ? (std.includes(cur.toLowerCase()) ? cur.toLowerCase() : cur) : std[0],
    label: t('plugin.contacts.field.label', null, 'Label'),
  });
  let last = sel.value;
  sel.addEventListener('change', async () => {
    if (sel.value !== '__custom') { last = sel.value; return; }
    const name = await promptDialog(t('plugin.contacts.label.customPrompt', null, 'Label name'), '');
    if (name && name.trim()) {
      const opts = [...sel.options].filter((o) => o.value !== '__custom').map((o) => ({ value: o.value, label: o.textContent }));
      if (!opts.some((o) => o.value === name.trim())) opts.push({ value: name.trim(), label: name.trim() });
      opts.push({ value: '__custom', label: t('plugin.contacts.label.custom', null, 'Custom label') });
      sel.setOptions(opts);
      sel.value = name.trim();
      last = sel.value;
    } else {
      sel.value = last;
    }
  });
  sel.classList.add('contacts-label-select');
  return sel;
}

/** A repeatable list of labelled values (emails, phones, websites). */
function multiField(kind, title, items, { type = 'text', placeholder = '', inputMode } = {}) {
  const wrap = el('div', 'contacts-multi');
  const head = el('div', 'contacts-multi-head');
  head.appendChild(el('span', 'ui-label', title));
  const rowsEl = el('div', 'contacts-multi-rows');
  const addRow = (item = {}) => {
    const r = el('div', 'contacts-multi-row');
    const sel = labelSelect(kind, item.label);
    const inp = input({ type, value: item.value || '', placeholder, label: title, inputMode });
    const del = toolButton('ui/trash', t('plugin.contacts.action.removeField', null, 'Remove'), () => r.remove());
    r.append(sel, inp, del);
    r.read = () => ({ label: sel.value === '__custom' ? '' : sel.value, value: inp.value.trim() });
    rowsEl.appendChild(r);
    return inp;
  };
  for (const it of items) addRow(it);
  const add = toolButton('ui/plus', t(`plugin.contacts.add.${kind}`, null, `Add ${kind}`), () => addRow().focus());
  head.appendChild(add);
  wrap.append(head, rowsEl);
  wrap.read = () => [...rowsEl.children].map((r) => r.read()).filter((x) => x.value);
  return wrap;
}

function addressField(items) {
  const title = t('plugin.contacts.field.addresses', null, 'Address');
  const wrap = el('div', 'contacts-multi');
  const head = el('div', 'contacts-multi-head');
  head.appendChild(el('span', 'ui-label', title));
  const rowsEl = el('div', 'contacts-multi-rows');
  const addRow = (a = {}) => {
    const r = el('div', 'contacts-address-row');
    const top = el('div', 'contacts-multi-row');
    const sel = labelSelect('address', a.label);
    const street = input({ value: a.street || '', placeholder: t('plugin.contacts.field.street', null, 'Street'), label: t('plugin.contacts.field.street', null, 'Street') });
    const del = toolButton('ui/trash', t('plugin.contacts.action.removeField', null, 'Remove'), () => r.remove());
    top.append(sel, street, del);
    const grid = el('div', 'contacts-address-grid');
    const f = (key, label, value) => { const i = input({ value: value || '', placeholder: label, label }); i.dataset.key = key; grid.appendChild(i); return i; };
    const postal = f('postal_code', t('plugin.contacts.field.postalCode', null, 'Postal code'), a.postal_code);
    const city = f('city', t('plugin.contacts.field.city', null, 'City'), a.city);
    const region = f('region', t('plugin.contacts.field.region', null, 'Region'), a.region);
    const country = f('country', t('plugin.contacts.field.country', null, 'Country'), a.country);
    r.append(top, grid);
    r.read = () => ({
      label: sel.value === '__custom' ? '' : sel.value, street: street.value.trim(), city: city.value.trim(),
      region: region.value.trim(), postal_code: postal.value.trim(), country: country.value.trim(),
    });
    rowsEl.appendChild(r);
    return street;
  };
  for (const a of items) addRow(a);
  head.appendChild(toolButton('ui/plus', t('plugin.contacts.add.address', null, 'Add address'), () => addRow().focus()));
  wrap.append(head, rowsEl);
  wrap.read = () => [...rowsEl.children].map((r) => r.read()).filter((a) => a.street || a.city || a.region || a.postal_code || a.country);
  return wrap;
}

function groupsField(current) {
  const wrap = el('div', 'contacts-multi');
  const head = el('div', 'contacts-multi-head');
  head.appendChild(el('span', 'ui-label', t('plugin.contacts.field.groups', null, 'Groups')));
  const chipsEl = el('div', 'contacts-group-chips');
  const chosen = new Map(current.map((g) => [M.fold(g), g]));
  const all = new Map(M.groupCounts(contacts).map((g) => [M.fold(g.name), g.name]));
  for (const g of current) if (!all.has(M.fold(g))) all.set(M.fold(g), g);
  const render = () => {
    chipsEl.textContent = '';
    for (const [key, name] of [...all.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      chipsEl.appendChild(chip({
        label: name, active: chosen.has(key),
        onClick: () => { if (chosen.has(key)) chosen.delete(key); else chosen.set(key, name); render(); },
      }));
    }
  };
  const newInput = input({ placeholder: t('plugin.contacts.group.newPlaceholder', null, 'New group'), label: t('plugin.contacts.group.newPlaceholder', null, 'New group') });
  const addNew = () => {
    const name = newInput.value.trim();
    if (!name) return;
    all.set(M.fold(name), all.get(M.fold(name)) || name);
    chosen.set(M.fold(name), all.get(M.fold(name)));
    newInput.value = '';
    render();
  };
  newInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addNew(); } });
  const addRow = el('div', 'contacts-multi-row');
  addRow.append(newInput, toolButton('ui/plus', t('plugin.contacts.group.add', null, 'Add group'), addNew));
  render();
  wrap.append(head, chipsEl, addRow);
  wrap.read = () => { addNew(); return [...chosen.values()]; };
  return wrap;
}

function photoField(c) {
  const wrap = el('div', 'contacts-photo-field');
  let pending; // undefined: unchanged, null: removed, string: new data URL
  const preview = el('div', 'contacts-photo-preview');
  const draw = () => {
    preview.textContent = '';
    const src = pending === undefined ? c.photo_url : pending;
    preview.appendChild(contactAvatar({ display_name: c.display_name || '', photo_url: src || '' }, 88));
  };
  const pick = el('input');
  pick.type = 'file';
  pick.accept = 'image/*';
  pick.hidden = true;
  pick.addEventListener('change', async () => {
    const file = pick.files?.[0];
    pick.value = '';
    if (!file) return;
    const data = await cropPhoto(file);
    if (data) { pending = data; draw(); removeBtn.disabled = false; }
  });
  const changeBtn = toolButton('ui/image', t('plugin.contacts.photo.choose', null, 'Choose photo'), () => pick.click());
  const removeBtn = toolButton('ui/trash', t('plugin.contacts.photo.remove', null, 'Remove photo'), () => { pending = null; draw(); removeBtn.disabled = true; });
  removeBtn.disabled = !c.photo_url;
  const btns = el('div', 'contacts-photo-actions');
  btns.append(changeBtn, removeBtn);
  wrap.append(preview, btns, pick);
  draw();
  wrap.read = () => pending;
  return wrap;
}

function renderEditor() {
  const c = mode === 'edit' && detail ? detail : { emails: [], phones: [], addresses: [], urls: [], groups: filter.startsWith('group:') ? [filter.slice(6)] : [] };
  const isNew = mode === 'new';
  const saveBtn = toolButton('ui/check', t('plugin.contacts.action.save', null, 'Save'), () => void saveEditor(), { variant: 'primary' });
  saveBtn.dataset.keep = '';
  setDetailBar(isNew ? t('plugin.contacts.newContact', null, 'New contact') : t('plugin.contacts.editContact', null, 'Edit contact'), [
    toolButton('ui/close', t('plugin.contacts.action.cancel', null, 'Cancel'), cancelEdit),
    saveBtn,
  ]);

  const form = el('form', 'contacts-editor');
  form.addEventListener('submit', (e) => { e.preventDefault(); void saveEditor(); });
  const photo = photoField(c);
  const nameGrid = el('div', 'contacts-grid');
  const f = (key, label, opts = {}) => {
    const i = input({ value: c[key] || '', maxlength: 200, ...opts });
    nameGrid.appendChild(field({ label, control: i }));
    return i;
  };
  const given = f('given_name', t('plugin.contacts.field.givenName', null, 'First name'), { autocomplete: 'off' });
  const family = f('family_name', t('plugin.contacts.field.familyName', null, 'Last name'), { autocomplete: 'off' });
  const middle = f('middle_name', t('plugin.contacts.field.middleName', null, 'Middle name'));
  const nickname = f('nickname', t('plugin.contacts.field.nickname', null, 'Nickname'));
  const prefix = f('prefix', t('plugin.contacts.field.prefix', null, 'Title before the name'));
  const suffix = f('suffix', t('plugin.contacts.field.suffix', null, 'Suffix'));
  const company = f('company', t('plugin.contacts.field.company', null, 'Company'));
  const department = f('department', t('plugin.contacts.field.department', null, 'Department'));
  const title = f('title', t('plugin.contacts.field.jobTitle', null, 'Job title'));

  const top = el('div', 'contacts-editor-top');
  top.append(photo, nameGrid);

  const phones = multiField('phone', t('plugin.contacts.field.phones', null, 'Phone'), c.phones?.length ? c.phones : (isNew ? [{ label: 'mobile' }] : []), { type: 'tel', inputMode: 'tel' });
  const emails = multiField('email', t('plugin.contacts.field.emails', null, 'Email'), c.emails?.length ? c.emails : (isNew ? [{ label: 'home' }] : []), { type: 'email', inputMode: 'email' });
  const addresses = addressField(c.addresses || []);
  const urls = multiField('url', t('plugin.contacts.field.urls', null, 'Website'), c.urls || [], { type: 'url', inputMode: 'url' });

  const bdayInput = input({ type: 'date', value: M.birthdayInput(c.birthday), label: t('plugin.contacts.field.birthday', null, 'Birthday') });
  const noYear = checkbox({ label: t('plugin.contacts.field.noYear', null, 'Year unknown'), checked: !!M.birthdayParts(c.birthday) && M.birthdayParts(c.birthday).year === null });
  const bdayRow = el('div', 'contacts-multi-row contacts-bday-row');
  bdayRow.append(bdayInput, noYear);
  const bday = field({ label: t('plugin.contacts.field.birthday', null, 'Birthday'), control: bdayRow });

  const groups = groupsField(c.groups || []);
  const fav = toggleRow({ label: t('plugin.contacts.filter.favorites', null, 'Favourites'), checked: !!c.favorite });

  let accountSel = null;
  if (accounts.length) {
    accountSel = selectControl({
      label: t('plugin.contacts.field.account', null, 'Saved in'),
      options: [{ value: '', label: t('plugin.contacts.account.local', null, 'This device') },
        ...accounts.map((a) => ({ value: a.account_id, label: a.label }))],
      value: c.account_id || '',
    });
  }
  const notes = textarea({ value: c.notes || '', rows: 4, placeholder: t('plugin.contacts.field.notes', null, 'Notes') });

  form.append(top, phones, emails, addresses, urls, bday, groups, fav);
  if (accountSel) form.appendChild(field({ label: t('plugin.contacts.field.account', null, 'Saved in'), control: accountSel }));
  form.appendChild(field({ label: t('plugin.contacts.field.notes', null, 'Notes'), control: notes }));
  // Enter in a field saves; a hidden submit makes the form submittable.
  const submit = el('button');
  submit.type = 'submit';
  submit.hidden = true;
  form.appendChild(submit);
  detailBodyEl.appendChild(form);

  editor = {
    focus: () => given.focus(),
    read: () => ({
      given_name: given.value, family_name: family.value, middle_name: middle.value, nickname: nickname.value,
      prefix: prefix.value, suffix: suffix.value, company: company.value, department: department.value, title: title.value,
      phones: phones.read(), emails: emails.read(), addresses: addresses.read(), urls: urls.read(),
      birthday: M.birthdayValue(bdayInput.value, noYear.isChecked()),
      groups: groups.read(), favorite: fav.toggle.isChecked(), notes: notes.value,
      ...(accountSel ? { account_id: accountSel.value } : {}),
    }),
    photo: () => photo.read(),
  };
  if (isNew) setTimeout(() => given.focus(), 50);
}

async function saveEditor() {
  if (!editor) return;
  const body = editor.read();
  const photo = editor.photo();
  const blank = !body.given_name.trim() && !body.family_name.trim() && !body.middle_name.trim() && !body.nickname.trim()
    && !body.company.trim() && !body.emails.length && !body.phones.length;
  if (blank) {
    toast(t('plugin.contacts.toast.needName', null, 'Add a name, a company, an email or a phone'), { type: 'error' });
    return;
  }
  try {
    let saved;
    if (mode === 'new') {
      saved = await api.create({ ...body, ...(photo ? { photo } : {}) });
    } else {
      saved = await api.update(detail.contact_id, body);
      if (photo !== undefined) saved = await api.photo(detail.contact_id, photo);
    }
    mode = 'view';
    editor = null;
    detail = saved;
    selectedId = saved.contact_id;
    renderDetail();
    await reload({ keepDetail: false });
    toast(t('plugin.contacts.toast.saved', null, 'Contact saved'), { type: 'info' });
  } catch (e) { errorToast(e, t('plugin.contacts.toast.saveFailed', null, 'Could not save')); }
}

/* ── Photo crop ─────────────────────────────────────────────── */

const CROP_VIEW = 260;

function cropPhoto(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onerror = () => { URL.revokeObjectURL(url); toast(t('plugin.contacts.photo.unsupported', null, 'This image cannot be opened'), { type: 'error' }); resolve(null); };
    img.onload = () => {
      let zoom = 1;
      let pan = { x: 0, y: 0 };
      let result = null;
      const stage = el('div', 'contacts-crop-stage');
      stage.style.width = stage.style.height = `${CROP_VIEW}px`;
      const shown = img.cloneNode();
      shown.className = 'contacts-crop-img';
      shown.draggable = false;
      stage.appendChild(shown);
      const layout = () => {
        const r = M.cropRect(img.naturalWidth, img.naturalHeight, CROP_VIEW, zoom, pan.x, pan.y);
        pan = { x: r.panX, y: r.panY };
        shown.style.width = `${img.naturalWidth * r.scale}px`;
        shown.style.height = `${img.naturalHeight * r.scale}px`;
        shown.style.transform = `translate(${-r.sx * r.scale}px, ${-r.sy * r.scale}px)`;
        return r;
      };
      let drag = null;
      stage.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, pan: { ...pan } }; stage.setPointerCapture?.(e.pointerId); });
      stage.addEventListener('pointermove', (e) => {
        if (!drag) return;
        pan = { x: drag.pan.x + e.clientX - drag.x, y: drag.pan.y + e.clientY - drag.y };
        layout();
      });
      const end = () => { drag = null; };
      stage.addEventListener('pointerup', end);
      stage.addEventListener('pointercancel', end);
      stage.addEventListener('wheel', (e) => { e.preventDefault(); zoom = Math.min(4, Math.max(1, zoom * (e.deltaY < 0 ? 1.08 : 1 / 1.08))); zoomSlider.value = String(zoom); layout(); }, { passive: false });
      const zoomSlider = slider({ min: 1, max: 4, step: 0.01, value: 1, onInput: (v) => { zoom = v; layout(); } });
      zoomSlider.setAttribute('aria-label', t('plugin.contacts.photo.zoom', null, 'Zoom'));
      const actions = el('div', 'ui-row contacts-dialog-actions');
      const dlg = modal({
        title: t('plugin.contacts.photo.cropTitle', null, 'Crop photo'),
        body: [stage, field({ label: t('plugin.contacts.photo.zoom', null, 'Zoom'), control: zoomSlider }), actions],
        removeOnClose: true,
        onClose: () => { URL.revokeObjectURL(url); resolve(result); },
      });
      actions.append(
        button({ icon: 'ui/close', label: t('plugin.contacts.action.cancel', null, 'Cancel'), variant: 'ghost', size: 'sm', onClick: () => dlg.close() }),
        button({ icon: 'ui/check', label: t('plugin.contacts.photo.use', null, 'Use photo'), variant: 'primary', size: 'sm', onClick: () => {
          const r = layout();
          const out = Math.min(512, Math.round(r.side));
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = out;
          canvas.getContext('2d').drawImage(img, r.sx, r.sy, r.side, r.side, 0, 0, out, out);
          result = canvas.toDataURL('image/jpeg', 0.9);
          dlg.close();
        } }),
      );
      dlg.open();
      layout();
    };
    img.src = url;
  });
}

/* ── Import / export ────────────────────────────────────────── */

function vcardVersion() {
  try { return localStorage.getItem(PREF_VCARD) === '4.0' ? '4.0' : '3.0'; } catch { return '3.0'; }
}

async function exportContacts(ids = []) {
  try {
    const blob = await api.exportVcf({ ids, version: vcardVersion() });
    const one = ids.length === 1 ? contacts.find((c) => c.contact_id === ids[0]) : null;
    const base = one ? displayName(one).replace(/[\\/:*?"<>|]+/g, '-') : 'contacts';
    downloadBlob(blob, `${base}.vcf`);
  } catch (e) { errorToast(e, t('plugin.contacts.toast.exportFailed', null, 'Could not export')); }
}

async function importFiles(files) {
  let created = 0;
  let updated = 0;
  for (const file of files) {
    try {
      const text = await file.text();
      const rep = await api.importVcf(text);
      created += rep?.created || 0;
      updated += rep?.updated || 0;
    } catch (e) {
      errorToast(e, t('plugin.contacts.toast.importFailed', null, 'Could not import'));
    }
  }
  if (created || updated) {
    toast(t('plugin.contacts.toast.imported', { created, updated }, 'Imported: {created} new, {updated} updated'), { type: 'info' });
    await reload();
  }
}

/* ── Duplicates ─────────────────────────────────────────────── */

async function openDuplicates() {
  const body = el('div', 'contacts-dialog-body');
  body.appendChild(spinner());
  const dlg = modal({ title: t('plugin.contacts.dupes.title', null, 'Possible duplicates'), wide: true, body: [body], removeOnClose: true });
  dlg.open();
  let groups = [];
  try { groups = await api.duplicates(); } catch (e) { errorToast(e, t('plugin.contacts.toast.loadFailed', null, 'Could not load contacts')); }
  const render = () => {
    body.textContent = '';
    if (!groups.length) {
      body.appendChild(emptyState({ icon: 'ui/check', title: t('plugin.contacts.dupes.none', null, 'No duplicates found') }));
      return;
    }
    groups.forEach((g, gi) => {
      const card = el('section', 'contacts-dupe');
      const why = { email: t('plugin.contacts.dupes.sameEmail', null, 'Same email'), phone: t('plugin.contacts.dupes.samePhone', null, 'Same phone'), name: t('plugin.contacts.dupes.sameName', null, 'Same name') }[g.reason] || '';
      const head = el('div', 'contacts-dupe-head');
      head.appendChild(metaLine([why]));
      head.appendChild(button({ icon: 'ui/link', label: t('plugin.contacts.action.merge', null, 'Merge'), variant: 'primary', size: 'sm', onClick: async () => {
        if (await doMerge(g.contacts.map((c) => c.contact_id))) { groups.splice(gi, 1); render(); }
      } }));
      card.appendChild(head);
      const list = hairlineList();
      for (const c of g.contacts) {
        list.appendChild(hairlineRow({ lead: contactAvatar(c, 28), title: displayName(c), sub: [c.email, c.phone].filter(Boolean).join(' · ') }));
      }
      card.appendChild(list);
      body.appendChild(card);
    });
  };
  render();
}

/* ── Birthdays ──────────────────────────────────────────────── */

async function openBirthdays() {
  const listWrap = el('div', 'contacts-dialog-body');
  listWrap.appendChild(spinner());
  const reminders = toggleRow({
    label: t('plugin.contacts.settings.reminders', null, 'Birthday reminders'),
    hint: t('plugin.contacts.settings.remindersHint', null, 'A notification on the day'),
    checked: !!settings.birthday_reminders,
    onChange: (v) => void saveSetting({ birthday_reminders: v }),
  });
  const dlg = modal({ title: t('plugin.contacts.birthdays.title', null, 'Upcoming birthdays'), body: [reminders, listWrap], removeOnClose: true });
  dlg.open();
  let rows = [];
  try { rows = await api.birthdays(90); } catch (e) { errorToast(e, t('plugin.contacts.toast.loadFailed', null, 'Could not load contacts')); }
  listWrap.textContent = '';
  if (!rows.length) {
    listWrap.appendChild(emptyState({ icon: 'ui/calendar', title: t('plugin.contacts.birthdays.none', null, 'No birthdays in the next three months') }));
    return;
  }
  const list = hairlineList();
  const today = M.isoDay();
  const fmt = new Intl.DateTimeFormat(getLocale() || undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
  for (const b of rows) {
    const [y, m, d] = b.date.split('-').map(Number);
    const when = b.date === today ? t('plugin.contacts.birthdays.today', null, 'Today') : fmt.format(new Date(Date.UTC(y, m - 1, d)));
    const lead = el('span', 'contacts-row-label', when);
    const r = hairlineRow({
      lead, title: b.name,
      meta: b.age != null ? tp('plugin.contacts.birthdays.turns', b.age, null, `turns ${b.age}`) : '',
      onClick: () => { dlg.close(); void openContact(b.contact_id); },
    });
    list.appendChild(r);
  }
  listWrap.appendChild(list);
}

async function saveSetting(patch) {
  try {
    settings = { ...settings, ...(await api.saveSettings(patch)) };
  } catch (e) { errorToast(e, t('plugin.contacts.toast.saveFailed', null, 'Could not save')); }
}

/* ── Settings and CardDAV accounts ──────────────────────────── */

async function openSettings() {
  const sort = segmented({
    label: t('plugin.contacts.settings.sortBy', null, 'Sort by'),
    options: [
      { value: 'family', label: t('plugin.contacts.settings.sortFamily', null, 'Last name') },
      { value: 'given', label: t('plugin.contacts.settings.sortGiven', null, 'First name') },
    ],
    value: settings.sort_order === 'given' ? 'given' : 'family',
    onChange: async (v) => { await saveSetting({ sort_order: v }); await reload(); },
  });
  const reminders = toggleRow({
    label: t('plugin.contacts.settings.reminders', null, 'Birthday reminders'),
    hint: t('plugin.contacts.settings.remindersHint', null, 'A notification on the day'),
    checked: !!settings.birthday_reminders,
    onChange: (v) => void saveSetting({ birthday_reminders: v }),
  });
  const v4 = toggleRow({
    label: t('plugin.contacts.settings.vcard4', null, 'Export as vCard 4.0'),
    hint: t('plugin.contacts.settings.vcard4Hint', null, 'Off: vCard 3.0, read by every address book'),
    checked: vcardVersion() === '4.0',
    onChange: (v) => { try { localStorage.setItem(PREF_VCARD, v ? '4.0' : '3.0'); } catch (_) { /* private mode */ } },
  });

  const accountsEl = el('div', 'contacts-accounts');
  const renderAccounts = () => {
    accountsEl.textContent = '';
    accountsEl.appendChild(el('h3', 'contacts-section-title', t('plugin.contacts.accounts.title', null, 'CardDAV accounts')));
    if (accounts.length) {
      const list = hairlineList();
      for (const a of accounts) {
        const status = a.last_error
          ? a.last_error
          : a.last_sync ? t('plugin.contacts.accounts.lastSync', { when: formatSync(a.last_sync) }, 'Synced {when}') : t('plugin.contacts.accounts.never', null, 'Not synced yet');
        const trail = el('span', 'contacts-account-actions');
        trail.append(
          toolButton('ui/refresh', t('plugin.contacts.accounts.sync', null, 'Sync now'), async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            try {
              const res = await api.sync(a.account_id);
              const s = res?.sync || {};
              toast(t('plugin.contacts.toast.synced', { down: s.downloaded || 0, up: s.uploaded || 0 }, 'Synced: {down} received, {up} sent'), { type: 'info' });
            } catch (err) { errorToast(err, t('plugin.contacts.toast.syncFailed', null, 'Sync failed')); }
            btn.disabled = false;
            await loadAccounts();
            renderAccounts();
            await reload();
          }),
          toolButton('ui/trash', t('plugin.contacts.accounts.remove', null, 'Remove account'), async () => {
            if (!await confirmDialog(t('plugin.contacts.accounts.removeConfirm', { name: a.label }, 'Remove {name}? Its contacts stay on this device.'))) return;
            try { await api.removeAccount(a.account_id, true); } catch (err) { errorToast(err, t('plugin.contacts.toast.saveFailed', null, 'Could not save')); }
            await loadAccounts();
            renderAccounts();
            await reload();
          }, { danger: true }),
        );
        const r = hairlineRow({ title: a.label, sub: `${a.username ? `${a.username} · ` : ''}${status}`, meta: tp('plugin.contacts.count.contacts', a.contacts || 0, null, `${a.contacts || 0} contacts`), trail });
        if (a.last_error) r.classList.add('has-error');
        list.appendChild(r);
      }
      accountsEl.appendChild(list);
    }
    const url = input({ type: 'url', placeholder: 'https://', label: t('plugin.contacts.accounts.url', null, 'Server address') });
    const user = input({ autocomplete: 'username', label: t('plugin.contacts.accounts.username', null, 'User name') });
    const pass = input({ type: 'password', autocomplete: 'current-password', label: t('plugin.contacts.accounts.password', null, 'Password') });
    const label = input({ label: t('plugin.contacts.accounts.label', null, 'Name (optional)') });
    const upload = toggleRow({ label: t('plugin.contacts.accounts.uploadLocal', null, 'Upload the contacts on this device') });
    const connect = button({ icon: 'ui/network', label: t('plugin.contacts.accounts.connect', null, 'Connect'), variant: 'primary', size: 'sm' });
    connect.addEventListener('click', async () => {
      if (!/^https?:\/\//i.test(url.value.trim())) { toast(t('plugin.contacts.accounts.urlRequired', null, 'Enter the server address, starting with https://'), { type: 'error' }); return; }
      connect.setLoading(true);
      try {
        const res = await api.addAccount({ url: url.value.trim(), username: user.value.trim(), password: pass.value, label: label.value.trim(), upload_local: upload.toggle.isChecked() });
        if (res?.sync?.error) errorToast({ message: res.sync.error }, t('plugin.contacts.toast.syncFailed', null, 'Sync failed'));
        else toast(t('plugin.contacts.accounts.connected', null, 'Account connected'), { type: 'info' });
        await loadAccounts();
        renderAccounts();
        await reload();
      } catch (err) { errorToast(err, t('plugin.contacts.accounts.connectFailed', null, 'Could not connect')); }
      connect.setLoading(false);
    });
    const form = el('div', 'contacts-account-form');
    form.append(
      el('h3', 'contacts-section-title', t('plugin.contacts.accounts.add', null, 'Add an account')),
      field({ label: t('plugin.contacts.accounts.url', null, 'Server address'), control: url, hint: t('plugin.contacts.accounts.urlHint', null, 'The address book URL or the server address (Nextcloud, iCloud, Fastmail, Radicale…)') }),
      field({ label: t('plugin.contacts.accounts.username', null, 'User name'), control: user }),
      field({ label: t('plugin.contacts.accounts.password', null, 'Password'), control: pass, hint: t('plugin.contacts.accounts.passwordHint', null, 'Stored encrypted on this device. Use an app password where the provider offers one.') }),
      field({ label: t('plugin.contacts.accounts.label', null, 'Name (optional)'), control: label }),
      upload,
      connect,
    );
    accountsEl.appendChild(form);
  };
  await loadAccounts();
  renderAccounts();
  const dlg = modal({
    title: t('plugin.contacts.settings.title', null, 'Contacts settings'),
    wide: true,
    body: [field({ label: t('plugin.contacts.settings.sortBy', null, 'Sort by'), control: sort }), reminders, v4, accountsEl],
    removeOnClose: true,
    onClose: () => sort.destroy?.(),
  });
  dlg.open();
}

/* ── Tile lifecycle ─────────────────────────────────────────── */

export function mountContactsTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();

  tileEl = el('section', 'tile contacts-tile');
  tileEl.dataset.plugin = CONTACTS_PLUGIN;

  const bar = el('div', 'contacts-bar');
  bar.dataset.windowBar = '';
  searchEl = searchBar({
    placeholder: t('plugin.contacts.search.placeholder', null, 'Search contacts'),
    label: t('plugin.contacts.search.label', null, 'Search contacts'),
    onInput: (v) => { query = v; scheduleRender(); },
    onClear: () => { query = ''; scheduleRender(); },
  });
  searchEl.classList.add('contacts-search');
  const newLabel = t('plugin.contacts.newContact', null, 'New contact');
  const newBtn = button({ icon: 'ui/plus', label: newLabel, variant: 'primary', size: 'sm', onClick: startNew });
  newBtn.dataset.keep = '';
  selectBtn = toolButton('ui/select-all', t('plugin.contacts.select.title', null, 'Select'), () => setSelecting(!selecting));
  selectBtn.setAttribute('aria-pressed', 'false');
  fileInput = el('input');
  fileInput.type = 'file';
  fileInput.accept = '.vcf,.vcard,text/vcard,text/x-vcard';
  fileInput.multiple = true;
  fileInput.hidden = true;
  fileInput.addEventListener('change', () => { const files = [...(fileInput.files || [])]; fileInput.value = ''; if (files.length) void importFiles(files); });
  bar.append(
    searchEl, newBtn, selectBtn,
    toolButton('ui/upload', t('plugin.contacts.action.import', null, 'Import vCard'), () => fileInput.click()),
    toolButton('ui/download', t('plugin.contacts.action.exportAll', null, 'Export all'), () => void exportContacts([])),
    toolButton('ui/calendar', t('plugin.contacts.birthdays.title', null, 'Upcoming birthdays'), () => void openBirthdays()),
    toolButton('ui/layers', t('plugin.contacts.dupes.title', null, 'Possible duplicates'), () => void openDuplicates()),
    toolButton('ui/settings', t('plugin.contacts.settings.title', null, 'Contacts settings'), () => void openSettings()),
    fileInput,
  );
  tileEl.appendChild(bar);

  const shell = el('div', 'contacts-shell');
  const listPane = el('div', 'contacts-list-pane');
  filtersEl = el('div', 'contacts-filters');
  filtersEl.setAttribute('role', 'toolbar');
  filtersEl.setAttribute('aria-label', t('plugin.contacts.filter.label', null, 'Filter contacts'));
  const listWrap = el('div', 'contacts-list-wrap');
  scrollEl = el('div', 'contacts-scroll');
  listEl = el('div', 'contacts-list');
  scrollEl.appendChild(listEl);
  indexEl = el('nav', 'contacts-index');
  indexEl.setAttribute('aria-label', t('plugin.contacts.index', null, 'Alphabetical index'));
  for (const letter of M.INDEX_LETTERS) {
    const b = controlButton();
    b.className = 'contacts-index-letter';
    b.textContent = letter;
    b.dataset.letter = letter;
    b.tabIndex = -1;
    b.addEventListener('click', () => jumpTo(letter));
    indexEl.appendChild(b);
  }
  // Sliding a finger along the index jumps as it goes.
  indexEl.addEventListener('pointermove', (e) => {
    if (!e.buttons && e.pointerType === 'mouse') return;
    const hit = document.elementFromPoint?.(e.clientX, e.clientY);
    if (hit?.dataset?.letter && indexEl.contains(hit)) jumpTo(hit.dataset.letter);
  });
  listWrap.append(scrollEl, indexEl);
  listPane.append(filtersEl, buildSelBar(), listWrap);

  detailPane = el('div', 'contacts-detail-pane');
  detailBarEl = el('div', 'contacts-detail-bar');
  detailBarEl.dataset.paneBar = '';
  detailTitleEl = el('span', 'contacts-detail-title');
  detailActionsEl = el('div', 'contacts-detail-actions');
  detailBarEl.append(detailTitleEl, detailActionsEl);
  detailBodyEl = el('div', 'contacts-detail-body');
  detailPane.append(detailBarEl, detailBodyEl);

  shell.append(listPane, detailPane);
  tileEl.appendChild(shell);
  nav = paneStack(shell, {
    panes: [{ id: 'list', el: listPane }, { id: 'detail', el: detailPane }],
    onChange: ({ id, stacked }) => {
      // Back from an unsaved new contact discards it.
      if (stacked && id === 'list' && mode === 'new') { mode = 'view'; editor = null; renderDetail(); }
    },
  });
  releasePull = pullRefresh(scrollEl, () => reload());

  renderFilters();
  renderList();
  renderDetail();
  void reload().then(() => {
    const id = takePendingFocus();
    if (id && tileEl) void openContact(id);
    syncStale();
  });
  return tileEl;
}

export function unmountContactsTile() {
  if (renderFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(renderFrame);
  renderFrame = 0;
  nav?.destroy();
  nav = null;
  releasePull?.();
  releasePull = null;
  tileEl?.remove();
  tileEl = null;
  searchEl = selectBtn = filtersEl = selBarEl = selCountEl = scrollEl = listEl = indexEl = null;
  detailPane = detailBarEl = detailTitleEl = detailActionsEl = detailBodyEl = fileInput = null;
  editor = null;
  mode = 'view';
  selecting = false;
  selection.clear();
}

export function getContactsTileElement() {
  return tileEl;
}

/* ── AI wiring ──────────────────────────────────────────────── */

function onAgentActions(e) {
  const actions = (e.detail || []).filter((a) => /^contacts_/.test(a?.action || ''));
  if (!actions.length || !tileEl) return;
  const opened = actions.map((a) => ({ action: a.action, id: a.data?.contact_id }))
    .reverse()
    .find((a) => a.id && /^contacts_(get|create|update|merge)$/.test(a.action));
  void reload({ keepDetail: !opened }).then(() => {
    if (opened) void openContact(opened.id);
    if (actions.some((a) => a.action === 'contacts_sync')) void loadAccounts();
  });
}

/* Another app asks to show one contact: `plugin:focus` with
   `{ name: 'contacts', contact_id }` (Calendar's birthdays, a pushed
   birthday notice, a result of the desktop search). A request that arrives before the window mounts waits
   for it. */
let pendingFocusId = null;

function onFocus(e) {
  if (e.detail?.name !== CONTACTS_PLUGIN) return;
  const id = e.detail.contact_id;
  if (typeof id !== 'string' || !id) return;
  // The launcher's search may also leave the same request pending.
  if (window.__pendingPluginFocus?.name === CONTACTS_PLUGIN) window.__pendingPluginFocus = null;
  if (tileEl) void openContact(id);
  else pendingFocusId = id;
}

/** A hand-off left for a window that was not mounted yet (core's pushed
 *  notifications set `window.__pendingPluginFocus`). */
function takePendingFocus() {
  const pending = window.__pendingPluginFocus;
  if (pending?.name === CONTACTS_PLUGIN && typeof pending.contact_id === 'string') {
    window.__pendingPluginFocus = null;
    if (Date.now() - (pending.ts || 0) < 60000) pendingFocusId = pending.contact_id;
  }
  const id = pendingFocusId;
  pendingFocusId = null;
  return id;
}

let wired = false;
export function wireContactsEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('agent:actions', onAgentActions);
  window.addEventListener('plugin:focus', onFocus);
}

export function contactsContextMenu() {
  return [
    { type: 'item', label: t('plugin.contacts.newContact', null, 'New contact'), icon: 'ui/plus', onClick: () => startNew() },
    { type: 'item', label: t('plugin.contacts.action.import', null, 'Import vCard'), icon: 'ui/upload', onClick: () => fileInput?.click() },
    { type: 'item', label: t('plugin.contacts.action.exportAll', null, 'Export all'), icon: 'ui/download', onClick: () => void exportContacts([]) },
    { type: 'separator' },
    { type: 'item', label: t('plugin.contacts.birthdays.title', null, 'Upcoming birthdays'), icon: 'ui/calendar', onClick: () => void openBirthdays() },
    { type: 'item', label: t('plugin.contacts.dupes.title', null, 'Possible duplicates'), icon: 'ui/layers', onClick: () => void openDuplicates() },
    { type: 'item', label: t('plugin.contacts.refresh', null, 'Refresh'), icon: 'ui/refresh', onClick: () => void reload() },
  ];
}

// Exposed for the smoke test.
export const __test = { state: () => ({ contacts, query, filter, selectedId, mode, selecting, selection }) };

export default {
  name: 'contacts',
  icon: 'ui/user',
  mount: mountContactsTile,
  unmount: unmountContactsTile,
  getElement: getContactsTileElement,
  wireEvents: wireContactsEvents,
  contextMenu: contactsContextMenu,
};
