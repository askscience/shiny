/**
 * Clock window logic: spans, weekday masks, the stopwatch state machine,
 * timers' remaining time and the world clock's offsets and day/night.
 *
 * Run: node plugins/clock/web/model.test.mjs
 */
import {
  EVERY_DAY, WEEKDAYS, WEEKEND, dayBit, formatSpan, isDayAt, joinSpan, lapRows, maskDays, offsetLabel,
  parseTimeInput, repeatKind, splitSpan, stopwatchElapsed, stopwatchLap, stopwatchNew, stopwatchParse,
  stopwatchPause, stopwatchReset, stopwatchRunning, stopwatchStart, sunElevation, timerRemaining, untilParts,
  weekdayNames, zoneOffsetMinutes,
} from './model.js';

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  ok  ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL  ${name}${detail ? ` (${detail})` : ''}`);
  }
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

/* Spans */
eq('countdown rounds up to the next second', formatSpan(599001), '10:00');
eq('countdown with hours', formatSpan(3723000), '1:02:03');
eq('stopwatch hundredths', formatSpan(65432, { hundredths: true, padMinutes: true }), '01:05.43');
eq('negative is zero', formatSpan(-5), '0:00');
eq('split', splitSpan(3723000), { h: 1, m: 2, s: 3 });
eq('join', joinSpan('1', '2', '3'), 3723000);
eq('join ignores junk', joinSpan('', 'x', '-4'), 0);
eq('until', untilParts(90061000), { d: 1, h: 1, m: 2 });

/* Days */
eq('Sunday is bit 6', dayBit(0), 1 << 6);
eq('Monday is bit 0', dayBit(1), 1);
eq('mask days', maskDays(0b1010001), [0, 4, 6]);
eq('repeat kinds', [0, EVERY_DAY, WEEKDAYS, WEEKEND, 0b101].map(repeatKind), ['once', 'daily', 'weekdays', 'weekends', 'custom']);
eq('weekday names start on Monday', weekdayNames('en', 'short')[0], 'Mon');
eq('time input', parseTimeInput('07:05'), { hour: 7, minute: 5 });
eq('bad time input', parseTimeInput('25:00'), null);

/* Stopwatch */
let sw = stopwatchNew();
sw = stopwatchStart(sw, 1000);
check('running after start', stopwatchRunning(sw));
eq('elapsed while running', stopwatchElapsed(sw, 3500), 2500);
sw = stopwatchLap(sw, 3500);
sw = stopwatchLap(sw, 4500);
sw = stopwatchPause(sw, 6000);
check('paused', !stopwatchRunning(sw));
eq('elapsed is banked on pause', stopwatchElapsed(sw, 99999), 5000);
sw = stopwatchStart(sw, 10000);
eq('resume adds to the bank', stopwatchElapsed(sw, 11000), 6000);
sw = stopwatchLap(sw, 11000);
const rows = lapRows(sw);
eq('laps newest first with splits', rows.map((r) => [r.index, r.split]), [[3, 2500], [2, 1000], [1, 2500]]);
check('fastest lap marked', rows.find((r) => r.index === 2).best === true);
check('slowest lap marked', rows.find((r) => r.index === 1).worst === true);
const restored = stopwatchParse(JSON.stringify(sw));
eq('survives a round trip through storage', stopwatchElapsed(restored, 11000), 6000);
eq('junk storage is a fresh stopwatch', stopwatchParse('{nope'), stopwatchNew());
eq('reset', stopwatchReset(), stopwatchNew());
eq('lap at zero is ignored', stopwatchLap(stopwatchNew(), 5).laps, []);

/* Timers */
eq('running timer uses ends_at and skew', timerRemaining({ state: 'running', ends_at: 10000 }, 4000, 1000), 5000);
eq('paused timer keeps remaining', timerRemaining({ state: 'paused', remaining_ms: 4200, ends_at: null }, 1e12), 4200);
eq('done timer is zero', timerRemaining({ state: 'done', remaining_ms: 4200 }), 0);

/* World clock */
const winter = new Date(Date.UTC(2026, 11, 5, 12, 0, 0));
const summer = new Date(Date.UTC(2026, 6, 5, 12, 0, 0));
eq('Kathmandu offset', zoneOffsetMinutes('Asia/Kathmandu', winter), 345);
eq('Rome in winter', zoneOffsetMinutes('Europe/Rome', winter), 60);
eq('Rome in summer', zoneOffsetMinutes('Europe/Rome', summer), 120);
eq('New York in winter', zoneOffsetMinutes('America/New_York', winter), -300);
eq('offset label', [offsetLabel(330), offsetLabel(-300), offsetLabel(0)], ['+05:30', '-05:00', '+00:00']);
check('sun is up over London at noon in June', sunElevation(51.5, -0.13, new Date(Date.UTC(2026, 5, 21, 12))) > 50);
check('polar night in Tromso', !isDayAt({ lat: 69.65, lon: 18.96, tz: 'Europe/Oslo' }, new Date(Date.UTC(2026, 11, 21, 11))));
check('no coordinates: by the hour', isDayAt({ tz: 'UTC' }, winter) === true);

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall clock model checks passed');
