/**
 * chart.js: the Calc window's charts as SVG text, without the DOM.
 *
 * A chart (as the workbook stores it: `{ kind, range, title, header,
 * labels }`) is read from its range into categories and series
 * (`chartData`), then drawn (`chartSvg`) as column, bar, line, area or pie.
 * Colours are a fixed categorical order (series 1 is always blue, 2 orange,
 * …), stepped for light and dark themes; text uses the theme's ink through
 * `currentColor`. Each mark carries a `<title>` so hovering shows its value.
 */

import { parseRange, cellRef } from './sheet.js';

/** Fixed categorical order, light and dark steps (validated palette). */
export const PALETTE = {
  light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'],
  dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'],
};
/** Series past the palette fold into one grey "other" colour. */
const OTHER = '#8a8a8a';

export const CHART_KINDS = ['column', 'bar', 'line', 'area', 'pie'];

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/**
 * The data of a chart: `cell(ref)` returns `{ text, num }` for a cell
 * (`num` a finite number or null). Series run down the columns of the range;
 * with `header` the first row names them, with `labels` the first column
 * names the categories.
 */
export function chartData(chart, cell, { maxRow = 10000 } = {}) {
  const r = parseRange(chart?.range, maxRow);
  if (!r) return { categories: [], series: [] };
  // Whole columns stop at the last row that holds something.
  if (r.r2 - r.r1 > 2000) {
    let last = r.r1;
    for (let row = r.r1; row <= Math.min(r.r2, maxRow); row++) {
      for (let col = r.c1; col <= r.c2; col++) if (cell(cellRef(row, col)).text) { last = row; break; }
    }
    r.r2 = last;
  }
  const firstRow = chart.header ? r.r1 + 1 : r.r1;
  const firstCol = chart.labels && r.c2 > r.c1 ? r.c1 + 1 : r.c1;
  const categories = [];
  for (let row = firstRow; row <= r.r2 && categories.length < 500; row++) {
    categories.push(chart.labels && r.c2 > r.c1 ? cell(cellRef(row, r.c1)).text : String(row - firstRow + 1));
  }
  const series = [];
  for (let col = firstCol; col <= r.c2 && series.length < 24; col++) {
    const name = chart.header ? cell(cellRef(r.r1, col)).text : `${col - firstCol + 1}`;
    const values = categories.map((_, i) => cell(cellRef(firstRow + i, col)).num);
    series.push({ name, values });
  }
  return { categories, series };
}

/** A tidy axis: about `ticks` round steps covering [min, max]. */
export function niceScale(min, max, ticks = 5) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: 1, step: 0.2 };
  if (min === max) { if (min === 0) max = 1; else if (min > 0) min = 0; else max = 0; }
  const raw = (max - min) / Math.max(1, ticks);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  return { min: Math.floor(min / step) * step, max: Math.ceil(max / step) * step, step };
}

function shortNumber(n, fmt) {
  if (fmt) return fmt(n);
  const a = Math.abs(n);
  if (a >= 1e9) return `${+(n / 1e9).toFixed(1)}G`;
  if (a >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (a >= 1e4) return `${+(n / 1e3).toFixed(1)}k`;
  return String(+n.toFixed(4));
}

function clip(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, Math.max(1, max - 1))}…` : s;
}

/**
 * The chart as an SVG string. `opts`: `{ width, height, mode: 'light'|'dark',
 * format(n) }`, `format` printing numbers in the user's language.
 */
export function chartSvg(chart, data, opts = {}) {
  const W = Math.max(160, opts.width || chart.width || 480);
  const H = Math.max(120, opts.height || chart.height || 300);
  const colors = PALETTE[opts.mode === 'light' ? 'light' : 'dark'];
  const color = (i) => colors[i] || OTHER;
  const fmt = opts.format;
  const kind = CHART_KINDS.includes(chart.kind) ? chart.kind : 'column';
  const parts = [];
  const title = String(chart.title || '').trim();
  let top = 12;
  if (title) {
    parts.push(`<text class="calc-chart-title" x="${W / 2}" y="22" text-anchor="middle" font-size="13" font-weight="600" fill="currentColor">${esc(clip(title, Math.floor(W / 8)))}</text>`);
    top = 36;
  }
  const series = data.series.filter((s) => s.values.some((v) => Number.isFinite(v)));
  const legendNeeded = kind === 'pie' ? data.categories.length > 0 : series.length > 1;
  const legendH = legendNeeded ? 22 : 0;
  const bottomPad = 8 + legendH;

  if (!series.length || !data.categories.length) {
    parts.push(`<text x="${W / 2}" y="${H / 2}" text-anchor="middle" font-size="12" fill="currentColor" opacity="0.55">${esc(opts.emptyText || 'No numbers in the range')}</text>`);
    return wrap(W, H, parts);
  }

  const legend = (items) => {
    // One row, centred; entries that do not fit are left out.
    const y = H - 12;
    const widths = items.map((it) => 18 + Math.min(16, it.name.length) * 6.5 + 10);
    let total = 0;
    let n = 0;
    while (n < items.length && total + widths[n] <= W - 16) { total += widths[n]; n++; }
    let x = (W - total) / 2;
    for (let i = 0; i < n; i++) {
      parts.push(`<rect x="${x}" y="${y - 8}" width="10" height="10" rx="2" fill="${items[i].color}"/>`);
      parts.push(`<text x="${x + 14}" y="${y + 1}" font-size="11" fill="currentColor" opacity="0.8">${esc(clip(items[i].name, 16))}</text>`);
      x += widths[i];
    }
  };

  if (kind === 'pie') {
    const values = series[0].values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
    const sum = values.reduce((a, b) => a + b, 0);
    const cx = W / 2;
    const cy = top + (H - top - bottomPad) / 2;
    const rad = Math.max(10, Math.min(W / 2 - 16, (H - top - bottomPad) / 2 - 4));
    if (sum <= 0) {
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${rad}" fill="none" stroke="currentColor" opacity="0.2"/>`);
    } else {
      let a0 = -Math.PI / 2;
      values.forEach((v, i) => {
        if (!v) return;
        const a1 = a0 + (v / sum) * Math.PI * 2;
        const big = a1 - a0 > Math.PI ? 1 : 0;
        const p = (a) => `${(cx + rad * Math.cos(a)).toFixed(2)},${(cy + rad * Math.sin(a)).toFixed(2)}`;
        const d = values.filter(Boolean).length === 1
          ? `M${cx - rad},${cy}a${rad},${rad} 0 1,0 ${rad * 2},0a${rad},${rad} 0 1,0 ${-rad * 2},0`
          : `M${cx},${cy}L${p(a0)}A${rad},${rad} 0 ${big} 1 ${p(a1)}Z`;
        const pct = Math.round((v / sum) * 1000) / 10;
        parts.push(`<path class="calc-chart-mark" d="${d}" fill="${color(i)}" stroke="var(--bg-elevated, #fff)" stroke-width="2"><title>${esc(data.categories[i])}: ${esc(shortNumber(v, fmt))} (${pct}%)</title></path>`);
        a0 = a1;
      });
    }
    legend(data.categories.map((name, i) => ({ name, color: color(i) })));
    return wrap(W, H, parts);
  }

  const all = series.flatMap((s) => s.values.filter((v) => Number.isFinite(v)));
  const scale = niceScale(Math.min(0, ...all), Math.max(0, ...all));
  const horizontal = kind === 'bar';
  const labelW = horizontal ? Math.min(110, 12 + Math.max(...data.categories.map((c) => clip(c, 14).length)) * 6.5) : 0;
  const tickLabels = [];
  for (let v = scale.min; v <= scale.max + scale.step / 2; v += scale.step) tickLabels.push(+v.toFixed(10));
  const axisW = horizontal ? 0 : 12 + Math.max(...tickLabels.map((v) => shortNumber(v, fmt).length)) * 6.5;
  const left = 8 + (horizontal ? labelW : axisW);
  const right = W - 14;
  const plotTop = top;
  const plotBottom = H - bottomPad - (horizontal ? 18 : 20);
  const pw = right - left;
  const ph = plotBottom - plotTop;
  const span = scale.max - scale.min || 1;
  const n = data.categories.length;
  const vx = (v) => left + ((v - scale.min) / span) * pw; // value axis, horizontal
  const vy = (v) => plotBottom - ((v - scale.min) / span) * ph; // value axis, vertical

  // Recessive grid and value labels.
  for (const v of tickLabels) {
    if (horizontal) {
      const x = vx(v);
      parts.push(`<line x1="${x}" y1="${plotTop}" x2="${x}" y2="${plotBottom}" stroke="currentColor" opacity="${v === 0 ? 0.35 : 0.1}"/>`);
      parts.push(`<text x="${x}" y="${plotBottom + 14}" text-anchor="middle" font-size="10" fill="currentColor" opacity="0.6">${esc(shortNumber(v, fmt))}</text>`);
    } else {
      const y = vy(v);
      parts.push(`<line x1="${left}" y1="${y}" x2="${right}" y2="${y}" stroke="currentColor" opacity="${v === 0 ? 0.35 : 0.1}"/>`);
      parts.push(`<text x="${left - 6}" y="${y + 3}" text-anchor="end" font-size="10" fill="currentColor" opacity="0.6">${esc(shortNumber(v, fmt))}</text>`);
    }
  }
  // Category labels: as many as fit.
  const band = (horizontal ? ph : pw) / n;
  const every = Math.max(1, Math.ceil((horizontal ? 14 : 48) / band));
  data.categories.forEach((c, i) => {
    if (i % every) return;
    if (horizontal) {
      parts.push(`<text x="${left - 6}" y="${plotTop + band * (i + 0.5) + 3}" text-anchor="end" font-size="10" fill="currentColor" opacity="0.7">${esc(clip(c, 14))}</text>`);
    } else {
      parts.push(`<text x="${left + band * (i + 0.5)}" y="${plotBottom + 14}" text-anchor="middle" font-size="10" fill="currentColor" opacity="0.7">${esc(clip(c, Math.max(3, Math.floor((band * every) / 6.5))))}</text>`);
    }
  });

  const tip = (s, i, v) => `<title>${esc(s.name ? `${s.name}, ` : '')}${esc(data.categories[i])}: ${esc(shortNumber(v, fmt))}</title>`;
  if (kind === 'column' || kind === 'bar') {
    const k = series.length;
    const inner = band * 0.78;
    const gap = k > 1 ? 2 : 0;
    const bw = Math.max(1, (inner - gap * (k - 1)) / k);
    series.forEach((s, si) => {
      s.values.forEach((v, i) => {
        if (!Number.isFinite(v)) return;
        const start = band * i + (band - inner) / 2 + si * (bw + gap);
        if (horizontal) {
          const x0 = vx(Math.max(scale.min, 0));
          const x1 = vx(v);
          const y = plotTop + start;
          parts.push(`<rect class="calc-chart-mark" x="${Math.min(x0, x1).toFixed(2)}" y="${y.toFixed(2)}" width="${Math.abs(x1 - x0).toFixed(2)}" height="${bw.toFixed(2)}" rx="${Math.min(4, bw / 2).toFixed(1)}" fill="${color(si)}">${tip(s, i, v)}</rect>`);
        } else {
          const y0 = vy(Math.max(scale.min, 0));
          const y1 = vy(v);
          const x = left + start;
          parts.push(`<rect class="calc-chart-mark" x="${x.toFixed(2)}" y="${Math.min(y0, y1).toFixed(2)}" width="${bw.toFixed(2)}" height="${Math.abs(y1 - y0).toFixed(2)}" rx="${Math.min(4, bw / 2).toFixed(1)}" fill="${color(si)}">${tip(s, i, v)}</rect>`);
        }
      });
    });
  } else {
    const x = (i) => left + band * (i + 0.5);
    series.forEach((s, si) => {
      const pts = s.values.map((v, i) => (Number.isFinite(v) ? [x(i), vy(v)] : null));
      // A gap in the data breaks the line.
      const runs = [];
      let run = [];
      for (const p of pts) {
        if (p) run.push(p);
        else if (run.length) { runs.push(run); run = []; }
      }
      if (run.length) runs.push(run);
      for (const r of runs) {
        const d = r.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(2)},${p[1].toFixed(2)}`).join('');
        if (kind === 'area') {
          const base = vy(Math.max(scale.min, 0)).toFixed(2);
          parts.push(`<path d="${d}L${r[r.length - 1][0].toFixed(2)},${base}L${r[0][0].toFixed(2)},${base}Z" fill="${color(si)}" opacity="0.22"/>`);
        }
        parts.push(`<path d="${d}" fill="none" stroke="${color(si)}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);
      }
      s.values.forEach((v, i) => {
        if (!Number.isFinite(v)) return;
        // A visible dot when there are few points; a larger hit target always.
        if (n <= 40) parts.push(`<circle cx="${x(i).toFixed(2)}" cy="${vy(v).toFixed(2)}" r="3" fill="${color(si)}" stroke="var(--bg-elevated, #fff)" stroke-width="1.5"/>`);
        parts.push(`<circle class="calc-chart-mark" cx="${x(i).toFixed(2)}" cy="${vy(v).toFixed(2)}" r="8" fill="transparent">${tip(s, i, v)}</circle>`);
      });
    });
  }
  if (legendNeeded) legend(series.map((s, i) => ({ name: s.name, color: color(i) })));
  return wrap(W, H, parts);
}

function wrap(W, H, parts) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="inherit" role="img">${parts.join('')}</svg>`;
}
