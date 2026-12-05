// node plugins/screenshot/web/shapes.test.mjs — the annotation model's pure rules.
import assert from 'node:assert/strict';
import {
  arrowHead, arrowGeometry, defaultBlock, itemFromGesture, simplify, pixelate, EditHistory,
  toScreenRect, shortcutMode, matchWindow, clampBox, boxFrom, strokeSizes,
} from './shapes.js';

// Same numbers as src/render.rs.
assert.deepEqual(arrowHead(2), { len: 14, width: 14 * 0.9 });
assert.equal(arrowHead(6).len, 24);
const g = arrowGeometry(0, 0, 100, 0, 4);
assert.deepEqual(g.head[0], [100, 0]);
assert.equal(Math.round(g.head[1][0]), 84);
assert.ok(Math.abs(g.shaftEnd[0] - (100 - 16 * 0.6)) < 1e-9);
assert.equal(defaultBlock(60, 120), 10);
assert.equal(defaultBlock(10, 10), 6);
assert.equal(defaultBlock(1000, 1000), 24);

// Gestures.
assert.equal(itemFromGesture({ tool: 'arrow', x0: 0, y0: 0, x1: 1, y1: 1, color: '#000', size: 4 }), null);
const rect = itemFromGesture({ tool: 'rect', x0: 50, y0: 40, x1: 10, y1: 10, color: '#f00', size: 3 });
assert.deepEqual(rect, { kind: 'rect', x: 10, y: 10, w: 40, h: 30, color: '#f00', size: 3 });
const blur = itemFromGesture({ tool: 'blur', x0: 0, y0: 0, x1: 60, y1: 120 });
assert.equal(blur.block, 10);
const pen = itemFromGesture({ tool: 'pen', points: [[0, 0], [0.2, 0.2], [5, 5], [5.1, 5]], color: '#000', size: 2 });
assert.deepEqual(pen.points, [[0, 0], [5, 5], [5.1, 5]]);
const hl = itemFromGesture({ tool: 'highlight', points: [[1, 1], [20, 1]], color: '#ffd60a', size: 4 });
assert.equal(hl.size, 16);
assert.equal(simplify([]).length, 0);

// Pixelate: a 4x4 checkerboard block becomes its mean.
const W = 8; const H = 8;
const data = new Uint8ClampedArray(W * H * 4).fill(255);
for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) if ((x + y) % 2 === 0) { const i = (y * W + x) * 4; data[i] = data[i + 1] = data[i + 2] = 0; }
pixelate(data, W, H, { x: 0, y: 0, w: 4, h: 4 }, 4);
assert.equal(data[0], 127);
assert.equal(data[(3 * W + 3) * 4], 127);
assert.equal(data[(6 * W + 6) * 4], 255);

// Undo / redo.
const hist = new EditHistory({ items: [], crop: null });
hist.push({ items: [{ kind: 'rect' }], crop: null });
hist.push({ items: [{ kind: 'rect' }, { kind: 'arrow' }], crop: { x: 1, y: 1, w: 5, h: 5 } });
assert.equal(hist.undo().items.length, 1);
assert.equal(hist.state.crop, null);
assert.equal(hist.redo().items.length, 2);
assert.equal(hist.redo(), null);
hist.undo();
hist.push({ items: [], crop: null });
assert.equal(hist.canRedo(), false);

// Geometry helpers.
assert.deepEqual(toScreenRect({ left: 10, top: 20, width: 100, height: 50 }, { devicePixelRatio: 2, screenX: 5, screenY: 0 }), { x: 30, y: 40, w: 200, h: 100 });
assert.deepEqual(boxFrom(10, 10, 0, 5), { x: 0, y: 5, w: 10, h: 5 });
assert.deepEqual(clampBox({ x: -5, y: 2, w: 20, h: 100 }, 10, 50), { x: 0, y: 2, w: 10, h: 48 });
assert.equal(clampBox({ x: 20, y: 20, w: 5, h: 5 }, 10, 10), null);
assert.deepEqual(strokeSizes(1920, 1080), { s: 6, m: 12, l: 24 });
assert.deepEqual(strokeSizes(400, 300), { s: 2, m: 4, l: 8 });

// Shortcuts.
assert.equal(shortcutMode({ key: 'PrintScreen' }), 'full');
assert.equal(shortcutMode({ key: 'PrintScreen', shiftKey: true }), 'region');
assert.equal(shortcutMode({ key: 'PrintScreen', altKey: true }), 'window');
assert.equal(shortcutMode({ key: 'PrintScreen', ctrlKey: true }), null);
assert.equal(shortcutMode({ key: 'p' }), null);

// Window matching.
const wins = [{ name: 'files', title: 'Files' }, { name: 'browser', title: 'Browser: Example' }];
assert.equal(matchWindow(wins, 'FILES').name, 'files');
assert.equal(matchWindow(wins, 'example').name, 'browser');
assert.equal(matchWindow(wins, 'mail'), null);
assert.equal(matchWindow(wins, ''), null);

console.log('screenshot shapes: ok');
