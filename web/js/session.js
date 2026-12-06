import { validateSession } from './api.js';
import { clearArtifacts } from './artifacts.js';
import { resetArtifactStore } from './artifactStore.js';
import { clearInsightCards } from './insights/insightStore.js';
import { resetActiveTrip, refreshActiveTrip } from './gps.js';
import { clearNavigation, loadActiveRoute, refreshGpsPosition } from './map.js';
import { stopNavigator } from './navigator.js';
import { loadArtifacts } from './artifactStore.js';
import { refreshAppearance } from '../ui/index.js';
import { closeTextInput } from './textInput.js';
import { setSphereState } from './sphere.js';
import { getRemember } from './preferences.js';
import { refreshBackground } from './background.js';

export function resetUserSession() {
  closeTextInput(true);
  stopNavigator();
  clearArtifacts();
  clearNavigation();
  resetArtifactStore();
  clearInsightCards();
  resetActiveTrip();
  setSphereState('idle');
  document.getElementById('travel-panel')?.classList.add('hidden');
  document.getElementById('travel-panel-backdrop')?.classList.add('hidden');
  document.getElementById('app')?.classList.remove('panel-open');
}

/**
 * Re-sync the signed-in user's state. `periodic` is the once-a-minute check:
 * it skips the GPS fix (a high-accuracy `getCurrentPosition` woke geoclue and
 * a Wi-Fi scan every minute; the boot, a return to the page and the
 * navigator still take one), and the appearance and background refreshes
 * are no-ops unless something changed.
 */
export async function reloadUserSession({ periodic = false } = {}) {
  await validateSession();
  refreshAppearance();
  refreshBackground();
  if (!periodic) await refreshGpsPosition();
  const trip = await refreshActiveTrip();
  if (trip?.id) {
    await loadActiveRoute(trip.id);
  } else {
    clearNavigation();
  }
  // Fresh mode: don't restore saved cards — the dock starts empty. The cards
  // stay saved server-side and come back when "Remember workspace" is on.
  if (getRemember()) {
    await loadArtifacts();
  }
}
