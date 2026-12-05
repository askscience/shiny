/**
 * hud.js: the Monitor's always-loaded half. It has no chip: it only asks
 * the user to confirm when the assistant wants to end a process.
 *
 * `monitor_kill` never ends anything itself. It checks the target and
 * returns `{ pending: true, token, pid, name, signal }`; this module shows
 * the confirmation (whether or not the Monitor window is open) and only a
 * "yes" posts the token to `/api/monitor/kill`, where the server checks the
 * process again before signalling it. A "no" lets the token expire.
 */

import { confirmDialog, toast } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t } from '../../js/i18n.js';

/** Tokens already asked about: `agent:actions` can be delivered twice
 *  (tiles.js re-sends the last actions to freshly mounted windows). */
const asked = new Set();

export function confirmText(data) {
  const name = data.name || '?';
  const pid = data.pid;
  return data.signal === 'kill'
    ? t('plugin.monitor.confirm.agentKill', { name, pid }, `The assistant wants to force quit ${name} (${pid}). Unsaved work in it is lost. Go ahead?`)
    : t('plugin.monitor.confirm.agentTerm', { name, pid }, `The assistant wants to end ${name} (${pid}). Go ahead?`);
}

async function onAgentActions(e) {
  for (const a of e.detail || []) {
    if (a?.action !== 'monitor_kill' || a?.result !== 'ok') continue;
    const data = a.data || {};
    if (!data.pending || !data.token || asked.has(data.token)) continue;
    asked.add(data.token);
    const ok = await confirmDialog(confirmText(data));
    if (!ok) continue;
    try {
      await apiFetch('/api/monitor/kill', { method: 'POST', body: JSON.stringify({ token: data.token }) });
      toast(data.signal === 'kill'
        ? t('plugin.monitor.toast.killed', { name: data.name }, `${data.name} was stopped`)
        : t('plugin.monitor.toast.ended', { name: data.name }, `${data.name} was asked to quit`), { type: 'success' });
    } catch (_) {
      toast(t('plugin.monitor.toast.failed', { name: data.name }, `Could not end ${data.name}`), { type: 'error' });
    }
    window.dispatchEvent(new CustomEvent('monitor:changed'));
  }
}

let installed = false;

export function install() {
  if (installed) return;
  installed = true;
  window.addEventListener('agent:actions', onAgentActions);
}

export function uninstall() {
  installed = false;
  window.removeEventListener('agent:actions', onAgentActions);
}

export default { install, uninstall };
