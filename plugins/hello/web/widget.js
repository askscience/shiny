/**
 * widget.js: the Hello desktop widget: the reference implementation to
 * copy when you add a widget to your own plugin.
 *
 * A widget is three files in the plugin's `web/` directory:
 *
 *   widgets.json  what the widget panel lists: id, icon, allowed sizes
 *                 ("<columns>x<rows>", the largest is the maximum), the
 *                 default size, and an English name and description
 *   widget.js     this module: draws the widget (loaded only once a widget
 *                 of the plugin is placed on the desktop or the phone home)
 *   widget.css    its styles, scoped with a class prefix (here `hello-w-`)
 *
 * plus its strings in `web/i18n/<lang>.json` under
 * `plugin.<plugin>.widget.*` (the panel reads
 * `plugin.<plugin>.widget.<id>.name` and `.description` from there).
 *
 *   hello  2x1  a greeting and the counter with its + button, side by side
 *          2x2  the greeting on top, the counter big, today's date below
 *
 * The counter is saved in the widget's own config (`ctx.setConfig`), so it
 * survives reloads and each placed copy has its own. Its settings (the cog
 * in edit mode, or the widget's right-click menu) pick the step, 1, 5 or
 * 10, and reset it. The full contract is in docs/core/widgets.md.
 */

// Shared pieces from the desktop's UI library: use these instead of your own
// markup where they fit, so every widget looks alike.
import { iconButton, widgetHead, widgetStylesheet } from '../../ui/index.js';
// Every string goes through the catalogue, with an English fallback.
import { getLocale, t } from '../../js/i18n.js';

/** Shorthand for this plugin's widget strings. */
const T = (key, vars, fallback) => t(`plugin.hello.widget.${key}`, vars, fallback);

/** The steps the settings offer. */
const STEPS = [1, 5, 10];

/** The event the settings send so mounted copies redraw (the desktop does
 *  not remount a widget when its config changes). */
const CONFIG_EVENT = 'hello-widget:config';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** "Good morning" / "Good afternoon" / "Good evening" for an hour. */
function greeting(hour) {
  if (hour >= 5 && hour < 12) return T('morning', null, 'Good morning');
  if (hour >= 12 && hour < 18) return T('afternoon', null, 'Good afternoon');
  return T('evening', null, 'Good evening');
}

/** The step saved in the config, or 1. */
function stepOf(config) {
  return STEPS.includes(config.step) ? config.step : 1;
}

/** The counter saved in the config, or 0. */
function countOf(config) {
  return Number.isFinite(config.count) ? config.count : 0;
}

const hello = {
  /**
   * Draw the widget into `root` and return its controller.
   *
   * root  the card's body: a flex column with `.ui-widget` (padding, text
   *       colour). The desktop draws the glass card around it, so do not
   *       give it a background. The card is a size container: `cqw` and
   *       `cqh` units work in widget.css.
   * ctx   { plugin, widget, size: {w, h}, config, setConfig(patch),
   *         open(args), visible(), onVisible(cb) → off }
   */
  mount(root, ctx) {
    // widget.css beside this module; `import.meta.url` carries the plugin's
    // version, so the stylesheet follows an update of the plugin.
    widgetStylesheet(import.meta.url, 'hello-widget-css');
    root.classList.add('hello-w');
    let size = ctx.size;
    let timer = 0;

    function draw() {
      // Redraw from scratch: simple, and cheap for a widget this small. A
      // widget with live numbers (a countdown) would update them in place.
      root.textContent = '';
      // widget.css keys each layout on the size.
      root.dataset.size = `${size.w}x${size.h}`;
      const now = new Date();
      const count = countOf(ctx.config);
      const step = stepOf(ctx.config);

      // The small caps line every widget starts with.
      root.append(widgetHead({ icon: 'ui/message-circle', label: T('title', null, 'Hello') }));

      const body = el('div', 'hello-w-body');
      const words = el('div', 'hello-w-words');
      words.append(el('span', 'hello-w-greeting', greeting(now.getHours())));
      if (size.h >= 2) {
        // Only the bigger size has room for the date.
        let date = '';
        try {
          date = new Intl.DateTimeFormat(getLocale() || 'en', { weekday: 'long', day: 'numeric', month: 'long' }).format(now);
        } catch { date = now.toDateString(); }
        words.append(el('span', 'hello-w-date', date));
      }

      const counter = el('div', 'hello-w-counter');
      const value = el('span', 'hello-w-count', String(count));
      value.setAttribute('aria-live', 'polite');
      // Buttons are icon only, named for screen readers and tooltips.
      const plus = iconButton({
        icon: 'ui/plus',
        label: T('add', { n: step }, 'Add {n}'),
        size: 'sm',
        variant: 'primary',
        className: 'hello-w-plus',
        onClick: (e) => {
          // Keep the click off the card (a tap on the card has its own
          // meaning in other widgets, usually opening the window).
          e.stopPropagation();
          // Save the new count in this widget's config, then redraw.
          ctx.setConfig({ count: countOf(ctx.config) + step });
          draw();
        },
      });
      counter.append(value, plus);
      body.append(words, counter);
      root.append(body);
    }

    // The greeting changes with the hour: redraw once a minute, but only
    // while the desktop shows the widget (a window may cover it). Poll an
    // API the same way: start on visible, stop on hidden.
    function start() {
      clearInterval(timer);
      timer = setInterval(draw, 60000);
    }
    function stop() {
      clearInterval(timer);
      timer = 0;
    }
    const off = ctx.onVisible((on) => {
      if (on) { draw(); start(); } else stop();
    });

    // A setting changed (in this copy or another): redraw from the config.
    const onConfig = () => draw();
    window.addEventListener(CONFIG_EVENT, onConfig);

    draw();
    if (ctx.visible()) start();

    return {
      // The user resized the widget: draw the layout for the new size.
      resize(next) {
        size = next;
        draw();
      },
      // Removed, or the desktop went away: stop every timer and listener.
      unmount() {
        stop();
        off();
        window.removeEventListener(CONFIG_EVENT, onConfig);
      },
    };
  },

  /**
   * Optional: the entries of the widget's settings (the cog in edit mode
   * and its right-click menu). Called each time the menu opens, so
   * `checked` reflects the current config.
   */
  settings(ctx) {
    const step = stepOf(ctx.config);
    const set = (patch) => () => {
      ctx.setConfig(patch);
      window.dispatchEvent(new CustomEvent(CONFIG_EVENT));
    };
    return [
      ...STEPS.map((n) => ({ label: T('step', { n }, 'Count by {n}'), checked: step === n, onClick: set({ step: n }) })),
      { label: T('reset', null, 'Reset counter'), onClick: set({ count: 0 }) },
    ];
  },
};

// The module's default export maps each widget id of widgets.json to its
// implementation.
export default { hello };
