import {
  searchBar, menuSurface, menuItem, confirmDialog, menuButton, element as h,
  toolButton, placePopover, button, emptyState, field, icon, iconButton, input,
  listReveal, modal, notify, select, toast, paneStack, promptDialog, autocomplete,
} from '../../ui/index.js';

/**
 * mail.js — the Mail plugin's window (IMAP/SMTP mail client).
 *
 * A mail surface backed by io-email routes (`/api/mail/*`): a folder rail and
 * the message list, plus a reader that opens beside the list when a message is
 * selected. The window bar follows the shared layout (ui-components.md,
 * Window layout): the account menu (the window's section choice), the search
 * over the downloaded mail, then the actions: New message first, the list
 * filters (unread only, starred only, conversations), Sync and the accounts.
 * The list starts with the rows (the selected folder in the rail says where
 * you are); they cascade in through the shared `listReveal()` motion. In a
 * narrow window or on a phone the list and the reader are a pane stack
 * (`paneStack`): the rail is a strip across the top, the list the floor, and
 * the open message slides in over it with the shared Back; its actions are
 * the reader's top bar. A compose modal and an account manager handle
 * sending and configuration; onboarding appears while no provider works yet.
 *
 * The plugin keeps every account's INBOX current on its own (one IMAP
 * session per account, IDLE or polling); the window learns about it through
 * `/api/mail/changes`, a cheap memory + local DB poll, and reloads the
 * folder when the version moves. The list can show only unread or starred
 * mail and fold conversations into one row; the reader stars, archives,
 * moves and deletes (to Trash). The compose is a small rich-text editor that
 * sends HTML plus a plain-text twin, starts with the account's signature,
 * quotes the original in a reply and autosaves a draft (local, then the
 * server's Drafts folder).
 *
 * AI wiring: `mail_*` tool outcomes arrive via `agent:actions`; the window
 * refreshes its account/status state.
 */

import { apiFetch } from '../../js/api.js';
import { t, tp } from '../../js/i18n.js';
import { externalLinkUrl, isKiosk, openUrl } from '../../js/linkRouter.js';
import { pickFiles, pluginForFile, openWithPlugin, revealInFiles, fileFromHome, SHINY_FILE_MIME } from '../../js/files.js';
import {
  forwardHtml, initialBody, parseAddresses, quoteHtml, safeHref, sanitizeHtml, signatureHtml,
  textToHtml, toPlainText, draftSnapshot,
} from './compose-html.js';
import {
  addressesIn, createAddressBook, currentToken, formatAddress, mergeSuggestions, replaceToken,
} from './recipients.js';
import { refreshPluginCatalog } from '../../js/activePlugins.js';

export const MAIL_PLUGIN = 'mail';

const PROVIDER_HELP = {
  gmail: {
    textKey: 'plugin.mail.provider.gmail.text',
    links: [
      { labelKey: 'plugin.mail.provider.gmail.imapLabel', href: 'https://support.google.com/mail/answer/7126229' },
      { labelKey: 'plugin.mail.provider.gmail.appPasswordLabel', href: 'https://myaccount.google.com/apppasswords' },
    ],
  },
  outlook: {
    textKey: 'plugin.mail.provider.outlook.text',
    links: [
      { labelKey: 'plugin.mail.provider.outlook.settingsLabel', href: 'https://support.microsoft.com/en-us/office/pop-imap-and-smtp-settings-for-outlook-com-d088b986-291d-42b8-9564-9c414e2aa040' },
    ],
  },
  yahoo: {
    textKey: 'plugin.mail.provider.yahoo.text',
    links: [
      { labelKey: 'plugin.mail.provider.yahoo.appPasswordsLabel', href: 'https://help.yahoo.com/kb/SLN4075.html' },
    ],
  },
  icloud: {
    textKey: 'plugin.mail.provider.icloud.text',
    links: [
      { labelKey: 'plugin.mail.provider.icloud.appPasswordsLabel', href: 'https://support.apple.com/en-us/102525' },
    ],
  },
  zoho: {
    textKey: 'plugin.mail.provider.zoho.text',
    links: [
      { labelKey: 'plugin.mail.provider.zoho.settingsLabel', href: 'https://www.zoho.com/mail/help/zoho-mail-apps.html' },
    ],
  },
  fastmail: {
    textKey: 'plugin.mail.provider.fastmail.text',
    links: [
      { labelKey: 'plugin.mail.provider.fastmail.settingsLabel', href: 'https://www.fastmail.com/help/technical/smtp.html' },
    ],
  },
  proton: {
    textKey: 'plugin.mail.provider.proton.text',
    links: [
      { labelKey: 'plugin.mail.provider.proton.bridgeLabel', href: 'https://proton.me/support/mail-bridge' },
    ],
  },
  custom: {
    textKey: 'plugin.mail.provider.custom.text',
    links: [],
  },
};

let tileEl = null;
/** The window bar's search over the downloaded mail. */
let searchEl = null;
/** The window bar's list filters: { unread, starred, threads } toggles. */
let filterBtns = null;
let barAccountBtn = null;
let barAccountLabel = null;
let bodyEl = null;
let footerEl = null;
let railHeadEl = null;
let foldersEl = null;
let shellEl = null;
let scrollEl = null;
let listEl = null;
let readerEl = null;
/** The reader's HTML-message frame, or null when the message is plain text. */
let readerFrameEl = null;
/** The reader's top row (`data-pane-bar`): the stack's Back lands at its
 *  start; the open message's actions follow. Built once per shell so it
 *  survives the reader's re-renders. */
let readerBarEl = null;
let readerActionBtns = null;
/** The pane stack over the shell — the list (floor) and the reader. */
let paneNav = null;
/** The draggable edges after the rail and the list (resizeHandle). */
let resizers = [];
let paneStacked = false;

let accounts = [];
let presets = [];
let configured = false;
let currentAccount = null;
let folders = [];
let currentFolder = 'INBOX';
let messages = [];
let messageTotal = 0;
let selectedMessageId = null;
let currentMessage = null;
let activeQuery = '';
/** List filter: 'all', 'unread' or 'flagged' (starred). */
let listFilter = 'all';
/** Conversation view: one row per thread. */
let threadView = readPref('threads') === '1';
/** Starred messages across the account's folders (the rail's Starred row). */
let starredCount = 0;
/** Folder roles from the server (SPECIAL-USE): archive, trash, drafts, sent, junk. */
let folderRoles = {};
/** The pseudo-folder of starred mail in every folder. */
const STARRED = 'starred';
let loadingMore = false;
// Bumped per openMessage so a slow fetch for message A can't overwrite the
// reader after the user clicked message B.
let openToken = 0;
let busy = false;
let searchTimer = null;
// Set when fresh rows arrive (a folder loaded, a search answered): the next
// renderMessages() plays the shared list cascade; selection re-renders don't.
let revealRows = false;

/* Account picker popup (body-level). */
let accountPopup = null;
let accountPopupOpen = false;

/* Compose + settings modals. */
let composeModal = null;
let settingsModal = null;
let settingsListEl = null;

// Compose field elements (built once; prefilled on reply/forward).
let composeFrom = null;
let composeTo = null;
let composeCc = null;
let composeBcc = null;
let composeSubject = null;
let composeBody = null;
/** Files attached to the open compose (`File` objects) and their chip row. */
let composeFiles = [];
let composeAttachList = null;
/** The open compose: what it answers or forwards, its draft and threading. */
let composeState = null;
let composeSaveTimer = null;
let composeSaving = Promise.resolve();
let composeTitleEl = null;
let moreMenu = null;

/* ── API ────────────────────────────────────────────────────── */

async function api(path, options = {}) {
  const res = await apiFetch(path, options);
  return res?.data ?? null;
}

function status() {
  return api('/api/mail/status');
}

function listFolders(accountId) {
  const q = accountId ? `?account=${encodeURIComponent(accountId)}` : '';
  return api(`/api/mail/folders${q}`);
}

function listMessages(accountId, folder, page = 0) {
  const q = new URLSearchParams({ folder });
  if (accountId) q.set('account', accountId);
  if (page) q.set('page', String(page));
  if (listFilter !== 'all') q.set('filter', listFilter);
  if (threadView) q.set('threads', '1');
  return api(`/api/mail/list?${q}`);
}

function post(path, body) {
  return api(path, { method: 'POST', body: JSON.stringify(body) });
}

function flagMessages(accountId, folder, ids, patch) {
  return post('/api/mail/flag', { account_id: accountId, folder, ids, ...patch });
}

function moveMessages(accountId, folder, ids, to) {
  return post('/api/mail/move', { account_id: accountId, folder, ids, to });
}

function archiveMessages(accountId, folder, ids) {
  return post('/api/mail/archive', { account_id: accountId, folder, ids });
}

function fetchThread(accountId, folder, id) {
  const q = new URLSearchParams({ folder, id });
  if (accountId) q.set('account', accountId);
  return api(`/api/mail/thread?${q}`);
}

function fetchChanges(since) {
  return api(`/api/mail/changes${since != null ? `?since=${since}` : ''}`);
}

function prepareReply(accountId, folder, id, mode) {
  const q = new URLSearchParams({ folder, id, mode });
  if (accountId) q.set('account', accountId);
  return api(`/api/mail/reply?${q}`);
}

function saveDraft(payload) {
  return post('/api/mail/drafts', payload);
}

function deleteDraft(id) {
  return api(`/api/mail/drafts/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

function openDraftMessage(accountId, folder, id) {
  return post('/api/mail/drafts/open', { account_id: accountId, folder, id });
}

function updateAccount(id, payload) {
  return api(`/api/mail/accounts/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) });
}

function searchMessages(accountId, query, folder) {
  const q = new URLSearchParams({ query });
  if (accountId) q.set('account', accountId);
  if (folder) q.set('folder', folder);
  return api(`/api/mail/search?${q}`);
}

function syncMail(accountId, folder) {
  return api('/api/mail/sync', {
    method: 'POST',
    body: JSON.stringify({ account: accountId, folder }),
  });
}

function fetchMessage(accountId, folder, id) {
  const q = new URLSearchParams({ folder, id });
  if (accountId) q.set('account', accountId);
  return api(`/api/mail/message?${q}`);
}

function markSeen(accountId, folder, ids, seen) {
  return api('/api/mail/flag', {
    method: 'POST',
    body: JSON.stringify({ account_id: accountId, folder, ids, seen }),
  });
}

/**
 * Send a message. With attachments the body is multipart: a `message` field
 * with the JSON payload plus one `file` per attached `File`.
 */
function sendMail(payload, files = []) {
  // Whom the user writes to ranks first among the seen addresses.
  seenAddresses.addAny([...(payload.to || []), ...(payload.cc || []), ...(payload.bcc || [])], 3);
  if (!files.length) {
    return api('/api/mail/send', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }
  const form = new FormData();
  form.append('message', JSON.stringify(payload));
  for (const file of files) form.append('file', file, file.name);
  return api('/api/mail/send', { method: 'POST', body: form });
}

function attachmentQuery(accountId, folder, id, index) {
  const q = new URLSearchParams({ folder, id, index: String(index) });
  if (accountId) q.set('account', accountId);
  return q;
}

/** One received attachment as a `File` (forwarding attaches it again). */
async function fetchAttachmentFile(accountId, folder, id, att, index) {
  const q = attachmentQuery(accountId, folder, id, index);
  const blob = await apiFetch(`/api/mail/attachment?${q}`, { responseType: 'blob' });
  return new File([blob], att.filename || 'attachment', { type: att.content_type || blob.type || '' });
}

/** Save a received attachment into the home (default Downloads). */
function saveAttachment(accountId, folder, id, index, dir = 'Downloads') {
  return api('/api/mail/attachment/save', {
    method: 'POST',
    body: JSON.stringify({ account_id: accountId, folder, id, index, dir }),
  });
}

function deleteMessages(accountId, folder, ids) {
  return post('/api/mail/delete', { account_id: accountId, folder, ids });
}

function createAccount(payload) {
  return api('/api/mail/accounts', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

function testAccount(payload) {
  return api('/api/mail/accounts/test', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

function deleteAccount(id) {
  return api(`/api/mail/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/* ── State helpers ──────────────────────────────────────────── */

function verifiedAccounts() {
  return accounts.filter((a) => a.verified);
}

function pickAccount() {
  if (currentAccount && accounts.some((a) => a.id === currentAccount.id)) return currentAccount;
  const verified = verifiedAccounts();
  currentAccount = verified[0] || accounts[0] || null;
  return currentAccount;
}

function currentFolderInfo() {
  if (currentFolder === STARRED) return { name: STARRED, total: starredCount, unread: 0 };
  return folders.find((folder) => folder.name === currentFolder) || null;
}

function readPref(key) {
  try { return window.localStorage?.getItem(`mail.${key}`) ?? null; } catch (_) { return null; }
}

function writePref(key, value) {
  try { window.localStorage?.setItem(`mail.${key}`, value); } catch (_) { /* private mode */ }
}

/** The folder a listed message lives in (the starred view spans folders). */
function folderOf(m) {
  return (m && m.folder) || currentFolder;
}

/** A row's key: UIDs are per folder, and the starred view mixes folders. */
function rowKey(m) {
  return `${folderOf(m)}\n${m.id}`;
}

function keyOf(folder, id) {
  return `${folder}\n${id}`;
}

function selectedRow() {
  return messages.find((m) => rowKey(m) === selectedMessageId) || null;
}

function isRole(folder, role) {
  return !!folder && folderRoles?.[role] === folder;
}

function isDraftsFolder(folder) {
  return isRole(folder, 'drafts') || /^(drafts?|bozze)$/i.test(String(folder || '').split(/[/.]/).pop());
}

function isTrashFolder(folder) {
  return isRole(folder, 'trash') || /^(trash|deleted( items| messages)?|bin|cestino)$/i.test(String(folder || '').split(/[/.]/).pop());
}

function folderIconName(name) {
  if (name === STARRED) return 'ui/star';
  if (isRole(name, 'sent')) return 'ui/send';
  if (isRole(name, 'drafts')) return 'ui/file';
  if (isRole(name, 'trash')) return 'ui/trash';
  if (isRole(name, 'archive')) return 'ui/archive';
  if (isRole(name, 'junk')) return 'ui/warning';
  if (/^inbox$/i.test(name)) return 'ui/mail';
  if (/^(sent|sent mail|sent items)$/i.test(name)) return 'ui/send';
  if (/^(drafts?|bozze)$/i.test(name)) return 'ui/file';
  if (/^(trash|deleted|bin|cestino)$/i.test(name)) return 'ui/trash';
  if (/^archive$/i.test(name)) return 'ui/archive';
  if (/^(junk|spam|posta indesiderata)$/i.test(name)) return 'ui/warning';
  return 'ui/folder';
}

function folderLabel(name) {
  if (name === STARRED) return t('plugin.mail.folder.starred', null, 'Starred');
  if (/^inbox$/i.test(name)) return t('plugin.mail.folder.inbox', null, 'Inbox');
  if (/^(sent|sent mail|sent items)$/i.test(name)) return t('plugin.mail.folder.sent', null, 'Sent');
  if (/^(drafts?|bozze)$/i.test(name)) return t('plugin.mail.folder.drafts', null, 'Drafts');
  if (/^(trash|deleted|bin|cestino)$/i.test(name)) return t('plugin.mail.folder.trash', null, 'Trash');
  if (/^archive$/i.test(name)) return t('plugin.mail.folder.archive', null, 'Archive');
  if (/^(junk|posta indesiderata)$/i.test(name)) return t('plugin.mail.folder.junk', null, 'Junk');
  if (/^spam$/i.test(name)) return t('plugin.mail.folder.spam', null, 'Spam');
  return name;
}

function messagesLabel(count) {
  return count
    ? tp('plugin.mail.folder.messages', count, { count })
    : t('plugin.mail.folder.noMessages', null, 'No messages');
}

function initialOf(value) {
  const text = String(value || '').trim();
  const match = text.match(/[\p{L}\p{N}]/u);
  return match ? match[0].toUpperCase() : '?';
}

function detailRow(label, value) {
  const row = h('div', 'mail-detail-row');
  row.append(h('span', 'mail-detail-key', label), h('span', 'mail-detail-val', value));
  return row;
}

/* ── Refresh pipeline ───────────────────────────────────────── */

async function refreshStatus({ keepFolder = false } = {}) {
  try {
    const s = await status();
    accounts = s?.accounts || [];
    presets = s?.presets || [];
    configured = !!s?.configured;
  } catch (e) {
    toast(e.message || t('plugin.mail.toast.statusFailed', null, 'Could not load mail status'), { type: 'error' });
    return;
  }
  render();
  if (pickAccount() && (configured || accounts.length)) {
    if (!keepFolder) {
      await loadFolders();
    } else {
      await loadFoldersAndMessages();
    }
  }
}

/** Pull new mail into the local cache, then reload the current folder. */
async function syncNow() {
  const account = pickAccount();
  if (!account) return;
  try {
    const r = await syncMail(account.id, currentFolder);
    toast(t('plugin.mail.toast.synced', { new: r?.new ?? 0, cached: r?.total ?? 0 }, 'Mail synced: {new} new, {cached} in total'), { type: 'info' });
  } catch (e) {
    toast(e.message || t('plugin.mail.toast.syncFailed', null, 'Mail sync failed'), { type: 'error' });
  }
  await refreshStatus({ keepFolder: true });
}

/** Forget the search (another folder, account or filter): the field empties
 *  with it, so it never shows words the list no longer answers. */
function clearSearch() {
  activeQuery = '';
  if (searchTimer) window.clearTimeout(searchTimer);
  searchTimer = null;
  if (searchEl?.input && searchEl.input.value) searchEl.input.value = '';
}

/** Debounced local search over the cached mail. */
function onSearch(query) {
  if (searchTimer) window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(async () => {
    const q = (query || '').trim();
    activeQuery = q;
    const account = pickAccount();
    if (!account) return;
    if (!q) {
      await loadMessages();
      return;
    }
    try {
      const r = await searchMessages(account.id, q, currentFolder);
      messages = r?.messages || [];
      messageTotal = messages.length;
      revealRows = true;
      renderMessages();
    } catch (e) {
      toast(e.message || t('plugin.mail.toast.searchFailed', null, 'Search failed'), { type: 'error' });
    }
  }, 300);
}

/** Keep what `/folders` answers: the list, the starred count, the roles. */
function takeFolders(r) {
  folders = r?.folders || [];
  starredCount = Number(r?.starred) || 0;
  folderRoles = r?.roles || {};
}

async function loadFolders() {
  const account = pickAccount();
  if (!account) return;
  try {
    const r = await listFolders(account.id);
    takeFolders(r);
    announceUnread();
    if (currentFolder !== STARRED && !folders.some((f) => f.name === currentFolder)) {
      currentFolder = folders.find((f) => /^inbox$/i.test(f.name))?.name || folders[0]?.name || 'INBOX';
      selectedMessageId = null;
      messages = [];
      resetReader();
    }
    messageTotal = 0;
    clearSearch();
    renderFolders();
    await loadMessages();
  } catch (e) {
    toast(e.message || t('plugin.mail.toast.foldersFailed', null, 'Could not load folders'), { type: 'error' });
  }
}

async function loadFoldersAndMessages() {
  const account = pickAccount();
  if (!account) return;
  try {
    const r = await listFolders(account.id);
    takeFolders(r);
    announceUnread();
    renderFolders();
  } catch (e) { /* folder refresh failure is non-fatal */ }
  await loadMessages();
}

/** Reload the current folder. `quiet` (a background change) keeps the rows
 *  still and leaves a search alone. */
async function loadMessages({ quiet = false } = {}) {
  const account = pickAccount();
  if (!account || busy) return;
  if (quiet && activeQuery) return;
  busy = true;
  if (activeQuery) clearSearch();
  else activeQuery = '';
  try {
    const r = await listMessages(account.id, currentFolder);
    const shown = quiet ? Math.max(0, messages.length - (r?.messages || []).length) : 0;
    messages = r?.messages || [];
    messageTotal = Number(r?.total) || messages.length;
    revealRows = !quiet;
    renderMessages();
    // A quiet reload keeps the extra pages the user had scrolled into.
    if (shown > 0) await loadMore(Math.ceil(shown / 60));
  } catch (e) {
    toast(e.message || t('plugin.mail.toast.messagesFailed', null, 'Could not load messages'), { type: 'error' });
  } finally {
    busy = false;
  }
}

/** The next page of the list, appended (scrolling near the end). */
async function loadMore(pages = 1) {
  const account = pickAccount();
  if (!account || loadingMore || activeQuery) return;
  loadingMore = true;
  try {
    for (let i = 0; i < pages && messages.length < messageTotal; i += 1) {
      const page = Math.floor(messages.length / 60);
      const r = await listMessages(account.id, currentFolder, page);
      const known = new Set(messages.map(rowKey));
      const more = (r?.messages || []).filter((m) => !known.has(rowKey(m)));
      if (!more.length) break;
      messages = messages.concat(more);
      messageTotal = Number(r?.total) || messageTotal;
    }
    renderMessages();
  } catch (_) { /* the next scroll retries */ } finally {
    loadingMore = false;
  }
}

async function openMessage(key) {
  const account = pickAccount();
  if (!account) return;
  const msg = messages.find((m) => rowKey(m) === key);
  const folder = msg ? folderOf(msg) : String(key).split('\n')[0];
  const id = msg ? msg.id : String(key).split('\n').slice(1).join('\n');
  // A message in the Drafts folder opens in the compose.
  if (isDraftsFolder(folder)) {
    try {
      const d = await openDraftMessage(account.id, folder, id);
      openCompose(composeFromDraft(d));
    } catch (e) {
      toast(e.message || t('plugin.mail.toast.draftFailed', null, 'Could not open the draft'), { type: 'error' });
    }
    return;
  }
  const token = ++openToken;
  selectedMessageId = key;
  currentMessage = null;
  renderMessages();
  if (!readerEl) return;
  clearReader();
  syncReaderActions();
  const loading = h('div', 'mail-reader-empty');
  loading.appendChild(emptyState({ icon: 'ui/mail', title: t('plugin.mail.empty.loading', null, 'Loading…') }));
  readerEl.appendChild(loading);
  try {
    const full = await fetchMessage(account.id, folder, id);
    if (token !== openToken) return; // a newer open won
    currentMessage = { ...full, id, folder };
    renderMessage(currentMessage);
    if (full && !full.seen) {
      void markSeen(account.id, folder, [id], true).catch(() => {});
      currentMessage.seen = true;
      if (msg) {
        msg.seen = true;
        if (msg.thread_unread) msg.thread_unread = Math.max(0, msg.thread_unread - 1);
      }
      const info = folders.find((f) => f.name === folder);
      if (info) info.unread = Math.max(0, (Number(info.unread) || 0) - 1);
      announceUnread();
      renderFolders();
      renderMessages();
    }
    // The conversation around it, oldest first.
    if (full?.thread_id && (threadView || (msg?.thread_count || 0) > 1)) {
      const r = await fetchThread(account.id, folder, id).catch(() => null);
      if (token !== openToken) return;
      const others = (r?.messages || []).filter((m) => !(String(m.id) === String(id) && (m.folder || folder) === folder)
        && !(m.message_id && m.message_id === full.message_id));
      if (others.length) renderThread(others, currentMessage);
    }
  } catch (e) {
    if (token !== openToken) return;
    currentMessage = null;
    clearReader();
    syncReaderActions();
    const failed = h('div', 'mail-reader-empty');
    failed.appendChild(emptyState({ icon: 'ui/warning', title: t('plugin.mail.empty.openFailed', null, 'Could not open message'), body: e.message }));
    readerEl.appendChild(failed);
  }
}

/* ── Rendering: window chrome ───────────────────────────────── */

function renderChrome() {
  if (!tileEl) return;
  const account = pickAccount();
  if (barAccountLabel) {
    barAccountLabel.textContent = account
      ? (account.label || account.email)
      : t('plugin.mail.bar.noAccount', null, 'No account');
  }
  if (barAccountBtn) barAccountBtn.setAttribute('aria-expanded', String(accountPopupOpen));
  // The search and the list filters only mean something over a mailbox.
  if (searchEl) searchEl.hidden = !configured;
  for (const b of Object.values(filterBtns || {})) b.hidden = !configured;
}

/** The home screen's badge: unread mail in the inbox (0 clears it). */
function announceUnread() {
  // With several accounts the change poll sums every inbox (badgeFrom).
  if (accounts.length > 1) return;
  const inbox = folders.find((f) => /^inbox$/i.test(String(f?.name || ''))) || currentFolderInfo();
  const count = Number(inbox?.unread) || 0;
  window.dispatchEvent(new CustomEvent('plugin:badge', { detail: { name: 'mail', count } }));
}

function renderRailHead() {
  if (!railHeadEl) return;
  const account = pickAccount();
  railHeadEl.textContent = '';
  // No title here: the account menu in the window bar already names the
  // mailbox (docs/core/ui-components.md, Window layout). The address stays.
  railHeadEl.append(
    h('p', 'mail-rail-sub', account
      ? account.email
      : t('plugin.mail.rail.sub', null, 'No account connected')),
  );
}

/** Near the end of the list the next page comes in. */
function onListScroll() {
  if (scrollEl && messages.length < messageTotal && !activeQuery
    && scrollEl.scrollTop + scrollEl.clientHeight > scrollEl.scrollHeight - 240) {
    void loadMore();
  }
}

/** The reader only takes room while a message is selected; while the panes
 *  are stacked it is the pane over the list. */
function syncReaderOpen() {
  shellEl?.classList.toggle('has-reader', !!selectedMessageId);
  if (!paneNav) return;
  if (selectedMessageId) {
    if (!paneNav.isOpen('reader')) paneNav.show('reader');
  } else {
    paneNav.reset();
  }
}

/** The stack changed: Back (Escape, the edge swipe) popped the reader, so
 *  the message closes; or the layout flipped — a message open while the
 *  window narrows slides its reader in. */
function onPaneChange({ id, stacked }) {
  const flipped = stacked !== paneStacked;
  paneStacked = stacked;
  if (!stacked) return;
  if (flipped) { syncReaderOpen(); return; }
  if (id !== 'reader' && selectedMessageId) closeReader();
}

/** The reader's top row: the open message's actions (icons on a phone,
 *  named by their labels) and, while wide, Close — Back covers it while
 *  the panes are stacked (tiles.css hides it there). */
function buildReaderBar() {
  const bar = h('div', 'mail-reader-actions');
  bar.dataset.paneBar = '';
  const reply = button({ icon: 'ui/reply', label: t('plugin.mail.reader.reply', null, 'Reply'), variant: 'ghost', size: 'sm', onClick: () => { if (currentMessage) void openReply(currentMessage, 'reply'); } });
  const forward = button({ icon: 'ui/forward', label: t('plugin.mail.reader.forward', null, 'Forward'), variant: 'ghost', size: 'sm', onClick: () => { if (currentMessage) void openReply(currentMessage, 'forward'); } });
  const archive = toolButton('ui/archive', t('plugin.mail.reader.archive', null, 'Archive'), () => { if (currentMessage) void archiveCurrent(currentMessage); });
  const remove = toolButton('ui/trash', t('plugin.mail.reader.delete', null, 'Delete'), () => { if (currentMessage) void deleteCurrent(currentMessage); });
  const star = toolButton('ui/star', t('plugin.mail.reader.star', null, 'Star'), () => { if (currentMessage) void toggleStar(currentMessage); }, { className: 'mail-star-btn' });
  const more = toolButton('ui/more', t('plugin.mail.reader.more', null, 'More actions'), () => { if (currentMessage) openMoreMenu(currentMessage, more); });
  more.setAttribute('aria-haspopup', 'menu');
  const close = toolButton('ui/close', t('plugin.mail.reader.close', null, 'Close message'), closeReader, { className: 'mail-reader-close' });
  bar.append(withArrow(reply), forward, archive, remove, star, more, close);
  // Named for when a narrow reader shows them as icons only.
  for (const b of [reply, forward]) b.title = b.getAttribute('aria-label') || '';
  readerActionBtns = { reply, forward, archive, remove, star, more };
  syncReaderActions();
  return bar;
}

/** The actions only work on an open message; the star shows its state. */
function syncReaderActions() {
  const on = !!currentMessage;
  for (const b of Object.values(readerActionBtns || {})) b.disabled = !on;
  const star = readerActionBtns?.star;
  if (star) {
    const flagged = !!currentMessage?.flagged;
    star.classList.toggle('is-on', flagged);
    star.setAttribute('aria-pressed', String(flagged));
    const label = flagged ? t('plugin.mail.reader.unstar', null, 'Remove star') : t('plugin.mail.reader.star', null, 'Star');
    star.setAttribute('aria-label', label);
    star.title = label;
  }
  const archive = readerActionBtns?.archive;
  if (archive && currentMessage) archive.disabled = isRole(currentMessage.folder, 'archive');
}

/* ── Message actions ────────────────────────────────────────── */

/** Every listed row that is this message (the starred view may show it too). */
function rowsOf(msg) {
  return messages.filter((m) => folderOf(m) === msg.folder && String(m.id) === String(msg.id));
}

/** Drop a message from the list (moved, archived, deleted) and close it. */
function dropFromList(msg) {
  const key = keyOf(msg.folder, msg.id);
  const before = messages.length;
  messages = messages.filter((m) => rowKey(m) !== key);
  messageTotal = Math.max(0, messageTotal - (before - messages.length));
  if (selectedMessageId === key) {
    selectedMessageId = null;
    openToken += 1;
    resetReader();
  }
  renderMessages();
}

async function toggleStar(msg) {
  const account = pickAccount();
  if (!account) return;
  const flagged = !msg.flagged;
  msg.flagged = flagged;
  for (const m of rowsOf(msg)) m.flagged = flagged;
  starredCount = Math.max(0, starredCount + (flagged ? 1 : -1));
  syncReaderActions();
  renderFolders();
  renderMessages();
  try {
    await flagMessages(account.id, msg.folder, [msg.id], { flagged });
    if (!flagged && currentFolder === STARRED) dropFromList(msg);
  } catch (e) {
    msg.flagged = !flagged;
    for (const m of rowsOf(msg)) m.flagged = !flagged;
    starredCount = Math.max(0, starredCount + (flagged ? -1 : 1));
    syncReaderActions();
    renderFolders();
    renderMessages();
    toast(e.message || t('plugin.mail.toast.actionFailed', null, 'That did not work'), { type: 'error' });
  }
}

async function markUnread(msg) {
  const account = pickAccount();
  if (!account) return;
  try {
    await flagMessages(account.id, msg.folder, [msg.id], { seen: false });
    for (const m of rowsOf(msg)) m.seen = false;
    const info = folders.find((f) => f.name === msg.folder);
    if (info) info.unread = (Number(info.unread) || 0) + 1;
    announceUnread();
    // Unread mail goes back to the list, as in every mail app.
    closeReader();
    renderFolders();
  } catch (e) {
    toast(e.message || t('plugin.mail.toast.actionFailed', null, 'That did not work'), { type: 'error' });
  }
}

async function archiveCurrent(msg) {
  const account = pickAccount();
  if (!account) return;
  try {
    await archiveMessages(account.id, msg.folder, [msg.id]);
    dropFromList(msg);
    toast(t('plugin.mail.toast.archived', null, 'Archived'), { type: 'info' });
    void loadFoldersQuiet();
  } catch (e) {
    toast(e.message || t('plugin.mail.toast.actionFailed', null, 'That did not work'), { type: 'error' });
  }
}

async function moveCurrent(msg, to) {
  const account = pickAccount();
  if (!account) return;
  try {
    await moveMessages(account.id, msg.folder, [msg.id], to);
    dropFromList(msg);
    toast(t('plugin.mail.toast.moved', { folder: folderLabel(to) }, 'Moved to {folder}'), { type: 'info' });
    void loadFoldersQuiet();
  } catch (e) {
    toast(e.message || t('plugin.mail.toast.actionFailed', null, 'That did not work'), { type: 'error' });
  }
}

/** The folder list again, without touching the message list. */
async function loadFoldersQuiet() {
  const account = pickAccount();
  if (!account) return;
  try {
    takeFolders(await listFolders(account.id));
    announceUnread();
    renderFolders();
  } catch (_) { /* the next change poll retries */ }
}

function closeMoreMenu() {
  if (!moreMenu) return;
  moreMenu.remove();
  moreMenu = null;
  document.removeEventListener('pointerdown', onMoreMenuOutside, true);
}

function onMoreMenuOutside(e) {
  if (moreMenu && !moreMenu.contains(e.target)) closeMoreMenu();
}

function actionItem(label, iconName, onClick, { danger = false, disabled = false } = {}) {
  const item = menuItem({ className: `mail-menu-item${danger ? ' is-danger' : ''}`, disabled, onClick: () => { closeMoreMenu(); onClick(); } });
  item.append(icon(iconName, { size: 15 }), h('span', null, label));
  return item;
}

/** The reader's overflow: reply all, mark unread, move to a folder. */
function openMoreMenu(msg, anchor) {
  closeMoreMenu();
  const menu = menuSurface({ className: 'mail-more-menu', onEscape: closeMoreMenu });
  menu.append(
    actionItem(t('plugin.mail.reader.replyAll', null, 'Reply all'), 'ui/reply', () => void openReply(msg, 'reply_all')),
    actionItem(t('plugin.mail.reader.markUnread', null, 'Mark unread'), 'ui/mail', () => void markUnread(msg)),
  );
  const targets = folders.filter((f) => f.name !== msg.folder);
  if (targets.length) {
    menu.appendChild(h('div', 'mail-menu-label', t('plugin.mail.reader.moveTo', null, 'Move to')));
    for (const f of sortFolders(targets)) {
      menu.appendChild(actionItem(folderLabel(f.name), folderIconName(f.name), () => void moveCurrent(msg, f.name)));
    }
  }
  menu.classList.remove('hidden');
  document.body.appendChild(menu);
  placePopover(menu, anchor);
  menu.focusFirst?.();
  moreMenu = menu;
  window.setTimeout(() => document.addEventListener('pointerdown', onMoreMenuOutside, true), 0);
}

/** Empty the reader but for its bar. */
function clearReader() {
  if (!readerEl) return;
  for (const node of [...readerEl.children]) if (node !== readerBarEl) node.remove();
}

function closeReader() {
  selectedMessageId = null;
  openToken += 1;
  resetReader();
  renderMessages();
}

function renderFooter() {
  if (!footerEl) return;
  footerEl.textContent = '';
  const count = messageTotal || messages.length;
  const account = pickAccount();
  footerEl.append(
    h('span', 'mail-footer-step', t(
      'plugin.mail.footer.step',
      { folder: folderLabel(currentFolder), messages: messagesLabel(count) },
      '{folder} · {messages}',
    )),
    h('span', 'mail-footer-note', t('plugin.mail.footer.note', null,
      'Stored on this computer and kept up to date.')),
  );
  const status = h('span', `mail-footer-status${account?.verified ? ' is-ok' : ''}`);
  status.append(
    h('span', 'mail-footer-dot'),
    h('span', null, !account
      ? t('plugin.mail.bar.noAccount', null, 'No account')
      : account.verified
        ? t('plugin.mail.status.connected', null, 'connected')
        : t('plugin.mail.status.notVerified', null, 'not verified')),
  );
  footerEl.appendChild(status);
}

/* ── Rendering: account menu ────────────────────────────────── */

function toggleAccountMenu() {
  if (accountPopupOpen) closeAccountMenu();
  else openAccountMenu();
}

function ensureAccountMenu() {
  if (accountPopup) return;
  accountPopup = menuSurface({ className: 'mail-account-menu', onEscape: closeAccountMenu });
  document.body.appendChild(accountPopup);
}

function closeAccountMenu() {
  if (!accountPopupOpen) return;
  accountPopupOpen = false;
  accountPopup?.classList.add('hidden');
  renderChrome();
  document.removeEventListener('pointerdown', onAccountMenuOutside, true);
}

function onAccountMenuOutside(e) {
  if (accountPopup && !accountPopup.contains(e.target)
    && barAccountBtn && !barAccountBtn.contains(e.target)) {
    closeAccountMenu();
  }
}

function openAccountMenu() {
  ensureAccountMenu();
  accountPopup.innerHTML = '';
  if (!accounts.length) {
    accountPopup.appendChild(h('div', 'mail-account-menu-empty', t('plugin.mail.menu.noAccounts', null, 'No accounts yet')));
  } else {
    for (const a of accounts) {
      const item = menuItem({ className: 'mail-account-menu-item' });
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      if (a.id === currentAccount?.id) item.classList.add('is-active');
      const avatar = h('span', 'mail-account-menu-avatar', initialOf(a.label || a.email));
      const copy = h('span', 'mail-account-menu-copy');
      copy.append(
        h('span', 'mail-account-menu-label', a.label || a.email),
        h('span', 'mail-account-menu-email', a.email),
      );
      const badgeText = a.verified
        ? t('plugin.mail.status.connected', null, 'connected')
        : t('plugin.mail.status.notVerified', null, 'not verified');
      const statusEl = h('span', `mail-account-row-badge${a.verified ? ' is-ok' : ''}`, badgeText);
      item.append(avatar, copy, statusEl);
      item.addEventListener('click', () => {
        closeAccountMenu();
        currentAccount = a;
        selectedMessageId = null;
        currentMessage = null;
        messages = [];
        messageTotal = 0;
        clearSearch();
        resetReader();
        renderChrome();
        renderMessages();
        void loadFolders();
      });
      accountPopup.appendChild(item);
    }
  }
  const foot = h('div', 'mail-account-menu-foot');
  const manage = button({ icon: 'ui/user', label: t('plugin.mail.toolbar.accounts', null, 'Mail accounts'), variant: 'ghost', size: 'sm', onClick: () => { closeAccountMenu(); openSettings(); } });
  manage.classList.add('ui-btn--icon');
  foot.appendChild(manage);
  accountPopup.appendChild(foot);

  accountPopup.classList.remove('hidden');
  placePopover(accountPopup, barAccountBtn);
  accountPopup.focusFirst();
  accountPopupOpen = true;
  renderChrome();
  document.addEventListener('pointerdown', onAccountMenuOutside, true);
}

/* ── Rendering: main surface ────────────────────────────────── */

function render() {
  if (!tileEl || !bodyEl) return;
  renderChrome();
  bodyEl.textContent = '';
  paneNav?.destroy();
  paneNav = null;
  for (const r of resizers) r.destroy();
  resizers = [];
  paneStacked = false;
  footerEl = h('footer', 'mail-footer');
  shellEl = null;
  scrollEl = null;
  listEl = null;

  if (!configured) {
    renderSetup(bodyEl);
    bodyEl.appendChild(footerEl);
    renderFooter();
    return;
  }

  const shell = h('div', 'mail-shell');
  shellEl = shell;

  const rail = h('nav', 'mail-rail');
  railHeadEl = h('div', 'mail-rail-head');
  foldersEl = h('div', 'mail-rail-list');
  const railFoot = h('div', 'mail-rail-foot');
  const manage = button({
    icon: 'ui/user',
    label: t('plugin.mail.toolbar.accounts', null, 'Mail accounts'),
    variant: 'ghost',
    size: 'sm',
    onClick: openSettings,
  });
  manage.classList.add('mail-rail-manage');
  railFoot.appendChild(withArrow(manage));
  rail.append(railHeadEl, foldersEl, railFoot);

  const stage = h('main', 'mail-stage');
  scrollEl = h('div', 'mail-scroll');
  scrollEl.addEventListener('scroll', onListScroll, { passive: true });
  listEl = h('div', 'mail-list');
  listEl.setAttribute('role', 'list');
  scrollEl.append(listEl);
  stage.appendChild(scrollEl);

  readerEl = h('aside', 'mail-reader');
  readerBarEl = buildReaderBar();
  readerEl.appendChild(readerBarEl);
  shell.append(rail, stage, readerEl);
  bodyEl.append(shell, footerEl);

  // The list and the reader are the panes; the rail is the strip above the
  // list while stacked. Picking a message slides the reader over the list
  // in a narrow window or on a phone; Back, Escape and the edge swipe pop it.
  paneNav = paneStack(shell, {
    panes: [{ id: 'stage', el: stage }, { id: 'reader', el: readerEl }],
    onChange: onPaneChange,
  });
  paneStacked = paneNav.isStacked();

  // Drag the rail's and the list's edges to resize them (kept per browser).
  // The list always leaves the reader room. Loaded on demand: a host older
  // than 0.5.0 has no resizeHandle, and its Mail simply keeps fixed columns.
  void import('../../ui/components/resize.js').then(({ resizeHandle }) => {
    if (shellEl !== shell || !resizeHandle) return;
    resizers = [
      resizeHandle({ root: shell, pane: rail, prop: '--mail-rail', min: 160, max: 420, key: 'mail.width.rail' }),
      resizeHandle({
        root: shell, pane: stage, prop: '--mail-list', min: 260, key: 'mail.width.list',
        max: (width) => width - rail.offsetWidth - 320,
      }),
    ];
  }).catch(() => {});

  if (currentMessage) renderMessage(currentMessage);
  else renderReaderEmpty();

  renderRailHead();
  renderFolders();
  renderMessages();
  renderFooter();
}

/** Editorial pill: a trailing arrow that nudges forward on hover. */
function withArrow(btn) {
  btn.classList.add('mail-pill');
  btn.appendChild(h('span', 'mail-pill-arrow', '\u2192'));
  btn.lastChild.setAttribute('aria-hidden', 'true');
  return btn;
}

function renderSetup(root) {
  const wrap = h('div', 'mail-onboarding');
  const inner = h('div', 'mail-onboarding-inner');
  const head = h('header', 'mail-step-head');
  const mark = h('span', 'mail-step-mark');
  mark.appendChild(icon('ui/mail', { size: 22 }));
  const copy = h('div', 'mail-step-copy');
  copy.append(
    h('span', 'mail-step-kicker', t('plugin.mail.setup.kicker', null, 'Setup')),
    h('h2', 'mail-step-title', accounts.length
      ? t('plugin.mail.setup.verifyTitle', null, 'Verify your mail account')
      : t('plugin.mail.setup.connectTitle', null, 'Connect your mail account')),
    h('p', 'mail-step-sub', accounts.length
      ? t('plugin.mail.setup.verifyBody', null, 'Your account is saved but the connection test hasn’t succeeded yet. Press Test connection below, or read the provider instructions at the bottom.')
      : t('plugin.mail.setup.connectBody', null, 'Choose your provider and add your account. Provider instructions appear at the bottom of the form and disappear once the account is verified.')),
  );
  head.append(mark, copy);
  inner.append(head, buildAccountForm({ onboarding: !accounts.length }));
  wrap.appendChild(inner);
  root.appendChild(wrap);
}

/** The add-account form: provider, credentials and optional custom servers. */
function buildAccountForm({ onboarding }) {
  const form = h('div', 'mail-form-card');
  form.appendChild(h('h4', 'mail-form-title', onboarding
    ? t('plugin.mail.form.addFirst', null, 'Add your first account')
    : t('plugin.mail.form.addAnother', null, 'Add another account')));

  const providerSel = select({
    // The providers and their servers are the plugin's (`mail.rs` PRESETS,
    // sent with /status): the same list the account setup checks against.
    options: presets.map((p) => ({ value: p.provider, label: p.label })),
    value: 'gmail',
  });
  const emailInput = input({ type: 'email', placeholder: t('plugin.mail.form.emailPlaceholder', null, 'you@example.com'), autocomplete: 'username' });
  const userInput = input({ type: 'text', placeholder: t('plugin.mail.form.usernamePlaceholder', null, 'Usually your full email'), autocomplete: 'username' });
  const passInput = input({ type: 'password', placeholder: t('plugin.mail.form.passwordPlaceholder', null, 'Password or app password'), autocomplete: 'current-password' });
  const imapHost = input({ placeholder: t('plugin.mail.form.imapHostPlaceholder', null, 'imap.example.com') });
  const imapPort = input({ type: 'number', value: '993', placeholder: '993' });
  const imapSec = select({ options: ['ssl', 'starttls', 'none'], value: 'ssl' });
  const smtpHost = input({ placeholder: t('plugin.mail.form.smtpHostPlaceholder', null, 'smtp.example.com') });
  const smtpPort = input({ type: 'number', value: '465', placeholder: '465' });
  const smtpSec = select({ options: ['ssl', 'starttls', 'none'], value: 'ssl' });

  providerSel.select.addEventListener('change', () => {
    const p = presets.find((x) => x.provider === providerSel.select.value);
    if (p) {
      emailInput.value = '';
      imapHost.value = p.imap_host;
      imapPort.value = String(p.imap_port);
      imapSec.select.value = p.imap_security;
      smtpHost.value = p.smtp_host;
      smtpPort.value = String(p.smtp_port);
      smtpSec.select.value = p.smtp_security;
    }
    updateHelp(providerSel.select.value);
  });

  const accountSection = h('section', 'mail-form-section');
  accountSection.appendChild(h('h5', 'mail-form-section-title', t('plugin.mail.form.section.account', null, 'Account')));
  const accountGrid = h('div', 'mail-form-grid');
  accountGrid.append(
    field({ label: t('plugin.mail.form.provider', null, 'Provider'), control: providerSel }),
    field({ label: t('plugin.mail.form.email', null, 'Email'), control: emailInput }),
    field({ label: t('plugin.mail.form.username', null, 'Username (optional)'), control: userInput }),
    field({ label: t('plugin.mail.form.password', null, 'Password'), control: passInput }),
  );
  accountSection.appendChild(accountGrid);
  form.appendChild(accountSection);

  const imapSection = h('section', 'mail-form-section');
  imapSection.appendChild(h('h5', 'mail-form-section-title', t('plugin.mail.form.section.imap', null, 'Incoming mail (IMAP)')));
  const imapGrid = h('div', 'mail-form-grid mail-form-grid--server');
  imapGrid.append(
    field({ label: t('plugin.mail.form.imapServer', null, 'IMAP server'), control: imapHost }),
    field({ label: t('plugin.mail.form.port', null, 'Port'), control: imapPort }),
    field({ label: t('plugin.mail.form.security', null, 'Security'), control: imapSec }),
  );
  imapSection.appendChild(imapGrid);
  form.appendChild(imapSection);

  const smtpSection = h('section', 'mail-form-section');
  smtpSection.appendChild(h('h5', 'mail-form-section-title', t('plugin.mail.form.section.smtp', null, 'Outgoing mail (SMTP)')));
  const smtpGrid = h('div', 'mail-form-grid mail-form-grid--server');
  smtpGrid.append(
    field({ label: t('plugin.mail.form.smtpServer', null, 'SMTP server'), control: smtpHost }),
    field({ label: t('plugin.mail.form.port', null, 'Port'), control: smtpPort }),
    field({ label: t('plugin.mail.form.security', null, 'Security'), control: smtpSec }),
  );
  smtpSection.appendChild(smtpGrid);
  form.appendChild(smtpSection);

  // Provider instructions live at the bottom and change with the selection.
  const helpEl = h('div', 'mail-provider-help');
  const helpIcon = h('span', 'mail-provider-help-icon');
  helpIcon.appendChild(icon('ui/info', { size: 16 }));
  const helpCopy = h('div', 'mail-provider-help-copy');
  helpEl.append(helpIcon, helpCopy);
  form.appendChild(helpEl);

  function updateHelp(provider) {
    const p = presets.find((x) => x.provider === provider);
    const helpText = PROVIDER_HELP[provider] || PROVIDER_HELP.custom;
    helpCopy.textContent = '';
    const label = h('strong', null, (p?.label || provider) + ': ');
    helpCopy.appendChild(label);
    helpCopy.appendChild(document.createTextNode(t(helpText.textKey) + ' '));
    for (const link of helpText.links || []) {
      const a = h('a', null, t(link.labelKey));
      a.href = link.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      helpCopy.appendChild(a);
      helpCopy.appendChild(document.createTextNode(' '));
    }
  }
  updateHelp(providerSel.select.value);

  const actions = h('div', 'mail-form-actions');
  const statusLine = h('span', 'mail-form-status');
  const testBtn = button({ icon: 'ui/refresh', label: t('plugin.mail.form.testConnection', null, 'Test connection'), variant: 'ghost', size: 'sm' });
  testBtn.setAttribute('aria-label', t('plugin.mail.form.testConnection', null, 'Test connection'));
  const addBtn = withArrow(button({ icon: 'ui/plus', label: t('plugin.mail.form.addAccount', null, 'Add account'), variant: 'primary', size: 'sm' }));
  addBtn.setAttribute('aria-label', t('plugin.mail.form.addAccount', null, 'Add account'));
  actions.append(statusLine, testBtn, addBtn);
  form.appendChild(actions);

  const collect = () => ({
    email: emailInput.value.trim(),
    provider: providerSel.select.value,
    username: userInput.value.trim() || undefined,
    password: passInput.value,
    imap_host: imapHost.value.trim() || undefined,
    imap_port: Number(imapPort.value) || undefined,
    imap_security: imapSec.select.value,
    smtp_host: smtpHost.value.trim() || undefined,
    smtp_port: Number(smtpPort.value) || undefined,
    smtp_security: smtpSec.select.value,
    test: false,
  });

  testBtn.addEventListener('click', async () => {
    testBtn.disabled = true;
    statusLine.textContent = t('plugin.mail.status.testing', null, 'Testing…');
    try {
      const r = await testAccount(collect());
      if (r?.ok) {
        statusLine.textContent = t('plugin.mail.status.connectedCheck', null, '✓ Connected');
        toast(t('plugin.mail.toast.connectionWorks', null, 'Connection works: provider configured'), { type: 'info' });
        await refreshStatus();
      } else {
        statusLine.textContent = `✗ ${r?.error || t('plugin.mail.status.connectionFailed', null, 'Connection failed')}`;
        toast(r?.error || t('plugin.mail.status.connectionFailed', null, 'Connection failed'), { type: 'error' });
      }
    } catch (e) {
      statusLine.textContent = `✗ ${e.message}`;
      toast(e.message, { type: 'error' });
    } finally {
      testBtn.disabled = false;
    }
  });

  addBtn.addEventListener('click', async () => {
    const payload = collect();
    payload.test = true;
    if (!payload.email || !payload.password) {
      toast(t('plugin.mail.toast.credentialsRequired', null, 'Email and password are required'), { type: 'error' });
      return;
    }
    addBtn.disabled = true;
    statusLine.textContent = t('plugin.mail.status.adding', null, 'Adding…');
    try {
      const created = await createAccount(payload);
      if (created?.verified) {
        toast(t('plugin.mail.toast.accountConnected', { email: created.email }, 'Account {email} connected'), { type: 'info' });
        await refreshStatus({ keepFolder: true });
      } else {
        statusLine.textContent = t('plugin.mail.status.addedUnverified', { error: created?.last_error || t('plugin.mail.status.testFailed', null, 'test failed') }, 'Added but not verified: {error}');
        toast(t('plugin.mail.toast.accountAddedUnverified', null, 'Account added, but the connection test failed: check the provider help'), { type: 'error' });
        await refreshStatus({ keepFolder: true });
      }
    } catch (e) {
      statusLine.textContent = `✗ ${e.message}`;
      toast(e.message, { type: 'error' });
    } finally {
      addBtn.disabled = false;
    }
  });

  return form;
}

/* ── Rendering: folders / messages / reader ─────────────────── */

/** The window bar's list filters: unread only, starred only, conversations.
 *  Icon toggles, built once with the bar; `syncFilterButtons` shows their state. */
function buildFilterButtons() {
  const toggle = (iconName, label, onClick) => toolButton(iconName, label, onClick, { className: 'mail-view-toggle' });
  filterBtns = {
    unread: toggle('ui/mail', t('plugin.mail.list.unreadOnly', null, 'Unread only'), () => setListFilter(listFilter === 'unread' ? 'all' : 'unread')),
    starred: toggle('ui/star', t('plugin.mail.list.starredOnly', null, 'Starred only'), () => setListFilter(listFilter === 'flagged' ? 'all' : 'flagged')),
    threads: toggle('ui/message-circle', t('plugin.mail.list.conversations', null, 'Conversations'), () => {
      threadView = !threadView;
      writePref('threads', threadView ? '1' : '0');
      syncFilterButtons();
      if (scrollEl) scrollEl.scrollTop = 0;
      void loadMessages();
    }),
  };
  syncFilterButtons();
  return Object.values(filterBtns);
}

function syncFilterButtons() {
  if (!filterBtns) return;
  const state = { unread: listFilter === 'unread', starred: listFilter === 'flagged', threads: threadView };
  for (const [key, b] of Object.entries(filterBtns)) {
    b.classList.toggle('is-on', state[key]);
    b.setAttribute('aria-pressed', String(state[key]));
  }
}

function setListFilter(filter) {
  listFilter = filter;
  syncFilterButtons();
  if (scrollEl) scrollEl.scrollTop = 0;
  void loadMessages();
}

/** Inbox first, then the special folders, then the rest by name. */
function sortFolders(list) {
  const rank = (n) => (/^inbox$/i.test(n) ? 0
    : isRole(n, 'drafts') || /^drafts$/i.test(n) ? 2
      : isRole(n, 'sent') || /^sent$/i.test(n) ? 3
        : isRole(n, 'archive') ? 4
          : isRole(n, 'junk') ? 5
            : isRole(n, 'trash') || /^trash$/i.test(n) ? 6 : 7);
  return [...list].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}

function renderFolders() {
  if (!foldersEl) return;
  foldersEl.textContent = '';
  const sorted = sortFolders(folders);
  if (!sorted.length) {
    foldersEl.appendChild(h('div', 'mail-rail-empty', t('plugin.mail.folder.none', null, 'No folders')));
  } else {
    // Starred mail of every folder sits right under the Inbox.
    const at = sorted.findIndex((f) => !/^inbox$/i.test(f.name));
    sorted.splice(at < 0 ? sorted.length : at, 0, { name: STARRED, total: starredCount, unread: 0, starred: starredCount });
  }
  for (const f of sorted) {
    const item = h('button', 'mail-folder');
    item.type = 'button';
    const active = f.name === currentFolder;
    item.classList.toggle('is-active', active);
    if (active) item.setAttribute('aria-current', 'page');
    item.title = `${folderLabel(f.name)} · ${messagesLabel(Number(f.total) || 0)}`;
    const glyph = h('span', 'mail-folder-icon');
    glyph.appendChild(icon(folderIconName(f.name), { size: 15 }));
    item.append(glyph, h('span', 'mail-folder-label', folderLabel(f.name)));
    const unread = Number(f.unread) || 0;
    const count = f.name === STARRED ? (Number(f.starred) || 0) : unread;
    item.appendChild(h('span', 'mail-folder-count', count > 0 ? String(count) : ''));
    item.addEventListener('click', () => {
      if (currentFolder === f.name) return;
      currentFolder = f.name;
      selectedMessageId = null;
      currentMessage = null;
      messages = [];
      messageTotal = 0;
      clearSearch();
      resetReader();
      if (scrollEl) scrollEl.scrollTop = 0;
      renderFolders();
      renderMessages();
      void loadMessages();
    });
    foldersEl.appendChild(item);
  }
  renderRailHead();
  renderChrome();
  renderFooter();
}

function renderMessages() {
  for (const m of messages) {
    if (Array.isArray(m.from_addresses) && m.from_addresses.length) seenAddresses.addAny(m.from_addresses);
    else if (m.from) seenAddresses.addAny(m.from);
  }
  if (!listEl) return;
  if (selectedMessageId && !messages.some((m) => rowKey(m) === selectedMessageId)) {
    selectedMessageId = null;
    currentMessage = null;
    resetReader();
  }
  listEl.textContent = '';
  if (!messages.length) {
    const body = activeQuery
      ? t('plugin.mail.empty.noSearchResults', { query: activeQuery }, 'No messages match “{query}”.')
      : listFilter === 'unread'
        ? t('plugin.mail.empty.noUnread', null, 'No unread mail here.')
        : listFilter === 'flagged'
          ? t('plugin.mail.empty.noStarred', null, 'No starred mail here.')
          : t('plugin.mail.empty.nothingIn', { folder: folderLabel(currentFolder) }, 'Nothing in {folder}.');
    listEl.appendChild(emptyState({
      icon: 'ui/mail',
      title: t('plugin.mail.empty.noMessages', null, 'No messages'),
      body,
    }));
  } else {
    const rows = [];
    for (const m of messages) {
      const item = h('button', 'mail-row');
      item.type = 'button';
      const key = rowKey(m);
      item.dataset.id = m.id;
      item.setAttribute('role', 'listitem');
      if (key === selectedMessageId) {
        item.classList.add('is-active');
        item.setAttribute('aria-current', 'true');
      }
      const unread = !m.seen || (Number(m.thread_unread) || 0) > 0;
      if (unread) item.classList.add('is-unread');
      const subject = h('span', 'mail-row-subject');
      subject.append(
        h('b', null, m.subject || t('plugin.mail.list.noSubject', null, '(no subject)')),
        h('span', 'mail-row-preview', m.snippet || ''),
      );
      const from = h('span', 'mail-row-from', m.from || m.from_addresses?.[0]?.email || t('plugin.mail.list.unknownSender', null, 'Unknown'));
      const count = Number(m.thread_count) || 0;
      if (count > 1) {
        const badge = h('span', 'mail-row-thread', String(count));
        badge.title = t('plugin.mail.list.inConversation', { count }, 'Messages in this conversation: {count}');
        from.appendChild(badge);
      }
      const time = h('span', 'mail-row-time');
      if (m.flagged || m.thread_flagged) {
        const star = h('span', 'mail-row-star');
        star.appendChild(icon('ui/star', { size: 12 }));
        star.title = t('plugin.mail.list.starred', null, 'Starred');
        time.appendChild(star);
      }
      if (m.has_attachment) time.appendChild(icon('ui/file', { size: 12 }));
      time.appendChild(document.createTextNode(fmtWhen(m.date)));
      item.append(h('span', 'mail-row-dot'), from, subject, time);
      item.addEventListener('click', () => void openMessage(key));
      listEl.appendChild(item);
      rows.push(item);
    }
    if (revealRows) void listReveal(rows);
  }
  revealRows = false;
  syncReaderOpen();
  renderChrome();
  renderFooter();
}

function renderReaderEmpty() {
  if (!readerEl) return;
  clearReader();
  syncReaderActions();
  const wrap = h('div', 'mail-reader-empty');
  wrap.appendChild(emptyState({
    icon: 'ui/mail',
    title: t('plugin.mail.empty.selectTitle', null, 'Select a message'),
    body: t('plugin.mail.empty.selectBody', null, 'Pick a message to read it here.'),
  }));
  readerEl.appendChild(wrap);
}

function resetReader() {
  currentMessage = null;
  renderReaderEmpty();
  syncReaderOpen();
}

function renderMessage(msg) {
  if (!readerEl) return;
  clearReader();
  const from = (msg.from || []).join(', ');
  const to = (msg.to || []).join(', ');
  seenAddresses.addAny([...(msg.from || []), ...(msg.to || []), ...(msg.cc || [])]);

  const head = h('header', 'mail-reader-head');
  head.dataset.contentTitle = '';
  head.append(
    h('span', 'mail-eyebrow', t('plugin.mail.reader.eyebrow', null, 'Message')),
    h('h2', 'mail-reader-subject', msg.subject || t('plugin.mail.list.noSubject', null, '(no subject)')),
    h('p', 'mail-reader-sub', [from || '-', msg.date ? fmtWhen(msg.date) : ''].filter(Boolean).join(' · ')),
  );

  const details = h('div', 'mail-reader-details');
  details.append(
    detailRow(t('plugin.mail.reader.fromLabel', null, 'From'), from || '-'),
    detailRow(t('plugin.mail.reader.toLabel', null, 'To'), to || '-'),
  );
  if (msg.date) details.appendChild(detailRow(t('plugin.mail.reader.dateLabel', null, 'Date'), fmtDate(msg.date)));

  readerEl.append(head, details);
  syncReaderActions();

  const content = h('div', 'mail-reader-content');
  const hasHtml = !!msg.html && msg.html.trim();
  readerFrameEl = null;
  if (hasHtml) {
    const frame = document.createElement('iframe');
    // In the kiosk the frame gets the click bridge (`mailFrameDocument`) so a
    // link opens in the browser plugin instead of loading in this pane; in a
    // normal browser the raw message renders exactly as before.
    const kiosk = isKiosk();
    frame.sandbox = kiosk ? 'allow-scripts' : '';
    frame.srcdoc = kiosk ? mailFrameDocument(msg.html) : msg.html;
    content.appendChild(frame);
    readerFrameEl = frame;
  } else {
    content.appendChild(h('div', 'mail-reader-body', msg.text || t('plugin.mail.reader.emptyBody', null, '(empty message)')));
  }
  readerEl.appendChild(content);

  if (msg.attachments && msg.attachments.length) {
    const atts = h('div', 'mail-attachments');
    const account = pickAccount();
    const folder = msg.folder || currentFolder;
    msg.attachments.forEach((att, position) => {
      const index = Number.isInteger(att.index) ? att.index : position;
      const name = att.filename || t('plugin.mail.reader.attachment', null, 'attachment');
      const chip = h('span', 'mail-attachment');
      const label = h('span', 'mail-attachment-label', [name, att.size ? ` · ${fmtSize(att.size)}` : ''].join(''));
      const openBtn = iconButton({
        icon: 'ui/eye',
        label: t('plugin.mail.reader.openAttachment', null, 'Open'),
        size: 'sm',
        onClick: () => void openAttachment(account, folder, msg.id, index, name),
      });
      const saveBtn = iconButton({
        icon: 'ui/download',
        label: t('plugin.mail.reader.saveAttachment', null, 'Save to Downloads'),
        size: 'sm',
        onClick: () => void saveAttachmentToFiles(account, folder, msg.id, index),
      });
      chip.append(icon('ui/file', { size: 14 }), label, openBtn, saveBtn);
      atts.appendChild(chip);
    });
    readerEl.appendChild(atts);
  }
}

/**
 * The rest of the conversation above the open message: one folded entry per
 * message (sender and date), opened in place to read its text.
 */
function renderThread(others, current) {
  if (!readerEl || currentMessage !== current) return;
  readerEl.querySelector('.mail-thread')?.remove();
  const wrap = h('section', 'mail-thread');
  wrap.appendChild(h('span', 'mail-eyebrow', t('plugin.mail.reader.conversation', { count: others.length + 1 }, 'Conversation · {count}')));
  for (const m of others) {
    const item = h('details', 'mail-thread-item');
    const summary = h('summary', 'mail-thread-summary');
    const from = Array.isArray(m.from) ? m.from.join(', ') : String(m.from || '');
    summary.append(
      h('span', 'mail-thread-from', from || t('plugin.mail.list.unknownSender', null, 'Unknown')),
      h('span', 'mail-thread-when', fmtWhen(m.date)),
    );
    const text = String(m.text || '').trim();
    item.append(summary, h('div', 'mail-thread-body', text || t('plugin.mail.reader.emptyBody', null, '(empty message)')));
    wrap.appendChild(item);
  }
  const details = readerEl.querySelector('.mail-reader-details');
  if (details) details.after(wrap);
  else readerEl.appendChild(wrap);
}

/** Save an attachment into Downloads and say where it went. */
async function saveAttachmentToFiles(account, folder, id, index) {
  try {
    const res = await saveAttachment(account?.id, folder, id, index);
    window.dispatchEvent(new CustomEvent('files:changed', { detail: { dir: res?.dir, path: res?.path } }));
    toast(t('plugin.mail.toast.attachmentSaved', { path: res?.path || '' }, 'Saved to {path}'), { type: 'ok' });
    return res;
  } catch (e) {
    toast(e.message || t('plugin.mail.toast.attachmentFailed', null, 'Could not get the attachment'), { type: 'error' });
    return null;
  }
}

/**
 * Open an attachment: saved into Downloads first (the desktop's apps open
 * home files), then handed to the app that owns its type — or revealed in
 * Files when none does.
 */
async function openAttachment(account, folder, id, index, name) {
  const res = await saveAttachmentToFiles(account, folder, id, index);
  if (!res?.path) return;
  const plugin = pluginForFile(res.name || name);
  if (plugin && await openWithPlugin({ plugin, path: res.path, name: res.name || name })) return;
  revealInFiles(res.dir || 'Downloads');
}

/* ── Reader frame links ─────────────────────────────────────── */

/**
 * The click bridge for the reader's HTML frame.
 *
 * The frame cannot reach the app (that is the point of the sandbox), so a link
 * in an HTML mail would otherwise load inside the pane, not in the browser. The
 * email's own script would be the easy bridge, but mail HTML is attacker
 * content: every script tag, inline handler and non-navigable href is stripped
 * first, so the frame still runs nothing but the bridge — and it never gains
 * `allow-same-origin`, `allow-popups`, `allow-forms` or `allow-top-navigation`.
 */
const LINK_BRIDGE_SRC = `document.addEventListener('click', (e) => {
  const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
  if (!a) return;
  e.preventDefault();
  parent.postMessage({ type: 'mail:open-link', url: a.href }, '*');
}, true);`;

function mailFrameDocument(html) {
  const doc = new DOMParser().parseFromString(String(html ?? ''), 'text/html');
  for (const el of doc.querySelectorAll('script, iframe, object, embed')) el.remove();
  for (const el of doc.querySelectorAll('*')) {
    for (const attr of Array.from(el.attributes)) {
      if (attr.name.toLowerCase().startsWith('on')) el.removeAttribute(attr.name);
    }
  }
  for (const a of doc.querySelectorAll('a[href]')) {
    if (!/^(https?:|mailto:|#|\/)/i.test((a.getAttribute('href') || '').trim())) {
      a.removeAttribute('href');
    }
  }
  const bridge = doc.createElement('script');
  bridge.textContent = LINK_BRIDGE_SRC;
  doc.body.appendChild(bridge);
  return doc.documentElement.outerHTML;
}

/** A link was clicked in the reader's sandboxed frame (see above). */
function onReaderFrameMessage(event) {
  if (!readerFrameEl || event.source !== readerFrameEl.contentWindow) return;
  const data = event.data;
  if (!data || typeof data !== 'object' || data.type !== 'mail:open-link') return;
  const url = externalLinkUrl(String(data.url || ''));
  if (url) void openUrl(url);
}

/* ── Compose ────────────────────────────────────────────────── */

/** Formatting commands of the compose toolbar (and the signature editor). */
function formatToolbar(editor, { full = true } = {}) {
  const bar = h('div', 'mail-format-bar');
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', t('plugin.mail.compose.formatting', null, 'Formatting'));
  const run = (cmd, value = null) => {
    editor.focus();
    document.execCommand(cmd, false, value);
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const tool = (iconName, label, onClick) => {
    const b = toolButton(iconName, label, onClick);
    // Keep the editor's selection while pressing a tool.
    b.addEventListener('mousedown', (e) => e.preventDefault());
    return b;
  };
  bar.append(
    tool('ui/bold', t('plugin.mail.compose.bold', null, 'Bold'), () => run('bold')),
    tool('ui/italic', t('plugin.mail.compose.italic', null, 'Italic'), () => run('italic')),
    tool('ui/underline', t('plugin.mail.compose.underline', null, 'Underline'), () => run('underline')),
  );
  if (full) {
    bar.append(
      tool('ui/list', t('plugin.mail.compose.bulletList', null, 'Bulleted list'), () => run('insertUnorderedList')),
      tool('ui/list-ordered', t('plugin.mail.compose.numberedList', null, 'Numbered list'), () => run('insertOrderedList')),
      tool('ui/indent', t('plugin.mail.compose.quote', null, 'Quote'), () => toggleQuote(editor)),
    );
  }
  bar.append(
    tool('ui/link', t('plugin.mail.compose.link', null, 'Link'), () => void insertLink(editor)),
    tool('ui/clear-format', t('plugin.mail.compose.clearFormat', null, 'Clear formatting'), () => { run('removeFormat'); run('unlink'); }),
  );
  return bar;
}

/** Wrap the current block in a quote, or take it out of one. */
function toggleQuote(editor) {
  editor.focus();
  const sel = window.getSelection();
  let node = sel?.anchorNode || null;
  while (node && node !== editor && node.nodeName !== 'BLOCKQUOTE') node = node.parentNode;
  if (node && node !== editor && node.nodeName === 'BLOCKQUOTE') {
    const parent = node.parentNode;
    while (node.firstChild) parent.insertBefore(node.firstChild, node);
    node.remove();
  } else {
    document.execCommand('formatBlock', false, 'blockquote');
  }
  editor.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Ask for an address and link the selection (or insert the address). */
async function insertLink(editor) {
  const sel = window.getSelection();
  const range = sel && sel.rangeCount && editor.contains(sel.anchorNode) ? sel.getRangeAt(0).cloneRange() : null;
  const typed = await promptDialog(t('plugin.mail.compose.linkPrompt', null, 'Link address'), 'https://');
  const href = safeHref(typed);
  if (!href) return;
  editor.focus();
  if (range) {
    sel.removeAllRanges();
    sel.addRange(range);
  }
  if (range && !range.collapsed) document.execCommand('createLink', false, href);
  else document.execCommand('insertHTML', false, `<a href="${href.replace(/"/g, '&quot;')}">${href.replace(/</g, '&lt;')}</a>`);
  editor.dispatchEvent(new Event('input', { bubbles: true }));
}

/** A contenteditable that keeps pasted content to the compose vocabulary. */
function richEditor({ className, placeholder }) {
  const editor = h('div', className);
  editor.contentEditable = 'true';
  editor.tabIndex = 0;
  editor.setAttribute('role', 'textbox');
  editor.setAttribute('aria-multiline', 'true');
  if (placeholder) {
    editor.setAttribute('aria-label', placeholder);
    editor.dataset.placeholder = placeholder;
  }
  editor.addEventListener('paste', (e) => {
    const html = e.clipboardData?.getData('text/html');
    const text = e.clipboardData?.getData('text/plain');
    if (!html && !text) return; // files: the drop/attach path
    e.preventDefault();
    if (html) document.execCommand('insertHTML', false, sanitizeHtml(html));
    else document.execCommand('insertText', false, text);
  });
  return editor;
}

/** The account's signature as the compose's starting block. */
function accountSignature(account, prepared = null) {
  const text = prepared?.signature_text ?? account?.signature_text ?? '';
  const html = prepared?.signature_html ?? account?.signature_html ?? '';
  return signatureHtml(text, html);
}

/* ── Recipient suggestions ─────────────────────────────────── */

/** Addresses seen in this window (list rows, opened and sent mail). */
const seenAddresses = createAddressBook();
/** Contacts answered with an error: leave it alone for a minute. */
let contactsDownUntil = 0;

/** Contacts' search, when that plugin is installed; silent otherwise. */
async function contactSuggestions(query) {
  if (Date.now() < contactsDownUntil) return [];
  try {
    const catalog = await refreshPluginCatalog();
    if (!catalog.some((p) => p?.name === 'contacts')) return [];
    const qs = new URLSearchParams({ q: query, limit: '8' });
    const r = await apiFetch(`/api/contacts/search?${qs}`, { authRedirect: false });
    return Array.isArray(r?.data?.results) ? r.data.results : [];
  } catch (_) {
    contactsDownUntil = Date.now() + 60_000;
    return [];
  }
}

/** To/Cc/Bcc complete the address being typed from Contacts and seen mail;
 *  a pick replaces it with `Name <email>, `. */
function wireRecipients(el) {
  const caret = () => el.selectionStart ?? el.value.length;
  autocomplete(el, {
    label: t('plugin.mail.compose.suggestions', null, 'Suggested recipients'),
    query: () => currentToken(el.value, caret()).text,
    source: async (q) => mergeSuggestions(await contactSuggestions(q), seenAddresses.search(q, 8), {
      exclude: addressesIn(el.value),
      limit: 8,
    }),
    render: (s) => ({
      title: s.name || s.email,
      sub: s.name ? s.email : '',
      avatar: { name: s.name || s.email, src: s.photo },
    }),
    onPick: (s) => {
      const next = replaceToken(el.value, caret(), formatAddress(s));
      el.value = next.value;
      try { el.setSelectionRange(next.caret, next.caret); } catch (_) { /* not focusable yet */ }
      scheduleDraftSave();
    },
  });
}

function composeFields() {
  return {
    to: composeTo?.value || '',
    cc: composeCc?.value || '',
    bcc: composeBcc?.value || '',
    subject: composeSubject?.value || '',
    text: composeBody ? toPlainText(composeBody) : '',
  };
}

function scheduleDraftSave() {
  if (!composeState || composeState.done) return;
  if (composeSaveTimer) window.clearTimeout(composeSaveTimer);
  composeSaveTimer = window.setTimeout(() => { composeSaveTimer = null; void saveComposeDraft(); }, 2000);
}

/** Save the open compose as a draft (local now, the server's Drafts later
 *  or at once with `flush`). Nothing is saved while it is untouched. */
function saveComposeDraft({ flush = false } = {}) {
  const state = composeState;
  if (!state) return composeSaving;
  const fields = composeFields();
  const snapshot = draftSnapshot(fields);
  if (!state.draftId && snapshot === state.baseline) return composeSaving;
  if (snapshot === state.savedSnapshot && !flush) return composeSaving;
  const account = pickAccount();
  const html = composeBody ? sanitizeHtml(composeBody.innerHTML) : '';
  composeSaving = composeSaving.then(async () => {
    try {
      const d = await saveDraft({
        id: state.draftId || undefined,
        account_id: account?.id,
        to: parseAddresses(fields.to),
        cc: parseAddresses(fields.cc),
        bcc: parseAddresses(fields.bcc),
        subject: fields.subject.trim(),
        body: fields.text,
        html,
        in_reply_to: state.inReplyTo || undefined,
        references: state.references || [],
        reply_folder: state.replyRef?.folder,
        reply_uid: state.replyRef?.id,
        flush,
      });
      if (d?.id) state.draftId = d.id;
      state.savedSnapshot = snapshot;
    } catch (_) { /* the next keystroke retries */ }
  });
  return composeSaving;
}

/** The compose closed without sending: keep what was typed as a draft. */
function onComposeClosed() {
  if (composeSaveTimer) window.clearTimeout(composeSaveTimer);
  composeSaveTimer = null;
  const state = composeState;
  if (!state || state.done) return;
  state.done = true;
  const before = state.draftId;
  void saveComposeDraft({ flush: true }).then(() => {
    if (state.draftId && (state.draftId !== before || state.savedSnapshot)) {
      toast(t('plugin.mail.toast.draftSaved', null, 'Saved to Drafts'), { type: 'info' });
    }
  });
}

/** Compose prefill from a stored draft. */
function composeFromDraft(d) {
  const list = (v) => (Array.isArray(v) ? v.join(', ') : '');
  return {
    to: list(d?.to),
    cc: list(d?.cc),
    bcc: list(d?.bcc),
    subject: d?.subject || '',
    html: (d?.html && d.html.trim()) ? sanitizeHtml(d.html) : (textToHtml(d?.body || '') || '<p><br></p>'),
    draftId: d?.id || null,
    inReplyTo: d?.in_reply_to || '',
    references: d?.references || [],
    replyRef: d?.reply_folder && d?.reply_uid ? { folder: d.reply_folder, id: d.reply_uid } : null,
    noSignature: true,
  };
}

function openCompose(prefill = {}) {
  if (!pickAccount()) {
    toast(t('plugin.mail.toast.addAccountFirst', null, 'Add and verify a mail account first'), { type: 'error' });
    return;
  }
  // Another compose still open: keep it as a draft first.
  if (composeModal?.isOpen()) composeModal.close();
  if (!composeModal) {
    composeTo = input({ placeholder: t('plugin.mail.compose.toPlaceholder', null, 'recipient@example.com') });
    composeCc = input({ placeholder: t('plugin.mail.compose.ccPlaceholder', null, 'cc@example.com') });
    composeBcc = input({ placeholder: t('plugin.mail.compose.bccPlaceholder', null, 'bcc@example.com') });
    composeSubject = input({ placeholder: t('plugin.mail.compose.subject', null, 'Subject') });
    composeBody = richEditor({ className: 'mail-compose-editor', placeholder: t('plugin.mail.compose.bodyPlaceholder', null, 'Write your message…') });
    composeFrom = h('span', 'mail-compose-from', t('plugin.mail.compose.from', { email: '' }, 'From: {email}'));

    const addressGrid = h('div', 'mail-compose-grid');
    addressGrid.append(
      field({ label: t('plugin.mail.compose.to', null, 'To'), control: composeTo }),
      field({ label: t('plugin.mail.compose.cc', null, 'Cc'), control: composeCc }),
      field({ label: t('plugin.mail.compose.bcc', null, 'Bcc'), control: composeBcc }),
    );
    for (const el of [composeTo, composeCc, composeBcc, composeSubject, composeBody]) {
      el.addEventListener('input', scheduleDraftSave);
    }
    for (const el of [composeTo, composeCc, composeBcc]) wireRecipients(el);

    const bodyWrap = h('div', 'mail-compose-message');
    bodyWrap.append(formatToolbar(composeBody), composeBody);

    composeAttachList = h('div', 'mail-attachments mail-compose-attachments');
    const actions = h('div', 'mail-compose-actions');
    const sendBtn = withArrow(button({ icon: 'ui/send', label: t('plugin.mail.compose.send', null, 'Send'), variant: 'primary', size: 'sm' }));
    const attachBtn = toolButton('ui/upload', t('plugin.mail.compose.attach', null, 'Attach files…'), async () => {
      const files = await pickFiles({ multiple: true });
      addComposeFiles(files);
    });
    const discardBtn = toolButton('ui/trash', t('plugin.mail.compose.discard', null, 'Discard'), () => void discardCompose());
    actions.append(discardBtn, attachBtn, sendBtn);
    // Files dragged in from the Files window (home paths) or from outside.
    composeBody.addEventListener('dragover', (e) => {
      const types = [...(e.dataTransfer?.types || [])];
      if (types.includes(SHINY_FILE_MIME) || types.includes('Files')) e.preventDefault();
    });
    composeBody.addEventListener('drop', async (e) => {
      const dt = e.dataTransfer;
      if (!dt) return;
      const shiny = dt.getData(SHINY_FILE_MIME);
      if (shiny) {
        e.preventDefault();
        try {
          const { path, name } = JSON.parse(shiny);
          addComposeFiles([await fileFromHome(path, name)]);
        } catch (_) { /* not a file payload */ }
        return;
      }
      if (dt.files?.length) {
        e.preventDefault();
        addComposeFiles([...dt.files]);
      }
    });
    // Ctrl+Enter sends, as in most mail apps.
    composeBody.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendBtn.click(); }
    });

    composeModal = modal({
      title: t('plugin.mail.compose.title', null, 'New message'),
      wide: true,
      onClose: onComposeClosed,
      body: [
        composeFrom,
        addressGrid,
        field({ label: t('plugin.mail.compose.subject', null, 'Subject'), control: composeSubject }),
        bodyWrap,
        composeAttachList,
        actions,
      ],
    });
    composeTitleEl = composeModal.el?.querySelector?.('.ui-title') || null;

    sendBtn.addEventListener('click', async () => {
      const state = composeState;
      if (!state || state.done) return;
      const to = parseAddresses(composeTo.value);
      if (!to.length) {
        toast(t('plugin.mail.toast.recipientRequired', null, 'At least one recipient is required'), { type: 'error' });
        return;
      }
      sendBtn.disabled = true;
      if (composeSaveTimer) { window.clearTimeout(composeSaveTimer); composeSaveTimer = null; }
      try {
        // A save still on its way would recreate the draft after the send.
        await composeSaving;
        await sendMail({
          account_id: pickAccount().id,
          to,
          cc: parseAddresses(composeCc.value),
          bcc: parseAddresses(composeBcc.value),
          subject: composeSubject.value.trim(),
          body: toPlainText(composeBody),
          html: sanitizeHtml(composeBody.innerHTML),
          reply_to: state.replyRef || undefined,
          forward_of: state.forwardRef || undefined,
          in_reply_to: state.inReplyTo || undefined,
          references: state.references?.length ? state.references : undefined,
          draft_id: state.draftId || undefined,
        }, composeFiles);
        state.done = true;
        toast(t('plugin.mail.toast.sent', null, 'Message sent'), { type: 'info' });
        composeModal.close();
        if (state.replyRef && currentMessage && keyOf(currentMessage.folder, currentMessage.id) === keyOf(state.replyRef.folder, state.replyRef.id)) {
          currentMessage.answered = true;
        }
      } catch (e) {
        toast(e.message || t('plugin.mail.toast.sendFailed', null, 'Send failed'), { type: 'error' });
      } finally {
        sendBtn.disabled = false;
      }
    });
  }

  const account = pickAccount();
  composeTo.value = prefill.to || '';
  composeCc.value = prefill.cc || '';
  composeBcc.value = prefill.bcc || '';
  composeSubject.value = prefill.subject || '';
  composeBody.innerHTML = prefill.html ?? initialBody({
    body: prefill.body || '',
    signature: prefill.noSignature ? '' : accountSignature(account, prefill.prepared),
    quote: prefill.quote || '',
  });
  composeFiles = [];
  renderComposeFiles();
  composeFrom.textContent = t('plugin.mail.compose.from', { email: account.email }, 'From: {email}');
  if (composeTitleEl) {
    composeTitleEl.textContent = prefill.title || (prefill.draftId
      ? t('plugin.mail.compose.draftTitle', null, 'Draft')
      : t('plugin.mail.compose.title', null, 'New message'));
  }
  composeState = {
    draftId: prefill.draftId || null,
    replyRef: prefill.replyRef || null,
    forwardRef: prefill.forwardRef || null,
    inReplyTo: prefill.inReplyTo || '',
    references: prefill.references || [],
    baseline: '',
    savedSnapshot: '',
    done: false,
  };
  composeState.baseline = draftSnapshot(composeFields());
  composeState.savedSnapshot = composeState.draftId ? composeState.baseline : '';
  composeModal.open();
  // A reply starts in the body, above the quote; a new message in To.
  if (prefill.to) {
    composeBody.focus();
    const first = composeBody.firstChild;
    if (first) {
      const range = document.createRange();
      range.setStart(first, 0);
      range.collapse(true);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
  } else {
    composeTo.focus();
  }
}

/** Throw the open compose away, its draft included. */
async function discardCompose() {
  const state = composeState;
  if (!state) return;
  const touched = draftSnapshot(composeFields()) !== state.baseline || state.draftId;
  if (touched && !await confirmDialog(t('plugin.mail.dialog.discard', null, 'Discard this message?'))) return;
  state.done = true;
  if (composeSaveTimer) { window.clearTimeout(composeSaveTimer); composeSaveTimer = null; }
  composeModal.close();
  await composeSaving;
  if (state.draftId) {
    try { await deleteDraft(state.draftId); } catch (_) { /* already gone */ }
  }
}

/** Reply, reply all or forward: the plugin works out the recipients
 *  (deduplicated, without the user's own addresses), the subject and the
 *  threading headers; the compose adds the signature and the quote. */
async function openReply(msg, mode = 'reply') {
  const account = pickAccount();
  if (!account || !msg) return;
  const folder = msg.folder || currentFolder;
  let prepared;
  try {
    prepared = await prepareReply(account.id, folder, msg.id, mode);
  } catch (e) {
    toast(e.message || t('plugin.mail.toast.actionFailed', null, 'That did not work'), { type: 'error' });
    return;
  }
  const original = prepared?.original || {};
  const from = (original.from || []).join(', ');
  const date = original.date ? fmtDate(original.date) : '';
  const forward = mode === 'forward';
  const quote = forward
    ? forwardHtml(t('plugin.mail.compose.forwardedTitle', null, 'Forwarded message'), [
      [t('plugin.mail.reader.fromLabel', null, 'From'), from],
      [t('plugin.mail.reader.dateLabel', null, 'Date'), date],
      [t('plugin.mail.compose.subject', null, 'Subject'), original.subject || ''],
      [t('plugin.mail.reader.toLabel', null, 'To'), (original.to || []).join(', ')],
    ], original)
    : quoteHtml(date
      ? t('plugin.mail.compose.quoteHeader', { date, from }, 'On {date}, {from} wrote:')
      : t('plugin.mail.compose.quoteHeaderNoDate', { from }, '{from} wrote:'), original);
  openCompose({
    to: (prepared.to || []).join(', '),
    cc: (prepared.cc || []).join(', '),
    subject: prepared.subject || '',
    quote,
    prepared,
    title: forward
      ? t('plugin.mail.compose.forwardTitle', null, 'Forward')
      : mode === 'reply_all'
        ? t('plugin.mail.reader.replyAll', null, 'Reply all')
        : t('plugin.mail.reader.reply', null, 'Reply'),
    replyRef: forward ? null : { folder: prepared.reply_folder || folder, id: msg.id },
    forwardRef: forward ? { folder, id: msg.id } : null,
    inReplyTo: prepared.in_reply_to || '',
    references: prepared.references || [],
  });
  if (forward) {
    // A forward carries the original attachments along.
    (original.attachments || []).forEach((att, position) => {
      const index = Number.isInteger(att.index) ? att.index : position;
      fetchAttachmentFile(account.id, folder, msg.id, att, index)
        .then((file) => addComposeFiles([file]))
        .catch(() => toast(t('plugin.mail.toast.attachmentFailed', null, 'Could not get the attachment'), { type: 'error' }));
    });
  }
}

/** Attach files to the open compose (de-duplicated by name + size). */
function addComposeFiles(files) {
  for (const file of files || []) {
    if (!file) continue;
    if (composeFiles.some((f) => f.name === file.name && f.size === file.size)) continue;
    composeFiles.push(file);
  }
  renderComposeFiles();
}

function renderComposeFiles() {
  if (!composeAttachList) return;
  composeAttachList.textContent = '';
  composeAttachList.classList.toggle('hidden', !composeFiles.length);
  for (const file of composeFiles) {
    const chip = h('span', 'mail-attachment');
    const remove = iconButton({
      icon: 'ui/close',
      label: t('plugin.mail.compose.removeAttachment', null, 'Remove attachment'),
      size: 'sm',
      onClick: () => {
        composeFiles = composeFiles.filter((f) => f !== file);
        renderComposeFiles();
      },
    });
    chip.append(icon('ui/file', { size: 14 }), h('span', 'mail-attachment-label', `${file.name} · ${fmtSize(file.size)}`), remove);
    composeAttachList.appendChild(chip);
  }
}

/** Delete: to Trash (undoable there); from Trash itself, for good. */
async function deleteCurrent(msg) {
  const account = pickAccount();
  if (!account) return;
  const folder = msg.folder || currentFolder;
  const forever = isTrashFolder(folder) || !folderRoles?.trash;
  if (forever && !await confirmDialog(t('plugin.mail.dialog.deleteForever', null, 'Delete this message for good? It cannot be recovered.'))) return;
  if (!tileEl || account !== pickAccount()) return;
  try {
    const r = await deleteMessages(account.id, folder, [msg.id]);
    toast(r?.permanent
      ? t('plugin.mail.toast.deleted', null, 'Message deleted')
      : t('plugin.mail.toast.movedToTrash', null, 'Moved to Trash'), { type: 'info' });
    dropFromList({ ...msg, folder });
    void loadFoldersQuiet();
  } catch (e) {
    toast(e.message || t('plugin.mail.toast.deleteFailed', null, 'Delete failed'), { type: 'error' });
  }
}

/* ── Settings ───────────────────────────────────────────────── */

function renderAccountList(list) {
  if (!list) return;
  list.textContent = '';
  if (!accounts.length) {
    list.appendChild(h('p', 'mail-accounts-empty', t('plugin.mail.settings.noAccounts', null, 'No accounts yet.')));
    return;
  }
  for (const a of accounts) {
    const row = h('div', 'mail-account-row');
    const iconWrap = h('span', 'mail-account-row-icon');
    iconWrap.appendChild(icon('ui/mail', { size: 16 }));
    const meta = h('div', 'mail-account-row-copy');
    meta.append(
      h('div', 'mail-account-row-label', a.label || a.email),
      h('div', 'mail-account-row-email', a.email),
    );
    const badgeText = a.verified
      ? t('plugin.mail.status.connected', null, 'connected')
      : a.last_error
        ? t('plugin.mail.status.failed', null, 'failed')
        : t('plugin.mail.status.notTested', null, 'not tested');
    const badgeEl = h('span', `mail-account-row-badge${a.verified ? ' is-ok' : ''}`, badgeText);
    const testBtn = button({ icon: 'ui/refresh', label: t('plugin.mail.settings.test', null, 'Test'), variant: 'ghost', size: 'sm' });
    testBtn.title = t('plugin.mail.form.testConnection', null, 'Test connection');
    const delBtn = iconButton({
      icon: 'ui/trash',
      variant: 'ghost',
      size: 'sm',
      label: t('plugin.mail.settings.removeAccount', null, 'Remove account'),
    });
    delBtn.classList.add('plugin-card-remove');
    const sigBtn = iconButton({
      icon: 'ui/pencil',
      variant: 'ghost',
      size: 'sm',
      label: t('plugin.mail.settings.signature', null, 'Signature'),
      onClick: () => openSignatureEditor(a),
    });
    row.append(iconWrap, meta, badgeEl, testBtn, sigBtn, delBtn);

    testBtn.addEventListener('click', async () => {
      testBtn.disabled = true;
      try {
        const r = await testAccount({ id: a.id });
        badgeEl.textContent = r?.ok
          ? t('plugin.mail.status.connected', null, 'connected')
          : (r?.error || t('plugin.mail.status.failed', null, 'failed'));
        badgeEl.classList.toggle('is-ok', !!r?.ok);
        if (r?.ok) toast(t('plugin.mail.toast.emailConnected', { email: a.email }, '{email} connected'), { type: 'info' });
        await refreshStatus({ keepFolder: true });
      } catch (e) {
        toast(e.message, { type: 'error' });
      } finally {
        testBtn.disabled = false;
      }
    });
    delBtn.addEventListener('click', async () => {
      if (!await confirmDialog(t('plugin.mail.dialog.removeAccount', { email: a.email }, 'Remove mail account {email}?'))) return;
      try {
        await deleteAccount(a.id);
        if (currentAccount?.id === a.id) currentAccount = null;
        await refreshStatus({ keepFolder: true });
        renderAccountList(list);
      } catch (e) {
        toast(e.message, { type: 'error' });
      }
    });
    list.appendChild(row);
  }
}

/** Edit an account's signature (rich; its plain-text twin is derived). */
function openSignatureEditor(account) {
  const editor = richEditor({ className: 'mail-signature-editor', placeholder: t('plugin.mail.settings.signaturePlaceholder', null, 'Your name, role, phone…') });
  editor.innerHTML = (account.signature_html && account.signature_html.trim())
    ? sanitizeHtml(account.signature_html)
    : textToHtml(account.signature_text || '');
  const actions = h('div', 'mail-compose-actions');
  const saveBtn = withArrow(button({ icon: 'ui/check', label: t('plugin.mail.settings.save', null, 'Save'), variant: 'primary', size: 'sm' }));
  actions.appendChild(saveBtn);
  const wrap = h('div', 'mail-compose-message');
  wrap.append(formatToolbar(editor, { full: false }), editor);
  const dialog = modal({
    title: t('plugin.mail.settings.signatureTitle', { email: account.email }, 'Signature for {email}'),
    wide: true,
    removeOnClose: true,
    body: [wrap, actions],
  });
  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    const text = toPlainText(editor);
    const html = text ? sanitizeHtml(editor.innerHTML) : '';
    try {
      await updateAccount(account.id, { signature_text: text, signature_html: html });
      account.signature_text = text;
      account.signature_html = html;
      const live = accounts.find((x) => x.id === account.id);
      if (live) Object.assign(live, { signature_text: text, signature_html: html });
      toast(t('plugin.mail.toast.signatureSaved', null, 'Signature saved'), { type: 'info' });
      dialog.close();
    } catch (e) {
      toast(e.message, { type: 'error' });
    } finally {
      saveBtn.disabled = false;
    }
  });
  dialog.open();
  editor.focus();
}

function openSettings() {
  if (!settingsModal) {
    const body = h('div', 'mail-settings');
    const head = h('header', 'mail-settings-head');
    head.append(
      h('span', 'mail-eyebrow', t('plugin.mail.settings.kicker', null, 'Accounts')),
      h('p', 'mail-settings-sub', t('plugin.mail.settings.subtitle', null, 'Add, test or remove the mailboxes this window uses.')),
    );
    settingsListEl = h('div', 'mail-accounts');
    const add = h('section', 'mail-settings-add');
    add.appendChild(h('h4', 'mail-form-section-title', t('plugin.mail.form.addAnother', null, 'Add another account')));
    add.appendChild(buildAccountForm({ onboarding: false }));
    const actions = h('div', 'mail-settings-actions');
    const doneBtn = withArrow(button({ icon: 'ui/check', label: t('plugin.mail.settings.done', null, 'Done'), variant: 'primary', size: 'sm' }));
    actions.appendChild(doneBtn);

    body.append(head, settingsListEl, add, actions);
    settingsModal = modal({
      title: t('plugin.mail.settings.title', null, 'Mail accounts'),
      wide: true,
      body: [body],
    });
    doneBtn.addEventListener('click', () => settingsModal.close());
  }
  renderAccountList(settingsListEl);
  settingsModal.open();
}

/* ── misc helpers ───────────────────────────────────────────── */

function fmtWhen(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
}

function fmtSize(n) {
  if (!n) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/* ── Live updates ──────────────────────────────────────────────
   The plugin keeps INBOX current on its own (IDLE or polling, one IMAP
   session per account). The window asks `/api/mail/changes` (memory and the
   local DB, never the server) every few seconds; when the version moves it
   reloads the folder list and the open folder, and new mail raises a
   notification. */

const CHANGES_POLL_MS = 10 * 1000;

let changesTimer = null;
let changesVersion = null;
let changesBusy = false;

function badgeFrom(accountsInfo) {
  const total = Object.values(accountsInfo || {}).reduce((sum, a) => sum + (Number(a?.unread) || 0), 0);
  window.dispatchEvent(new CustomEvent('plugin:badge', { detail: { name: 'mail', count: total } }));
}

function notifyNewMail(list) {
  if (!list?.length) return;
  const one = list.length === 1 ? list[0] : null;
  notify({
    app: 'Mail',
    title: one ? (one.from || t('plugin.mail.notify.title', null, 'New mail')) : t('plugin.mail.notify.title', null, 'New mail'),
    body: one
      ? (one.subject || t('plugin.mail.list.noSubject', null, '(no subject)'))
      : tp('plugin.mail.notify.newMail', list.length, { where: pickAccount()?.email || '' }),
    icon: 'ui/mail',
    plugin: MAIL_PLUGIN,
    // A click opens that message, or with several the inbox they landed in.
    open: one
      ? { account: one.account_id, folder: one.folder || 'INBOX', message: one.id }
      : { account: list[0].account_id, folder: list[0].folder || 'INBOX' },
    urgency: 'normal',
  });
}

async function pollChanges() {
  if (changesBusy || !configured) return;
  changesBusy = true;
  try {
    const r = await fetchChanges(changesVersion);
    if (!r) return;
    badgeFrom(r.accounts);
    const first = changesVersion == null;
    const moved = !first && Number(r.version) !== changesVersion;
    changesVersion = Number(r.version) || 0;
    if (!moved) return;
    notifyNewMail(r.new);
    const account = pickAccount();
    if (!account || !tileEl) return;
    try { takeFolders(await listFolders(account.id)); } catch (_) { /* keep the old list */ }
    renderFolders();
    await loadMessages({ quiet: true });
  } catch (_) { /* transient: the next poll retries */ } finally {
    changesBusy = false;
  }
}

function startChangesPolling() {
  stopChangesPolling();
  changesTimer = window.setInterval(() => void pollChanges(), CHANGES_POLL_MS);
}

function stopChangesPolling() {
  if (changesTimer) window.clearInterval(changesTimer);
  changesTimer = null;
  changesVersion = null;
}

function ensureStylesheet() {
  const id = 'mail-plugin-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = '/plugins/mail/plugin.css';
  document.head.appendChild(link);
}

/* ── Tile lifecycle ─────────────────────────────────────────── */

/** Create the Mail tile element (the plugin's window container). */
export function mountMailTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();

  tileEl = document.createElement('section');
  tileEl.className = 'tile mail-tile';
  tileEl.dataset.plugin = MAIL_PLUGIN;

  /* Window bar (ui-components.md, Window layout): the account menu, the
     search, then the actions with New message first. */
  const chrome = h('div', 'mail-chrome');
  chrome.dataset.windowBar = '';

  barAccountBtn = menuButton({
    label: t('plugin.mail.bar.accounts', null, 'Accounts'),
    text: t('plugin.mail.bar.noAccount', null, 'No account'), onClick: toggleAccountMenu,
    className: 'mail-account-btn',
  });
  barAccountLabel = barAccountBtn.caption;
  searchEl = searchBar({
    placeholder: t('plugin.mail.search.placeholder', null, 'Search downloaded mail…'),
    label: t('plugin.mail.search.label', null, 'Search mail'),
    onInput: onSearch,
    onClear: () => onSearch(''),
  });
  searchEl.classList.add('mail-chrome-search');
  searchEl.hidden = true;
  const compose = button({
    icon: 'ui/plus', label: t('plugin.mail.toolbar.newMessage', null, 'New message'),
    variant: 'primary', size: 'sm', onClick: () => openCompose(),
  });
  compose.dataset.keep = '';
  const filters = buildFilterButtons();
  for (const b of filters) b.hidden = true;

  chrome.append(
    barAccountBtn,
    searchEl,
    compose,
    ...filters,
    toolButton('ui/refresh', t('plugin.mail.toolbar.sync', null, 'Sync mail'), () => void syncNow()),
    toolButton('ui/user', t('plugin.mail.toolbar.accounts', null, 'Mail accounts'), openSettings),
  );
  tileEl.appendChild(chrome);

  bodyEl = h('div', 'mail-body');
  tileEl.appendChild(bodyEl);

  void refreshStatus().finally(() => {
    pollChanges();
    // A message picked in the launcher's search before the window opened.
    const pending = takeHandOff();
    if (pending?.compose) openCompose();
    else if (pending) void showMessage(pending);
  });
  startChangesPolling();
  return tileEl;
}

/** Deactivated: drop the window. */
export function unmountMailTile() {
  stopChangesPolling();
  closeAccountMenu();
  closeMoreMenu();
  composeModal?.close();
  settingsModal?.close();
  window.removeEventListener('message', onReaderFrameMessage);
  paneNav?.destroy();
  paneNav = null;
  for (const r of resizers) r.destroy();
  resizers = [];
  paneStacked = false;
  tileEl?.remove();
  tileEl = null;
  if (searchTimer) window.clearTimeout(searchTimer);
  searchTimer = null;
  searchEl = null;
  filterBtns = null;
  barAccountBtn = null;
  barAccountLabel = null;
  bodyEl = null;
  footerEl = null;
  railHeadEl = null;
  foldersEl = null;
  shellEl = null;
  scrollEl = null;
  listEl = null;
  readerEl = null;
  readerFrameEl = null;
  readerBarEl = null;
  readerActionBtns = null;
  accounts = [];
  starredCount = 0;
  folderRoles = {};
  folders = [];
  messages = [];
  currentAccount = null;
  configured = false;
  selectedMessageId = null;
  currentMessage = null;
  messageTotal = 0;
  activeQuery = '';
}

/** The tile element (or null when the Mail window is not mounted). */
export function getMailTileElement() {
  return tileEl;
}

/* ── AI wiring ──────────────────────────────────────────────── */

function onAgentActions(e) {
  const actions = e.detail || [];
  const mailActions = actions.filter((a) => /^mail_/.test(a?.action || ''));
  if (!mailActions.length) return;

  window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: MAIL_PLUGIN } }));

  const read = mailActions.find((a) => a.action === 'mail_read' && a.result === 'ok' && a.data?.id);
  const sent = mailActions.some((a) => a.action === 'mail_send' && a.result === 'ok');
  const listed = mailActions.some((a) => a.action === 'mail_list' && a.result === 'ok');
  const searched = mailActions.some((a) => a.action === 'mail_search' && a.result === 'ok');
  const changed = mailActions.some((a) => a.result === 'ok'
    && /^mail_(mark|move|archive|delete|drafts|reply)$/.test(a.action || ''));

  if (read) {
    // Open the exact message the AI read/selected in the reader pane.
    void (async () => {
      const { id, folder, account: acctEmail } = read.data || {};
      if (acctEmail && accounts.some((a) => a.email === acctEmail)) {
        currentAccount = accounts.find((a) => a.email === acctEmail);
      }
      if (folder) currentFolder = folder;
      try { await loadMessages(); } catch (_) { /* list load is non-fatal */ }
      await openMessage(keyOf(folder || currentFolder, id));
    })();
  } else if (sent) {
    toast(t('plugin.mail.toast.sent', null, 'Message sent'), { type: 'info' });
    void refreshStatus({ keepFolder: true });
    // Re-check shortly after: the delivered copy can take a moment to land.
    window.setTimeout(() => void refreshStatus({ keepFolder: true }), 2500);
  } else if (listed || searched || changed) {
    void refreshStatus({ keepFolder: true });
  }
}

/* ── Hand-off from the desktop search ───────────────────────── */

/** Open args `{ account, folder, message }` (the launcher's search) or
 *  `{ compose: true }` (the Inbox widget's pencil) waiting from before the
 *  window mounted, taken once and only while fresh. */
function takeHandOff() {
  const pending = window.__pendingPluginFocus;
  if (pending?.name !== MAIL_PLUGIN || (pending.message == null && !pending.compose && !pending.folder)) return null;
  window.__pendingPluginFocus = null;
  return Date.now() - (pending.ts || 0) < 60000 ? pending : null;
}

/** Show one cached message: its account, its folder, then the reader. */
async function showMessage({ account, folder, message }) {
  if (!tileEl) return;
  const acct = accounts.find((a) => a.id === account);
  if (!acct) return;
  const switching = currentAccount?.id !== acct.id;
  currentAccount = acct;
  if (folder) currentFolder = folder;
  selectedMessageId = null;
  currentMessage = null;
  clearSearch();
  if (switching) {
    messages = [];
    messageTotal = 0;
    resetReader();
    renderChrome();
    await loadFoldersAndMessages();
  } else {
    renderFolders();
    await loadMessages();
  }
  // Folder alone (a notification for several new messages): just the list.
  if (message == null) return;
  await openMessage(keyOf(currentFolder, String(message)));
}

let wired = false;
export function wireMailEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('agent:actions', onAgentActions);
  // The launcher's search or the Inbox widget picked a message, or the
  // widget asks for a new one, while the window is open.
  window.addEventListener('plugin:focus', (e) => {
    const d = e.detail;
    if (d?.name !== MAIL_PLUGIN || (d.message == null && !d.compose && !d.folder) || !tileEl) return;
    // The window is still loading its accounts: its mount takes the hand-off.
    if (!accounts.length) return;
    if (window.__pendingPluginFocus?.name === MAIL_PLUGIN) window.__pendingPluginFocus = null;
    if (d.compose) openCompose();
    else void showMessage(d);
  });
  // Links clicked inside the reader's sandboxed frame (the bridge above).
  window.addEventListener('message', onReaderFrameMessage);
}

/** Entries core splices into this window's right-click menu (PLUGINS.md §19).
 *  Core supplies the surrounding separators + window management. */
export function mailContextMenu() {
  const account = pickAccount();
  const message = currentMessage;
  const unread = messages.filter((m) => !m.seen);
  const flagged = !!message?.flagged;
  return [
    { type: 'item', label: t('plugin.mail.toolbar.newMessage', null, 'New message'), icon: 'ui/plus', disabled: !account, onClick: () => openCompose() },
    { type: 'item', label: t('plugin.mail.toolbar.sync', null, 'Sync mail'), icon: 'ui/refresh', disabled: !account, onClick: () => void syncNow() },
    {
      type: 'item',
      label: t('plugin.mail.ctx.markAllRead', null, 'Mark all read'),
      icon: 'ui/check',
      disabled: !account || !unread.length,
      onClick: () => {
        // Grouped per folder: the starred view mixes folders.
        const byFolder = new Map();
        for (const m of unread) {
          const f = folderOf(m);
          if (!byFolder.has(f)) byFolder.set(f, []);
          byFolder.get(f).push(m.id);
        }
        void Promise.all([...byFolder].map(([f, ids]) => markSeen(account.id, f, ids, true))).then(() => {
          unread.forEach((m) => { m.seen = true; m.thread_unread = 0; });
          renderMessages();
          void loadFoldersQuiet();
        }).catch(() => { /* transient: the next refresh reconciles */ });
      },
    },
    { type: 'separator' },
    { type: 'item', label: t('plugin.mail.reader.reply', null, 'Reply'), icon: 'ui/reply', disabled: !message, onClick: () => void openReply(message, 'reply') },
    { type: 'item', label: t('plugin.mail.reader.replyAll', null, 'Reply all'), icon: 'ui/reply', disabled: !message, onClick: () => void openReply(message, 'reply_all') },
    { type: 'item', label: flagged ? t('plugin.mail.reader.unstar', null, 'Remove star') : t('plugin.mail.reader.star', null, 'Star'), icon: 'ui/star', disabled: !message, onClick: () => void toggleStar(message) },
    { type: 'item', label: t('plugin.mail.reader.markUnread', null, 'Mark unread'), icon: 'ui/mail', disabled: !message, onClick: () => void markUnread(message) },
    { type: 'item', label: t('plugin.mail.reader.archive', null, 'Archive'), icon: 'ui/archive', disabled: !message || isRole(message?.folder, 'archive'), onClick: () => void archiveCurrent(message) },
    { type: 'item', label: t('plugin.mail.ctx.deleteMessage', null, 'Delete message'), icon: 'ui/trash', danger: true, disabled: !message, onClick: () => void deleteCurrent(message) },
  ];
}

export default {
  name: 'mail',
  icon: 'ui/mail',
  mount: mountMailTile,
  unmount: unmountMailTile,
  getElement: getMailTileElement,
  wireEvents: wireMailEvents,
  contextMenu: mailContextMenu,
};
