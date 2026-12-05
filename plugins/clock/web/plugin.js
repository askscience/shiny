/**
 * plugin.js: the Clock window. Four views behind one segmented switch in the
 * window bar: Alarms, Timers, Stopwatch and World clock.
 *
 * Alarms, timers, presets and cities live in the plugin's tables
 * (/api/clock/*); the plugin process fires alarms and timers on time and the
 * top-bar module (hud.js) rings them, so nothing here has to stay open. The
 * stopwatch is this device's own: its state is a start time plus banked
 * time in localStorage, so it keeps running across remounts and reloads.
 *
 * Phone: the switch shows icons only, editors are modals, and the bottom
 * action bar carries the current view's main action (new alarm, new timer,
 * start/lap, add city).
 *
 * AI wiring: `clock_*` tool outcomes arrive via `agent:actions`; the window
 * reloads and shows the view the assistant touched.
 */
import {
  actionBar, button, chip, confirmDialog, emptyState, field, hairlineList, hairlineRow,
  icon, input, largeTitle, modal, progress, searchBar, segmented, select, toast, toggle, toolButton,
} from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t } from '../../js/i18n.js';
import {
  BUILTIN_PRESETS, EVERY_DAY, clockLabel, dayShift, formatSpan, isDayAt, joinSpan, lapRows, localOffsetMinutes,
  maskDays, offsetLabel, parseTimeInput, repeatKind, splitSpan, stopwatchElapsed, stopwatchLap, stopwatchNew,
  stopwatchParse, stopwatchPause, stopwatchReset, stopwatchRunning, stopwatchStart, timeIn, timerRemaining,
  untilParts, weekdayNames, zoneOffsetMinutes,
} from './model.js';
import { SOUND_IDS, preview } from './sounds.js';

const PLUGIN = 'clock';
const TAB_KEY = 'clock.tab';
const STOPWATCH_KEY = 'clock.stopwatch';
const VIEWS = ['alarms', 'timers', 'stopwatch', 'world'];
const SNOOZE_CHOICES = [5, 10, 15, 20, 30];

let tileEl = null;
let switchEl = null;
let addBtn = null;
let bodyEl = null;
let barActions = null;
let views = {};
let heroes = {};
let tab = 'alarms';
let tickTimer = null;
let frame = 0;
let loadToken = 0;

/** Server state (see GET /api/clock/state); `skew` = server clock - ours. */
let S = { alarms: [], timers: [], presets: [], cities: [], next: null, skew: 0, loaded: false };
let stopwatch = stopwatchNew();

/* ── Helpers ─────────────────────────────────────────────────── */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function locale() {
  try { return getLocale() || 'en'; } catch { return 'en'; }
}

/** "07:30" or "7:30 AM", following the interface language. */
function formatClock(hour, minute) {
  const d = new Date(2024, 0, 1, hour, minute);
  try {
    return new Intl.DateTimeFormat(locale(), { hour: '2-digit', minute: '2-digit' }).format(d);
  } catch {
    return clockLabel(hour, minute);
  }
}

function formatInstant(ms) {
  const d = new Date(ms);
  return formatClock(d.getHours(), d.getMinutes());
}

function untilLabel(ms) {
  const { d, h, m } = untilParts(ms);
  if (d > 0) return t('plugin.clock.until.dh', { d, h }, 'in {d} d {h} h');
  if (h > 0) return t('plugin.clock.until.hm', { h, m }, 'in {h} h {m} min');
  return t('plugin.clock.until.m', { m: Math.max(1, m) }, 'in {m} min');
}

function repeatLabel(mask) {
  const kind = repeatKind(mask);
  if (kind !== 'custom') return t(`plugin.clock.repeat.${kind}`, null, { once: 'Once', daily: 'Every day', weekdays: 'Weekdays', weekends: 'Weekends' }[kind]);
  const names = weekdayNames(locale());
  return maskDays(mask).map((i) => names[i]).join(' ');
}

function soundLabel(id) {
  return t(`plugin.clock.sound.${id}`, null, id.charAt(0).toUpperCase() + id.slice(1));
}

function now() {
  return Date.now();
}

function announce() {
  window.dispatchEvent(new CustomEvent('clock:changed', { detail: { source: 'window' } }));
}

async function api(path, method = 'GET', body) {
  const opts = { method };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const res = await apiFetch(path, opts);
  return res?.data;
}

/** Run a change, then reload; errors become a toast. */
async function act(fn) {
  try {
    await fn();
    announce();
    await load();
  } catch (err) {
    toast(err?.message || t('plugin.clock.toast.failed', null, 'That did not work'), { type: 'error' });
  }
}

/* ── Data ────────────────────────────────────────────────────── */

async function load() {
  const token = ++loadToken;
  try {
    const data = await api('/api/clock/state');
    if (token !== loadToken || !tileEl || !data) return;
    S = {
      alarms: data.alarms || [],
      timers: data.timers || [],
      presets: data.presets || [],
      cities: data.cities || [],
      next: data.next || null,
      skew: Number.isFinite(data.now) ? data.now - Date.now() : 0,
      loaded: true,
    };
  } catch (err) {
    if (token !== loadToken || !tileEl) return;
    S.loaded = true;
    S.error = err?.message || 'error';
  }
  render();
}

/* ── Rendering ───────────────────────────────────────────────── */

function render() {
  if (!tileEl) return;
  renderBar();
  if (tab === 'alarms') renderAlarms();
  else if (tab === 'timers') renderTimers();
  else if (tab === 'stopwatch') renderStopwatch();
  else renderWorld();
  renderActionBar();
  syncTick();
}

function renderBar() {
  const labels = {
    alarms: t('plugin.clock.action.newAlarm', null, 'New alarm'),
    timers: t('plugin.clock.action.newTimer', null, 'New timer'),
    world: t('plugin.clock.action.addCity', null, 'Add city'),
  };
  addBtn.hidden = tab === 'stopwatch';
  if (labels[tab]) addBtn.setLabel(labels[tab]);
  for (const v of VIEWS) views[v].hidden = v !== tab;
}

function ringingBox(kind) {
  const rings = (S.next?.ringing || []).filter((r) => r.kind === kind);
  if (!rings.length) return null;
  const box = el('div', 'clock-ringing');
  box.setAttribute('role', 'alert');
  for (const r of rings) {
    const row = el('div', 'clock-ringing-row');
    row.appendChild(icon(kind === 'timer' ? 'ui/history' : 'hud/clock', { size: 18 }));
    const text = el('div', 'clock-ringing-text');
    text.append(
      el('span', 'clock-ringing-title', r.label || (kind === 'timer' ? t('plugin.clock.ring.timer', null, 'Timer') : t('plugin.clock.ring.alarm', null, 'Alarm'))),
      el('span', 'clock-ringing-sub', kind === 'timer' ? t('plugin.clock.ring.timerDone', null, 'Time is up') : formatInstant(r.fired_at)),
    );
    row.appendChild(text);
    if (kind === 'alarm' && r.snooze_minutes > 0) {
      row.appendChild(button({
        icon: 'ui/suspend', variant: 'ghost', size: 'sm',
        label: t('plugin.clock.ring.snooze', { n: r.snooze_minutes }, 'Snooze {n} min'),
        onClick: () => answerRing(r, 'snooze'),
      }));
    }
    row.appendChild(button({ icon: 'ui/stop', variant: 'primary', size: 'sm', label: t('plugin.clock.ring.stop', null, 'Stop'), onClick: () => answerRing(r, 'dismiss') }));
    box.appendChild(row);
  }
  return box;
}

function answerRing(r, op) {
  void act(async () => {
    await api(`/api/clock/rings/${encodeURIComponent(r.id)}`, 'POST', { op });
    window.dispatchEvent(new CustomEvent('clock:changed', { detail: { source: 'window', endedRing: r.id } }));
  });
}

/** A view's scrolling body: its large title, then the content. */
function viewShell(name, title, meta) {
  const view = views[name];
  view.textContent = '';
  const hero = heroes[name];
  hero.setTitle(title);
  hero.setMeta(meta);
  view.appendChild(hero.el);
  const content = el('div', 'clock-content');
  view.appendChild(content);
  return content;
}

/* Alarms */

function nextAlarmMeta() {
  const n = S.next?.next_alarm;
  if (!n) return [t('plugin.clock.alarms.none', null, 'No alarm set')];
  const at = n.at - S.skew;
  return [t('plugin.clock.alarms.next', { time: formatInstant(n.at) }, 'Next: {time}'), untilLabel(at - now())];
}

function renderAlarms() {
  const content = viewShell('alarms', t('plugin.clock.view.alarms', null, 'Alarms'), nextAlarmMeta());
  const ring = ringingBox('alarm');
  if (ring) content.appendChild(ring);
  if (!S.alarms.length) {
    content.appendChild(emptyState({
      icon: 'hud/clock',
      title: t('plugin.clock.alarms.emptyTitle', null, 'No alarms'),
      body: t('plugin.clock.alarms.emptyBody', null, 'Alarms ring even when this window is closed.'),
    }));
    return;
  }
  const list = hairlineList('clock-list');
  for (const a of S.alarms) list.appendChild(alarmRow(a));
  content.appendChild(list);
}

function alarmRow(a) {
  const time = el('span', 'clock-row-time', formatClock(a.hour, a.minute));
  const sub = [repeatLabel(a.days)];
  if (a.snoozed_until) sub.push(t('plugin.clock.alarms.snoozedUntil', { time: formatInstant(a.snoozed_until) }, 'Snoozed until {time}'));
  else if (a.enabled && a.next_at) sub.push(untilLabel(a.next_at - S.skew - now()));
  const trail = el('span', 'clock-row-actions');
  const sw = toggle({
    checked: a.enabled,
    onChange: (on) => void act(() => api(`/api/clock/alarms/${encodeURIComponent(a.id)}`, 'PUT', { enabled: on })),
  });
  sw.setAttribute('aria-label', t('plugin.clock.alarms.toggle', null, 'Alarm on'));
  trail.append(sw, toolButton('ui/pencil', t('plugin.clock.action.edit', null, 'Edit'), () => openAlarmEditor(a)));
  const row = hairlineRow({ lead: time, title: a.label || t('plugin.clock.ring.alarm', null, 'Alarm'), sub: sub.join(' · '), trail });
  row.classList.add('clock-alarm-row');
  row.classList.toggle('is-off', !a.enabled);
  row.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    openAlarmEditor(a);
  });
  return row;
}

/* Alarm editor */

let alarmModal = null;
let alarmForm = null;
let editingAlarm = null;

function ensureAlarmModal() {
  if (alarmModal) return;
  const timeInput = input({ type: 'time', label: t('plugin.clock.editor.time', null, 'Time') });
  timeInput.classList.add('clock-time-input');
  const days = el('div', 'clock-days');
  days.setAttribute('role', 'group');
  days.setAttribute('aria-label', t('plugin.clock.editor.repeat', null, 'Repeat'));
  const names = weekdayNames(locale());
  const dayChips = names.map((name, i) => {
    const c = chip({ label: name, onClick: () => c.setActive(!c.classList.contains('is-active')) });
    c.dataset.day = String(i);
    days.appendChild(c);
    return c;
  });
  const labelInput = input({ placeholder: t('plugin.clock.editor.labelPlaceholder', null, 'e.g. Gym'), maxlength: 80 });
  const soundSelect = select({ options: SOUND_IDS.map((id) => ({ value: id, label: soundLabel(id) })) });
  const soundRow = el('div', 'clock-sound-row');
  soundRow.append(soundSelect, toolButton('ui/play', t('plugin.clock.editor.preview', null, 'Play sound'), () => preview(soundSelect.select.value)));
  const snoozeSelect = select({
    options: SNOOZE_CHOICES.map((n) => ({ value: String(n), label: t('plugin.clock.editor.snoozeMinutes', { n }, '{n} min') })),
  });

  const actions = el('div', 'ui-row clock-dialog-actions');
  const deleteBtn = button({ icon: 'ui/trash', label: t('plugin.clock.action.delete', null, 'Delete'), variant: 'ghost', size: 'sm', onClick: () => void deleteAlarm() });
  deleteBtn.classList.add('clock-delete');
  const cancelBtn = button({ icon: 'ui/close', label: t('plugin.clock.action.cancel', null, 'Cancel'), variant: 'ghost', size: 'sm', onClick: () => alarmModal.close() });
  const saveBtn = button({ icon: 'ui/check', label: t('plugin.clock.action.save', null, 'Save'), variant: 'primary', size: 'sm', onClick: () => void saveAlarm() });
  actions.append(deleteBtn, el('span', 'tile-bar-spacer'), cancelBtn, saveBtn);

  alarmModal = modal({
    title: t('plugin.clock.editor.alarmTitle', null, 'Alarm'),
    body: [
      field({ label: t('plugin.clock.editor.time', null, 'Time'), control: timeInput }),
      field({ label: t('plugin.clock.editor.repeat', null, 'Repeat'), control: days }),
      field({ label: t('plugin.clock.editor.label', null, 'Label'), control: labelInput }),
      field({ label: t('plugin.clock.editor.sound', null, 'Sound'), control: soundRow }),
      field({ label: t('plugin.clock.editor.snooze', null, 'Snooze'), control: snoozeSelect }),
      actions,
    ],
  });
  alarmForm = { timeInput, dayChips, labelInput, soundSelect, snoozeSelect, deleteBtn };
  timeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') void saveAlarm(); });
  labelInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') void saveAlarm(); });
}

function openAlarmEditor(a = null) {
  ensureAlarmModal();
  editingAlarm = a;
  const f = alarmForm;
  alarmModal.card.querySelector('h2').textContent = a ? t('plugin.clock.editor.editAlarm', null, 'Edit alarm') : t('plugin.clock.action.newAlarm', null, 'New alarm');
  const d = new Date(Date.now() + 3600000);
  f.timeInput.value = a ? clockLabel(a.hour, a.minute) : clockLabel(d.getHours(), 0);
  f.dayChips.forEach((c, i) => c.setActive(!!(a && (a.days & (1 << i)))));
  f.labelInput.value = a?.label || '';
  f.soundSelect.select.value = a?.sound || 'classic';
  f.snoozeSelect.select.value = String(SNOOZE_CHOICES.includes(a?.snooze_minutes) ? a.snooze_minutes : 10);
  f.deleteBtn.hidden = !a;
  alarmModal.open();
}

async function saveAlarm() {
  const f = alarmForm;
  const time = parseTimeInput(f.timeInput.value);
  if (!time) {
    toast(t('plugin.clock.toast.timeRequired', null, 'Choose a time'), { type: 'error' });
    return;
  }
  const days = f.dayChips.reduce((mask, c, i) => (c.classList.contains('is-active') ? mask | (1 << i) : mask), 0) & EVERY_DAY;
  const body = {
    hour: time.hour, minute: time.minute, days,
    label: f.labelInput.value.trim(),
    sound: f.soundSelect.select.value,
    snooze_minutes: Number(f.snoozeSelect.select.value),
    enabled: true,
  };
  const a = editingAlarm;
  alarmModal.close();
  await act(async () => {
    const saved = a
      ? await api(`/api/clock/alarms/${encodeURIComponent(a.id)}`, 'PUT', body)
      : await api('/api/clock/alarms', 'POST', body);
    if (saved?.next_at) toast(t('plugin.clock.toast.alarmSet', { when: untilLabel(saved.next_at - S.skew - now()) }, 'Alarm set {when}'));
  });
}

async function deleteAlarm() {
  const a = editingAlarm;
  if (!a) return;
  alarmModal.close();
  if (!await confirmDialog(t('plugin.clock.confirm.deleteAlarm', { time: formatClock(a.hour, a.minute) }, 'Delete the {time} alarm?'))) return;
  await act(() => api(`/api/clock/alarms/${encodeURIComponent(a.id)}`, 'DELETE'));
}

/* Timers */

function presetLabel(ms) {
  const { h, m, s } = splitSpan(ms);
  if (h && !m && !s) return t('plugin.clock.timers.hours', { n: h }, '{n} h');
  if (!h && m && !s) return t('plugin.clock.timers.minutes', { n: m }, '{n} min');
  return formatSpan(ms);
}

function renderTimers() {
  const live = S.timers.filter((x) => x.state !== 'done').length;
  const content = viewShell('timers', t('plugin.clock.view.timers', null, 'Timers'), [
    live ? t('plugin.clock.timers.running', { n: live }, 'Running: {n}') : t('plugin.clock.timers.none', null, 'No timer running'),
  ]);
  const ring = ringingBox('timer');
  if (ring) content.appendChild(ring);

  const presets = el('div', 'clock-presets');
  presets.setAttribute('role', 'group');
  presets.setAttribute('aria-label', t('plugin.clock.timers.presets', null, 'Presets'));
  for (const ms of BUILTIN_PRESETS) {
    presets.appendChild(chip({ label: presetLabel(ms), onClick: () => void startTimer({ duration_ms: ms }) }));
  }
  for (const p of S.presets) {
    const group = el('span', 'clock-preset');
    const name = p.label ? `${p.label} ${formatSpan(p.duration_ms)}` : formatSpan(p.duration_ms);
    group.append(
      chip({ icon: 'ui/star', label: name, onClick: () => void startTimer({ duration_ms: p.duration_ms, label: p.label }) }),
      toolButton('ui/close', t('plugin.clock.timers.removePreset', null, 'Remove preset'), () => void removePreset(p), { className: 'clock-preset-remove' }),
    );
    presets.appendChild(group);
  }
  content.appendChild(presets);

  if (!S.timers.length) {
    content.appendChild(emptyState({
      icon: 'ui/history',
      title: t('plugin.clock.timers.emptyTitle', null, 'No timers'),
      body: t('plugin.clock.timers.emptyBody', null, 'Pick a preset or make a new timer. Timers keep running when this window is closed.'),
    }));
    return;
  }
  const grid = el('div', 'clock-timer-grid');
  for (const x of S.timers) grid.appendChild(timerCard(x));
  content.appendChild(grid);
}

function timerCard(x) {
  const card = el('article', 'clock-timer');
  card.dataset.id = x.id;
  card.dataset.state = x.state;
  const head = el('div', 'clock-timer-head');
  head.append(
    el('span', 'clock-timer-label', x.label || t('plugin.clock.ring.timer', null, 'Timer')),
    el('span', 'clock-timer-total', formatSpan(x.duration_ms)),
  );
  const remain = el('div', 'clock-timer-remaining');
  remain.setAttribute('role', 'timer');
  const bar = progress({ value: 0 });
  bar.classList.add('clock-timer-progress');
  const tools = el('div', 'clock-timer-tools');
  const id = encodeURIComponent(x.id);
  const op = (name, extra = {}) => void act(() => api(`/api/clock/timers/${id}`, 'PUT', { op: name, ...extra }));
  if (x.state === 'running') tools.appendChild(toolButton('ui/pause', t('plugin.clock.timers.pause', null, 'Pause'), () => op('pause')));
  if (x.state === 'paused') tools.appendChild(toolButton('ui/play', t('plugin.clock.timers.resume', null, 'Resume'), () => op('resume')));
  tools.append(
    toolButton('ui/plus', t('plugin.clock.timers.plusMinute', null, 'Add a minute'), () => op('extend', { ms: 60000 })),
    toolButton('ui/refresh', t('plugin.clock.timers.restart', null, 'Restart'), () => op('restart')),
    toolButton('ui/trash', t('plugin.clock.action.delete', null, 'Delete'), () => void act(() => api(`/api/clock/timers/${id}`, 'DELETE')), { danger: true }),
  );
  card.append(head, remain, bar, tools);
  paintTimer(card, x);
  return card;
}

function paintTimer(card, x) {
  const left = timerRemaining(x, now(), S.skew);
  const remain = card.querySelector('.clock-timer-remaining');
  const text = x.state === 'done' ? t('plugin.clock.timers.done', null, 'Done') : formatSpan(left);
  if (remain.textContent !== text) remain.textContent = text;
  const frac = x.duration_ms > 0 ? 1 - left / x.duration_ms : 1;
  card.querySelector('.clock-timer-progress')?.set(frac * 100);
}

let timerModal = null;
let timerForm = null;

function ensureTimerModal() {
  if (timerModal) return;
  const num = (label, max) => {
    const n = input({ type: 'number', min: 0, max, step: 1, inputMode: 'numeric', label });
    n.classList.add('clock-span-input');
    return n;
  };
  const h = num(t('plugin.clock.editor.hours', null, 'Hours'), 99);
  const m = num(t('plugin.clock.editor.minutes', null, 'Minutes'), 59);
  const s = num(t('plugin.clock.editor.seconds', null, 'Seconds'), 59);
  const span = el('div', 'clock-span');
  for (const [node, unit] of [[h, t('plugin.clock.editor.h', null, 'h')], [m, t('plugin.clock.editor.m', null, 'min')], [s, t('plugin.clock.editor.s', null, 's')]]) {
    const cell = el('label', 'clock-span-cell');
    cell.append(node, el('span', 'clock-span-unit', unit));
    span.appendChild(cell);
  }
  const labelInput = input({ placeholder: t('plugin.clock.editor.timerLabelPlaceholder', null, 'e.g. Pasta'), maxlength: 80 });
  const soundSelect = select({ options: SOUND_IDS.map((id) => ({ value: id, label: soundLabel(id) })), value: 'chime' });
  const soundRow = el('div', 'clock-sound-row');
  soundRow.append(soundSelect, toolButton('ui/play', t('plugin.clock.editor.preview', null, 'Play sound'), () => preview(soundSelect.select.value)));

  const actions = el('div', 'ui-row clock-dialog-actions');
  const presetBtn = button({ icon: 'ui/star', label: t('plugin.clock.timers.savePreset', null, 'Save as preset'), variant: 'ghost', size: 'sm', onClick: () => void savePreset() });
  const cancelBtn = button({ icon: 'ui/close', label: t('plugin.clock.action.cancel', null, 'Cancel'), variant: 'ghost', size: 'sm', onClick: () => timerModal.close() });
  const startBtn = button({ icon: 'ui/play', label: t('plugin.clock.timers.start', null, 'Start'), variant: 'primary', size: 'sm', onClick: () => void startFromModal() });
  actions.append(presetBtn, el('span', 'tile-bar-spacer'), cancelBtn, startBtn);

  timerModal = modal({
    title: t('plugin.clock.action.newTimer', null, 'New timer'),
    body: [
      field({ label: t('plugin.clock.editor.duration', null, 'Duration'), control: span }),
      field({ label: t('plugin.clock.editor.label', null, 'Label'), control: labelInput }),
      field({ label: t('plugin.clock.editor.sound', null, 'Sound'), control: soundRow }),
      actions,
    ],
  });
  timerForm = { h, m, s, labelInput, soundSelect };
  for (const n of [h, m, s, labelInput]) n.addEventListener('keydown', (e) => { if (e.key === 'Enter') void startFromModal(); });
}

function openTimerEditor() {
  ensureTimerModal();
  const f = timerForm;
  f.h.value = '0';
  f.m.value = '5';
  f.s.value = '0';
  f.labelInput.value = '';
  f.soundSelect.select.value = 'chime';
  timerModal.open();
}

function formDuration() {
  const f = timerForm;
  return joinSpan(f.h.value, f.m.value, f.s.value);
}

async function startFromModal() {
  const ms = formDuration();
  if (ms < 1000) {
    toast(t('plugin.clock.toast.durationRequired', null, 'Set a duration'), { type: 'error' });
    return;
  }
  const body = { duration_ms: ms, label: timerForm.labelInput.value.trim(), sound: timerForm.soundSelect.select.value };
  timerModal.close();
  await startTimer(body);
}

async function savePreset() {
  const ms = formDuration();
  if (ms < 1000) {
    toast(t('plugin.clock.toast.durationRequired', null, 'Set a duration'), { type: 'error' });
    return;
  }
  await act(async () => {
    await api('/api/clock/presets', 'POST', { duration_ms: ms, label: timerForm.labelInput.value.trim() });
    toast(t('plugin.clock.toast.presetSaved', null, 'Preset saved'));
  });
}

async function removePreset(p) {
  await act(() => api(`/api/clock/presets/${encodeURIComponent(p.id)}`, 'DELETE'));
}

async function startTimer(body) {
  await act(() => api('/api/clock/timers', 'POST', body));
}

/* Stopwatch */

let swDisplay = null;
let swLaps = null;

function saveStopwatch() {
  try { localStorage.setItem(STOPWATCH_KEY, JSON.stringify(stopwatch)); } catch { /* private mode */ }
}

function swDo(next) {
  stopwatch = next;
  saveStopwatch();
  render();
}

const swToggle = () => swDo(stopwatchRunning(stopwatch) ? stopwatchPause(stopwatch) : stopwatchStart(stopwatch));
const swSecondary = () => swDo(stopwatchRunning(stopwatch) ? stopwatchLap(stopwatch) : stopwatchReset());

function renderStopwatch() {
  const content = viewShell('stopwatch', t('plugin.clock.view.stopwatch', null, 'Stopwatch'), [
    t('plugin.clock.stopwatch.laps', { n: stopwatch.laps.length }, 'Laps: {n}'),
  ]);
  content.classList.add('clock-stopwatch');
  swDisplay = el('div', 'clock-stopwatch-display');
  swDisplay.setAttribute('role', 'timer');
  content.appendChild(swDisplay);

  const running = stopwatchRunning(stopwatch);
  const elapsed = stopwatchElapsed(stopwatch);
  const controls = el('div', 'clock-stopwatch-controls');
  controls.append(
    button({
      icon: running ? 'ui/history' : 'ui/refresh', variant: 'ghost',
      label: running ? t('plugin.clock.stopwatch.lap', null, 'Lap') : t('plugin.clock.stopwatch.reset', null, 'Reset'),
      disabled: !running && elapsed === 0,
      onClick: swSecondary,
    }),
    button({
      icon: running ? 'ui/pause' : 'ui/play', variant: 'primary',
      label: running ? t('plugin.clock.stopwatch.pause', null, 'Pause') : (elapsed ? t('plugin.clock.stopwatch.resume', null, 'Resume') : t('plugin.clock.stopwatch.start', null, 'Start')),
      onClick: swToggle,
    }),
  );
  content.appendChild(controls);

  swLaps = hairlineList('clock-laps');
  const rows = lapRows(stopwatch);
  if (rows.length) {
    // The lap in progress, on top.
    const current = hairlineRow({ lead: el('span', 'clock-lap-index', String(rows.length + 1)), title: t('plugin.clock.stopwatch.lapN', { n: rows.length + 1 }, 'Lap {n}'), meta: '' });
    current.classList.add('clock-lap', 'is-current');
    swLaps.appendChild(current);
    for (const r of rows) {
      const row = hairlineRow({
        lead: el('span', 'clock-lap-index', String(r.index)),
        title: t('plugin.clock.stopwatch.lapN', { n: r.index }, 'Lap {n}'),
        sub: r.best ? t('plugin.clock.stopwatch.best', null, 'Fastest') : (r.worst ? t('plugin.clock.stopwatch.worst', null, 'Slowest') : ''),
        meta: formatSpan(r.total, { hundredths: true, padMinutes: true }),
        trail: el('span', 'clock-lap-split', formatSpan(r.split, { hundredths: true, padMinutes: true })),
      });
      row.classList.add('clock-lap');
      row.classList.toggle('is-best', !!r.best);
      row.classList.toggle('is-worst', !!r.worst);
      swLaps.appendChild(row);
    }
  }
  content.appendChild(swLaps);
  paintStopwatch();
}

function paintStopwatch() {
  if (!swDisplay) return;
  const total = stopwatchElapsed(stopwatch);
  swDisplay.textContent = formatSpan(total, { hundredths: true, padMinutes: true });
  const current = swLaps?.querySelector('.clock-lap.is-current');
  if (current) {
    const last = stopwatch.laps[stopwatch.laps.length - 1] || 0;
    let trail = current.querySelector('.clock-lap-split');
    if (!trail) {
      trail = el('span', 'clock-lap-split');
      current.appendChild(trail);
    }
    trail.textContent = formatSpan(total - last, { hundredths: true, padMinutes: true });
  }
}

/* World clock */

function cityDayLabel(shift) {
  if (shift > 0) return t('plugin.clock.world.tomorrow', null, 'Tomorrow');
  if (shift < 0) return t('plugin.clock.world.yesterday', null, 'Yesterday');
  return t('plugin.clock.world.today', null, 'Today');
}

function diffLabel(minutes) {
  if (minutes === 0) return t('plugin.clock.world.same', null, 'Same time');
  const a = Math.abs(minutes);
  const h = Math.floor(a / 60);
  const m = a % 60;
  const span = m ? (h ? `${h} h ${m} min` : `${m} min`) : `${h} h`;
  return minutes > 0 ? t('plugin.clock.world.ahead', { span }, '{span} ahead') : t('plugin.clock.world.behind', { span }, '{span} behind');
}

function renderWorld() {
  const d = new Date();
  const localTitle = timeIn(undefined, d, locale());
  const dateText = new Intl.DateTimeFormat(locale(), { weekday: 'long', day: 'numeric', month: 'long' }).format(d);
  const content = viewShell('world', localTitle, [dateText, `UTC${offsetLabel(localOffsetMinutes(d))}`]);
  if (!S.cities.length) {
    content.appendChild(emptyState({
      icon: 'ui/network',
      title: t('plugin.clock.world.emptyTitle', null, 'No cities'),
      body: t('plugin.clock.world.emptyBody', null, 'Add a city to see its time next to yours.'),
    }));
    return;
  }
  const list = hairlineList('clock-list clock-world');
  S.cities.forEach((c, i) => list.appendChild(cityRow(c, i)));
  content.appendChild(list);
}

function cityRow(c, index) {
  const d = new Date();
  const day = isDayAt(c, d);
  const lead = icon(day ? 'insights/weather-sun' : 'ui/suspend', { size: 18 });
  lead.classList.add('clock-daynight', day ? 'is-day' : 'is-night');
  lead.setAttribute('aria-label', day ? t('plugin.clock.world.day', null, 'Day') : t('plugin.clock.world.night', null, 'Night'));
  lead.setAttribute('role', 'img');
  const diff = zoneOffsetMinutes(c.tz, d) - localOffsetMinutes(d);
  const sub = [cityDayLabel(dayShift(c.tz, d)), diffLabel(diff)];
  if (c.country) sub.unshift(c.country);
  const trail = el('span', 'clock-row-actions');
  const time = el('span', 'clock-city-time', timeIn(c.tz, d, locale()));
  trail.appendChild(time);
  if (index > 0) {
    trail.appendChild(toolButton('ui/chevron-up', t('plugin.clock.world.moveUp', null, 'Move up'), () => void act(() => api(`/api/clock/cities/${encodeURIComponent(c.id)}`, 'PUT', { move: -1 }))));
  }
  trail.appendChild(toolButton('ui/trash', t('plugin.clock.world.remove', null, 'Remove'), () => void act(() => api(`/api/clock/cities/${encodeURIComponent(c.id)}`, 'DELETE')), { danger: true }));
  const row = hairlineRow({ lead, title: c.name, sub: sub.join(' · '), trail });
  row.classList.add('clock-city-row');
  row.dataset.tz = c.tz;
  return row;
}

let cityModal = null;
let citySearch = null;
let cityResults = null;
let searchTimer = null;
let searchToken = 0;

function ensureCityModal() {
  if (cityModal) return;
  citySearch = searchBar({
    placeholder: t('plugin.clock.world.searchPlaceholder', null, 'Search a city or time zone'),
    onInput: () => queueSearch(),
    onClear: () => queueSearch(),
  });
  cityResults = hairlineList('clock-city-results');
  cityModal = modal({ title: t('plugin.clock.action.addCity', null, 'Add city'), body: [citySearch, cityResults] });
  citySearch.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') cityResults.querySelector('button')?.click();
  });
}

function openCityPicker() {
  ensureCityModal();
  citySearch.input.value = '';
  cityResults.textContent = '';
  cityModal.open();
  citySearch.input.focus();
}

function queueSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void runSearch(), 160);
}

async function runSearch() {
  const q = citySearch.input.value.trim();
  const token = ++searchToken;
  if (!q) {
    cityResults.textContent = '';
    return;
  }
  try {
    const data = await api(`/api/clock/cities/search?q=${encodeURIComponent(q)}`);
    if (token !== searchToken) return;
    cityResults.textContent = '';
    const results = data?.results || [];
    if (!results.length) {
      cityResults.appendChild(el('p', 'clock-muted', t('plugin.clock.world.noResults', null, 'No city found')));
      return;
    }
    for (const r of results) {
      const row = hairlineRow({
        title: r.name,
        sub: [r.country, `UTC${r.offset}`].filter(Boolean).join(' · '),
        meta: timeIn(r.tz, new Date(), locale()),
        onClick: () => void addCity(r),
      });
      cityResults.appendChild(row);
    }
  } catch (err) {
    if (token === searchToken) toast(err?.message || t('plugin.clock.toast.failed', null, 'That did not work'), { type: 'error' });
  }
}

async function addCity(r) {
  cityModal.close();
  await act(() => api('/api/clock/cities', 'POST', { tz: r.tz, name: r.name, country: r.country, lat: r.lat, lon: r.lon }));
}

/* ── Action bar (phone), ticking ─────────────────────────────── */

function renderActionBar() {
  if (!barActions) return;
  barActions.textContent = '';
  const add = (iconName, label, fn) => barActions.appendChild(toolButton(iconName, label, fn));
  if (tab === 'alarms') add('ui/plus', t('plugin.clock.action.newAlarm', null, 'New alarm'), () => openAlarmEditor());
  else if (tab === 'timers') add('ui/plus', t('plugin.clock.action.newTimer', null, 'New timer'), openTimerEditor);
  else if (tab === 'world') add('ui/plus', t('plugin.clock.action.addCity', null, 'Add city'), openCityPicker);
  else {
    const running = stopwatchRunning(stopwatch);
    add(running ? 'ui/history' : 'ui/refresh', running ? t('plugin.clock.stopwatch.lap', null, 'Lap') : t('plugin.clock.stopwatch.reset', null, 'Reset'), swSecondary);
    add(running ? 'ui/pause' : 'ui/play', running ? t('plugin.clock.stopwatch.pause', null, 'Pause') : t('plugin.clock.stopwatch.start', null, 'Start'), swToggle);
  }
}

function onTick() {
  if (!tileEl) return;
  if (tab === 'timers') {
    let finished = false;
    for (const card of views.timers.querySelectorAll('.clock-timer')) {
      const x = S.timers.find((y) => y.id === card.dataset.id);
      if (!x) continue;
      paintTimer(card, x);
      if (x.state === 'running' && timerRemaining(x, now(), S.skew) <= 0) finished = true;
    }
    // A timer reached zero: the server marks it done; fetch its new state.
    if (finished) setTimeout(() => void load(), 600);
  } else if (tab === 'world' || tab === 'alarms') {
    render();
  }
}

function syncTick() {
  clearInterval(tickTimer);
  tickTimer = null;
  cancelAnimationFrame(frame);
  frame = 0;
  if (!tileEl || tileEl.hidden) return;
  if (tab === 'stopwatch') {
    if (stopwatchRunning(stopwatch)) {
      const loop = () => {
        paintStopwatch();
        frame = requestAnimationFrame(loop);
      };
      frame = requestAnimationFrame(loop);
    }
    return;
  }
  const running = S.timers.some((x) => x.state === 'running');
  const every = tab === 'timers' ? (running ? 250 : 0) : 20000;
  if (every) tickTimer = setInterval(onTick, every);
}

/* ── Tabs ────────────────────────────────────────────────────── */

function setTab(next, { silent = false } = {}) {
  if (!VIEWS.includes(next)) return;
  tab = next;
  try { localStorage.setItem(TAB_KEY, next); } catch { /* ignore */ }
  if (!silent) switchEl?.setValue(next, { silent: true });
  render();
}

function onAdd() {
  if (tab === 'alarms') openAlarmEditor();
  else if (tab === 'timers') openTimerEditor();
  else if (tab === 'world') openCityPicker();
}

/* ── Lifecycle ───────────────────────────────────────────────── */

function ensureStylesheet() {
  const id = 'clock-plugin-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = new URL('./plugin.css', import.meta.url).href;
  document.head.appendChild(link);
}

export function mountClockTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();
  try { tab = VIEWS.includes(localStorage.getItem(TAB_KEY)) ? localStorage.getItem(TAB_KEY) : 'alarms'; } catch { tab = 'alarms'; }
  try { stopwatch = stopwatchParse(localStorage.getItem(STOPWATCH_KEY)); } catch { stopwatch = stopwatchNew(); }

  tileEl = document.createElement('section');
  tileEl.className = 'tile clock-tile';
  tileEl.dataset.plugin = PLUGIN;

  const bar = el('div', 'clock-bar');
  bar.dataset.windowBar = '';
  switchEl = segmented({
    label: t('plugin.clock.view.label', null, 'Clock views'),
    value: tab,
    options: [
      { value: 'alarms', label: t('plugin.clock.view.alarms', null, 'Alarms'), icon: 'hud/clock' },
      { value: 'timers', label: t('plugin.clock.view.timers', null, 'Timers'), icon: 'ui/history' },
      { value: 'stopwatch', label: t('plugin.clock.view.stopwatch', null, 'Stopwatch'), icon: 'ui/loop' },
      { value: 'world', label: t('plugin.clock.view.world', null, 'World'), icon: 'ui/network' },
    ],
    onChange: (v) => setTab(v, { silent: true }),
  });
  switchEl.classList.add('clock-switch');
  switchEl.dataset.keep = '';
  addBtn = button({ icon: 'ui/plus', label: t('plugin.clock.action.newAlarm', null, 'New alarm'), variant: 'primary', size: 'sm', onClick: onAdd });
  addBtn.classList.add('clock-add');
  bar.append(switchEl, el('span', 'tile-bar-spacer'), addBtn);
  tileEl.appendChild(bar);

  bodyEl = el('div', 'clock-body');
  views = {};
  heroes = {};
  for (const v of VIEWS) {
    const view = el('div', 'clock-view');
    view.dataset.view = v;
    views[v] = view;
    heroes[v] = largeTitle({ title: '', meta: [], scroller: view });
    heroes[v].el.classList.add('clock-hero');
    bodyEl.appendChild(view);
  }
  tileEl.appendChild(bodyEl);

  const bottom = actionBar([], { label: t('plugin.clock.actions', null, 'Clock actions') });
  barActions = bottom;
  tileEl.appendChild(bottom);

  render();
  void load();
  return tileEl;
}

export function unmountClockTile() {
  clearInterval(tickTimer);
  tickTimer = null;
  cancelAnimationFrame(frame);
  frame = 0;
  clearTimeout(searchTimer);
  for (const m of [alarmModal, timerModal, cityModal]) m?.close?.();
  alarmModal = timerModal = cityModal = null;
  alarmForm = timerForm = null;
  switchEl?.destroy?.();
  for (const h of Object.values(heroes)) h.dispose?.();
  tileEl?.remove();
  tileEl = switchEl = addBtn = bodyEl = barActions = swDisplay = swLaps = null;
  views = {};
  heroes = {};
  loadToken += 1;
}

export function getClockTileElement() {
  return tileEl;
}

/* ── Events ──────────────────────────────────────────────────── */

function onAgentActions(e) {
  const actions = (e.detail || []).filter((a) => /^clock_/.test(a?.action || ''));
  if (!actions.length || !tileEl) return;
  const last = actions[actions.length - 1].action;
  const view = { clock_alarm: 'alarms', clock_timer: 'timers', clock_world: 'world' }[last];
  if (view) setTab(view);
  void load();
}

function onExternalChange(e) {
  if (!tileEl || e.detail?.source === 'window') return;
  void load();
}

/** The ringer's periodic check: reload when what rings or what is next changed. */
let lastNextKey = '';
function onNext(e) {
  if (!tileEl) return;
  const d = e.detail || {};
  const key = JSON.stringify([d.next?.id, d.next?.at, (d.ringing || []).map((r) => r.id)]);
  if (key !== lastNextKey) {
    lastNextKey = key;
    void load();
  }
}

function onStorage(e) {
  if (e.key !== STOPWATCH_KEY || !tileEl) return;
  stopwatch = stopwatchParse(e.newValue);
  if (tab === 'stopwatch') render();
}

let wired = false;
export function wireClockEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('agent:actions', onAgentActions);
  window.addEventListener('clock:changed', onExternalChange);
  window.addEventListener('clock:next', onNext);
  window.addEventListener('storage', onStorage);
}

export function clockContextMenu() {
  return [
    { type: 'item', label: t('plugin.clock.action.newAlarm', null, 'New alarm'), icon: 'ui/plus', onClick: () => { setTab('alarms'); openAlarmEditor(); } },
    { type: 'item', label: t('plugin.clock.action.newTimer', null, 'New timer'), icon: 'ui/history', onClick: () => { setTab('timers'); openTimerEditor(); } },
    { type: 'item', label: t('plugin.clock.action.addCity', null, 'Add city'), icon: 'ui/network', onClick: () => { setTab('world'); openCityPicker(); } },
    { type: 'separator' },
    { type: 'item', label: t('plugin.clock.action.refresh', null, 'Refresh'), icon: 'ui/refresh', onClick: () => void load() },
  ];
}

export default {
  name: PLUGIN,
  icon: 'hud/clock',
  mount: mountClockTile,
  unmount: unmountClockTile,
  getElement: getClockTileElement,
  wireEvents: wireClockEvents,
  contextMenu: clockContextMenu,
};
