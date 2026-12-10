/**
 * pluginName.js — how a plugin is called on screen.
 *
 * A plugin's name is a proper noun, shown the same way in every language and
 * every place (dock, launcher, search results, window titles, menus): its id
 * with a capital letter, or its usual spelling when that differs (PDF).
 */

const SPELLING = { pdf: 'PDF', scanprint: 'Scan & Print' };

export function pluginName(name) {
  if (!name) return name;
  return SPELLING[name] || name.charAt(0).toUpperCase() + name.slice(1);
}
