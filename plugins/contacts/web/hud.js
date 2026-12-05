/**
 * hud.js — Contacts' birthday reminders.
 *
 * Core loads this module whenever the Contacts plugin is installed, whether
 * or not its window is open (PLUGINS.md, "Top-bar chips"). It adds nothing
 * to the top bar: shortly after start, and then every hour, it asks
 * `POST /api/contacts/birthdays/due` for today's birthdays not announced
 * yet and raises one notification each. The server marks each birthday as
 * announced for the year, so several open sessions never repeat it, and it
 * answers with nothing when the user turned reminders off.
 */
import { notify } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t, tp } from '../../js/i18n.js';
import { isoDay } from './model.js';

const FIRST_CHECK_MS = 20 * 1000;
const CHECK_MS = 60 * 60 * 1000;

let firstTimer = null;
let timer = null;

async function check() {
  try {
    const res = await apiFetch('/api/contacts/birthdays/due', {
      method: 'POST',
      body: JSON.stringify({ today: isoDay() }),
    });
    for (const b of res?.data?.birthdays || []) {
      notify({
        app: t('plugin.contacts.appName', null, 'Contacts'),
        title: t('plugin.contacts.notify.birthdayTitle', null, 'Birthday today'),
        body: b.age != null
          ? tp('plugin.contacts.notify.birthdayAge', b.age, { name: b.name }, `${b.name} turns ${b.age}`)
          : t('plugin.contacts.notify.birthdayBody', { name: b.name }, `It is ${b.name}'s birthday`),
        plugin: 'contacts',
        urgency: 'normal',
      });
    }
  } catch (_) { /* offline or signed out: the next check retries */ }
}

export function install() {
  if (firstTimer || timer) return;
  firstTimer = setTimeout(() => { firstTimer = null; void check(); }, FIRST_CHECK_MS);
  timer = setInterval(() => void check(), CHECK_MS);
}

export function uninstall() {
  if (firstTimer) clearTimeout(firstTimer);
  if (timer) clearInterval(timer);
  firstTimer = null;
  timer = null;
}

export default { install, uninstall };
