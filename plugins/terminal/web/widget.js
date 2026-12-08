/**
 * widget.js: Terminal's desktop widget (see web/js/widgets/widgetHost.js
 * for the contract and widgets.json for its sizes).
 *
 *   command  2x2  the favourite commands, one row each (name and command)
 *            4x2  two columns of command buttons, the last run's final
 *                 output line under them
 *            4x4  the buttons on top, the last run's output below
 *
 * The commands are the widget's own (`config.commands`, `[{ label,
 * command, enter }]`), added and edited from its settings. A tap opens the
 * Terminal window with `{ run: command, enter }` (openPluginWith): a new
 * tab types the command once its shell is ready, and Enter too unless the
 * command is set to only be typed. The window keeps what the run printed
 * until the shell went quiet (`terminal:run`, and `terminal.widget.lastRun`
 * in localStorage for a widget mounted later); the widget shows it as plain
 * text. Nothing polls: the widget only redraws on those events.
 */
import { icon, promptDialog, widgetEmpty, widgetHead, widgetStylesheet, fitRows } from '../../ui/index.js';
import { getLocale, t } from '../../js/i18n.js';

const RUN_KEY = 'terminal.widget.lastRun';
const MAX_COMMANDS = 12;

const w = (key, params, fallback) => t(`plugin.terminal.widget.${key}`, params, fallback);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** The stored commands, cleaned: a command, a label, Enter or not. */
function commandsOf(config) {
  const list = Array.isArray(config?.commands) ? config.commands : [];
  return list
    .filter((c) => c && typeof c.command === 'string' && c.command.trim())
    .slice(0, MAX_COMMANDS)
    .map((c) => ({
      command: c.command.trim(),
      label: typeof c.label === 'string' && c.label.trim() ? c.label.trim() : '',
      enter: c.enter !== false,
    }));
}

function readLastRun() {
  try {
    const run = JSON.parse(localStorage.getItem(RUN_KEY) || 'null');
    return run && typeof run.command === 'string' ? run : null;
  } catch (_) {
    return null;
  }
}

function timeLabel(ms) {
  const d = new Date(Number(ms) || 0);
  if (!ms || Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString(getLocale?.() || undefined, { hour: '2-digit', minute: '2-digit' });
}

/** Tell every mounted Command widget that its commands changed. */
function changed() {
  window.dispatchEvent(new CustomEvent('terminal-widget:config'));
}

function save(ctx, list) {
  ctx.setConfig({ commands: list.slice(0, MAX_COMMANDS) });
  changed();
}

/** Ask for a command (and a name for it) and add it. */
async function addCommand(ctx) {
  const command = (await promptDialog(w('askCommand', null, 'Command to run'), '') || '').trim();
  if (!command) return;
  const label = (await promptDialog(w('askLabel', null, 'Name on the button'), command) || '').trim();
  save(ctx, [...commandsOf(ctx.config), { command, label: label && label !== command ? label : '', enter: true }]);
}

/** Run tokens shared with plugin.js (same page): see run() below. */
const RUN_TOKENS = Symbol.for('shiny.terminal.runTokens');

const command = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'terminal-widget-css');
    root.classList.add('terminal-w');
    let size = ctx.size;
    let lastRun = readLastRun();

    function run(c) {
      // Enter is pressed only for a run that carries a token minted here: a
      // `{ run }` hand-off from anywhere else (the assistant, a link) only
      // types the command for the user to review.
      const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
      (window[RUN_TOKENS] ||= new Set()).add(token);
      ctx.open({ run: c.command, enter: c.enter, token });
    }

    function commandButton(c, { detail = false } = {}) {
      const btn = el('button', 'terminal-w-cmd');
      btn.type = 'button';
      const label = c.enter
        ? w('run', { command: c.command }, `Run ${c.command} in Terminal`)
        : w('type', { command: c.command }, `Type ${c.command} in Terminal`);
      btn.title = label;
      btn.setAttribute('aria-label', label);
      btn.append(icon(c.enter ? 'ui/play' : 'ui/keyboard', { size: 13 }));
      const text = el('span', 'terminal-w-cmd-text');
      text.append(el('span', `terminal-w-cmd-label${c.label ? '' : ' is-code'}`, c.label || c.command));
      if (detail && c.label) text.append(el('span', 'terminal-w-cmd-code', c.command));
      btn.append(text);
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        run(c);
      });
      return btn;
    }

    function outputLines() {
      if (!lastRun) return [];
      return String(lastRun.output || '').split('\n');
    }

    /** The last run: `$ command` and its time, then the output. */
    function outputPanel({ lines = 0 } = {}) {
      const box = el('div', 'terminal-w-out');
      const top = el('div', 'terminal-w-out-head');
      top.append(el('span', 'terminal-w-out-cmd', `$ ${lastRun.command}`));
      top.append(el('span', 'terminal-w-out-time', lastRun.running ? w('running', null, 'Running') : timeLabel(lastRun.at)));
      box.append(top);
      const all = outputLines();
      const shown = lines > 0 ? all.slice(-lines) : all;
      const text = shown.join('\n');
      const pre = el('pre', `terminal-w-out-text${text ? '' : ' is-empty'}`, text || (lastRun.running ? '' : w('noOutput', null, 'No output')));
      box.append(pre);
      return box;
    }

    function draw() {
      const list = commandsOf(ctx.config);
      root.textContent = '';
      root.dataset.size = `${size.w}x${size.h}`;
      root.append(widgetHead({
        icon: 'ui/keyboard',
        label: w('title', null, 'Commands'),
        trailing: list.length ? String(list.length) : null,
      }));
      if (!list.length) {
        root.append(widgetEmpty({
          icon: 'ui/keyboard',
          text: w('empty', null, 'No commands yet'),
          action: { label: w('add', null, 'Add command'), onClick: () => void addCommand(ctx) },
        }));
        return;
      }

      const box = el('div', 'terminal-w-cmds');
      for (const c of list) box.append(commandButton(c, { detail: size.w < 4 }));
      root.append(box);

      if (size.w >= 4 && size.h >= 4) {
        if (lastRun) root.append(outputPanel());
        else root.append(el('div', 'terminal-w-out is-hint', w('hint', null, 'The output of the last command run from here shows here')));
      } else if (size.w >= 4 && lastRun) {
        const line = el('div', 'terminal-w-last');
        const tail = outputLines().filter((l) => l.trim()).pop() || '';
        line.append(el('span', 'terminal-w-out-cmd', `$ ${lastRun.command}`));
        line.append(el('span', 'terminal-w-last-text', lastRun.running ? w('running', null, 'Running') : tail || w('noOutput', null, 'No output')));
        root.append(line);
      }
      fitRows(box);
    }

    const onRun = (e) => {
      lastRun = e.detail && typeof e.detail.command === 'string' ? e.detail : readLastRun();
      draw();
    };
    const onConfig = () => draw();
    window.addEventListener('terminal:run', onRun);
    window.addEventListener('terminal-widget:config', onConfig);
    draw();

    return {
      resize(next) { size = next; draw(); },
      unmount() {
        window.removeEventListener('terminal:run', onRun);
        window.removeEventListener('terminal-widget:config', onConfig);
      },
    };
  },

  /** Add a command; per command rename, edit, Enter or not, move up, remove. */
  settings(ctx) {
    const list = commandsOf(ctx.config);
    const update = (i, patch) => save(ctx, list.map((c, j) => (j === i ? { ...c, ...patch } : c)));
    const entries = [{ label: w('add', null, 'Add command'), icon: 'ui/plus', onClick: () => void addCommand(ctx) }];
    if (list.length) entries.push({ type: 'separator' });
    list.forEach((c, i) => {
      const items = [
        {
          type: 'item',
          label: w('rename', null, 'Rename'),
          icon: 'ui/pencil',
          onClick: async () => {
            const label = await promptDialog(w('askLabel', null, 'Name on the button'), c.label || c.command);
            if (label == null) return;
            update(i, { label: label.trim() === c.command ? '' : label.trim() });
          },
        },
        {
          type: 'item',
          label: w('edit', null, 'Edit command'),
          icon: 'ui/type',
          onClick: async () => {
            const next = (await promptDialog(w('askCommand', null, 'Command to run'), c.command) || '').trim();
            if (next) update(i, { command: next });
          },
        },
        { type: 'item', label: w('pressEnter', null, 'Run it (press Enter)'), checked: c.enter, onClick: () => update(i, { enter: !c.enter }) },
      ];
      if (i > 0) {
        items.push({
          type: 'item',
          label: w('moveUp', null, 'Move up'),
          icon: 'ui/arrow-up',
          onClick: () => {
            const next = [...list];
            [next[i - 1], next[i]] = [next[i], next[i - 1]];
            save(ctx, next);
          },
        });
      }
      items.push({ type: 'separator' });
      items.push({ type: 'item', label: w('remove', null, 'Remove'), icon: 'ui/trash', danger: true, onClick: () => save(ctx, list.filter((_, j) => j !== i)) });
      entries.push({ type: 'submenu', label: c.label || c.command, icon: c.enter ? 'ui/play' : 'ui/keyboard', items });
    });
    return entries;
  },
};

export default { command };
