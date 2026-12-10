/**
 * A child's screen time (family settings), on a child's account only.
 *
 * Once per minute in use (the page visible and touched in the last minute,
 * the "Time is up" screen not showing) the app tells the server
 * (`POST /api/family/tick` with the app in front); the root helper counts it
 * and answers the state: `ok`, `warn` (a few minutes left), `over` or
 * `bedtime`. The rules and the counting live in Rust; this draws.
 *
 *   - `warn`: one notice, once a day;
 *   - `over` / `bedtime`: a full screen with the reason and no buttons
 *     (more time comes only from a parent's Family settings). Ticks stop;
 *     if activity keeps arriving anyway the helper ends the session.
 *
 * The screen checks every 30 seconds whether a parent gave more time.
 */

import { apiFetch } from './api.js';
import { toast } from '../ui/index.js';
import { t } from './i18n.js';

const TICK_MS = 60 * 1000;
const RECHECK_MS = 30 * 1000;

let started = false;
let lastActive = 0;
let lastApp = '';
let screen = null;
let recheck = null;
let warnedOn = '';

function today() {
  return new Date().toISOString().slice(0, 10);
}

function activity(event) {
  lastActive = Date.now();
  const tile = event?.target?.closest?.('[data-plugin]');
  if (tile?.dataset.plugin) lastApp = tile.dataset.plugin;
}

function showScreen(state) {
  if (!screen) {
    screen = document.createElement('div');
    screen.className = 'family-time-screen';
    screen.setAttribute('role', 'alertdialog');
    screen.setAttribute('aria-modal', 'true');
    const box = document.createElement('div');
    box.className = 'family-time-box';
    const title = document.createElement('h1');
    const text = document.createElement('p');
    box.append(title, text);
    screen.appendChild(box);
    // Nothing behind it can be reached while it shows.
    for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'contextmenu']) {
      screen.addEventListener(type, (e) => { e.stopPropagation(); if (type !== 'pointerdown') e.preventDefault(); }, true);
    }
    document.body.appendChild(screen);
  }
  const [title, text] = screen.querySelectorAll('h1, p');
  if (state === 'bedtime') {
    title.textContent = t('family.time.bedtimeTitle', null, 'Time to sleep');
    text.textContent = t('family.time.bedtimeText', null, 'The computer rests until the morning. Good night!');
  } else {
    title.textContent = t('family.time.overTitle', null, 'Time is up for today');
    text.textContent = t('family.time.overText', null, 'Well done for today. See you tomorrow!');
  }
  screen.dataset.state = state;
  clearInterval(recheck);
  recheck = setInterval(check, RECHECK_MS);
}

function hideScreen() {
  clearInterval(recheck);
  recheck = null;
  screen?.remove();
  screen = null;
}

function apply(status) {
  const state = status?.state || 'ok';
  if (state === 'over' || state === 'bedtime') {
    showScreen(state);
    return;
  }
  if (screen) hideScreen();
  if (state === 'warn' && warnedOn !== today()) {
    warnedOn = today();
    toast(t('family.time.warn', { n: status.left_minutes ?? 5 }, '{n} minutes left today'), { type: 'info' });
  }
}

async function check() {
  try {
    const res = await apiFetch('/api/family/me');
    if (res?.data?.child) apply(res.data.status);
  } catch { /* next time */ }
}

async function tick() {
  if (screen || document.visibilityState !== 'visible' || Date.now() - lastActive > TICK_MS) return;
  try {
    const res = await apiFetch('/api/family/tick', { method: 'POST', body: JSON.stringify({ app: lastApp }) });
    apply(res?.data?.status);
  } catch { /* the helper may be restarting: count the next minute */ }
}

/** Start on a child's account; does nothing for adults. */
export async function initFamilyTime() {
  if (started) return;
  started = true;
  let me;
  try {
    me = (await apiFetch('/api/family/me'))?.data;
  } catch {
    return;
  }
  if (!me?.child) return;
  document.documentElement.dataset.familyChild = '1';
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
    window.addEventListener(type, activity, { capture: true, passive: true });
  }
  lastActive = Date.now();
  apply(me.status);
  setInterval(tick, TICK_MS);
}
