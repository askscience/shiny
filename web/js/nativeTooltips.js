// Tooltips in the theme's colours. A `title` attribute on any page shows a
// tooltip the native shell (LiteAura, Qt) draws itself, in Qt's stock yellow
// unless told otherwise. This sends the theme's resolved, opaque colours to the
// shell on start and on every theme or appearance change. Outside LiteAura
// (a plain browser) there is no `window.ipc` and this does nothing.

const PREFIX = 'liteaura:theme:';

/** Resolve a stack of CSS colours (bottom first) to one opaque `#rrggbb`. */
function flatten(ctx, colors) {
  ctx.clearRect(0, 0, 1, 1);
  ctx.globalCompositeOperation = 'source-over';
  for (const color of colors) {
    if (!color) continue;
    // An unparsable value leaves `fillStyle` unchanged: start each from black.
    ctx.fillStyle = '#000';
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
  }
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/** The theme's tooltip colours: the strong surface over the page background. */
export function tooltipColors(root = document.documentElement) {
  const css = getComputedStyle(root);
  const token = (name) => css.getPropertyValue(name).trim();
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  const bg = token('--bg') || '#000';
  const surface = flatten(ctx, [bg, token('--surface-strong') || token('--surface')]);
  return {
    tooltipBg: surface,
    tooltipFg: flatten(ctx, [surface, token('--text') || '#fff']),
    tooltipBorder: flatten(ctx, [surface, token('--glass-border')]),
  };
}

let last = '';

function push() {
  const ipc = window.ipc;
  if (!ipc || typeof ipc.postMessage !== 'function') return;
  const colors = tooltipColors();
  if (!colors) return;
  const message = PREFIX + JSON.stringify(colors);
  if (message === last) return;
  last = message;
  try { ipc.postMessage(message); } catch { /* the shell went away */ }
}

export function initNativeTooltips() {
  if (!window.ipc) return;
  push();
  window.addEventListener('appearance:change', push);
  // A theme's stylesheet lands a moment after its `theme:change`.
  window.addEventListener('theme:change', () => {
    push();
    setTimeout(push, 300);
    setTimeout(push, 1000);
  });
}
