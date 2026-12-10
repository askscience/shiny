import {
  getArtifact,
  getDockSummaries,
  getCachedArtifact,
  normalizeArtifact,
  removeSummary,
  cacheArtifactLocal,
  destinationKeyForArtifact,
  setActiveDestination,
} from './artifactStore.js';
import { artifactDestination } from './travelerLink.js';
import { isPluginActive } from './activePlugins.js';
import { openArtifactInTile } from './tiles.js';
import { t } from './i18n.js';

const panel = document.getElementById('travel-panel');
const backdrop = document.getElementById('travel-panel-backdrop');
const dock = document.getElementById('artifact-dock');
const dockIcons = document.getElementById('artifact-dock-icons');
let currentArtifact = null;
let activeArtifactId = null;

function closePanel() {
  panel?.classList.remove('visible');
  backdrop?.classList.remove('visible');
  document.getElementById('app')?.classList.remove('panel-open');
  setTimeout(() => {
    panel?.classList.add('hidden');
    backdrop?.classList.add('hidden');
    if (panel) panel.innerHTML = '';
    window.dispatchEvent(new Event('map:resize'));
  }, 400);
}

/** An open Traveler window marks the card's place (it never opens itself). */
function applyMapForArtifact(artifact) {
  const place = artifactDestination(artifact);
  if (place) window.dispatchEvent(new CustomEvent('traveler:preview', { detail: { place, artifact } }));
}

/**
 * Plugins whose window shows the artifact itself.
 *
 * Each of these renders its own subject directly — the player, the artwork and
 * transport, the live page — so an artifact sheet duplicates it. Keep this in
 * step with the windows that handle their own `artifact:saved` event.
 */
const SELF_REPRESENTING = new Set(['music', 'radio', 'youtube', 'browser']);

/** The same idea for a card whose *type* identifies the window. */
const SELF_REPRESENTING_TYPES = new Set([
  'music_station', 'music_selection', 'radio_station', 'youtube_video', 'browser_page',
]);

/** The window an artifact's plugin name or type opens. Music replaced Radio:
 *  an old Radio card opens Music unless Radio itself is still active. */
function windowForArtifact(artifact) {
  const radio = artifact?.type === 'radio_station' || artifact?.plugin === 'radio';
  if (radio) return isPluginActive('radio') ? 'radio' : 'music';
  if (artifact?.type === 'music_station' || artifact?.type === 'music_selection') return 'music';
  return artifact?.plugin;
}

export function renderArtifact(artifact, { focus = true } = {}) {
  const normalized = normalizeArtifact(artifact);
  currentArtifact = normalized;
  activeArtifactId = normalized.id;
  cacheArtifactLocal(normalized);

  if (focus) {
    // Some windows *are* their own card. Opening a card sheet over them is
    // noise at best and misleading at worst — the browser sheet, for instance,
    // showed the URL the address bar already showed, with a "Map" button that
    // could not work. For these, just bring the window forward.
    const selfRepresenting = SELF_REPRESENTING.has(normalized.plugin)
      || SELF_REPRESENTING_TYPES.has(normalized.type);
    if (selfRepresenting) {
      window.dispatchEvent(
        new CustomEvent('plugin:focus', { detail: { name: windowForArtifact(normalized) } }),
      );
    } else {
      // Plugin output is contained inside its own window — the tile sheet.
      const plugin = normalized.plugin || 'traveler';
      void openArtifactInTile(plugin, normalized);
    }
    // A window that draws its own content must not also drive the map: a
    // browser page is not a destination, and applying one would zoom the map
    // to whatever text happened to be in the card.
    if (!selfRepresenting) applyMapForArtifact(normalized);
  }

  renderArtifactDock(getDockSummaries());
}

export function clearArtifacts() {
  closePanel();
  currentArtifact = null;
  activeArtifactId = null;
  // Close any artifact sheet open inside a plugin window.
  document.querySelectorAll('.tile-sheet').forEach((el) => el.remove());
  renderArtifactDock(getDockSummaries());
  window.dispatchEvent(new CustomEvent('artifact:clear'));
}

export async function openSavedArtifact(id) {
  if (currentArtifact?.id === id) {
    renderArtifact(currentArtifact);
    return;
  }

  const cached = getCachedArtifact(id);
  if (cached) {
    renderArtifact(cached);
    return;
  }

  try {
    const artifact = await getArtifact(id);
    const player = windowForArtifact(artifact);
    if (player === 'music' || player === 'radio') {
      window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: player } }));
      return;
    }
    if (artifact.type === 'youtube_video' || artifact.plugin === 'youtube') {
      // Tapping a saved video card plays it in the YouTube window.
      const play = artifact.actions?.find((a) => a.tool === 'youtube_play');
      if (play) {
        window.dispatchEvent(new CustomEvent('artifact:action', { detail: { action: play, artifact } }));
      } else {
        window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: 'youtube' } }));
      }
      return;
    }
    const destKey = destinationKeyForArtifact(artifact);
    if (destKey) setActiveDestination(destKey);
    renderArtifact(artifact);
  } catch (e) {
    if (e.status === 404) {
      removeSummary(id);
      window.dispatchEvent(new CustomEvent('app:toast', {
        detail: {
          message: t('artifacts.gone', null, 'That guide is no longer saved. Plan the trip again'),
          type: 'error',
        },
      }));
    } else {
      window.dispatchEvent(new CustomEvent('app:toast', {
        detail: {
          message: e.message || t('artifacts.loadFailed', null, 'Could not load saved card'),
          type: 'error',
        },
      }));
    }
  }
}

/** True while a live agent status line is showing (dockStep.js owns it). */
function dockStepLive() {
  const stepEl = document.getElementById('artifact-dock-step');
  return !!stepEl && !stepEl.classList.contains('hidden') && !!stepEl.textContent.trim();
}

export function renderArtifactDock() {
  // Saved cards live in Traveler's own window (its Saved section) and in the
  // windows that own them. The chrome dock above the bottom bar carries the
  // agent's step bubble and the composer, never a list of cards: a travel plan
  // made in one chat would otherwise sit above the dock through every task.
  const composeOpen = document.body.classList.contains('compose-active');
  if (dock) {
    for (const stale of dockIcons ? [...dockIcons.children] : []) stale.remove();
    dock.classList.toggle('hidden', !composeOpen && !dockStepLive());
  }
}

export function initArtifactDock() {
  backdrop?.addEventListener('click', clearArtifacts);

  window.addEventListener('artifact:dock', (e) => {
    renderArtifactDock(e.detail);
  });
  window.addEventListener('artifact:saved', () => {
    renderArtifactDock(getDockSummaries());
  });
  window.addEventListener('artifact:updated', (e) => {
    renderArtifactDock(getDockSummaries());
    if (e.detail && e.detail.id === activeArtifactId) {
      renderArtifact(e.detail);
    }
  });
}
