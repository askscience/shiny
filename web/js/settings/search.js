/**
 * settings/search.js — what the launcher's search may look in.
 *
 * Settings > Search, a section of its own: what is read and kept is a privacy
 * choice, not a look. The user chooses, source by source, what the desktop
 * search keeps in its index on this computer:
 *
 *   - the whole search (off: the launcher only filters its plugins, and the
 *     index is emptied);
 *   - the home's files: off, names, or names and the text inside;
 *   - hidden files, and folders left out;
 *   - each plugin that offers something (notes, mail, documents): off,
 *     titles, or titles and contents, starting at the level the plugin
 *     declares (mail starts off).
 *
 * The choice is the `search.settings` preference (preferences.js); the
 * server applies it as soon as it is saved, so what is turned off leaves the
 * index at once (src/services/local_search). The status line counts what the
 * index holds and rebuilds it on demand.
 */

import { apiFetch } from '../api.js';
import { t, formatNumber } from '../i18n.js';
import { iconButton, input, listItem, select, toggleRow, chip } from '../../ui/index.js';
import { getSearchSettings, setSearchSettings, searchLevelFor } from '../preferences.js';
import { pluginIconEl } from '../pluginIcon.js';
import { el, field, heading } from './controls.js';

function pluginLabel(name) {
  return t(`plugin.${name}.app`, null, name.charAt(0).toUpperCase() + name.slice(1));
}

function levelSelect(value, { files = false } = {}, onChange) {
  const labels = files
    ? {
      off: t('settings.search.level.off', null, 'Off'),
      titles: t('settings.search.level.names', null, 'Names'),
      contents: t('settings.search.level.namesContents', null, 'Names and contents'),
    }
    : {
      off: t('settings.search.level.off', null, 'Off'),
      titles: t('settings.search.level.titles', null, 'Titles'),
      contents: t('settings.search.level.titlesContents', null, 'Titles and contents'),
    };
  const control = select({
    options: ['off', 'titles', 'contents'].map((v) => ({ value: v, label: labels[v] })),
    onChange,
  });
  control.select.value = value;
  return control;
}

/** The Search section: its groups and controls, in order. */
export function createSearchSection({ cleanups }) {
  const settings = getSearchSettings();
  let status = null;
  let pollTimer = 0;
  let settleTimer = 0;

  const enabled = toggleRow({
    label: t('settings.search.enabled', null, 'Search files and plugins'),
    hint: t('settings.search.enabledHint', null, 'The launcher finds files, notes, mail and documents as you type. The index stays on this computer.'),
    checked: settings.enabled,
    onChange: (checked) => { setSearchSettings({ enabled: checked }); sync(); },
  });

  const files = levelSelect(settings.files, { files: true }, (value) => { setSearchSettings({ files: value }); sync(); });
  const filesField = field(t('settings.search.level', null, 'What to keep'), files, {
    hint: t('settings.search.filesHint', null, 'Contents: text, documents and PDFs up to 8 MB are read to find the words inside.'),
  });

  const hidden = toggleRow({
    label: t('settings.search.hidden', null, 'Hidden files'),
    checked: settings.hidden,
    onChange: (checked) => { setSearchSettings({ hidden: checked }); sync(); },
  });

  // Folders left out: a chip each (click to remove) and a field to add one.
  const chips = el('div', 'settings-search-chips');
  const folder = input({
    placeholder: t('settings.search.excludePlaceholder', null, 'Folder, e.g. Documents/Private'),
  });
  const add = iconButton({
    icon: 'ui/plus',
    label: t('settings.search.excludeAdd', null, 'Leave this folder out'),
    onClick: () => addFolder(),
  });
  const addRow = el('div', 'settings-search-add');
  addRow.append(folder, add);
  folder.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addFolder(); }
  });
  function addFolder() {
    const path = folder.value.trim().replace(/^\/+|\/+$/g, '');
    if (!path || path.split('/').includes('..')) return;
    const list = getSearchSettings().exclude;
    if (!list.includes(path)) setSearchSettings({ exclude: [...list, path] });
    folder.value = '';
    renderChips();
    sync();
  }
  function renderChips() {
    chips.textContent = '';
    for (const path of getSearchSettings().exclude) {
      const c = chip({
        label: path,
        icon: 'ui/close',
        onClick: () => {
          setSearchSettings({ exclude: getSearchSettings().exclude.filter((p) => p !== path) });
          renderChips();
          sync();
        },
      });
      c.title = t('settings.search.excludeRemove', { path }, `Search ${path} again`);
      chips.appendChild(c);
    }
    chips.classList.toggle('hidden', !chips.childElementCount);
  }
  renderChips();
  const excludeField = field(t('settings.search.exclude', null, 'Leave out'), addRow, { details: chips });

  // One row per plugin that offers something to the search.
  const pluginList = el('div', 'settings-search-plugins');
  const pluginsHeading = heading(t('settings.search.plugins', null, 'In the plugins'));

  // What the index holds, and a rebuild.
  const statusText = el('span', 'settings-search-status-text');
  const rebuild = iconButton({
    icon: 'ui/refresh',
    label: t('settings.search.rebuild', null, 'Rebuild the index'),
    onClick: async () => {
      rebuild.disabled = true;
      try { await apiFetch('/api/search/local/rebuild', { method: 'POST' }); } catch (_) { /* shown by the next status */ }
      await loadStatus();
    },
  });
  const statusRow = el('div', 'settings-search-status');
  statusRow.append(statusText, rebuild);

  function renderPlugins() {
    pluginList.textContent = '';
    const sources = status?.sources || [];
    const current = getSearchSettings();
    for (const source of sources) {
      const level = searchLevelFor(source.name, source.default, current);
      const count = status?.counts?.[source.name] || 0;
      const control = levelSelect(level, {}, (value) => {
        const next = { ...getSearchSettings().plugins, [source.name]: value };
        setSearchSettings({ plugins: next });
        sync();
      });
      control.select.setAttribute('aria-label', pluginLabel(source.name));
      pluginList.appendChild(listItem({
        leading: pluginIconEl(source.name, { size: 22, fallback: 'ui/puzzle' }),
        title: pluginLabel(source.name),
        subtitle: level === 'off' ? '' : t('settings.search.items', { count: formatNumber(count) }, `Indexed: ${count}`),
        trailing: control,
      }));
    }
    // No plugin takes part: the whole group steps out.
    pluginsHeading.closest('.ui-control-group, .settings-group')?.classList.toggle('hidden', !sources.length);
    pluginList.parentElement?.classList.toggle('hidden', !sources.length);
  }

  function renderStatus() {
    const counts = status?.counts || {};
    const total = Object.values(counts).reduce((a, b) => a + (Number(b) || 0), 0);
    statusText.textContent = status?.indexing
      ? t('settings.search.indexing', null, 'Indexing…')
      : t('settings.search.total', { count: formatNumber(total) }, `In the index: ${total}`);
    rebuild.disabled = !!status?.indexing || !getSearchSettings().enabled;
  }

  async function loadStatus() {
    clearTimeout(pollTimer);
    try {
      const res = await apiFetch('/api/search/local/status', { authRedirect: false });
      status = res?.data || null;
    } catch (_) {
      status = null;
    }
    renderPlugins();
    renderStatus();
    // While a refresh runs, follow it.
    if (status?.indexing && statusRow.isConnected) pollTimer = setTimeout(() => void loadStatus(), 1500);
  }

  /** The whole search off: the rest of the group steps back. */
  function sync() {
    const on = getSearchSettings().enabled;
    for (const node of [filesField, hidden, excludeField, pluginList]) {
      node.classList.toggle('is-disabled', !on);
      node.inert = !on;
    }
    // The server applies the choice once it is saved (400 ms later); read
    // the counts after that, and once more when a quick rebuild is over.
    clearTimeout(pollTimer);
    clearTimeout(settleTimer);
    pollTimer = setTimeout(() => void loadStatus(), 900);
    settleTimer = setTimeout(() => void loadStatus(), 2600);
  }

  cleanups.push(() => { clearTimeout(pollTimer); clearTimeout(settleTimer); });
  sync();
  void loadStatus();

  return [
    enabled,
    statusRow,
    heading(t('settings.search.filesHeading', null, 'Home files')),
    filesField,
    hidden,
    excludeField,
    pluginsHeading,
    pluginList,
  ];
}
