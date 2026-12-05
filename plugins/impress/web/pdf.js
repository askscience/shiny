/**
 * pdf.js — the deck as a PDF, one page per slide, drawn by the same code
 * that draws the stage (so it looks exactly like the editor).
 *
 * Each slide is rendered to a node (`renderSlide`), painted into a canvas
 * through an SVG `foreignObject` (with the slide's CSS rules and its
 * pictures inlined as data URLs; the fonts are the system's, as on the
 * stage) and stored as a JPEG page of 13.333 × 7.5 in (PowerPoint's
 * widescreen size). `buildPdf` is a small PDF 1.4 writer: no dependencies,
 * tested by `pdf.test.mjs`.
 *
 * Where a web engine refuses to read back a canvas that drew a
 * `foreignObject` (WebKit taints it), `printSlides` prints the slides
 * instead, one per page, through the engine's own print path.
 */

const enc = new TextEncoder();

/** A PDF text string for the Info dictionary (UTF-16BE, hex). */
function pdfText(s) {
  let hex = 'FEFF';
  for (const ch of String(s)) {
    const cp = ch.codePointAt(0);
    const units = cp > 0xffff ? [0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff)] : [cp];
    for (const u of units) hex += u.toString(16).padStart(4, '0').toUpperCase();
  }
  return `<${hex}>`;
}

/**
 * Build a PDF from JPEG pages: `[{ jpeg: Uint8Array, width, height }]`
 * (the pixel size of each JPEG). Every page is `pageWidth × pageHeight` pt.
 */
export function buildPdf(pages, { title = '', pageWidth = 960, pageHeight = 540 } = {}) {
  const chunks = [];
  let length = 0;
  const offsets = [];
  const push = (data) => {
    const bytes = typeof data === 'string' ? enc.encode(data) : data;
    chunks.push(bytes);
    length += bytes.length;
  };
  const object = (n, body, stream) => {
    offsets[n] = length;
    push(`${n} 0 obj\n${body}\n`);
    if (stream) {
      push('stream\n');
      push(stream);
      push('\nendstream\n');
    }
    push('endobj\n');
  };

  push('%PDF-1.4\n%âãÏÓ\n');
  const pageIds = pages.map((_, i) => 4 + i * 3);
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  object(3, `<< /Producer ${pdfText('LiteAura Impress')} /Title ${pdfText(title)} >>`);
  pages.forEach((page, i) => {
    const pageId = pageIds[i];
    const draw = enc.encode(`q ${pageWidth} 0 0 ${pageHeight} 0 0 cm /Im0 Do Q`);
    object(pageId, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /XObject << /Im0 ${pageId + 2} 0 R >> >> /Contents ${pageId + 1} 0 R >>`);
    object(pageId + 1, `<< /Length ${draw.length} >>`, draw);
    object(pageId + 2, `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>`, page.jpeg);
  });
  const count = 4 + pages.length * 3;
  const xref = length;
  let table = `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (let n = 1; n < count; n++) table += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  push(table);
  push(`trailer\n<< /Size ${count} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`);

  const out = new Uint8Array(length);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

/** The stylesheet rules a slide needs, from the page's own sheets. */
export function slideCss(doc = document) {
  const rules = [];
  for (const sheet of [...doc.styleSheets]) {
    let list;
    try { list = sheet.cssRules; } catch (_) { continue; }
    for (const rule of [...(list || [])]) {
      const text = rule.cssText || '';
      if (/impress-(slide|el)/.test(rule.selectorText || '') && !/contenteditable|:hover|:focus|is-selected/.test(rule.selectorText || '')) {
        rules.push(text);
      }
    }
  }
  return rules.join('\n');
}

/** A blob as a data URL. */
export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('slide image failed to load'));
    img.src = url;
  });
}

/**
 * Paint a 640×360 slide node into a JPEG of `width × height` px. The node
 * must not reference anything outside itself (pictures as data URLs).
 */
export async function rasterize(node, { width = 1920, height = 1080, css = '', quality = 0.92 } = {}) {
  const scale = width / 640;
  const clone = node.cloneNode(true);
  clone.style.transform = 'none';
  clone.style.position = 'relative';
  const wrap = document.createElement('div');
  wrap.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
  wrap.style.cssText = `width:640px;height:360px;transform:scale(${scale});transform-origin:0 0;position:relative;`;
  const style = document.createElement('style');
  style.textContent = css;
  wrap.append(style, clone);
  const html = new XMLSerializer().serializeToString(wrap);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><foreignObject x="0" y="0" width="${width}" height="${height}">${html}</foreignObject></svg>`;
  const img = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
  // Let pictures inside the foreignObject decode before painting.
  await new Promise((r) => setTimeout(r, 30));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);
  const blob = await new Promise((resolve, reject) => {
    try {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('canvas export failed'))), 'image/jpeg', quality);
    } catch (e) {
      reject(e);
    }
  });
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * The deck as PDF bytes. `render(slide)` returns a read-only slide node whose
 * pictures are data URLs. `onProgress(done, total)` follows the pages.
 */
export async function slidesToPdf(slides, render, { title = '', width = 1920, height = 1080, onProgress } = {}) {
  const css = slideCss();
  const pages = [];
  for (let i = 0; i < slides.length; i++) {
    const node = render(slides[i]);
    pages.push({ jpeg: await rasterize(node, { width, height, css }), width, height });
    onProgress?.(i + 1, slides.length);
  }
  return buildPdf(pages, { title });
}

/** Print the slides one per landscape page (the fallback path). */
export function printSlides(nodes, { title = '' } = {}) {
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
  document.body.appendChild(frame);
  const doc = frame.contentDocument;
  doc.open();
  doc.write('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
  doc.close();
  doc.title = title;
  const style = doc.createElement('style');
  style.textContent = `@page { size: 13.333in 7.5in; margin: 0; }
html, body { margin: 0; padding: 0; }
.impress-print-page { width: 13.333in; height: 7.5in; position: relative; overflow: hidden; break-after: page; }
.impress-print-page > .impress-slide { transform: scale(${(13.333 * 96) / 640}) !important; transform-origin: 0 0; }
${slideCss()}`;
  doc.head.appendChild(style);
  for (const node of nodes) {
    const page = doc.createElement('div');
    page.className = 'impress-print-page';
    page.appendChild(doc.importNode(node, true));
    doc.body.appendChild(page);
  }
  setTimeout(() => {
    frame.contentWindow.focus();
    frame.contentWindow.print();
    setTimeout(() => frame.remove(), 60_000);
  }, 300);
}
