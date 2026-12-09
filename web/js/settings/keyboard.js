import { iconButton, listItem, select, slider, toggle, toggleRow } from '../../ui/index.js';
import { apiFetch } from '../api.js';
import { refreshActivePlugins, refreshPluginCatalog } from '../activePlugins.js';
import { t, getAvailableLocales, getLocale } from '../i18n.js';
import { LAYOUTS, cleanLayouts } from '../keyboardLayouts.js';
import { getKeyboardSettings, setKeyboardSettings } from '../preferences.js';
import { el, field, heading, settingsGroups, sliderField } from './controls.js';

/**
 * Keyboard — both keyboards in one place:
 *   - the on-screen keyboard of the Keyboard plugin: on or off, the layouts
 *     its language key cycles through, word suggestions and autocorrect, and
 *     the dictionary of each language (a download the user chooses; only the
 *     interface language's comes on its own, see keyboard.js);
 *   - the physical keyboard of this machine: XKB layout and key repeat
 *     (`/api/physical-keyboard`, src/services/hw_keyboard.rs).
 */

const PLUGIN = 'keyboard';
const POLL_MS = 1500;

function formatBytes(bytes) {
  const kb = (Number(bytes) || 0) / 1024;
  return kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(kb))} KB`;
}

function languageName(code) {
  if (code === 'ar') return 'العربية';
  return getAvailableLocales().find((l) => l.code === code)?.name || code.toUpperCase();
}

function notifyPluginsChanged() {
  localStorage.setItem('plugins.changed', String(Date.now()));
  window.dispatchEvent(new CustomEvent('plugins:changed'));
}

export function createKeyboardSection({ cleanups }) {
  const root = el('div', 'settings-raw settings-keyboard');
  let disposed = false;
  let installed = false;
  let pluginActive = false;
  let dicts = new Map();      // lang -> info from /api/keyboard/dictionaries
  let dictsReachable = false;
  let pollTimer = null;
  let hw = null;

  /* ── On-screen keyboard ─────────────────────────────────── */

  function virtualChildren() {
    const prefs = getKeyboardSettings();
    const out = [heading(t('settings.keyboard.virtual', null, 'On-screen keyboard'))];
    if (!installed) {
      out.push(el('p', 'settings-hint', t('settings.keyboard.notInstalled', null, 'Install the Keyboard plugin from Plugins to type on the screen.')));
      return out;
    }
    out.push(toggleRow({
      label: t('settings.keyboard.enabled', null, 'Show the on-screen keyboard'),
      checked: pluginActive,
      onChange: (on) => void setPluginActive(on),
    }));
    out.push(toggleRow({
      label: t('settings.keyboard.suggestions', null, 'Word suggestions'),
      checked: prefs.suggestions,
      onChange: (on) => { setKeyboardSettings({ suggestions: on }); render(); },
    }));
    const auto = toggleRow({
      label: t('settings.keyboard.autocorrect', null, 'Correct with space'),
      checked: prefs.autocorrect,
      onChange: (on) => setKeyboardSettings({ autocorrect: on }),
    });
    auto.classList.toggle('is-disabled', !prefs.suggestions);
    auto.inert = !prefs.suggestions;
    out.push(auto);
    return out;
  }

  async function setPluginActive(on) {
    try {
      await apiFetch(on ? '/api/plugins/activate' : '/api/plugins/deactivate', {
        method: 'POST', body: JSON.stringify({ name: PLUGIN }),
      });
    } catch (_) { /* the reload below shows the real state */ }
    notifyPluginsChanged();
    await load();
  }

  /* ── Languages: layout on/off + dictionary ──────────────── */

  function dictSubtitle(info) {
    if (!info) return '';
    if (info.state === 'downloading') return t('settings.keyboard.downloading', null, 'Downloading the dictionary…');
    if (info.state === 'failed') return t('settings.keyboard.failed', null, 'Download failed');
    if (info.state === 'installed') {
      return t('settings.keyboard.installed', { size: formatBytes(info.bytes), words: (info.words || 0).toLocaleString() },
        `Dictionary · ${formatBytes(info.bytes)}`);
    }
    return t('settings.keyboard.noDictionary', null, 'No dictionary');
  }

  async function dictAction(lang, remove) {
    try {
      await apiFetch(`/api/keyboard/dictionaries/${encodeURIComponent(lang)}`, { method: remove ? 'DELETE' : 'POST' });
    } catch (_) { /* the list shows the state */ }
    await loadDictionaries();
    window.dispatchEvent(new CustomEvent('keyboard:dictionaries'));
  }

  function languageRow(layout, enabled) {
    const info = dicts.get(layout.code);
    const trail = el('div', 'settings-keyboard-trail');
    if (info && info.state !== 'downloading') {
      const remove = info.state === 'installed';
      const label = remove
        ? t('settings.keyboard.deleteDictionary', null, 'Delete the dictionary')
        : t('settings.keyboard.downloadDictionary', null, 'Download the dictionary');
      const btn = iconButton({
        icon: remove ? 'ui/trash' : 'ui/download',
        label,
        size: 'sm',
        onClick: () => { btn.disabled = true; void dictAction(layout.code, remove); },
      });
      btn.dataset.dict = layout.code;
      trail.appendChild(btn);
    }
    const sw = toggle({
      checked: enabled.includes(layout.code),
      onChange: (on) => {
        const cur = cleanLayouts(getKeyboardSettings().layouts, getLocale());
        let next = on ? [...cur, layout.code] : cur.filter((c) => c !== layout.code);
        if (!next.length) next = cur; // one layout always stays
        setKeyboardSettings({ layouts: next });
        render();
      },
    });
    sw.setAttribute('aria-label', t('settings.keyboard.useLayout', { lang: languageName(layout.code) }, `Type in ${languageName(layout.code)}`));
    sw.dataset.layout = layout.code;
    trail.appendChild(sw);
    const row = listItem({
      title: languageName(layout.code),
      subtitle: dictsReachable ? dictSubtitle(info) : '',
      trailing: trail,
    });
    row.dataset.lang = layout.code;
    if (info?.credit) row.title = info.credit;
    return row;
  }

  function languageChildren() {
    if (!installed) return [];
    const enabled = cleanLayouts(getKeyboardSettings().layouts, getLocale());
    const list = el('div', 'settings-keyboard-languages');
    // The ones in use first, then the rest in the catalogue's order.
    const ordered = [...LAYOUTS].sort((a, b) => Number(enabled.includes(b.code)) - Number(enabled.includes(a.code)));
    for (const layout of ordered) list.appendChild(languageRow(layout, enabled));
    const out = [heading(t('settings.keyboard.languages', null, 'Languages')), list];
    if (dictsReachable) {
      out.push(el('p', 'settings-hint', t('settings.keyboard.credits', null, 'Word lists: FrequencyWords (CC BY-SA 4.0), Leipzig Corpora Collection (CC BY 4.0).')));
    }
    return out;
  }

  /* ── Physical keyboard ──────────────────────────────────── */

  async function putHw(patch) {
    try {
      const res = await apiFetch('/api/physical-keyboard', { method: 'PUT', body: JSON.stringify(patch) });
      if (res?.data && !disposed) hw = res.data;
    } catch (_) { /* the next load shows what the X server has */ }
  }

  function hwChildren() {
    const out = [heading(t('settings.keyboard.physical', null, 'Physical keyboard'))];
    if (!hw) {
      out.push(el('p', 'settings-hint', t('settings.keyboard.loading', null, 'Looking for the keyboard…')));
      return out;
    }
    if (!hw.available) {
      out.push(el('p', 'settings-hint', t('settings.keyboard.hwUnavailable', null, 'The physical keyboard is set on the machine itself, in the LiteAura session.')));
      return out;
    }
    const cur = hw.current || {};
    const layouts = Array.isArray(hw.layouts) ? hw.layouts : [];
    const value = hw.settings?.layout || cur.layout || '';
    const options = layouts.map((l) => ({ value: l.code, label: `${l.name} (${l.code})` }));
    if (value && !layouts.some((l) => l.code === value)) options.unshift({ value, label: value });
    const layoutSelect = select({ value, options, onChange: (v) => void putHw({ layout: v }) });
    layoutSelect.select.dataset.hw = 'layout';
    out.push(field(t('settings.keyboard.hwLayout', null, 'Layout'), layoutSelect));

    const range = (key, fallback) => (Array.isArray(hw.ranges?.[key]) ? hw.ranges[key] : fallback);
    const [dMin, dMax] = range('repeat_delay', [150, 1000]);
    const [rMin, rMax] = range('repeat_rate', [5, 60]);
    const delay = Number(hw.settings?.repeat_delay ?? cur.repeat_delay ?? 600);
    const rate = Number(hw.settings?.repeat_rate ?? cur.repeat_rate ?? 25);

    const delayCtl = slider({
      min: dMin, max: dMax, step: 10, value: delay,
      onInput: (v) => { delayField.value.textContent = `${v} ms`; },
    });
    delayCtl.dataset.hw = 'repeat_delay';
    delayCtl.addEventListener('change', () => void putHw({ repeat_delay: Number(delayCtl.value) }));
    const delayField = sliderField(t('settings.keyboard.repeatDelay', null, 'Repeat delay'), `${delay} ms`, delayCtl);

    const rateCtl = slider({
      min: rMin, max: rMax, step: 1, value: rate,
      onInput: (v) => { rateField.value.textContent = `${v}/s`; },
    });
    rateCtl.dataset.hw = 'repeat_rate';
    rateCtl.addEventListener('change', () => void putHw({ repeat_rate: Number(rateCtl.value) }));
    const rateField = sliderField(t('settings.keyboard.repeatRate', null, 'Repeat rate'), `${rate}/s`, rateCtl);
    out.push(delayField.wrap, rateField.wrap);
    return out;
  }

  /* ── Render + load ──────────────────────────────────────── */

  function render() {
    if (disposed) return;
    root.textContent = '';
    root.append(...settingsGroups([...virtualChildren(), ...languageChildren(), ...hwChildren()]));
  }

  async function loadDictionaries() {
    clearTimeout(pollTimer);
    pollTimer = null;
    try {
      const res = await apiFetch('/api/keyboard/dictionaries', { authRedirect: false });
      const list = Array.isArray(res?.data?.languages) ? res.data.languages : [];
      dicts = new Map(list.map((d) => [d.lang, d]));
      dictsReachable = true;
    } catch (_) {
      dicts = new Map();
      dictsReachable = false;
    }
    if (disposed) return;
    render();
    if ([...dicts.values()].some((d) => d.state === 'downloading')) {
      pollTimer = setTimeout(() => {
        void loadDictionaries().then(() => {
          if (![...dicts.values()].some((d) => d.state === 'downloading')) {
            window.dispatchEvent(new CustomEvent('keyboard:dictionaries'));
          }
        });
      }, POLL_MS);
    }
  }

  async function load() {
    const [catalog, activeSet, hwRes] = await Promise.all([
      refreshPluginCatalog({ force: true }).catch(() => []),
      refreshActivePlugins({ force: true }).catch(() => new Set()),
      apiFetch('/api/physical-keyboard', { authRedirect: false }).catch(() => null),
    ]);
    if (disposed) return;
    installed = (catalog || []).some((p) => p?.name === PLUGIN);
    pluginActive = activeSet.has(PLUGIN);
    hw = hwRes?.data || { available: false };
    if (installed) await loadDictionaries();
    else render();
  }

  // The keyboard itself fetched a dictionary (the interface language's).
  const onDicts = () => { if (!pollTimer) void loadDictionaries(); };
  window.addEventListener('keyboard:dictionaries', onDicts);
  render();
  void load();
  cleanups.push(() => {
    disposed = true;
    clearTimeout(pollTimer);
    window.removeEventListener('keyboard:dictionaries', onDicts);
  });
  return [root];
}

/** The manifest's summary: layouts in use. */
export function keyboardSummary() {
  return cleanLayouts(getKeyboardSettings().layouts, getLocale()).map((c) => c.toUpperCase()).join(' · ');
}
