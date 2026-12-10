import { validateSession } from './api.js';
import { clearArtifacts } from './artifacts.js';
import { resetArtifactStore } from './artifactStore.js';
import { clearInsightCards } from './insights/insightStore.js';
import { resetActiveTrip, refreshActiveTrip } from './gps.js';
import { tripChanged } from './travelerLink.js';
import { loadArtifacts } from './artifactStore.js';
import { refreshAppearance } from '../ui/index.js';
import { closeTextInput } from './textInput.js';
import { setSphereState } from './sphere.js';
import { getRemember } from './preferences.js';
import { refreshBackground } from './background.js';

export function resetUserSession() {
  closeTextInput(true);
  // An open Traveler drops its route and trip with the session.
  window.dispatchEvent(new CustomEvent('traveler:session-reset'));
  clearArtifacts();
  resetArtifactStore();
  clearInsightCards();
  resetActiveTrip();
  setSphereState('idle');
}

/**
 * Re-sync the signed-in user's state. `periodic` is the once-a-minute check:
 * the appearance and background refreshes are no-ops unless something
 * changed, and an open Traveler is only told about the trip on a real reload.
 */
export async function reloadUserSession({ periodic = false } = {}) {
  await validateSession();
  refreshAppearance();
  refreshBackground();
  const trip = await refreshActiveTrip();
  if (!periodic) tripChanged(trip);
  // Fresh mode: don't restore saved cards — the dock starts empty. The cards
  // stay saved server-side and come back when "Remember workspace" is on.
  if (getRemember()) {
    await loadArtifacts();
  }
}
