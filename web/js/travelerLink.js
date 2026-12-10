/**
 * travelerLink.js — how the rest of the desktop hands a place to Traveler.
 *
 * Traveler's window (plugins/traveler/web/plugin.js) reads these hand-offs
 * on `plugin:focus` (or from `window.__pendingPluginFocus` when it mounts):
 *   - `{ place: { lat, lon, name } }`      show a place on the map
 *   - `{ directions: { to, from?, profile? } }`  open the route planner to `to`
 *   - `{ navigate: session }`              start turn-by-turn now (the
 *                                          assistant's `navigate_to`)
 *   - `{ trip: id }`                       show a trip and its track
 * A card's coordinates come from `coordinates` or its `map_route` action.
 */
import { openPluginWith } from './pluginNotify.js';

export const TRAVELER = 'traveler';

/** `{ lat, lon, name }` from an artifact card, or null. */
export function artifactDestination(artifact) {
  const name = artifact?.title || artifact?.destination || '';
  const c = artifact?.coordinates;
  if (c?.lat != null && c?.lon != null) return { lat: Number(c.lat), lon: Number(c.lon), name };
  const p = artifact?.actions?.find((a) => a.tool === 'map_route')?.params;
  if (p?.to_lat != null && p?.to_lon != null) return { lat: Number(p.to_lat), lon: Number(p.to_lon), name: p.name || name };
  return null;
}

export function showPlaceInTraveler(place) {
  if (!place) return Promise.resolve(false);
  return openPluginWith(TRAVELER, { place }).then(() => true);
}

export function directionsInTraveler(to, { from = null, profile = null } = {}) {
  if (!to) return Promise.resolve(false);
  return openPluginWith(TRAVELER, { directions: { to, from, profile } }).then(() => true);
}

export function navigateInTraveler(session) {
  if (!session) return Promise.resolve(false);
  return openPluginWith(TRAVELER, { navigate: session }).then(() => true);
}

/** Is Traveler guiding a route right now (its window sets the flag)? */
export function isTravelerNavigating() {
  return document.body?.dataset.travelerNavigating === '1';
}

/** A trip changed (started, ended, renamed): an open Traveler redraws it. */
export function tripChanged(trip = null) {
  window.dispatchEvent(new CustomEvent('traveler:trip-changed', { detail: { trip } }));
}
