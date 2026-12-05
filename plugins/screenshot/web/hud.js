/**
 * screenshot/hud.js: loaded whenever Screenshot is installed (active or
 * not), so the keys work with the window closed:
 *
 *   Print Screen         the whole screen
 *   Shift + Print Screen a region, dragged over the frozen screen
 *   Alt + Print Screen   the focused window
 *
 * The keys reach the page while the LiteAura window has the keyboard; from a
 * focused Browser page (a native view) the shell forwards them and the Browser
 * replays them here as a keydown. The desktop has
 * no shortcut registry for plugins, so the module listens on `window`
 * itself, in the capture phase, and only for Print Screen.
 *
 * It also turns the assistant's `screenshot_take` into a confirmation: the
 * agent can only ask; nothing is captured until the user says yes here. And
 * it routes the after-capture notification's Edit / Copy buttons and the
 * `screenshot_open` tool.
 */
import { confirmDialog } from '../../ui/index.js';
import { t } from '../../js/i18n.js';
import { openWithPlugin } from '../../js/files.js';
import { takeScreenshot, copyShot, openInWindow, ensureStylesheet } from './capture.js';
import { shortcutMode } from './shapes.js';

const tr = (key, params, fallback) => t(`plugin.screenshot.${key}`, params, fallback);

let installed = false;
let downSeen = false;

function onKey(e) {
  const mode = shortcutMode(e);
  if (!mode) return;
  e.preventDefault();
  e.stopPropagation();
  // Some systems send only keyup for Print Screen: act on keydown, and on a
  // keyup only when no keydown came before it.
  if (e.type === 'keydown') {
    if (e.repeat) return;
    downSeen = true;
  } else if (downSeen) {
    downSeen = false;
    return;
  }
  void takeScreenshot({ mode });
}

async function onAgentActions(e) {
  for (const a of e.detail || []) {
    if (a?.result !== 'ok') continue;
    const data = a.data || {};
    if (a.action === 'screenshot_take' && data.pending) {
      const req = data.request || {};
      const what = req.mode === 'window'
        ? (req.window
          ? tr('confirm.window', { name: req.window }, `The assistant wants to take a screenshot of ${req.window}. Take it?`)
          : tr('confirm.focused', null, 'The assistant wants to take a screenshot of the focused window. Take it?'))
        : req.mode === 'region'
          ? tr('confirm.region', null, 'The assistant wants a screenshot of an area of the screen. Take it?')
          : tr('confirm.full', null, 'The assistant wants to take a screenshot of the screen. Take it?');
      if (await confirmDialog(what)) {
        await takeScreenshot({ mode: req.mode || 'full', window: req.window || '', delay: Number(req.delay) || 0, byAssistant: true });
      }
    } else if (a.action === 'screenshot_open' && data.shot_id) {
      if (data.open === 'image' && data.home_path) {
        void openWithPlugin({ plugin: 'image', path: data.home_path, name: data.name || data.home_path.split('/').pop() });
      } else {
        void openInWindow(data.shot_id);
      }
    }
  }
}

function onNotificationAction(e) {
  const action = String(e.detail?.action || '');
  const m = action.match(/^screenshot:(edit|copy):([A-Za-z0-9-]+)$/);
  if (!m) return;
  if (m[1] === 'edit') void openInWindow(m[2]);
  else void copyShot(m[2]);
}

export function install() {
  if (installed) return;
  installed = true;
  ensureStylesheet();
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('keyup', onKey, true);
  window.addEventListener('agent:actions', onAgentActions);
  window.addEventListener('app:notification-action', onNotificationAction);
}

export function uninstall() {
  if (!installed) return;
  installed = false;
  window.removeEventListener('keydown', onKey, true);
  window.removeEventListener('keyup', onKey, true);
  window.removeEventListener('agent:actions', onAgentActions);
  window.removeEventListener('app:notification-action', onNotificationAction);
}

export default { install, uninstall };
