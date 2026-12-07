/**
 * Photos editor REST client (the routes of the former Image plugin).
 *
 * Thin wrappers over the plugin's own routes. All pixel work happens on the
 * server; this module only moves JSON, raw RGBA, the looks strip and exports
 * around.
 */

import { apiFetch, getToken } from '../../../js/api.js';

/** GET/POST/… that unwraps the `{success,data}` envelope. */
async function api(path, options = {}) {
  const res = await apiFetch(path, options);
  return res?.data ?? null;
}

const enc = encodeURIComponent;

/* ── Documents ──────────────────────────────────────────────────── */

export function listImages() {
  return api('/api/images');
}

/** Metadata, live state, objects and history; `fonts` adds the font list. */
export function fetchImageMeta(id, { fonts = false } = {}) {
  return api(`/api/images/${enc(id)}${fonts ? '?fonts=1' : ''}`);
}

export function deleteImage(id) {
  return api(`/api/images/${enc(id)}`, { method: 'DELETE' });
}

export async function createImage(file) {
  const q = file?.name ? `?name=${encodeURIComponent(file.name)}` : '';
  const res = await apiFetch(`/api/images${q}`, {
    method: 'POST',
    body: file,
    headers: { 'Content-Type': file?.type || 'application/octet-stream' },
  });
  return res?.data ?? null;
}

/* ── Pixels ─────────────────────────────────────────────────────── */

function authHeaders(extra = {}) {
  const token = getToken();
  return token ? { ...extra, Authorization: `Bearer ${token}` } : extra;
}

async function errorText(res) {
  const text = await res.text();
  try {
    const j = JSON.parse(text);
    return j.error || j.message || text;
  } catch (_) {
    return text || res.statusText;
  }
}

/** The current pixels as raw RGBA. */
export async function fetchRender(id) {
  const res = await fetch(`/api/images/${enc(id)}/render?raw=true`, { headers: authHeaders() });
  if (!res.ok) throw new Error(await errorText(res));
  const w = Number(res.headers.get('x-image-width') || 0);
  const h = Number(res.headers.get('x-image-height') || 0);
  return { w, h, buf: await res.arrayBuffer() };
}

/**
 * Apply a request server-side and stream the resulting RGBA back.
 * `body` is `{ operations: [...] }` (destructive batch) or `{ settings: {…} }`
 * (partial dial update); `commit:false` previews without writing. The returned
 * `look` / `adjust` are the document's live state after the run.
 */
export async function rawApply(id, body, { commit = true, preview = 0 } = {}) {
  // `preview` (longest side, px) asks for a reduced render of an uncommitted
  // dial step; the reply then says `preview: true` and `w`/`h` are its size.
  const reduced = !commit && preview > 0 ? `&preview=${Math.round(preview)}` : '';
  const res = await fetch(
    `/api/images/${enc(id)}/apply?raw=true&commit=${commit ? 'true' : 'false'}${reduced}`,
    {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    },
  );
  if (!res.ok) throw new Error(await errorText(res));
  const w = Number(res.headers.get('x-image-width') || 0);
  const h = Number(res.headers.get('x-image-height') || 0);
  const look = res.headers.get('x-image-look') || null;
  let adjust = {};
  try {
    adjust = JSON.parse(res.headers.get('x-image-adjust') || '{}') || {};
  } catch (_) {
    adjust = {};
  }
  const isPreview = res.headers.get('x-image-preview') === '1';
  let history = null;
  try {
    history = JSON.parse(res.headers.get('x-image-history') || 'null');
  } catch (_) {
    history = null;
  }
  return { w, h, buf: await res.arrayBuffer(), look, adjust, history, preview: isPreview };
}

/**
 * The look-preview strip: one PNG holding every look applied to a small crop
 * of this image, laid out left to right.
 */
export async function fetchLooks(id) {
  const res = await fetch(`/api/images/${enc(id)}/looks`, { headers: authHeaders() });
  if (!res.ok) throw new Error(await errorText(res));
  return res.blob();
}

/** Raw bytes of a home file (files plugin), for opening images from it. */
export function blobFromHome(path) {
  return apiFetch(`/api/files/raw?path=${enc(path)}`, { responseType: 'blob' });
}

/* ── Export ─────────────────────────────────────────────────────── */

export async function fetchPng(id) {
  const res = await apiFetch(`/api/images/${enc(id)}/data`, { responseType: 'blob' });
  return res;
}

/** The visible picture (annotations flattened) as png | jpeg | webp. */
export async function fetchExport(id, format = 'png', quality = 90) {
  const q = new URLSearchParams({ format, quality: String(Math.round(quality)) });
  const res = await fetch(`/api/images/${enc(id)}/export?${q}`, { headers: authHeaders() });
  if (!res.ok) throw new Error(await errorText(res));
  return res.blob();
}
