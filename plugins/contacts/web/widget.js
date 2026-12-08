/**
 * widget.js: Contacts' desktop widget (see web/js/widgets/widgetHost.js for
 * the contract and widgets.json for its sizes).
 *
 *   favorites  2x2  six round tiles (three by two) with the first name
 *              4x2  twelve tiles (six by two)
 *              4x4  sixteen larger tiles (four by four)
 *
 * The tiles are the contacts marked as favourites, in the address book's
 * order; with no favourites yet, the first contacts of the book under the
 * head "Contacts". Each tile shows the photo or the initials, and opens the
 * contact in the window (`plugin:focus` with `{ contact_id }`). Data:
 * `GET /api/contacts`, reloaded every 10 minutes while visible, on
 * `contacts:changed` (the window saved something) and on a `contacts_*`
 * assistant action.
 */
import { widgetEmpty, widgetHead, widgetTiles, widgetStylesheet } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t } from '../../js/i18n.js';

const REFRESH_MS = 10 * 60 * 1000;

/** Columns and rows of tiles per size. */
const GRID = { '2x2': [3, 2], '4x2': [6, 2], '4x4': [4, 4] };

const w = (key, params, fallback) => t(`plugin.contacts.widget.${key}`, params, fallback);

/** Two letters for a face without a photo: first and last word. */
export function initialsOf(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  const first = parts[0] ? [...parts[0]][0] : '';
  const last = parts.length > 1 ? [...parts[parts.length - 1]][0] : '';
  return (first + last).toUpperCase() || '?';
}

/** The short name under a tile: the given name, else the first word. */
export function shortName(c) {
  const given = String(c?.given_name || '').trim();
  if (given) return given;
  const name = String(c?.display_name || c?.company || '').trim();
  return name.split(/\s+/)[0] || '';
}

function gridFor(size) {
  return GRID[`${size.w}x${size.h}`] || (size.w >= 4 ? (size.h >= 4 ? GRID['4x4'] : GRID['4x2']) : GRID['2x2']);
}

const favorites = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'contacts-widget-css');
    root.classList.add('contacts-w');
    let size = ctx.size;
    let contacts = [];
    let state = 'loading'; // loading | ready | failed
    let timer = 0;
    let gen = 0;

    async function load() {
      const my = ++gen;
      try {
        const res = await apiFetch('/api/contacts', { authRedirect: false });
        if (my !== gen) return;
        contacts = res?.data?.contacts || [];
        state = 'ready';
      } catch (_) {
        if (my !== gen) return;
        if (state !== 'ready') state = 'failed';
      }
      draw();
    }

    function draw() {
      root.textContent = '';
      root.dataset.size = `${size.w}x${size.h}`;
      const favs = contacts.filter((c) => c.favorite);
      const shown = favs.length ? favs : contacts;
      const label = favs.length || !contacts.length
        ? w('favorites.name', null, 'Favourites')
        : w('contacts', null, 'Contacts');
      root.append(widgetHead({ icon: favs.length ? 'ui/star' : 'ui/user', label }));
      if (state === 'loading') return;
      if (state === 'failed' || !shown.length) {
        root.append(widgetEmpty({
          icon: 'ui/user',
          text: state === 'failed'
            ? w('unavailable', null, 'Contacts not available')
            : w('empty', null, 'No contacts yet'),
          action: state === 'failed' ? null : { label: w('openContacts', null, 'Open Contacts'), onClick: () => ctx.open() },
        }));
        return;
      }
      const [columns, rows] = gridFor(size);
      const people = shown.slice(0, columns * rows);
      const grid = widgetTiles(people.map((c) => ({
        art: c.photo_url || null,
        text: shortName(c),
        label: c.display_name || shortName(c),
        onClick: () => ctx.open({ contact_id: c.contact_id }),
      })), { columns });
      grid.classList.add('contacts-w-tiles');
      // Two initials from the full name, where there is no photo.
      [...grid.children].forEach((tile, i) => {
        if (people[i].photo_url) return;
        const face = tile.querySelector ? tile.querySelector('.ui-widget-tile-face') : tile.children[0];
        if (face) face.textContent = initialsOf(people[i].display_name || people[i].company);
      });
      root.append(grid);
    }

    function tick() {
      clearTimeout(timer);
      void load();
      timer = setTimeout(tick, REFRESH_MS);
    }

    const onChanged = () => { if (ctx.visible()) void load(); };
    const onAgent = (e) => {
      if ((e.detail || []).some((a) => /^contacts_/.test(a?.action || ''))) onChanged();
    };
    window.addEventListener('contacts:changed', onChanged);
    window.addEventListener('agent:actions', onAgent);
    const off = ctx.onVisible((on) => { if (on) tick(); else clearTimeout(timer); });
    draw();
    if (ctx.visible()) tick(); else void load();

    return {
      resize(next) { size = next; draw(); },
      unmount() {
        gen += 1;
        clearTimeout(timer);
        off();
        window.removeEventListener('contacts:changed', onChanged);
        window.removeEventListener('agent:actions', onAgent);
      },
    };
  },
};

export default { favorites };
