import { controlButton } from '../ui/components/button.js';
/**
 * background.js — the full-screen desktop background layer (#background).
 *
 * Modes (chosen in Settings → Background, stored per user in localStorage):
 *   none      — the default subtle accent/gradient mesh (layer stays blank)
 *   gradient  — a full-strength gradient, using the Appearance gradient
 *   image     — a built-in wallpaper preset, or an uploaded photo
 *               (served from /api/background), dimmed so the UI stays readable
 *   animated  — a CSS-animated preset ("aurora" drift or "shimmer" sweep)
 */

import { getGradient, gradientToCss, icon, themeMode, getThemeManifest, toast } from '../ui/index.js';
import { t } from './i18n.js';
import { apiFetch } from './api.js';

const BG_KEY = 'ui.background';

/** One built-in wallpaper; `label` resolves in the active language when read. */
const makePreset = (id, labelKey, english, src, dim) => ({
  id,
  labelKey,
  src,
  dim,
  get label() { return t(labelKey, null, english); },
});

/**
 * Built-in wallpapers, shipped in /backgrounds.
 *
 * `dim` — strength of the black scrim painted over the artwork. It only ever
 *         applies on a DARK theme (a light theme never veils a wallpaper):
 *         the dark pieces need almost none, the light "Parchment" piece needs
 *         a heavy one to keep white UI text legible.
 *
 * The `id`s are kept from the previous set on purpose: a stored selection is
 * an id, so renaming them would blank the wallpaper for anyone who had picked
 * one. Only the labels and files changed in the rebrand.
 */
export const BACKGROUND_PRESETS = [
  makePreset('split',  'background.preset.swirl',     'Swirl',     '/backgrounds/swirl.svg',   0.12),
  makePreset('grid',   'background.preset.lattice',   'Lattice',   '/backgrounds/lattice.svg', 0.12),
  makePreset('halo',   'background.preset.halo',      'Halo',      '/backgrounds/halo.svg',    0.05),
  makePreset('offset', 'background.preset.ripple',    'Ripple',    '/backgrounds/ripple.svg',  0.18),
  makePreset('paper',  'background.preset.parchment', 'Parchment', '/backgrounds/paper.svg',   0.55),
  makePreset('ink',    'background.preset.ink',       'Ink',       '/backgrounds/ink.svg',     0),
];

/**
 * The wallpaper a user gets before they choose one. Grid is the app default.
 * It is a dark piece, so on a light theme it paints a dark canvas behind dark
 * UI text — light themes are readable either because the user picked Paper or
 * because their own photo is light.
 */
const DEFAULT_BG_PRESET = 'grid';

const UPLOAD_DIM = 0.5;
// `preset` stays null here on purpose: a user who never touched this setting
// (or who predates wallpapers, with only an uploaded photo stored) must not
// have the default injected over their choice. The default is resolved at
// read time instead — see activePreset().
const DEFAULT_BG = { mode: 'image', animation: null, url: null, preset: null };

export function presetById(id) {
  return BACKGROUND_PRESETS.find((p) => p.id === id) || null;
}

/** The canvas the wallpaper has to sit on. Before the theme manifest loads we
 *  assume the fallback (dark) theme, which is also the safer scrim. */
function canvasMode() {
  return themeMode() || 'dark';
}

/**
 * The scrim that keeps UI text readable over a wallpaper.
 *
 * A light theme never gets one: a dark veil turns the light canvas into a
 * dirty grey wash, and the user's own picture should not be tinted. Dark
 * themes keep the tuned scrims, where a bright wallpaper really would swallow
 * the dark UI.
 */
function scrimFor(preset) {
  if (canvasMode() === 'light') return null;
  return preset.dim > 0 ? `rgba(0, 0, 0, ${preset.dim})` : null;
}

/** The veil over the user's own uploaded photo (never on a light theme). */
function uploadScrim() {
  return canvasMode() === 'light' ? null : `rgba(0, 0, 0, ${UPLOAD_DIM})`;
}

/**
 * The built-in wallpaper that stands in when the user has chosen nothing: the
 * active theme's own (`defaultBackground` in its theme.json), else the app's.
 */
export function defaultPreset() {
  return presetById(getThemeManifest()?.defaultBackground)
    || presetById(DEFAULT_BG_PRESET)
    || BACKGROUND_PRESETS[0];
}

/**
 * The built-in wallpaper actually in effect for `bg`: the explicitly chosen
 * preset, the theme's default when the user has chosen nothing at all, or null
 * when an uploaded photo takes precedence.
 */
export function activePreset(bg = getBackground()) {
  // A preset that no longer ships (Dusk) gives way to the default.
  if (bg.preset) return presetById(bg.preset) || defaultPreset();
  if (bg.url) return null;
  return defaultPreset();
}

let getScope = () => null;
function scopedKey(base) {
  const id = getScope();
  return id ? `${base}.${id}` : base;
}

let themeListenerBound = false;

export function initBackground({ getScope: scopeGetter } = {}) {
  if (typeof scopeGetter === 'function') getScope = scopeGetter;
  // An un-chosen background follows the theme mode, so it has to be re-resolved
  // when the user switches between a dark and a light theme.
  if (!themeListenerBound) {
    themeListenerBound = true;
    window.addEventListener('theme:change', () => applyBackground());
  }
  applyBackground();
}

export function getBackground() {
  try {
    const raw = localStorage.getItem(scopedKey(BG_KEY));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return { ...DEFAULT_BG, ...parsed };
      }
    }
  } catch (_) { /* fall through */ }
  return { ...DEFAULT_BG };
}

export function setBackground(patch) {
  const value = { ...getBackground(), ...patch };
  localStorage.setItem(scopedKey(BG_KEY), JSON.stringify(value));
  applyBackground();
  return value;
}

/** Re-apply after login / user switch (scope changed). */
export function refreshBackground() {
  applyBackground();
}

export function applyBackground() {
  const el = document.getElementById('background');
  if (!el) return;
  const bg = getBackground();

  // Work out the wanted state first, then touch only what differs: this runs
  // on every session refresh (once a minute), and clearing and re-setting the
  // inline styles restyled and repainted the full-screen layer under every
  // blurred window even when nothing had changed.
  // Static by default; only the 'animated' mode adds a CSS animation class
  // (its `!important` animation overrides the inline `none`).
  let image = '';
  let size = '';
  let position = '';
  let anim = '';
  switch (bg.mode) {
    case 'gradient': {
      // The user's own gradient is shown as chosen: no veil, on any theme.
      image = gradientToCss(getGradient());
      size = '100% 100%';
      position = 'center';
      break;
    }
    case 'image': {
      // A built-in wallpaper wins when one is selected; otherwise fall back to
      // the uploaded photo. Use the stored URL verbatim: it already carries a
      // one-time cache-buster from upload. Re-appending a fresh `Date.now()`
      // here would change the URL on every session refresh and make the photo
      // flicker.
      const preset = activePreset(bg);
      const src = preset ? preset.src : (bg.url || '/api/background');
      const scrim = preset ? scrimFor(preset) : uploadScrim();
      image = scrim
        ? `linear-gradient(${scrim}, ${scrim}), url("${src}")`
        : `url("${src}")`;
      size = 'cover';
      position = 'center';
      break;
    }
    case 'animated':
      anim = bg.animation === 'shimmer' ? 'bg-anim-shimmer' : 'bg-anim-aurora';
      break;
    default:
      break; // none: static default mesh (no animation)
  }

  for (const cls of ['bg-anim-aurora', 'bg-anim-shimmer']) {
    if (cls !== anim && el.classList.contains(cls)) el.classList.remove(cls);
  }
  if (anim && !el.classList.contains(anim)) el.classList.add(anim);
  setStyle(el, 'animation', 'none');
  setStyle(el, 'backgroundImage', image);
  setStyle(el, 'backgroundSize', size);
  setStyle(el, 'backgroundPosition', position);
}

/** Write one inline style only when it changes. The browser normalises what
 *  it stores (colours in a gradient, quotes), so the raw value last written
 *  is remembered and compared, not what reading the style returns. */
function setStyle(el, prop, value) {
  const written = (el._bgWritten ||= {});
  // Someone else clearing the style (a theme preview) forces a rewrite.
  const present = el.style[prop] !== '';
  if (written[prop] === value && present === (value !== '')) return;
  el.style[prop] = value;
  written[prop] = value;
}

/**
 * Fill `container` with the wallpaper picker: one tile per built-in preset
 * plus a "your own image" tile. Rebuilt on every call so selection state and
 * the uploaded thumbnail stay in sync.
 *
 *   onSelect(preset)  — a built-in wallpaper was picked
 *   onUpload()        — the upload tile was picked
 */
export function renderBackgroundPresets(container, { onSelect, onUpload } = {}) {
  if (!container) return;
  const bg = getBackground();
  const hasPhoto = !!bg.url;
  const activeId = hasPhoto ? null : activePreset(bg)?.id;
  container.innerHTML = '';

  const tile = (active) => {
    const btn = controlButton();
    btn.type = 'button';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(active));
    btn.className = `bg-preset${active ? ' is-active' : ''}`;
    btn.innerHTML = '<span class="bg-preset-label"></span>';
    return btn;
  };

  BACKGROUND_PRESETS.forEach((preset) => {
    const active = activeId === preset.id;
    const btn = tile(active);
    btn.dataset.preset = preset.id;
    btn.setAttribute('aria-label',
      t('background.presetAria', { name: preset.label }, `${preset.label} wallpaper`));
    btn.style.backgroundImage = `url("${preset.src}")`;
    btn.querySelector('.bg-preset-label').textContent = preset.label;
    btn.addEventListener('click', () => onSelect?.(preset));
    container.appendChild(btn);
  });

  // The uploaded photo, or an invitation to add one.
  const custom = tile(hasPhoto);
  custom.dataset.action = 'upload';
  custom.classList.add('bg-preset--upload');
  if (hasPhoto) {
    custom.setAttribute('aria-label', t('background.ownImage', null, 'Your own image'));
    custom.style.backgroundImage = `url("${bg.url}")`;
    custom.querySelector('.bg-preset-label').textContent = t('background.yourImage', null, 'Your image');
  } else {
    custom.classList.add('bg-preset--empty');
    custom.appendChild(icon('ui/plus', { size: 22, className: 'bg-preset-plus' }));
    custom.setAttribute('aria-label', t('background.useOwnImage', null, 'Use your own image'));
    custom.querySelector('.bg-preset-label').textContent = t('background.yourImage', null, 'Your image');
  }
  custom.addEventListener('click', () => onUpload?.());
  container.appendChild(custom);
}

/**
 * Make an image file the user's own wallpaper (uploaded to /api/background).
 * Shared by Settings → Appearance and the wearable face's settings. Resolves
 * to true once it is set; says why in a toast when it is not.
 */
export async function uploadBackground(file) {
  if (!file?.type?.startsWith('image/')) {
    toast(t('settings.appearance.background.chooseImage', null, 'Choose an image file'), { type: 'error' });
    return false;
  }
  if (file.size > 12 * 1024 * 1024) {
    toast(t('settings.appearance.background.tooLarge', null, 'Image must be under 12 MB'), { type: 'error' });
    return false;
  }
  try {
    const form = new FormData();
    form.append('file', file);
    await apiFetch('/api/background', { method: 'POST', body: form });
    setBackground({ mode: 'image', url: `/api/background?v=${Date.now()}`, preset: null });
    toast(t('settings.appearance.background.updated', null, 'Background image updated'), { type: 'info' });
    return true;
  } catch (e) {
    toast(e.message || t('settings.appearance.background.uploadFailed', null, 'Could not upload image'), { type: 'error' });
    return false;
  }
}

/** Remove the user's own wallpaper photo (back to the built-in default). */
export async function removeBackgroundImage() {
  try {
    await apiFetch('/api/background', { method: 'DELETE' });
  } catch (_) { /* 404 or transient — proceed */ }
  setBackground({ mode: 'image', url: null, preset: null });
  toast(t('settings.appearance.background.removed', null, 'Background image removed'), { type: 'info' });
}
