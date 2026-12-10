/**
 * Settings > Users > a child's Family pane (administrators only).
 *
 * Draws and calls only. The rules live in the root helper
 * (`crates/shiny-users-helper/src/family.rs`) behind `/api/users/:name/family`;
 * the server adds what the rules make of each installed app, the country's
 * laws and the effective web categories (`view_for_parent` in
 * `src/services/family.rs`). Every change goes through the Users padlock.
 *
 * Exceptions are given here only: the child's screen has no "ask" button.
 */

import { apiFetch } from '../api.js';
import {
  badge, eyebrow, formDialog, hairlineList as plainList, hairlineRow, iconButton, modal, segmented,
  select, toast, toggle as plainToggle,
} from '../../ui/index.js';
import { t, getLocale } from '../i18n.js';
import { el } from './controls.js';
import { parentTrophies } from '../familyTrophies.js';

const f = (key, params, fallback) => t(`settings.family.${key}`, params, fallback);

/** A hairline list holding `rows`. */
function hairlineList(className, rows = []) {
  const list = plainList(className);
  list.append(...rows);
  return list;
}

/** A switch with an accessible name, optionally locked. */
function toggle({ label = '', disabled = false, ...o } = {}) {
  const sw = plainToggle(o);
  if (label) sw.setAttribute('aria-label', label);
  sw.disabled = !!disabled;
  return sw;
}

/** Countries offered for a child's account (the laws table's and LiteAura's languages'). */
export const COUNTRIES = [
  'AT', 'AU', 'BE', 'BG', 'BR', 'CA', 'CH', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GB',
  'GR', 'HR', 'HU', 'IE', 'IS', 'IT', 'LI', 'LT', 'LU', 'LV', 'MT', 'MY', 'NL', 'NO', 'NZ', 'PL',
  'PT', 'RO', 'RU', 'SE', 'SI', 'SK', 'TR', 'UA', 'US',
];

export function countryName(code) {
  try {
    return new Intl.DisplayNames([getLocale() || 'en'], { type: 'region' }).of(code) || code;
  } catch {
    return code;
  }
}

export function countryOptions() {
  return COUNTRIES.map((c) => ({ value: c, label: countryName(c) }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** The country of the person's own region (`it-IT` -> IT), when offered. */
export function guessCountry() {
  const region = String(navigator.language || '').split('-')[1]?.toUpperCase() || '';
  return COUNTRIES.includes(region) ? region : 'GB';
}

/** Month options 1..12 in the person's language. */
export function monthOptions() {
  const fmt = new Intl.DateTimeFormat(getLocale() || 'en', { month: 'long' });
  return Array.from({ length: 12 }, (_, i) => ({
    value: String(i + 1).padStart(2, '0'),
    label: fmt.format(new Date(2020, i, 1)),
  }));
}

/** Birth years for a child: this year back to 17 years ago. */
export function yearOptions() {
  const now = new Date().getFullYear();
  return Array.from({ length: 18 }, (_, i) => ({ value: String(now - i), label: String(now - i) }));
}

const LIMITS = [0, 30, 60, 90, 120, 180, 240];
const TIMES = Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`);

function minutesText(m) {
  if (!m) return f('noLimit', null, 'No limit');
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (!h) return f('minutes', { n: r }, '{n} min');
  return r ? f('hoursMinutes', { h, m: r }, '{h} h {m} min') : f('hours', { n: h }, '{n} h');
}

function categoryLabel(cat) {
  return f(`cat.${cat}`, null, cat);
}

function reasonLabel(reason, app) {
  switch (reason) {
    case 'system': return f('reason.system', null, 'Never on a child\'s account');
    case 'parent': return f('reason.parent', null, 'Blocked by you');
    case 'unrated': return f('reason.unrated', null, 'No age rating');
    case 'age': return f('reason.age', { age: app?.min_age ?? '' }, 'For ages {age}+');
    case 'law': return f('reason.law', null, 'Social media: not at this age by law');
    default: return '';
  }
}

function untilText(e) {
  if (e.until == null) return f('always', null, 'Always');
  const d = new Date(e.until * 1000);
  const time = d.toLocaleTimeString(getLocale() || 'en', { hour: '2-digit', minute: '2-digit' });
  return f('until', { time }, 'Until {time}');
}

function exceptionLabel(e, apps) {
  switch (e.kind) {
    case 'site': return e.value;
    case 'app': return apps.find((a) => a.name === e.value)?.title || e.value;
    case 'social': return f('what.social', null, 'Social media');
    case 'minutes': return f('extraMinutes', { n: e.value }, '{n} more minutes today');
    case 'bedtime': return f('what.bedtime', null, 'No bedtime');
    default: return e.kind;
  }
}

/**
 * Open the pane for `user` ({name, full_name}). `change(path, method, body)`
 * runs a change with the padlock's password (`{ok, error}`); `unlock()`
 * asks for it when needed.
 */
export function openFamily({ user, change, unlock }) {
  const name = user.full_name || user.name;
  const base = `/api/users/${encodeURIComponent(user.name)}/family`;
  const body = el('div', 'settings-family');
  const dialog = modal({ title: f('title', { name }, 'Family settings for {name}'), body, wide: true, removeOnClose: true });
  let data = null;
  let usage = null;
  let trophies = null;

  async function load() {
    try {
      const [res, use, won] = await Promise.all([
        apiFetch(base),
        apiFetch(`${base}/usage`).catch(() => null),
        apiFetch(`${base}/trophies`).catch(() => null),
      ]);
      data = res?.data || null;
      usage = use?.data || null;
      trophies = won?.data || null;
    } catch (e) {
      data = null;
      body.textContent = '';
      body.appendChild(el('p', 'ui-hint', e?.message || f('loadFailed', null, 'The family settings could not be read.')));
      return;
    }
    render();
  }

  /** Save the whole rules object (padlock), then draw again. */
  async function save(mutate) {
    if (!(await unlock())) return;
    const rules = structuredClone(data.rules);
    mutate(rules);
    const r = await change(base, 'PUT', { rules });
    if (!r.ok) toast(r.error, { type: 'error' });
    await load();
  }

  async function allow(what, value, duration) {
    if (!(await unlock())) return false;
    const r = await change(`${base}/allow`, 'POST', { what, value: String(value ?? ''), duration });
    if (!r.ok) toast(r.error, { type: 'error' });
    await load();
    return r.ok;
  }

  async function revoke(e) {
    if (!(await unlock())) return;
    const r = await change(`${base}/revoke`, 'POST', { what: e.kind, value: e.value });
    if (!r.ok) toast(r.error, { type: 'error' });
    await load();
  }

  const section = (title, ...nodes) => {
    const s = el('section', 'settings-family-section');
    s.append(eyebrow(title), ...nodes);
    return s;
  };

  const row = (title, control, sub = '') => hairlineRow({ title, sub, trail: control });

  function header() {
    const s = data.status || {};
    const head = el('div', 'settings-family-head');
    const who = el('p', 'settings-family-who');
    const band = data.band ? f(`band.${data.band}`, null, data.band) : '';
    who.textContent = [data.age != null ? f('age', { n: data.age }, '{n} years old') : '', band].filter(Boolean).join(' · ');
    const today = el('p', 'ui-hint settings-family-today');
    if (s.state === 'bedtime') today.textContent = f('todayBedtime', null, 'Bedtime now');
    else if (s.limit_minutes != null) {
      today.textContent = f('todayUsed', { used: minutesText(s.used_minutes || 0), limit: minutesText(s.limit_minutes) }, 'Today {used} of {limit}');
    } else today.textContent = f('todayNoLimit', { used: minutesText(s.used_minutes || 0) }, 'Today {used}, no limit');
    head.append(who, today);
    return head;
  }

  function exceptionsSection() {
    const list = hairlineList('settings-family-exceptions');
    const running = data.exceptions || [];
    for (const e of running) {
      list.appendChild(hairlineRow({
        title: exceptionLabel(e, data.apps || []),
        sub: untilText(e),
        trail: iconButton({ icon: 'ui/trash', size: 'sm', label: f('revoke', null, 'Take back'), onClick: () => revoke(e) }),
      }));
    }
    if (!running.length) list.appendChild(el('p', 'ui-hint', f('noExceptions', null, 'Nothing extra allowed right now.')));
    const add = iconButton({ icon: 'ui/plus', size: 'sm', label: f('allowSomething', null, 'Allow something'), onClick: () => allowDialog() });
    const bar = el('div', 'settings-family-bar');
    bar.appendChild(add);
    return section(f('exceptions', null, 'Allowed for now'), bar, list);
  }

  async function allowDialog() {
    if (!(await unlock())) return;
    const blockedApps = (data.apps || []).filter((a) => !a.allowed && a.reason !== 'system');
    const whats = [
      { value: 'minutes', label: f('what.minutes', null, 'More time') },
      { value: 'site', label: f('what.site', null, 'A site') },
      ...(blockedApps.length ? [{ value: 'app', label: f('what.app', null, 'An app') }] : []),
      ...(data.social_block ? [{ value: 'social', label: f('what.social', null, 'Social media') }] : []),
      ...((data.rules?.time?.bedtime || []).length ? [{ value: 'bedtime', label: f('what.bedtime', null, 'No bedtime') }] : []),
    ];
    await formDialog({
      title: f('allowTitle', { name }, 'Allow {name}'),
      fields: [
        { name: 'what', label: f('what', null, 'What'), type: 'segmented', options: whats, value: 'minutes' },
        {
          name: 'minutes', label: f('howMuch', null, 'How much'), type: 'select', value: '30',
          options: [15, 30, 60, 120].map((n) => ({ value: String(n), label: minutesText(n) })),
          when: (v) => v.what === 'minutes',
        },
        {
          name: 'site', label: f('site', null, 'Site'), placeholder: 'example.org', autocapitalize: 'none',
          when: (v) => v.what === 'site',
        },
        {
          name: 'app', label: f('app', null, 'App'), type: 'select',
          options: blockedApps.map((a) => ({ value: a.name, label: a.title || a.name })),
          when: (v) => v.what === 'app',
        },
        {
          name: 'duration', label: f('forHowLong', null, 'For how long'), type: 'segmented', value: 'hour',
          options: [
            { value: 'hour', label: f('hour', null, '1 hour') },
            { value: 'today', label: f('today', null, 'Today') },
            { value: 'always', label: f('always', null, 'Always') },
          ],
          when: (v) => v.what !== 'minutes',
        },
      ],
      submit: { label: f('allow', null, 'Allow'), icon: 'ui/check' },
      onSubmit: async (v) => {
        const value = v.what === 'minutes' ? v.minutes : v.what === 'site' ? v.site.trim().toLowerCase() : v.what === 'app' ? v.app : '';
        if (v.what === 'site' && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(value)) return f('badSite', null, 'Write a site like example.org.');
        const ok = await allow(v.what, value, v.what === 'minutes' ? 'today' : v.duration);
        return ok ? null : f('notSaved', null, 'That was not saved.');
      },
    });
  }

  function timeSection() {
    const rules = data.rules;
    const limit = select({
      label: f('dailyLimit', null, 'Daily time'),
      value: String(rules.time.daily_minutes || 0),
      options: [...new Set([...LIMITS, rules.time.daily_minutes || 0])].sort((a, b) => a - b)
        .map((n) => ({ value: String(n), label: minutesText(n) })),
      onChange: (value) => save((r) => { r.time.daily_minutes = Number(value); }),
    });
    const bed = rules.time.bedtime || [];
    const on = toggle({
      checked: bed.length === 2, label: f('bedtime', null, 'Bedtime'),
      onChange: (checked) => save((r) => { r.time.bedtime = checked ? ['21:00', '07:00'] : []; }),
    });
    const nodes = [row(f('dailyLimit', null, 'Daily time'), limit), row(f('bedtime', null, 'Bedtime'), on)];
    if (bed.length === 2) {
      const pick = (index) => select({
        label: index ? f('wakeUp', null, 'Until') : f('sleep', null, 'From'), value: bed[index],
        options: TIMES.map((x) => ({ value: x, label: x })),
        onChange: (value) => save((r) => { r.time.bedtime[index] = value; }),
      });
      const both = el('span', 'settings-family-pair');
      both.append(pick(0), el('span', 'ui-hint', '–'), pick(1));
      nodes.push(row(f('bedtimeHours', null, 'Hours'), both));
    }
    return section(f('time', null, 'Time'), hairlineList('settings-family-time', nodes));
  }

  function appsSection() {
    const list = hairlineList('settings-family-apps');
    const apps = [...(data.apps || [])].sort((a, b) => (a.title || a.name).localeCompare(b.title || b.name));
    for (const a of apps) {
      const trail = el('span', 'settings-family-trail');
      if (a.min_age) trail.appendChild(badge(`${a.min_age}+`));
      const sw = toggle({
        checked: !!a.allowed, label: a.title || a.name, disabled: a.reason === 'system',
        onChange: (checked) => save((r) => {
          r.apps.allow = (r.apps.allow || []).filter((x) => x !== a.name);
          r.apps.block = (r.apps.block || []).filter((x) => x !== a.name);
          if (checked) r.apps.allow.push(a.name);
          else r.apps.block.push(a.name);
        }),
      });
      trail.appendChild(sw);
      list.appendChild(hairlineRow({ title: a.title || a.name, sub: a.allowed ? '' : reasonLabel(a.reason, a), trail }));
    }
    return section(f('apps', null, 'Apps'), list);
  }

  function sitesList(kind) {
    const rules = data.rules;
    const wrap = el('div', 'settings-family-sites');
    const items = rules.web[kind] || [];
    for (const site of items) {
      const chip = el('span', 'settings-family-site');
      chip.append(el('span', '', site), iconButton({
        icon: 'ui/close', size: 'sm', label: f('removeSite', { site }, 'Remove {site}'),
        onClick: () => save((r) => { r.web[kind] = r.web[kind].filter((x) => x !== site); }),
      }));
      wrap.appendChild(chip);
    }
    wrap.appendChild(iconButton({
      icon: 'ui/plus', size: 'sm', label: kind === 'allow' ? f('addAllowed', null, 'Add an allowed site') : f('addBlocked', null, 'Add a blocked site'),
      onClick: async () => {
        if (!(await unlock())) return;
        await formDialog({
          title: kind === 'allow' ? f('addAllowed', null, 'Add an allowed site') : f('addBlocked', null, 'Add a blocked site'),
          fields: [{ name: 'site', label: f('site', null, 'Site'), placeholder: 'example.org', autocapitalize: 'none' }],
          submit: { label: f('add', null, 'Add'), icon: 'ui/plus' },
          onSubmit: async (v) => {
            const site = v.site.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
            if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(site)) return f('badSite', null, 'Write a site like example.org.');
            await save((r) => { if (!r.web[kind].includes(site)) r.web[kind].push(site); });
            return null;
          },
        });
      },
    }));
    return wrap;
  }

  function webSection() {
    const rules = data.rules;
    const mode = segmented({
      label: f('webMode', null, 'Websites'), value: rules.web.mode,
      options: [
        { value: 'filter', label: f('modeFilter', null, 'Filtered') },
        { value: 'allowlist', label: f('modeAllowlist', null, 'Only chosen sites') },
      ],
      onChange: (value) => save((r) => { r.web.mode = value; }),
    });
    const nodes = [row(f('webMode', null, 'Websites'), mode)];
    const list = hairlineList('settings-family-web', nodes);
    const out = [list];
    if (rules.web.mode === 'filter') {
      const cats = hairlineList('settings-family-cats');
      const lawSocial = (data.effective_categories || []).includes('social') && !(rules.web.categories || []).includes('social');
      for (const cat of data.categories || []) {
        const blocked = (rules.web.categories || []).includes(cat) || (cat === 'social' && lawSocial);
        const sw = toggle({
          checked: blocked, label: categoryLabel(cat), disabled: cat === 'social' && lawSocial,
          onChange: (checked) => save((r) => {
            r.web.categories = (r.web.categories || []).filter((x) => x !== cat);
            if (checked) r.web.categories.push(cat);
          }),
        });
        cats.appendChild(hairlineRow({
          title: categoryLabel(cat),
          sub: cat === 'social' && lawSocial ? f('byLaw', null, 'Blocked by law at this age') : '',
          trail: sw,
        }));
      }
      out.push(el('p', 'ui-hint settings-family-note', f('categoriesNote', null, 'Blocked kinds of sites. Proxies and VPNs are always blocked.')), cats);
      out.push(el('p', 'settings-family-label', f('blockedSites', null, 'Always blocked')), sitesList('block'));
    }
    out.push(el('p', 'settings-family-label', f('allowedSites', null, 'Always allowed')), sitesList('allow'));
    const dns = toggle({
      checked: rules.web.family_dns !== false, label: f('familyDns', null, 'Family DNS'),
      onChange: (checked) => save((r) => { r.web.family_dns = checked; }),
    });
    out.push(hairlineList('settings-family-dns', [row(f('familyDns', null, 'Family DNS'), dns, f('familyDnsHint', null, 'Extra protection from adult sites, applied at the next sign-in.'))]));
    return section(f('web', null, 'Web'), ...out);
  }

  function assistantSection() {
    const sw = toggle({
      checked: data.rules.assistant?.enabled !== false, label: f('assistant', null, 'Assistant'),
      onChange: (checked) => save((r) => { r.assistant = { enabled: checked }; }),
    });
    return section(f('assistant', null, 'Assistant'), hairlineList('settings-family-assistant', [
      row(f('assistantOn', null, 'Can use the assistant'), sw, f('assistantHint', null, 'Always with instructions for a child of this age.')),
    ]));
  }

  function countrySection() {
    const rules = data.rules;
    const country = select({
      label: f('country', null, 'Country'), value: rules.country, options: countryOptions(),
      onChange: (value) => save((r) => { r.country = value; }),
    });
    const [year, month] = String(rules.born || '').split('-');
    const born = el('span', 'settings-family-pair');
    born.append(
      select({ label: f('birthMonth', null, 'Month'), value: month, options: monthOptions(), onChange: (v) => save((r) => { r.born = `${r.born.split('-')[0]}-${v}`; }) }),
      select({ label: f('birthYear', null, 'Year'), value: year, options: yearOptions(), onChange: (v) => save((r) => { r.born = `${v}-${r.born.split('-')[1]}`; }) }),
    );
    const nodes = [row(f('born', null, 'Born'), born), row(f('country', null, 'Country'), country)];
    const out = [hairlineList('settings-family-country', nodes)];
    for (const law of data.laws || []) {
      const p = el('p', 'ui-hint settings-family-law');
      const status = f(`law.${law.status}`, { from: law.from || '' }, law.status);
      p.textContent = f('lawLine', { age: law.age, status }, 'Social media from age {age}: {status}');
      if (law.source) {
        const a = el('a', '', f('source', null, 'Source'));
        a.href = law.source;
        a.target = '_blank';
        a.rel = 'noopener';
        p.append(' ', a);
      }
      out.push(p);
    }
    const block = data.social_block;
    if (block?.consent_possible) {
      const given = (rules.consent || []).some((c) => c.rule === 'social');
      const sw = toggle({
        checked: given, label: f('consent', null, 'Parental consent for social media'),
        onChange: (checked) => save((r) => {
          r.consent = (r.consent || []).filter((c) => c.rule !== 'social');
          if (checked) r.consent.push({ rule: 'social', at: '' });
        }),
      });
      out.push(hairlineList('settings-family-consent', [row(f('consent', null, 'Parental consent for social media'), sw, f('consentHint', null, 'The law lets a parent agree at this age.'))]));
    } else if (block) {
      out.push(el('p', 'ui-hint', f('noConsent', null, 'The law here allows no exception at this age. You can still allow social media for a while above.')));
    }
    return section(f('countryAndAge', null, 'Age and country'), ...out);
  }

  function usageSection() {
    const days = usage?.days || [];
    if (!days.length) return section(f('lastWeek', null, 'Last 7 days'), el('p', 'ui-hint', f('noUsage', null, 'No time counted yet.')));
    const max = Math.max(60, ...days.map((d) => d.minutes || 0));
    const chart = el('div', 'settings-family-chart');
    const lang = getLocale() || 'en';
    for (const d of [...days].reverse()) {
      const col = el('div', 'settings-family-day');
      const bar = el('span', 'settings-family-daybar');
      bar.style.height = `${Math.round(((d.minutes || 0) / max) * 100)}%`;
      bar.title = minutesText(d.minutes || 0);
      const label = new Date(`${d.date}T12:00:00`).toLocaleDateString(lang, { weekday: 'short' });
      col.append(el('span', 'settings-family-daymin', minutesText(d.minutes || 0)), bar, el('span', 'settings-family-dayname', label));
      chart.appendChild(col);
    }
    const totals = new Map();
    for (const d of days) for (const a of d.apps || []) totals.set(a.app, (totals.get(a.app) || 0) + a.minutes);
    const top = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
    const list = hairlineList('settings-family-top', top.map(([app, minutes]) => hairlineRow({
      title: (data.apps || []).find((a) => a.name === app)?.title || app,
      trail: el('span', 'ui-meta', minutesText(minutes)),
    })));
    return section(f('lastWeek', null, 'Last 7 days'), chart, list);
  }

  function render() {
    const scroll = body.parentElement?.scrollTop || 0;
    body.textContent = '';
    body.append(
      header(),
      exceptionsSection(),
      section(t('trophies.title', null, 'Trophies'), parentTrophies({ base, name, data: trophies, change, unlock, reload: load })),
      timeSection(),
      appsSection(),
      webSection(),
      assistantSection(),
      countrySection(),
      usageSection(),
      el('p', 'ui-hint settings-family-note', f('honest', null, 'These settings help parents; they are not foolproof.')),
    );
    if (body.parentElement) body.parentElement.scrollTop = scroll;
  }

  body.appendChild(el('p', 'ui-hint', f('loading', null, 'Loading…')));
  dialog.open();
  load();
}
