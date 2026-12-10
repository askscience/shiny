# Vendored third-party assets

These files are committed so the UI depends only on itself: a CDN compromise
(or an origin-level network attacker on a plain-HTTP deployment) can no longer
inject JavaScript into the privileged desktop origin.

| Path | Version | Source | SHA-256 |
|---|---|---|---|
| `leaflet/leaflet.js` | 1.9.4 | `https://unpkg.com/leaflet@1.9.4/dist/leaflet.js` | `db49d009c841f5ca34a888c96511ae936fd9f5533e90d8b2c4d57596f4e5641a` |
| `leaflet/leaflet.css` | 1.9.4 | `https://unpkg.com/leaflet@1.9.4/dist/leaflet.css` | `a7837102824184820dfa198d1ebcd109ff6d0ff9a2672a074b9a1b4d147d04c6` |
| `leaflet/images/*` | 1.9.4 | `https://unpkg.com/leaflet@1.9.4/dist/images/` | — |
| `maplibre/maplibre-gl.mjs` | 6.21.0 | `npm pack maplibre-gl@6.21.0` → `dist/maplibre-gl.mjs` (BSD-3-Clause, `maplibre/LICENSE.txt`) | `4e2ae64b895d3e7830fafb50b17a3ef4a11ccd648e5ddcc7c35d6263a4e4b8f1` |
| `maplibre/maplibre-gl-worker.mjs` | 6.21.0 | same package, `dist/maplibre-gl-worker.mjs` (loaded by the main module from its own URL) | `ca8f8620e73ccfbb761624c9a54773630c7e2cff6ce1d2db52839a801aaddba8` |
| `maplibre/maplibre-gl.css` | 6.21.0 | same package, `dist/maplibre-gl.css` | `a90798a1953017790e590f7e1bd35ff103a8a4263972cb47290b78adf86f8c20` |
| `marked/marked.min.js` | 12.0.2 | `https://cdn.jsdelivr.net/npm/marked@12.0.2/marked.min.js` | `15fabce5b65898b32b03f5ed25e9f891a729ad4c0d6d877110a7744aa847a894` |

To update: download the new version, update this table, and re-run the UI test
suite. Do not load these from a CDN again.
