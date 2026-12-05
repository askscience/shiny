// Run: node plugins/calendar/web/model.test.mjs
import assert from 'node:assert/strict';
import {
  addDays, daysBetween, startOfWeek, monthGrid, weekdayOrder, weekStartDay, timedSegments, layoutColumns,
  stripBars, agendaDays, moveToDay, moveToTime, resizeTo, reminderLabel, reminderMinutes, formFromRule,
  ruleFromForm, nthWeekday, isStripItem, ruleSummary, itemsOn,
} from './model.js';

// Dates.
assert.equal(addDays('2026-12-31', 1), '2027-01-01');
assert.equal(addDays('2026-03-29', 1), '2026-03-30');
assert.equal(daysBetween('2026-12-30', '2027-01-02'), 3);
assert.equal(startOfWeek('2026-12-05', 1), '2026-11-30'); // Saturday -> Monday
assert.equal(startOfWeek('2026-12-05', 0), '2026-11-29');
const grid = monthGrid(2026, 11, 1);
assert.equal(grid[0], '2026-11-30');
assert.equal(grid.length % 7, 0);
assert.ok(grid.includes('2026-12-31'));
assert.deepEqual(weekdayOrder(1), [1, 2, 3, 4, 5, 6, 0]);
assert.equal(weekStartDay('it'), 1);
assert.equal(weekStartDay('en-US'), 0);

// The all-day strip vs the time grid.
const meeting = { event_id: 'a', date: '2026-12-07', end_date: '2026-12-07', start_time: '09:00', end_time: '10:30' };
const overlap = { event_id: 'b', date: '2026-12-07', end_date: '2026-12-07', start_time: '10:00', end_time: '11:00' };
const later = { event_id: 'c', date: '2026-12-07', end_date: '2026-12-07', start_time: '12:00', end_time: '13:00' };
const night = { event_id: 'n', date: '2026-12-07', end_date: '2026-12-08', start_time: '22:00', end_time: '01:00' };
const trip = { event_id: 't', date: '2026-12-06', end_date: '2026-12-09', all_day: true };
const long = { event_id: 'l', date: '2026-12-07', end_date: '2026-12-08', start_time: '09:00', end_time: '10:00' };
assert.equal(isStripItem(night), false);
assert.equal(isStripItem(long), true);
assert.equal(isStripItem(trip), true);
const days = ['2026-12-07', '2026-12-08'];
const segs = timedSegments([meeting, overlap, later, night, trip, long], days);
assert.equal(segs.length, 5); // the night event gives two segments
const nightSegs = segs.filter((s) => s.item === night);
assert.deepEqual(nightSegs.map((s) => [s.day, s.start, s.end]), [['2026-12-07', 1320, 1440], ['2026-12-08', 0, 60]]);
const laid = layoutColumns(segs.filter((s) => s.day === '2026-12-07'));
const byId = Object.fromEntries(laid.map((s) => [s.item.event_id, s]));
assert.equal(byId.a.cols, 2);
assert.notEqual(byId.a.col, byId.b.col);
assert.equal(byId.c.cols, 1);
const bars = stripBars([trip, long], days);
assert.deepEqual(bars.map((b) => [b.item.event_id, b.first, b.last, b.lane]), [['t', 0, 1, 0], ['l', 0, 1, 1]]);
assert.equal(itemsOn([trip, meeting], '2026-12-08').length, 1);

// Agenda: multi-day items on each day of the range.
const agenda = agendaDays([trip, meeting], '2026-12-07', '2026-12-31');
assert.deepEqual(agenda.map((d) => d.day), ['2026-12-07', '2026-12-08', '2026-12-09']);
assert.equal(agenda[0].items[0].event_id, 't', 'all-day first');

// Moving and resizing.
assert.deepEqual(moveToDay(trip, '2026-12-20'), { date: '2026-12-20', end_date: '2026-12-23' });
assert.deepEqual(moveToTime(meeting, '2026-12-08', 14 * 60 + 7), {
  date: '2026-12-08', start_time: '14:00', end_date: '2026-12-08', end_time: '15:30', all_day: false,
});
assert.deepEqual(moveToTime(meeting, '2026-12-08', 23 * 60), {
  date: '2026-12-08', start_time: '23:00', end_date: '2026-12-09', end_time: '00:30', all_day: false,
});
assert.deepEqual(resizeTo(meeting, 11 * 60 + 50), { end_date: '2026-12-07', end_time: '11:45' });
assert.deepEqual(resizeTo(meeting, 8 * 60), { end_date: '2026-12-07', end_time: '09:15' });

// Reminders.
assert.equal(reminderLabel(0).key, 'atTime');
assert.deepEqual(reminderLabel(90), { key: 'minutes', params: { count: 90 }, text: '90 min before' });
assert.equal(reminderLabel(120).key, 'hours');
assert.equal(reminderLabel(2880).params.count, 2);
assert.equal(reminderLabel(10080).key, 'weeks');
assert.equal(reminderMinutes(3, 'hours'), 180);
assert.equal(reminderMinutes(10, 'weeks'), 4 * 10080);

// Recurrence form <-> RRULE.
assert.equal(ruleFromForm({ freq: 'none' }, '2026-12-07'), '');
assert.equal(ruleFromForm({ freq: 'weekly', interval: 2, byday: ['WE', 'MO'], ends: 'count', count: 6 }, '2026-12-07'),
  'FREQ=WEEKLY;INTERVAL=2;COUNT=6;BYDAY=MO,WE');
assert.equal(ruleFromForm({ freq: 'monthly', monthMode: 'weekday', ends: 'until', until: '2027-06-30' }, '2026-12-08'),
  'FREQ=MONTHLY;UNTIL=20270630;BYDAY=2TU');
assert.equal(nthWeekday('2026-12-29'), -1);
const form = formFromRule('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;UNTIL=20270101', '2026-12-07');
assert.deepEqual([form.freq, form.interval, form.byday, form.ends, form.until], ['weekly', 2, ['MO', 'WE'], 'until', '2027-01-01']);
assert.equal(formFromRule('FREQ=MONTHLY;BYDAY=-1FR', '2026-12-25').monthMode, 'weekday');
const custom = formFromRule('FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1', '2026-12-31');
assert.equal(custom.freq, 'custom');
assert.equal(ruleFromForm(custom, '2026-12-31'), 'FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1');
assert.deepEqual(ruleSummary('FREQ=DAILY;COUNT=3'), { freq: 'daily', interval: 1, byday: [], until: '', count: 3 });

console.log('calendar model: all checks passed');

// Tasks and birthdays from the other plugins.
{
  const { taskItems, birthdayItems, isExtra, clipRange, mergeExtras } = await import('./model.js');
  const tasks = taskItems([
    { task_id: 't1', title: 'Pay the bill', date: '2026-12-07', time: '', completed: false, list_name: 'Home' },
    { task_id: 't2', title: 'Call', date: '2026-12-07', time: '23:50', completed: true },
    { task_id: 't3', title: 'Broken', date: '' },
  ], '#10b981');
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].kind, 'task');
  assert.equal(tasks[0].all_day, true);
  assert.equal(isStripItem(tasks[0]), true, 'an untimed task sits on the all-day strip');
  assert.equal(tasks[1].start_time, '23:50');
  assert.equal(tasks[1].end_time, '23:59', 'the block stays inside its day');
  assert.equal(tasks[1].completed, true);
  assert.equal(isStripItem(tasks[1]), false);
  assert.equal(timedSegments(tasks, ['2026-12-07']).length, 1);
  const bdays = birthdayItems([
    { contact_id: 'c1', name: 'Anna', date: '2026-12-07', birthday: '1990-12-07', age: 36 },
    { contact_id: 'c2', name: 'Luca', date: '2026-12-08', birthday: '--12-08', age: null },
  ], '#ec4899');
  assert.equal(bdays[0].age, 36);
  assert.equal(bdays[1].age, null);
  assert.equal(bdays[0].all_day, true);
  assert.ok(isExtra(bdays[0]) && isExtra(tasks[0]) && !isExtra({ kind: 'event' }) && !isExtra({}));
  assert.equal(itemsOn(mergeExtras([], { tasks, birthdays: bdays }, { tasks: true, birthdays: true }), '2026-12-07').length, 3);
  assert.equal(mergeExtras([{ event_id: 'e' }], { tasks, birthdays: bdays }, { tasks: false, birthdays: true }).length, 3);
  assert.deepEqual(clipRange('2026-01-01', '2028-01-01', 366), { from: '2026-01-01', to: '2027-01-01' });
  assert.deepEqual(clipRange('2026-01-01', '2026-02-01', 366), { from: '2026-01-01', to: '2026-02-01' });
}
console.log('calendar extras: ok');
