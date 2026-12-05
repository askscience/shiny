/**
 * Unit tests for the Tasks window's pure helpers (model.js).
 * Run: node plugins/tasks/web/model.test.mjs
 */
import {
  VIEWS, dateLabel, dueInfo, repeatLabel, groupTasks, moveId, stepId, addDays, daysBetween, toLocalInput,
  previewParts, priorityLabel,
} from './model.js';

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  ok  ${name}`);
  else { failures += 1; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

// English fallbacks with {placeholders} filled, like the real t().
const t = (key, params, fallback) => String(fallback ?? key).replace(/\{(\w+)\}/g, (_, k) => params?.[k] ?? `{${k}}`);
const now = new Date(2026, 11, 5, 10, 0, 0); // Saturday 5 December 2026

check('views are the four smart views', VIEWS.map((v) => v.id).join() === 'today,upcoming,overdue,completed');
check('addDays crosses a month', addDays('2026-11-30', 1) === '2026-12-01');
check('daysBetween', daysBetween('2026-12-05', '2026-12-12') === 7);

check('today label', dateLabel('2026-12-05', now, t, 'en') === 'Today');
check('tomorrow label', dateLabel('2026-12-06', now, t, 'en') === 'Tomorrow');
check('yesterday label', dateLabel('2026-12-04', now, t, 'en') === 'Yesterday');
check('weekday within the week', dateLabel('2026-12-09', now, t, 'en-US') === 'Wednesday', dateLabel('2026-12-09', now, t, 'en-US'));
check('day and month later on', /Dec/.test(dateLabel('2026-12-25', now, t, 'en-US')));
check('year when it differs', /2027/.test(dateLabel('2027-01-20', now, t, 'en-US')));

const overdue = { due_date: '2026-12-01', overdue: true, completed: false };
check('overdue tone', dueInfo(overdue, now, t, 'en').tone === 'overdue');
check('today tone and time', JSON.stringify(dueInfo({ due_date: '2026-12-05', due_time: '18:00' }, now, t, 'en')) === JSON.stringify({ text: 'Today 18:00', tone: 'today' }));
check('done tasks have no tone', dueInfo({ ...overdue, completed: true }, now, t, 'en').tone === '');
check('no date, no label', dueInfo({}, now, t, 'en').text === '');

check('repeat once', repeatLabel({ unit: 'weekly', interval: 1 }, t) === 'Weekly');
check('repeat every n', repeatLabel({ unit: 'daily', interval: 3 }, t) === 'Every 3 days');
check('no repeat', repeatLabel(null, t) === '');

const today = [
  { task_id: 'a', due_date: '2026-12-01', completed: false },
  { task_id: 'b', due_date: '2026-12-05', completed: false },
  { task_id: 'c', due_date: '2026-12-05', completed: false },
];
const g = groupTasks(today, 'view', 'today', now, t, 'en');
check('today groups overdue first', g.map((x) => x.key).join() === 'overdue,2026-12-05' && g[0].label === 'Overdue' && g[1].tasks.length === 2);

const lst = [
  { task_id: 'a', completed: false },
  { task_id: 'b', completed: true, completed_at: '2026-12-05T09:00:00' },
];
const lg = groupTasks(lst, 'list', 'inbox', now, t, 'en');
check('a list puts completed after open', lg.length === 2 && lg[1].label === 'Completed');

const done = groupTasks([{ task_id: 'x', completed: true, completed_at: '2026-12-04T20:00:00' }], 'view', 'completed', now, t, 'en');
check('completed groups by completion day', done[0].label === 'Yesterday');

check('moveId before', moveId(['a', 'b', 'c'], 'c', 'a').join() === 'c,a,b');
check('moveId after', moveId(['a', 'b', 'c'], 'a', 'c', true).join() === 'b,c,a');
check('moveId onto itself', moveId(['a', 'b'], 'a', 'a').join() === 'a,b');
check('stepId up', stepId(['a', 'b', 'c'], 'b', -1).join() === 'b,a,c');
check('stepId stops at the edge', stepId(['a', 'b'], 'a', -1).join() === 'a,b');

check('datetime-local value', toLocalInput('2026-12-05T09:30') === '2026-12-05T09:30' && toLocalInput('') === '');
check('priority labels', priorityLabel(3, t) === 'High' && priorityLabel(0, t) === 'None');

const parts = previewParts({ due_date: '2026-12-06', due_time: '09:00', priority: 3, list: 'shopping', repeat: null, remind: false }, now, t, 'en');
check('quick-add preview chips', parts.map((p) => p.text).join('|') === 'Tomorrow 09:00|High|shopping', parts.map((p) => p.text).join('|'));

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall tasks model checks passed');
