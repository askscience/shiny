/**
 * Monitor window helpers. Run: node plugins/monitor/web/model.test.mjs
 */
import assert from 'node:assert/strict';
import {
  formatBytes, formatRate, formatMhz, formatMinutes, formatPercent, scaleMax, sparkPath, nearestIndex,
  compareProcs, filterProcs, buildTree, flatRows, defaultDir,
} from './model.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

test('bytes, rates, clocks and durations', () => {
  assert.equal(formatBytes(0, 'en'), '0 B');
  assert.equal(formatBytes(1536, 'en'), '1.5 KB');
  assert.equal(formatBytes(8573157376, 'en'), '8.0 GB');
  assert.equal(formatBytes(500 * 1024 * 1024, 'en'), '500 MB');
  assert.equal(formatBytes(1536, 'it'), '1,5 KB');
  assert.equal(formatRate(2048, 'en'), '2.0 KB/s');
  assert.equal(formatMhz(4456, 'en'), '4.46 GHz');
  assert.equal(formatMhz(800, 'en'), '800 MHz');
  assert.equal(formatMhz(null, 'en'), '');
  assert.equal(formatMinutes(42), '42 min');
  assert.equal(formatMinutes(125), '2 h 05');
  assert.equal(formatPercent(4.25, 'en'), '4.3%');
  assert.equal(formatPercent(42.4, 'en'), '42%');
});

test('scale tops', () => {
  assert.equal(scaleMax([10, 20], { percent: true }), 100);
  assert.equal(scaleMax([0, 0], { floor: 1024 }), 1024 * 1.15);
  assert.ok(Math.abs(scaleMax([100, 200], { floor: 1 }) - 230) < 1e-9);
});

test('sparkline geometry is right-aligned and bounded', () => {
  const empty = sparkPath([]);
  assert.equal(empty.line, '');
  const { line, area, xs } = sparkPath([0, 50, 100], { max: 100, width: 100, height: 32, slots: 3 });
  assert.equal(line, 'M0 31 L50 16 L100 1');
  assert.ok(area.endsWith('L100 32 L0 32 Z'));
  assert.deepEqual(xs, [0, 50, 100]);
  // A short history hugs the right edge.
  const short = sparkPath([10, 10], { slots: 90 });
  assert.equal(short.xs[1], 100);
  assert.ok(short.xs[0] > 98);
  // Values past the top are clamped to the box.
  assert.ok(sparkPath([500], { max: 100 }).line.endsWith(' 1'));
  assert.equal(nearestIndex([0, 50, 100], 60), 1);
  assert.equal(nearestIndex([], 5), -1);
});

const procs = [
  { pid: 1, ppid: 0, name: 'systemd', user: 'root', cpu: 0, mem: 10, cmd: '/sbin/init' },
  { pid: 100, ppid: 1, name: 'firefox', user: 'eev', cpu: 30, mem: 900, cmd: '/usr/bin/firefox' },
  { pid: 101, ppid: 100, name: 'Web Content', user: 'eev', cpu: 50, mem: 300, cmd: '/usr/bin/firefox -contentproc' },
  { pid: 102, ppid: 100, name: 'Web Content', user: 'eev', cpu: 5, mem: 200, cmd: '/usr/bin/firefox -contentproc' },
  { pid: 200, ppid: 1, name: 'ollama', user: 'ollama', cpu: 1, mem: 2000, cmd: 'ollama serve', gpu_mem: 4e9 },
];

test('sorting', () => {
  assert.deepEqual(flatRows(procs, compareProcs('cpu')).map((r) => r.proc.pid), [101, 100, 102, 200, 1]);
  assert.deepEqual(flatRows(procs, compareProcs('mem')).map((r) => r.proc.pid), [200, 100, 101, 102, 1]);
  assert.deepEqual(flatRows(procs, compareProcs('name')).map((r) => r.proc.pid), [100, 200, 1, 101, 102]);
  assert.deepEqual(flatRows(procs, compareProcs('cpu', 1)).map((r) => r.proc.pid)[0], 1);
  assert.equal(defaultDir('cpu'), -1);
  assert.equal(defaultDir('name'), 1);
});

test('filtering by name, command, user and pid', () => {
  assert.equal(filterProcs(procs, 'FIRE').length, 3);
  assert.equal(filterProcs(procs, 'ollama').length, 1);
  assert.equal(filterProcs(procs, 'root').length, 1);
  assert.equal(filterProcs(procs, '102')[0].pid, 102);
  assert.equal(filterProcs(procs, '').length, procs.length);
});

test('the tree nests children and keeps ancestors of matches', () => {
  const rows = buildTree(procs, compareProcs('cpu'));
  assert.deepEqual(rows.map((r) => [r.proc.pid, r.depth]), [[1, 0], [100, 1], [101, 2], [102, 2], [200, 1]]);
  const filtered = buildTree(procs, compareProcs('cpu'), 'contentproc');
  assert.deepEqual(filtered.map((r) => r.proc.pid), [1, 100, 101, 102]);
  // A cycle or a missing parent never loses a process.
  const odd = [{ pid: 5, ppid: 6, name: 'a', user: 'u', cpu: 0, mem: 0 }, { pid: 6, ppid: 5, name: 'b', user: 'u', cpu: 0, mem: 0 }, { pid: 7, ppid: 99, name: 'c', user: 'u', cpu: 0, mem: 0 }];
  assert.equal(buildTree(odd, compareProcs('pid')).length, 3);
});

console.log(`\n${passed} monitor model tests passed`);
