/**
 * widget.js: Impress' desktop widget, "Recent presentations" (see
 * docs/window.md, Widget, and web/js/widgets/widgetHost.js for the contract).
 *
 *   recent  2x2  the latest decks, one line each (the cover, name, when)
 *           4x2  the same in two columns (one on a narrow phone card)
 *           4x4  the latest deck's cover big, with the others under it
 *
 * Decks come from GET /api/presentations (newest first), whose `cover` (the
 * first slide) and `theme` draw the covers here: the theme's background and
 * accent rule, and on the big one the title and subtitle. A tap opens the
 * deck in the window (`{ deck_id }` hand-off); the + in the head opens the
 * window on a new deck (`{ new }` hand-off, see plugin.js). Reloads every
 * minute while visible and on a `slide_*` assistant action.
 */
import { widgetRecent, widgetTime } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t } from '../../js/i18n.js';
import SPEC from './slide-spec.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/* ── Impress ──────────────────────────────────────────────────────── */

const w = (key, fallback) => t(`plugin.impress.widget.${key}`, null, fallback);

/** A deck's cover: the first slide's background and accent rule, and on the
 *  big one its title and subtitle (the window's renderer stays in plugin.js). */
function cover(deck, big) {
  const slide = deck.cover && typeof deck.cover === 'object' ? deck.cover : {};
  const name = SPEC.layouts[slide.layout] ? slide.layout : 'title';
  const layout = SPEC.layouts[name];
  const pal = SPEC.themes[deck.theme] || SPEC.themes.aurora;
  const box = el('span', `impress-w-slide impress-w-slide--${name}`);
  const bg = layout.background;
  box.style.background = bg.kind === 'gradient'
    ? `linear-gradient(${bg.angle}deg, ${pal[bg.from]}, ${pal[bg.to]})`
    : pal[bg.color];
  const rule = el('span', 'impress-w-slide-rule');
  rule.style.background = layout.dark && name === 'section' ? pal.onDark : pal.accent;
  box.append(rule);
  if (big) {
    const title = String(slide.title || slide.body || deck.title || '').trim();
    const t1 = el('span', 'impress-w-slide-title', title);
    t1.style.color = layout.dark ? pal.onDark : pal.ink;
    box.append(t1);
    const sub = String(slide.subtitle || '').trim();
    if (sub) {
      const t2 = el('span', 'impress-w-slide-sub', sub);
      t2.style.color = layout.dark ? pal.subOnDark : pal.body;
      box.append(t2);
    }
  }
  return box;
}

const recent = widgetRecent({
  prefix: 'impress-w',
  styles: import.meta.url,
  appIcon: 'apps/impress',
  label: () => w('label', 'Presentations'),
  newLabel: () => w('new', 'New presentation'),
  emptyText: () => w('empty', 'No presentations yet'),
  failText: () => w('unavailable', 'Not available right now'),
  agent: /^slide_/,
  async load() {
    const res = await apiFetch('/api/presentations', { authRedirect: false });
    const untitled = t('plugin.impress.toolbar.titlePlaceholder', null, 'Untitled');
    return (Array.isArray(res?.data) ? res.data : []).map((d) => ({
      key: `${d.id}@${d.updated_at}`,
      deck: d,
      title: d.title || untitled,
      edited: widgetTime(d.updated_at),
      open: { deck_id: d.id },
      wide: true,
    }));
  },
  art: (item) => cover(item.deck, false),
  preview: (item) => cover(item.deck, true),
  create: () => ({ new: Date.now() }),
});

export default { recent };
