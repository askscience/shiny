/**
 * Settings > Users: people's accounts on this computer (administrators only;
 * the window adds the section when `/api/users/me` says `admin`).
 *
 * Draws and calls only: the rules live in the root helper
 * (`crates/shiny-users-helper`) behind `/api/users` (docs/api/users.md).
 *
 * The padlock: an administrator unlocks once with their password, which is
 * checked by the helper and then kept in this window's memory for five
 * minutes (each change starts the five minutes again) and sent with every
 * change, which the helper checks again. Locking, closing the window or a
 * wrong password forgets it.
 */

import { apiFetch } from '../api.js';
import {
  avatar, badge, confirmDialog, formDialog, hairlineList, hairlineRow, iconButton, toast,
} from '../../ui/index.js';
import { t } from '../i18n.js';
import { el } from './controls.js';
import { countryOptions, guessCountry, monthOptions, openFamily, yearOptions } from './family.js';

const UNLOCK_MS = 5 * 60 * 1000;

const m = (key, params, fallback) => t(`settings.users.${key}`, params, fallback);

/** A user name suggested from a full name: "Anna Rossi" -> "anna". */
export function suggestUsername(full) {
  const first = String(full || '').trim().split(/\s+/)[0] || '';
  const plain = first.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const name = plain.replace(/^[^a-z]+/, '').slice(0, 32);
  return name;
}

/** The helper's reasons, in the person's language. */
export function reasonText(err) {
  const code = err?.code || '';
  switch (code) {
    case 'denied': return m('err.denied', null, 'Wrong password.');
    case 'rate_limited': return m('err.rateLimited', null, 'Too many tries. Wait a minute and try again.');
    case 'last_admin': return m('err.lastAdmin', null, 'The computer needs at least one administrator.');
    case 'self': return m('err.self', null, 'You cannot remove your own account.');
    case 'exists': return m('err.exists', null, 'This user name is already taken.');
    case 'invalid_user': return m('err.invalidUser', null, 'Use lowercase letters, digits, - or _, starting with a letter.');
    case 'invalid_name': return m('err.invalidName', null, 'The name cannot contain : , = or \\.');
    case 'invalid_password': return m('err.invalidPassword', null, 'The password needs at least 8 characters.');
    case 'forbidden': return m('err.forbidden', null, 'Only an administrator can do this.');
    case 'unavailable': return m('err.unavailable', null, 'Account management is not available on this computer.');
    case 'invalid_birth': return m('err.invalidBirth', null, 'A child\'s account is for someone under 18.');
    case 'invalid_rules': return m('err.invalidRules', null, 'These family settings cannot be saved.');
    default: return err?.message || m('err.failed', null, 'That did not work.');
  }
}

/** Build the section; returns its nodes like every other section. */
export function createUsersSection({ cleanups }) {
  let secret = null;
  let lockTimer = null;
  let me = '';
  let users = [];

  const addBtn = iconButton({ icon: 'ui/user-plus', size: 'sm', label: m('add', null, 'Add an account'), onClick: () => add() });
  const bar = el('div', 'settings-users-bar');
  const list = hairlineList('settings-users-list');
  const status = el('p', 'ui-hint settings-users-status');
  status.hidden = true;

  function lock() {
    secret = null;
    clearTimeout(lockTimer);
    lockTimer = null;
    renderBar();
  }

  function keep(password) {
    secret = password;
    clearTimeout(lockTimer);
    lockTimer = setTimeout(lock, UNLOCK_MS);
    renderBar();
  }

  function renderBar() {
    bar.textContent = '';
    const unlocked = !!secret;
    bar.append(
      iconButton({
        icon: unlocked ? 'ui/unlock' : 'ui/lock', size: 'sm',
        label: unlocked ? m('lock', null, 'Lock') : m('unlock', null, 'Unlock to make changes'),
        onClick: () => (secret ? lock() : unlock()),
      }),
      addBtn,
    );
    bar.classList.toggle('is-unlocked', unlocked);
  }

  /** The administrator's password: kept, or asked for (and checked). */
  async function unlock() {
    if (secret) return secret;
    const values = await formDialog({
      title: m('unlockTitle', null, 'Unlock'),
      note: m('unlockNote', null, 'Enter your password to change accounts. It stays unlocked for five minutes.'),
      fields: [{ name: 'password', label: m('yourPassword', null, 'Your password'), type: 'password', autocomplete: 'current-password' }],
      submit: { label: m('unlockAction', null, 'Unlock'), icon: 'ui/unlock' },
      onSubmit: async ({ password }) => {
        if (!password) return m('err.denied', null, 'Wrong password.');
        try {
          await apiFetch('/api/users/unlock', { method: 'POST', body: JSON.stringify({ auth: password }) });
          return null;
        } catch (e) {
          return reasonText(e);
        }
      },
    });
    if (!values) return null;
    keep(values.password);
    return secret;
  }

  /** Run a change with the kept password; a refused password locks again. */
  async function change(path, method, body) {
    try {
      const res = await apiFetch(path, { method, body: JSON.stringify({ ...body, auth: secret }) });
      keep(secret);
      return { ok: true, data: res?.data };
    } catch (e) {
      if (e?.code === 'denied') lock();
      return { ok: false, error: reasonText(e) };
    }
  }

  async function load() {
    try {
      const res = await apiFetch('/api/users');
      me = res?.data?.me || '';
      users = res?.data?.users || [];
      status.hidden = true;
    } catch (e) {
      users = [];
      status.textContent = reasonText(e);
      status.hidden = false;
    }
    renderList();
  }

  function renderList() {
    list.textContent = '';
    for (const u of users) {
      const display = u.full_name || u.name;
      const trail = el('span', 'settings-users-trail');
      const badges = el('span', 'settings-users-badges');
      if (u.admin) badges.appendChild(badge(m('admin', null, 'Administrator')));
      if (u.kind === 'child') badges.appendChild(badge(m('child', null, 'Child')));
      if (u.name === me) badges.appendChild(badge(m('you', null, 'You')));
      const actions = el('span', 'settings-users-actions');
      if (u.kind === 'child') {
        actions.appendChild(iconButton({ icon: 'ui/users', size: 'sm', label: m('family', null, 'Family settings'), onClick: () => family(u) }));
      }
      actions.append(
        iconButton({ icon: 'ui/key', size: 'sm', label: m('changePassword', null, 'Change password'), onClick: () => setPassword(u) }),
        iconButton({ icon: 'ui/pencil', size: 'sm', label: m('rename', null, 'Change name'), onClick: () => rename(u) }),
      );
      if (u.kind !== 'child') {
        actions.appendChild(iconButton({ icon: 'ui/shield', size: 'sm', label: u.admin ? m('demote', null, 'Remove administrator rights') : m('promote', null, 'Make administrator'), onClick: () => setAdmin(u) }));
      }
      if (u.name !== me) {
        actions.appendChild(iconButton({ icon: 'ui/trash', size: 'sm', label: m('remove', null, 'Remove account'), onClick: () => remove(u) }));
      }
      trail.append(badges, actions);
      const row = hairlineRow({
        lead: avatar({ name: display, size: 36 }),
        title: display,
        sub: `@${u.name}`,
        trail,
      });
      row.dataset.user = u.name;
      list.appendChild(row);
    }
  }

  const repeatCheck = (values) => (values.password !== values.repeat
    ? m('err.mismatch', null, 'The two passwords are different.')
    : null);

  async function add() {
    if (!(await unlock())) return;
    let typedName = false;
    const values = await formDialog({
      title: m('addTitle', null, 'New account'),
      fields: [
        {
          name: 'full_name', label: m('fullName', null, 'Name'), autocomplete: 'off', maxlength: 64,
          onInput: (value, _v, controls) => { if (!typedName) controls.username.value = suggestUsername(value); },
        },
        {
          name: 'username', label: m('username', null, 'User name'), autocomplete: 'off', maxlength: 32, autocapitalize: 'none',
          hint: m('usernameHint', null, 'Lowercase letters and digits, used to sign in.'),
          onInput: () => { typedName = true; },
        },
        { name: 'password', label: m('password', null, 'Password'), type: 'password', autocomplete: 'new-password' },
        { name: 'repeat', label: m('repeat', null, 'Repeat the password'), type: 'password', autocomplete: 'new-password' },
        {
          name: 'kind', label: m('kind', null, 'Type'), type: 'segmented', value: 'standard',
          options: [
            { value: 'standard', label: m('standard', null, 'Standard') },
            { value: 'admin', label: m('admin', null, 'Administrator') },
            { value: 'child', label: m('child', null, 'Child') },
          ],
        },
        { name: 'born_month', label: m('bornMonth', null, 'Born in'), type: 'select', options: monthOptions(), value: '01', when: (v) => v.kind === 'child' },
        { name: 'born_year', label: m('bornYear', null, 'Year'), type: 'select', options: yearOptions(), value: String(new Date().getFullYear() - 8), when: (v) => v.kind === 'child' },
        {
          name: 'country', label: m('country', null, 'Country'), type: 'select', options: countryOptions(), value: guessCountry(),
          hint: m('childHint', null, 'Apps, websites and time follow the age and the country\'s laws. You can change everything later.'),
          when: (v) => v.kind === 'child',
        },
      ],
      submit: { label: m('create', null, 'Create'), icon: 'ui/user-plus' },
      onSubmit: async (v) => {
        const mismatch = repeatCheck(v);
        if (mismatch) return mismatch;
        const child = v.kind === 'child';
        const r = await change('/api/users', 'POST', {
          username: v.username.trim(), full_name: v.full_name.trim(), password: v.password, admin: v.kind === 'admin',
          ...(child ? { kind: 'child', born: `${v.born_year}-${v.born_month}`, country: v.country } : {}),
        });
        return r.ok ? null : r.error;
      },
    });
    if (values) {
      toast(m('created', { name: values.full_name.trim() || values.username.trim() }, 'Account created for {name}'), { type: 'success' });
      await load();
    }
  }

  async function family(u) {
    if (!(await unlock())) return;
    openFamily({ user: u, change, unlock });
  }

  async function setPassword(u) {
    if (!(await unlock())) return;
    const values = await formDialog({
      title: m('passwordTitle', { name: u.full_name || u.name }, 'New password for {name}'),
      fields: [
        { name: 'password', label: m('newPassword', null, 'New password'), type: 'password', autocomplete: 'new-password' },
        { name: 'repeat', label: m('repeat', null, 'Repeat the password'), type: 'password', autocomplete: 'new-password' },
      ],
      submit: { label: m('save', null, 'Save'), icon: 'ui/check' },
      onSubmit: async (v) => {
        const mismatch = repeatCheck(v);
        if (mismatch) return mismatch;
        const r = await change(`/api/users/${encodeURIComponent(u.name)}/password`, 'PUT', { password: v.password });
        return r.ok ? null : r.error;
      },
    });
    if (values) toast(m('passwordChanged', null, 'Password changed'), { type: 'success' });
  }

  async function rename(u) {
    if (!(await unlock())) return;
    const values = await formDialog({
      title: m('renameTitle', null, 'Change name'),
      fields: [{ name: 'full_name', label: m('fullName', null, 'Name'), value: u.full_name, maxlength: 64 }],
      submit: { label: m('save', null, 'Save'), icon: 'ui/check' },
      onSubmit: async (v) => {
        const r = await change(`/api/users/${encodeURIComponent(u.name)}/name`, 'PUT', { full_name: v.full_name.trim() });
        return r.ok ? null : r.error;
      },
    });
    if (values) await load();
  }

  async function setAdmin(u) {
    if (!(await unlock())) return;
    const name = u.full_name || u.name;
    const sure = await confirmDialog(u.admin
      ? m('demoteConfirm', { name }, 'Remove administrator rights from {name}?')
      : m('promoteConfirm', { name }, 'Make {name} an administrator? They will be able to change accounts and the system.'));
    if (!sure) return;
    const r = await change(`/api/users/${encodeURIComponent(u.name)}/admin`, 'PUT', { admin: !u.admin });
    if (!r.ok) toast(r.error, { type: 'error' });
    await load();
  }

  async function remove(u) {
    if (!(await unlock())) return;
    const name = u.full_name || u.name;
    const values = await formDialog({
      title: m('removeTitle', { name }, 'Remove {name}?'),
      note: m('removeNote', null, 'They will no longer be able to sign in. Their files stay in the home folder unless you delete it.'),
      fields: [{ name: 'remove_home', label: m('removeHome', { folder: `/home/${u.name}` }, 'Also delete {folder} and all its files'), type: 'toggle' }],
      submit: { label: m('removeAction', null, 'Remove'), icon: 'ui/trash' },
      danger: true,
      onSubmit: async (v) => {
        const r = await change(`/api/users/${encodeURIComponent(u.name)}`, 'DELETE', { remove_home: !!v.remove_home });
        return r.ok ? null : r.error;
      },
    });
    if (values) {
      toast(m('removed', { name }, '{name} was removed'), { type: 'success' });
      await load();
    }
  }

  renderBar();
  cleanups.push(() => { clearTimeout(lockTimer); secret = null; });
  load();

  const wrap = el('div', 'settings-users');
  wrap.append(bar, status, list);
  return [wrap];
}
