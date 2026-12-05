import {
  button, controlButton, toolButton, searchBar, selectControl, chip, emptyState, toast, confirmDialog,
  modal, field, input, progress, spinner, icon, toolbar,
} from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t, tp, getLocale } from '../../js/i18n.js';
import { openUrl } from '../../js/linkRouter.js';
import { openContextMenu } from '../../js/contextMenu.js';
import {
  DISCOVER_LANGS, DISCOVER_LISTS, discoverLang, discoverParams, parseSource, jobPercent, mergeItems,
  languageName, initials, hueFor,
} from './model.js';

/**
 * discover.js — the Reader's Discover pane: find and download legally free
 * e-books.
 *
 *   bar     — Discover, the source switcher (Project Gutenberg, Standard
 *             Ebooks, the user's OPDS catalogues), add a catalogue, and the
 *             catalogue's menu (edit, remove).
 *   tools   — search, and the books' language (the desktop language first;
 *             "all languages" too).
 *   lists   — Gutenberg's ready-made lists as chips; a catalogue shows its
 *             sections and a way back up instead.
 *   grid    — covers (proxied by the plugin), title, author, language; a
 *             check on the books already in the library. More pages load as
 *             the list scrolls.
 *   detail  — a dialog: summary, the public-domain note, Download (with
 *             progress) or Open, and the book's page.
 *
 * Everything network-bound runs in the plugin process (`/api/reader/discover`,
 * its cover proxy and download jobs). The pane owner (plugin.js) opens a book
 * when a download finishes.
 */

const enc = encodeURIComponent;

async function api(path, options) {
  const res = await apiFetch(path, options);
  return res?.data;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const tr = (key, params, fallback) => t(`plugin.reader.discover.${key}`, params, fallback);

function listLabel(id, lang, locale) {
  if (id === 'popular' && lang) {
    const language = languageName(lang, locale, { inSentence: true });
    return tr('list.classicsIn', { language }, `Classics in ${language}`);
  }
  const fallback = { popular: 'Popular', fiction: 'Novels', poetry: 'Poetry', children: 'Children', adventure: 'Adventure', mystery: 'Mystery', scifi: 'Science fiction', drama: 'Theatre', philosophy: 'Philosophy', history: 'History', new: 'New releases' }[id] || id;
  return tr(`list.${id}`, null, fallback);
}


/**
 * Build the pane. `onOpenBook(book)` opens a library book (after a download
 * or from "Open").
 */
export function createDiscover({ onOpenBook }) {
  const locale = () => getLocale?.() || 'en';
  let source = 'gutenberg';
  let lang = discoverLang(locale());
  let list = 'popular';
  let query = '';
  let catalogs = [];
  let navStack = [];         // catalogue sections opened: [{ url, title }]
  let results = null;        // last answer (metadata)
  let items = [];
  let page = 1;
  let loading = false;
  let seq = 0;
  let searchTimer = 0;
  let observer = null;
  let detail = null;
  let pollTimer = 0;
  let loaded = false;

  const pane = el('div', 'reader-discover');

  /* Bar */
  const title = el('span', 'reader-bar-title', tr('title', null, 'Discover'));
  const spacer = el('span', 'reader-spacer');
  const sourceSelect = selectControl({
    label: tr('source.label', null, 'Source'),
    options: [],
    value: source,
    onChange: (v) => { source = v; navStack = []; void reload(); syncCatalogButton(); },
  });
  sourceSelect.classList.add('reader-discover-source');
  const addBtn = toolButton('ui/plus', tr('catalog.add', null, 'Add a catalogue'), () => openCatalogForm(null));
  addBtn.classList.add('reader-discover-add');
  const catalogBtn = toolButton('ui/more', tr('catalog.menu', null, 'Catalogue'), (e) => catalogMenu(e.currentTarget));
  const bar = toolbar([title, spacer, sourceSelect, addBtn, catalogBtn], {
    className: 'reader-bar reader-discover-bar',
    label: tr('title', null, 'Discover'),
    compact: true,
  });
  bar.dataset.paneBar = '';
  pane.appendChild(bar);

  /* Scroller */
  const scroll = el('div', 'reader-discover-scroll');
  pane.appendChild(scroll);

  const tools = el('div', 'reader-library-tools reader-discover-tools');
  const search = searchBar({
    placeholder: tr('search', null, 'Title or author'),
    onInput: (value) => {
      query = value;
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => void reload(), 420);
    },
    onClear: () => { query = ''; void reload(); },
    clearLabel: t('plugin.reader.searchClear', null, 'Clear search'),
  });
  search.classList.add('reader-library-search');
  const langSelect = selectControl({
    label: tr('language', null, 'Language of the books'),
    options: [],
    value: lang || 'all',
    onChange: (v) => { lang = v === 'all' ? '' : v; void reload(); },
  });
  langSelect.classList.add('reader-sort');
  tools.append(search, langSelect);
  scroll.appendChild(tools);

  const chips = el('div', 'reader-discover-chips');
  chips.setAttribute('role', 'toolbar');
  chips.setAttribute('aria-label', tr('lists', null, 'Lists'));
  scroll.appendChild(chips);

  const notice = el('p', 'reader-discover-notice');
  notice.hidden = true;
  scroll.appendChild(notice);

  const navList = el('div', 'reader-discover-nav');
  navList.setAttribute('role', 'list');
  scroll.appendChild(navList);

  const grid = el('div', 'reader-grid reader-discover-grid');
  grid.setAttribute('role', 'list');
  scroll.appendChild(grid);

  const sentinel = el('div', 'reader-discover-more');
  sentinel.appendChild(spinner({ size: 20 }));
  sentinel.hidden = true;
  scroll.appendChild(sentinel);

  function sourceName(item) {
    if (item.source === 'gutenberg') return tr('source.gutenberg', null, 'Project Gutenberg');
    if (item.source === 'standard') return tr('source.standard', null, 'Standard Ebooks');
    const c = catalogs.find((x) => x.catalog_id === item.catalog_id);
    return c?.title || c?.host || tr('source.catalog', null, 'Catalogue');
  }

  function langOptions() {
    const loc = locale();
    const langs = DISCOVER_LANGS.map((code) => ({ value: code, label: languageName(code, loc) }))
      .sort((a, b) => a.label.localeCompare(b.label, loc));
    return [{ value: 'all', label: tr('allLanguages', null, 'All languages') }, ...langs];
  }

  function sourceOptions() {
    return [
      { value: 'gutenberg', label: tr('source.gutenberg', null, 'Project Gutenberg') },
      { value: 'standard', label: tr('source.standard', null, 'Standard Ebooks') },
      ...catalogs.map((c) => ({ value: `catalog:${c.catalog_id}`, label: c.title || c.host })),
    ];
  }

  function syncCatalogButton() {
    catalogBtn.hidden = !source.startsWith('catalog:');
  }

  function renderSelects() {
    sourceSelect.setOptions(sourceOptions());
    if (![...sourceSelect.options].some((o) => o.value === source)) source = 'gutenberg';
    sourceSelect.value = source;
    langSelect.setOptions(langOptions());
    langSelect.value = lang || 'all';
    syncCatalogButton();
  }

  async function loadCatalogs() {
    try {
      catalogs = (await api('/api/reader/catalogs'))?.catalogs || [];
    } catch (_) {
      catalogs = [];
    }
    renderSelects();
  }

  /* Chips and catalogue navigation */

  function renderChips() {
    chips.textContent = '';
    const { source: src } = parseSource(source);
    if (src === 'catalog') {
      if (navStack.length) {
        chips.appendChild(toolButton('ui/home', tr('catalog.start', null, 'Catalogue start'), () => { navStack = []; void reload(); }));
        chips.appendChild(toolButton('ui/arrow-up', tr('catalog.up', null, 'Up one level'), () => { navStack.pop(); void reload(); }));
        chips.appendChild(el('span', 'reader-discover-crumb', navStack[navStack.length - 1].title));
      }
      chips.hidden = !navStack.length;
      return;
    }
    chips.hidden = false;
    const ids = src === 'standard' ? ['new'] : DISCOVER_LISTS;
    for (const id of ids) {
      const active = !query.trim() && (src === 'standard' || id === list);
      const c = chip({
        label: listLabel(id, src === 'gutenberg' ? lang : '', locale()),
        active,
        onClick: () => {
          if (src === 'standard') return;
          list = id;
          if (query) { query = ''; search.querySelector('input').value = ''; }
          void reload();
        },
      });
      chips.appendChild(c);
    }
  }

  function renderNav() {
    navList.textContent = '';
    const nav = results?.navigation || [];
    navList.hidden = !nav.length;
    for (const n of nav) {
      const row = controlButton();
      row.className = 'reader-discover-navrow';
      row.setAttribute('role', 'listitem');
      row.appendChild(icon('ui/folder', { size: 18 }));
      const text = el('span', 'reader-discover-navtext');
      text.appendChild(el('span', 'reader-discover-navtitle', n.title || n.url));
      if (n.summary) text.appendChild(el('span', 'reader-discover-navsub', n.summary));
      row.appendChild(text);
      row.appendChild(icon('ui/chevron-right', { size: 16 }));
      row.addEventListener('click', () => { navStack.push({ url: n.url, title: n.title }); void reload(); });
      navList.appendChild(row);
    }
  }

  function renderNotice() {
    const parts = [];
    const language = languageName(lang, locale(), { inSentence: true });
    if (results?.lang_missing && lang) {
      parts.push(tr('langMissing', { language }, `No books in ${language} here: showing English ones.`));
    } else if (results?.english_added && lang) {
      parts.push(tr('englishAdded', { language }, `Few books in ${language}: English ones follow.`));
    }
    if (results?.source === 'standard') parts.push(tr('standardNote', null, 'Newest releases only.'));
    notice.textContent = parts.join(' ');
    notice.hidden = !parts.length;
  }

  /* Cards */

  function coverFor(item) {
    const cover = el('span', 'reader-cover');
    cover.setAttribute('aria-hidden', 'true');
    const placeholder = () => {
      cover.textContent = '';
      cover.classList.add('is-placeholder');
      cover.style.setProperty('--cover-hue', String(hueFor(item.title)));
      cover.appendChild(el('span', 'reader-cover-initials', initials(item.title)));
      cover.appendChild(el('span', 'reader-cover-title', item.title || ''));
    };
    if (item.cover_url) {
      const img = document.createElement('img');
      img.src = item.cover_url;
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.onerror = placeholder;
      cover.appendChild(img);
    } else {
      placeholder();
    }
    if (item.in_library) {
      const have = el('span', 'reader-discover-have');
      have.appendChild(icon('ui/check', { size: 14 }));
      cover.appendChild(have);
    }
    return cover;
  }

  function cardFor(item) {
    const card = controlButton();
    card.className = 'reader-card';
    card.setAttribute('role', 'listitem');
    card.dataset.id = item.id;
    const authors = (item.authors || []).join(', ');
    card.setAttribute('aria-label', [item.title, authors, item.in_library ? tr('inLibrary', null, 'In your library') : ''].filter(Boolean).join(', '));
    card.appendChild(coverFor(item));
    const meta = el('span', 'reader-card-meta');
    meta.appendChild(el('span', 'reader-card-title', item.title || t('plugin.reader.untitled', null, 'Untitled')));
    meta.appendChild(el('span', 'reader-card-sub', authors));
    const lang = item.language ? languageName(item.language, locale()) : '';
    meta.appendChild(el('span', 'reader-card-percent', [lang, sourceName(item)].filter(Boolean).join(' · ')));
    card.appendChild(meta);
    card.addEventListener('click', () => openDetail(item));
    return card;
  }

  function renderGrid() {
    grid.textContent = '';
    if (!items.length && !loading) {
      const failed = results?.error;
      const empty = emptyState({
        icon: failed ? 'ui/warning' : 'ui/search',
        title: failed ? tr('error.title', null, 'The source does not answer') : tr('empty.title', null, 'No books found'),
        body: failed || (results?.navigation?.length ? '' : tr('empty.body', null, 'Try another title, author or language.')),
      });
      empty.classList.add('reader-empty');
      if (!results?.navigation?.length || failed) grid.appendChild(empty);
      return;
    }
    for (const item of items) grid.appendChild(cardFor(item));
  }

  function renderAll() {
    renderChips();
    renderNotice();
    renderNav();
    renderGrid();
    sentinel.hidden = !(results?.next_page || results?.next_url);
  }

  /* Loading */

  function request(more) {
    const { source: src, catalog } = parseSource(source);
    const url = more ? (results?.next_url || '') : (navStack[navStack.length - 1]?.url || '');
    return discoverParams({ source: src, catalog, list, query, lang, page: more ? (results?.next_page || page + 1) : 1, url: src === 'catalog' ? url : '' });
  }

  async function reload() {
    const mySeq = ++seq;
    loading = true;
    items = [];
    results = null;
    page = 1;
    renderChips();
    grid.textContent = '';
    navList.textContent = '';
    notice.hidden = true;
    sentinel.hidden = false;
    try {
      const data = await api(`/api/reader/discover?${request(false)}`);
      if (mySeq !== seq) return;
      results = data || {};
      items = mergeItems([], results.items);
    } catch (e) {
      if (mySeq !== seq) return;
      results = { error: e?.message || tr('error.body', null, 'Try again later.'), navigation: [] };
      items = [];
    }
    loading = false;
    loaded = true;
    renderAll();
    queueMicrotask(checkMore);
  }

  async function loadMore() {
    if (loading || !(results?.next_page || results?.next_url)) return;
    const mySeq = seq;
    loading = true;
    try {
      const data = await api(`/api/reader/discover?${request(true)}`);
      if (mySeq !== seq) return;
      const before = items.length;
      page = results.next_page || page + 1;
      results = { ...data, navigation: results.navigation };
      items = mergeItems(items, data?.items);
      for (const item of items.slice(before)) grid.appendChild(cardFor(item));
      sentinel.hidden = !(results.next_page || results.next_url) || items.length === before;
      if (items.length === before) results.next_page = results.next_url = null;
    } catch (e) {
      if (mySeq === seq) {
        toast(e?.message || tr('error.body', null, 'Try again later.'), { type: 'error' });
        sentinel.hidden = true;
      }
    } finally {
      if (mySeq === seq) loading = false;
    }
  }

  function checkMore() {
    if (sentinel.hidden || loading) return;
    const box = scroll.getBoundingClientRect();
    const s = sentinel.getBoundingClientRect();
    if (s.top < box.bottom + 200) void loadMore();
  }

  if (typeof IntersectionObserver === 'function') {
    observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) void loadMore();
    }, { root: scroll, rootMargin: '200px' });
    observer.observe(sentinel);
  } else {
    scroll.addEventListener('scroll', checkMore, { passive: true });
  }

  /* Detail */

  function stopPoll() {
    window.clearTimeout(pollTimer);
    pollTimer = 0;
  }

  function markInLibrary(itemId, bookId) {
    const item = items.find((i) => i.id === itemId);
    if (!item) return;
    item.in_library = bookId;
    const old = grid.querySelector(`[data-id="${CSS.escape(itemId)}"]`);
    if (old) old.replaceWith(cardFor(item));
  }

  function openDetail(item) {
    detail?.destroy?.();
    stopPoll();
    const loc = locale();
    const body = el('div', 'reader-discover-detail');
    const head = el('div', 'reader-discover-detail-head');
    head.appendChild(coverFor(item));
    const info = el('div', 'reader-discover-detail-info');
    if (item.authors?.length) info.appendChild(el('p', 'reader-discover-detail-authors', item.authors.join(', ')));
    const facts = [
      item.language ? languageName(item.language, loc) : '',
      sourceName(item),
      item.published ? item.published.slice(0, 4) : '',
      item.downloads ? tp('plugin.reader.discover.downloads', item.downloads, null, `${item.downloads} downloads`) : '',
    ].filter(Boolean);
    info.appendChild(el('p', 'reader-discover-detail-facts', facts.join(' · ')));
    if (item.subjects?.length) info.appendChild(el('p', 'reader-discover-detail-subjects', item.subjects.slice(0, 4).join(', ')));
    head.appendChild(info);
    body.appendChild(head);
    if (item.summary) body.appendChild(el('p', 'reader-discover-detail-summary', item.summary));
    if (item.source === 'gutenberg' || item.source === 'standard') {
      body.appendChild(el('p', 'reader-discover-detail-legal', tr('legal', null, 'Public domain in the United States; check the law of your country.')));
    }
    const prog = progress({ value: 0 });
    prog.classList.add('reader-discover-progress');
    const progText = el('p', 'reader-discover-progress-text');
    const progWrap = el('div', 'reader-discover-progress-wrap');
    progWrap.append(prog, progText);
    progWrap.hidden = true;
    body.appendChild(progWrap);

    const actions = el('div', 'reader-discover-detail-actions');
    let mainBtn;
    if (item.in_library) {
      mainBtn = button({ icon: 'ui/doc', label: tr('open', null, 'Open'), variant: 'primary', onClick: () => { detail?.close(); onOpenBook({ book_id: item.in_library }); } });
    } else if (item.downloadable === false) {
      mainBtn = null;
      body.appendChild(el('p', 'reader-discover-detail-legal', tr('noDownload', null, 'This book has no free download.')));
    } else {
      mainBtn = button({ icon: 'ui/download', label: tr('download', null, 'Download and read'), variant: 'primary', onClick: () => void startDownload(item, mainBtn, prog, progText, progWrap) });
    }
    if (mainBtn) actions.appendChild(mainBtn);
    if (item.page) actions.appendChild(toolButton('ui/link', tr('page', null, 'The book\'s page'), () => void openUrl(item.page)));
    body.appendChild(actions);

    detail = modal({ title: item.title || t('plugin.reader.untitled', null, 'Untitled'), body: [body], removeOnClose: true, onClose: () => { stopPoll(); detail = null; } });
    detail.el.classList.add('reader-discover-modal');
    detail.open();
  }

  async function startDownload(item, btn, prog, progText, progWrap) {
    btn.disabled = true;
    progWrap.hidden = false;
    prog.set(0);
    progText.textContent = tr('downloading', null, 'Downloading…');
    let job;
    try {
      job = await api('/api/reader/discover/download', { method: 'POST', body: JSON.stringify({ id: item.id }) });
    } catch (e) {
      btn.disabled = false;
      progWrap.hidden = true;
      toast(e?.message || tr('error.download', null, 'Could not download the book'), { type: 'error' });
      return;
    }
    const poll = async () => {
      let j;
      try {
        j = await api(`/api/reader/discover/jobs/${enc(job.job_id)}`);
      } catch (e) {
        j = { state: 'error', error: e?.message };
      }
      const pct = jobPercent(j);
      if (pct != null) {
        prog.set(pct);
        progText.textContent = tr('downloadingPct', { percent: pct }, `Downloading… ${pct}%`);
      }
      if (j.state === 'running') {
        pollTimer = window.setTimeout(() => void poll(), 400);
        return;
      }
      pollTimer = 0;
      if (j.state === 'done' && j.book?.book_id) {
        markInLibrary(item.id, j.book.book_id);
        toast(j.already ? tr('already', null, 'Already in your library') : tr('done', null, 'Added to your library'), { type: 'ok' });
        detail?.close();
        onOpenBook(j.book);
      } else {
        btn.disabled = false;
        progWrap.hidden = true;
        toast(j.error || tr('error.download', null, 'Could not download the book'), { type: 'error' });
      }
    };
    void poll();
  }

  /* Catalogues */

  function currentCatalog() {
    const { catalog } = parseSource(source);
    return catalogs.find((c) => c.catalog_id === catalog) || null;
  }

  function catalogMenu(anchor) {
    const c = currentCatalog();
    if (!c) return;
    const r = anchor.getBoundingClientRect();
    openContextMenu([
      { type: 'item', label: tr('catalog.edit', null, 'Edit the catalogue'), icon: 'ui/pencil', onClick: () => openCatalogForm(c) },
      { type: 'separator' },
      { type: 'item', label: tr('catalog.remove', null, 'Remove the catalogue'), icon: 'ui/trash', danger: true, onClick: () => void removeCatalog(c) },
    ], r.left, r.bottom + 4);
  }

  async function removeCatalog(c) {
    const ok = await confirmDialog(tr('catalog.removeConfirm', { name: c.title }, `Remove "${c.title}" from Discover?`));
    if (!ok) return;
    try {
      await api(`/api/reader/catalogs/${enc(c.catalog_id)}`, { method: 'DELETE' });
      source = 'gutenberg';
      navStack = [];
      await loadCatalogs();
      void reload();
    } catch (e) {
      toast(e?.message || t('plugin.reader.toast.failed', null, 'Something went wrong'), { type: 'error' });
    }
  }

  function openCatalogForm(existing) {
    const url = input({ type: 'url', value: existing?.url || '', placeholder: 'http://192.168.1.10:8080/opds', autocomplete: 'off', autocapitalize: 'off', inputMode: 'url' });
    if (existing) url.disabled = true;
    const name = input({ value: existing?.title || '', placeholder: tr('catalog.namePlaceholder', null, 'My library'), autocomplete: 'off' });
    const user = input({ value: existing?.username || '', autocomplete: 'off', autocapitalize: 'off' });
    const pass = input({ type: 'password', value: '', autocomplete: 'new-password', placeholder: existing?.has_password ? '••••••' : '' });
    const form = el('form', 'reader-discover-form');
    form.append(
      field({ label: tr('catalog.url', null, 'Address'), control: url }),
      field({ label: tr('catalog.name', null, 'Name'), control: name }),
      field({ label: tr('catalog.user', null, 'User name'), control: user }),
      field({ label: tr('catalog.password', null, 'Password'), control: pass, hint: tr('catalog.passwordHint', null, 'Only sent to this catalogue.') }),
    );
    const save = button({ icon: existing ? 'ui/check' : 'ui/plus', label: existing ? tr('catalog.save', null, 'Save') : tr('catalog.addShort', null, 'Add'), variant: 'primary', type: 'submit' });
    const row = el('div', 'reader-discover-detail-actions');
    row.appendChild(save);
    form.appendChild(row);
    const dlg = modal({ title: existing ? tr('catalog.edit', null, 'Edit the catalogue') : tr('catalog.add', null, 'Add a catalogue'), body: [form], removeOnClose: true });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!existing && !url.value.trim()) { url.focus(); return; }
      save.disabled = true;
      try {
        let c;
        if (existing) {
          const patch = { title: name.value, username: user.value };
          if (pass.value) patch.password = pass.value;
          c = await api(`/api/reader/catalogs/${enc(existing.catalog_id)}`, { method: 'PUT', body: JSON.stringify(patch) });
        } else {
          c = await api('/api/reader/catalogs', { method: 'POST', body: JSON.stringify({ url: url.value, title: name.value, username: user.value, password: pass.value }) });
        }
        dlg.close();
        await loadCatalogs();
        if (c?.catalog_id) {
          source = `catalog:${c.catalog_id}`;
          navStack = [];
          renderSelects();
          void reload();
        }
      } catch (err) {
        save.disabled = false;
        toast(err?.message || tr('catalog.failed', null, 'This address is not a catalogue'), { type: 'error' });
      }
    });
    dlg.open();
  }

  /* Public */

  return {
    el: pane,
    /** The pane was shown: load the first time, else refresh what is in the library. */
    async activate() {
      if (!loaded) {
        renderSelects();
        await loadCatalogs();
        await reload();
      } else if (page === 1 && !loading) {
        await reload();
      }
    },
    /** The assistant changed the catalogues. */
    async catalogsChanged() {
      await loadCatalogs();
    },
    /** A download done elsewhere (the assistant): mark it. */
    markDownloaded(itemId, bookId) {
      if (itemId && bookId) markInLibrary(itemId, bookId);
    },
    destroy() {
      seq += 1;
      stopPoll();
      window.clearTimeout(searchTimer);
      observer?.disconnect();
      detail?.destroy?.();
      detail = null;
      pane.remove();
    },
  };
}
