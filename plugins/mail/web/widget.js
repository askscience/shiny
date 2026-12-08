/**
 * widget.js: Mail's desktop widget (see web/js/widgets/widgetHost.js for
 * the contract and widgets.json for its sizes).
 *
 *   inbox  2x1  the unread count with the New message button
 *          2x2  the count, then one line per latest message (sender, subject)
 *          4x2  the count on the left, the latest messages on the right
 *          4x4  the latest messages: sender, subject and time
 *
 * The count is the INBOX unread of `/api/mail/changes` (memory and the local
 * DB, cheap), summed over the verified accounts or the one picked in the
 * settings (`config.account`). The messages come from
 * `/api/mail/list?folder=INBOX` of the same accounts, newest first. While
 * visible the widget asks `/api/mail/changes` every 30 s and reloads the
 * list when its version moves, and on a `mail_*` assistant action. A tap on
 * a message opens it in the window (`{ account, folder, message }`, the
 * launcher's hand-off); the pencil opens a new message (`{ compose: true }`).
 */
import { iconButton, widgetEmpty, widgetHead, widgetRow, widgetStat, widgetStylesheet, fitRows } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t } from '../../js/i18n.js';

const POLL_MS = 30000;
const MAX_ACCOUNTS = 4;
const KEEP = 24;

const w = (key, params, fallback) => t(`plugin.mail.widget.${key}`, params, fallback);

/** Accounts seen by any mounted widget, for the synchronous settings menu. */
let knownAccounts = [];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** "Anna Rossi <anna@x.org>" → "Anna Rossi"; a bare address stays. */
export function senderName(m) {
  const raw = String(m?.from || '').split(',')[0].trim();
  const named = raw.match(/^"?([^"<]+?)"?\s*<[^>]+>$/);
  if (named) return named[1].trim();
  if (raw) return raw.replace(/^<|>$/g, '');
  return m?.from_addresses?.[0]?.name || m?.from_addresses?.[0]?.email || '';
}

function stamp(m) {
  const n = Date.parse(m?.date || '');
  return Number.isNaN(n) ? 0 : n;
}

/** Time today, else a short date (as the window's list). */
export function shortWhen(iso, now = new Date(), locale = undefined) {
  const n = Date.parse(iso || '');
  if (Number.isNaN(n)) return '';
  const d = new Date(n);
  try {
    return d.toDateString() === now.toDateString()
      ? d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString(locale, { month: 'short', day: 'numeric' });
  } catch (_) {
    return '';
  }
}

const inbox = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'mail-widget-css');
    root.classList.add('mail-w');
    let size = ctx.size;
    let state = 'loading'; // loading | ready | noAccount | failed
    let unread = 0;
    let messages = [];
    let version = null;
    let timer = 0;
    let gen = 0;
    let alive = true;

    function selected() {
      const verified = knownAccounts.filter((a) => a.verified);
      const pick = ctx.config.account || '';
      const one = pick ? verified.find((a) => a.id === pick) : null;
      return one ? [one] : verified.slice(0, MAX_ACCOUNTS);
    }

    function countFrom(changes, accounts) {
      const info = changes?.accounts || {};
      return accounts.reduce((sum, a) => sum + (Number(info[a.id]?.unread) || 0), 0);
    }

    async function load() {
      const my = ++gen;
      try {
        const status = await apiFetch('/api/mail/status', { authRedirect: false });
        if (my !== gen) return;
        knownAccounts = status?.data?.accounts || [];
        const accounts = selected();
        if (!accounts.length) {
          state = 'noAccount';
          draw();
          return;
        }
        const [changes, ...lists] = await Promise.all([
          apiFetch('/api/mail/changes', { authRedirect: false }),
          ...accounts.map((a) => apiFetch(`/api/mail/list?${new URLSearchParams({ account: a.id, folder: 'INBOX' })}`, { authRedirect: false })
            .then((res) => (res?.data?.messages || []).map((m) => ({ ...m, account_id: a.id })))
            .catch(() => [])),
        ]);
        if (my !== gen) return;
        version = changes?.data?.version ?? null;
        unread = countFrom(changes?.data, accounts);
        messages = lists.flat().sort((a, b) => stamp(b) - stamp(a)).slice(0, KEEP);
        state = 'ready';
      } catch (_) {
        if (my !== gen) return;
        if (state !== 'ready') state = 'failed';
      }
      draw();
    }

    /** The cheap poll: the count always, the list when the version moved. */
    async function poll() {
      if (state !== 'ready') { await load(); return; }
      const my = gen;
      try {
        const res = await apiFetch('/api/mail/changes', { authRedirect: false });
        if (my !== gen) return;
        const next = res?.data?.version ?? null;
        if (next !== version) { await load(); return; }
        const count = countFrom(res?.data, selected());
        if (count !== unread) { unread = count; draw(); }
      } catch (_) { /* transient: the next poll tries again */ }
    }

    function composeButton() {
      return iconButton({
        icon: 'ui/pencil',
        label: t('plugin.mail.toolbar.newMessage', null, 'New message'),
        size: 'sm',
        className: 'mail-w-compose',
        onClick: (e) => { e.stopPropagation(); ctx.open({ compose: true }); },
      });
    }

    function openMessage(m) {
      ctx.open({ account: m.account_id, folder: m.folder || 'INBOX', message: m.id });
    }

    function subjectOf(m) {
      return m.subject || t('plugin.mail.list.noSubject', null, '(no subject)');
    }

    function senderOf(m) {
      return senderName(m) || t('plugin.mail.list.unknownSender', null, 'Unknown');
    }

    /** One line: the sender, then the subject (2x2). */
    function line(m) {
      const b = el('button', `mail-w-line${m.seen ? '' : ' is-unread'}`);
      b.type = 'button';
      b.title = `${senderOf(m)}: ${subjectOf(m)}`;
      b.append(el('span', 'mail-w-from', senderOf(m)), el('span', 'mail-w-subject', subjectOf(m)));
      b.addEventListener('click', (e) => { e.stopPropagation(); openMessage(m); });
      return b;
    }

    /** Two lines: sender (and time), subject (4x2, 4x4). */
    function row(m, now, locale, withTime) {
      const r = widgetRow({
        title: senderOf(m),
        subtitle: subjectOf(m),
        trailing: withTime ? el('span', 'mail-w-time', shortWhen(m.date, now, locale)) : null,
        onClick: () => openMessage(m),
        className: `mail-w-row${m.seen ? '' : ' is-unread'}`,
      });
      return r;
    }

    function stat() {
      return widgetStat({ value: unread, label: w('unread', null, 'Unread'), icon: size.h === 1 ? 'ui/mail' : null });
    }

    function draw() {
      root.textContent = '';
      const key = `${size.w}x${size.h}`;
      root.dataset.size = key;
      const label = w('inbox.name', null, 'Inbox');

      if (state === 'loading') {
        if (size.h > 1) root.append(widgetHead({ icon: 'ui/mail', label }));
        return;
      }
      if (state !== 'ready') {
        if (size.h > 1) root.append(widgetHead({ icon: 'ui/mail', label }));
        root.append(widgetEmpty({
          icon: 'ui/mail',
          text: state === 'noAccount'
            ? w('noAccount', null, 'No mail account')
            : w('unavailable', null, 'Mail not available'),
          action: size.h > 1 ? { label: w('openMail', null, 'Open Mail'), onClick: () => ctx.open() } : null,
        }));
        if (size.h === 1) root.firstChild.addEventListener('click', () => ctx.open());
        return;
      }

      if (size.h === 1) {
        const bar = el('div', 'mail-w-bar');
        const s = stat();
        s.classList.add('mail-w-stat');
        s.addEventListener('click', () => ctx.open());
        bar.append(s, composeButton());
        root.append(bar);
        return;
      }

      const big = size.w >= 4 && size.h >= 4;
      const tail = el('span', 'mail-w-tail');
      if (big) tail.append(el('span', 'mail-w-count', String(unread)));
      tail.append(composeButton());
      root.append(widgetHead({ icon: 'ui/mail', label, trailing: tail }));

      const now = new Date();
      const locale = getLocale();
      if (size.w < 4) {
        root.append(stat());
        if (!messages.length) return;
        const list = el('div', 'mail-w-list');
        for (const m of messages) list.append(line(m));
        root.append(list);
        fitRows(list);
        return;
      }

      const list = el('div', 'mail-w-list');
      for (const m of messages) list.append(row(m, now, locale, big));
      const empty = !messages.length
        ? widgetEmpty({ icon: 'ui/mail', text: w('empty', null, 'No messages') })
        : null;
      if (big) {
        root.append(empty || list);
      } else {
        const split = el('div', 'mail-w-split');
        split.append(stat(), empty || list);
        root.append(split);
      }
      if (!empty) fitRows(list);
    }

    function tick() {
      clearTimeout(timer);
      void poll();
      timer = setTimeout(tick, POLL_MS);
    }

    const onAgent = (e) => {
      if ((e.detail || []).some((a) => /^mail_/.test(a?.action || ''))) void load();
    };
    const onConfig = () => void load();
    window.addEventListener('agent:actions', onAgent);
    window.addEventListener('mail-widget:config', onConfig);
    const off = ctx.onVisible((on) => { if (on) tick(); else clearTimeout(timer); });
    draw();
    void load().then(() => {
      if (alive && ctx.visible() && !timer) timer = setTimeout(tick, POLL_MS);
    });

    return {
      resize(next) { size = next; draw(); },
      unmount() {
        gen += 1;
        alive = false;
        clearTimeout(timer);
        timer = 0;
        off();
        window.removeEventListener('agent:actions', onAgent);
        window.removeEventListener('mail-widget:config', onConfig);
      },
    };
  },

  settings(ctx) {
    const verified = knownAccounts.filter((a) => a.verified);
    if (verified.length < 2) return [];
    const current = ctx.config.account || '';
    const pick = (account) => () => {
      ctx.setConfig({ account });
      window.dispatchEvent(new CustomEvent('mail-widget:config'));
    };
    return [
      { label: w('allAccounts', null, 'All accounts'), checked: !current, onClick: pick('') },
      ...verified.map((a) => ({ label: a.label || a.email || a.id, checked: current === a.id, onClick: pick(a.id) })),
    ];
  },
};

export default { inbox };
