import { modal } from './overlay.js';
import { button } from './button.js';
import { input, field, toggleRow, select } from './field.js';
import { segmented } from './choice.js';
import { t } from '../../js/i18n.js';

/** Theme-aware, asynchronous replacements for blocking native browser dialogs. */
function ask(message, { text = false, value = '' } = {}) {
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      dialog.close();
      resolve(result);
    };
    const form = document.createElement('form');
    form.className = 'ui-stack ui-dialog-form';
    const control = text ? input({ value, label: message, autocomplete: 'off' }) : null;
    if (control) form.appendChild(control);
    const actions = document.createElement('div');
    actions.className = 'ui-row ui-dialog-actions';
    // Each action carries its icon, so a phone shows two small round icons
    // (the shared phone button policy) and a desktop reads the words.
    actions.append(
      button({ label: t('common.cancel'), icon: 'ui/close', variant: 'ghost', onClick: () => finish(text ? null : false) }),
      button({ label: t('common.ok'), icon: 'ui/check', type: 'submit' }),
    );
    form.appendChild(actions);
    form.addEventListener('submit', event => { event.preventDefault(); finish(text ? control.value : true); });
    const dialog = modal({ title: message, body: form, removeOnClose: true,
      onClose: () => { if (!settled) { settled = true; resolve(text ? null : false); } },
    });
    dialog.open();
    control?.focus({ preventScroll: true });
    control?.select();
  });
}

export function confirmDialog(message) { return ask(message); }
export function promptDialog(message, value = '') { return ask(message, { text: true, value }); }

/**
 * A small form in a dialog: text, password and on/off fields, an optional
 * note, Cancel and a submit action.
 *
 *   const values = await formDialog({
 *     title: 'New account',
 *     fields: [
 *       { name: 'full', label: 'Name' },
 *       { name: 'pass', label: 'Password', type: 'password', autocomplete: 'new-password' },
 *       { name: 'admin', label: 'Administrator', type: 'toggle' },
 *     ],
 *     submit: { label: 'Create', icon: 'ui/check' },
 *     onSubmit: async (values) => null,   // or an error text: the dialog stays
 *   });                                   // resolves to the values, or null
 *
 * `onSubmit` may be async; while it runs the actions are disabled. Return a
 * string to show it under the fields and keep the dialog open (a wrong
 * password), anything else to close. A field may carry `onInput(value,
 * values, controls)` to update another (e.g. suggest a user name).
 * `danger: true` gives the submit action the destructive look.
 *
 * More field types: `segmented` and `select` take `options: [{value,
 * label}]` (the select opens the in-page menu, never a platform popup), and
 * a field with `when: (values) => bool` shows only while it says true.
 * `before` puts nodes above the fields (a picture picker), `className` marks
 * the form, `onOpen(controls)` hands the controls to code outside the form.
 */
export function formDialog({
  title, note = '', fields = [], submit = {}, danger = false, onSubmit = null, before = [], className = '', onOpen = null,
} = {}) {
  return new Promise(resolve => {
    let settled = false;
    const controls = {};
    const form = document.createElement('form');
    form.className = `ui-stack ui-dialog-form${className ? ` ${className}` : ''}`;
    form.noValidate = true;
    if (note) {
      const p = document.createElement('p');
      p.className = 'ui-hint ui-dialog-note';
      p.textContent = note;
      form.appendChild(p);
    }
    for (const node of before) form.appendChild(node);
    const values = () => Object.fromEntries(Object.entries(controls).map(([name, c]) =>
      [name, c.isChecked ? c.isChecked() : c.value]));
    const conditional = [];
    const refresh = () => {
      const v = values();
      for (const [node, when] of conditional) node.hidden = !when(v);
    };
    const place = (f, node) => {
      if (f.when) conditional.push([node, f.when]);
      form.appendChild(node);
    };
    for (const f of fields) {
      if (f.type === 'toggle') {
        const row = toggleRow({ label: f.label, hint: f.hint, checked: !!f.value, onChange: () => refresh() });
        controls[f.name] = row.toggle;
        place(f, row);
        continue;
      }
      if (f.type === 'segmented') {
        const control = segmented({ label: f.label, options: f.options || [], value: f.value, onChange: () => refresh() });
        controls[f.name] = control;
        place(f, field({ label: f.label, hint: f.hint, control }));
        continue;
      }
      if (f.type === 'select') {
        const wrap = select({ label: f.label, options: f.options || [], value: f.value, onChange: () => refresh() });
        wrap.select.name = f.name;
        controls[f.name] = wrap.select;
        place(f, field({ label: f.label, hint: f.hint, control: wrap }));
        continue;
      }
      const control = input({
        type: f.type || 'text', value: f.value ?? '', autocomplete: f.autocomplete || 'off',
        maxlength: f.maxlength, autocapitalize: f.autocapitalize, placeholder: f.placeholder,
      });
      control.name = f.name;
      if (f.onInput) control.addEventListener('input', () => f.onInput(control.value, values(), controls));
      control.addEventListener('input', refresh);
      controls[f.name] = control;
      place(f, field({ label: f.label, hint: f.hint, control }));
    }
    refresh();
    const error = document.createElement('p');
    error.className = 'ui-hint ui-dialog-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;
    form.appendChild(error);

    const actions = document.createElement('div');
    actions.className = 'ui-row ui-dialog-actions';
    const cancel = button({ label: t('common.cancel'), icon: 'ui/close', variant: 'ghost', onClick: () => finish(null) });
    const ok = button({
      label: submit.label || t('common.ok'), icon: submit.icon || 'ui/check', type: 'submit',
      variant: danger ? 'danger' : undefined,
    });
    actions.append(cancel, ok);
    form.appendChild(actions);

    const finish = result => {
      if (settled) return;
      settled = true;
      dialog.close();
      resolve(result);
    };
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (ok.disabled) return;
      const v = values();
      if (!onSubmit) return finish(v);
      ok.disabled = cancel.disabled = true;
      let problem = null;
      try {
        problem = await onSubmit(v);
      } catch (e) {
        problem = e?.message || String(e);
      }
      ok.disabled = cancel.disabled = false;
      if (typeof problem === 'string' && problem) {
        error.textContent = problem;
        error.hidden = false;
        return;
      }
      finish(v);
    });
    const dialog = modal({ title, body: form, removeOnClose: true,
      onClose: () => { if (!settled) { settled = true; resolve(null); } },
    });
    dialog.open();
    onOpen?.(controls);
    const first = form.querySelector('input');
    first?.focus({ preventScroll: true });
  });
}
