// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 thenetworkinglab
// BOO Reader: open a BookManager library and read it, entirely in the browser.
import { call } from './rpc.js';
import {
  buildLibrary, entriesFromDataTransfer, entriesFromDirectoryHandle,
  entriesFromFileList, entriesFromManifest, findBookByDoc,
} from './library.js';
import { handles, positions, prefs } from './store.js';
import { LibraryIndex } from './search.js';

const $ = (sel, root = document) => root.querySelector(sel);
const main = $('#main');

const state = {
  library: null,      // { title, books: Map, shelves, duplicates }
  sourceLabel: '',
  book: null,         // library book currently open
  info: null,         // its info() from libgeist
  tocIndex: new Map(),// topic id -> index in info.toc
  topic: null,        // topic id being shown
  images: new Map(),  // "book\u0000object" -> blob URL
  search: null,       // { query, terms, hits } for the open book
  opening: null,      // in-flight book open { key, promise }
  loading: false,     // a library is being read
  index: null,        // LibraryIndex for library-wide search
  highlight: null,    // terms to mark in topics opened from library search
  sort: prefs.get('sort', { col: 'title', dir: 1 }),
};

// ---- helpers ---------------------------------------------------------------

function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') {
      for (const [p, pv] of Object.entries(v)) {
        if (p.startsWith('--')) n.style.setProperty(p, pv);
        else n.style[p] = pv;
      }
    }
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) n.append(c);
  return n;
}

const enc = encodeURIComponent;
const bookHref = (key, topic, frag) =>
  `#/b/${enc(key)}` + (topic ? `/${enc(topic)}` : '') + (frag ? `/${enc(frag)}` : '');

let toastTimer;
function toast(msg, ms = 4000) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

function fmtSize(n) {
  if (!n && n !== 0) return '';
  return n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

// Book dates are MM/DD/YY. Sort them as dates: these predate Y2K, so a
// two-digit year is 19YY unless it is implausibly early.
function dateKey(d) {
  const m = /^(\d\d)\/(\d\d)\/(\d\d)/.exec(d || '');
  if (!m) {
    const t = Date.parse(d || ''); // free-text dates such as "15 March 1993"
    return Number.isNaN(t) ? '' : new Date(t).toISOString().slice(0, 10).replace(/-/g, '');
  }
  const yy = +m[3];
  return `${yy < 70 ? 2000 + yy : 1900 + yy}${m[1]}${m[2]}`;
}

// Full titles learned by opening a book: shelf titles are often truncated.
const titleCache = {
  get: (b) => prefs.get(`title:${b.key}:${b.doc}`, ''),
  set: (b, t) => prefs.set(`title:${b.key}:${b.doc}`, t),
};
const bookTitle = (b) => titleCache.get(b) || b.title || b.key;

// ---- theme and font ----------------------------------------------------------

const THEMES = ['auto', 'light', 'dark'];
const THEME_ICON = { auto: '◐', light: '☀', dark: '☾' };
function applyTheme() {
  const t = prefs.get('theme', 'auto');
  if (t === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  $('#theme').textContent = THEME_ICON[t];
  $('#theme').title = `Theme: ${t}`;
}
$('#theme').onclick = () => {
  const t = prefs.get('theme', 'auto');
  prefs.set('theme', THEMES[(THEMES.indexOf(t) + 1) % THEMES.length]);
  applyTheme();
};
function applyScale() {
  document.documentElement.style.setProperty('--topic-scale', prefs.get('scale', 1));
}
const nudge = (d) => {
  prefs.set('scale', Math.min(1.8, Math.max(0.7, +(prefs.get('scale', 1) + d).toFixed(2))));
  applyScale();
};
$('#font-up').onclick = () => nudge(0.1);
$('#font-down').onclick = () => nudge(-0.1);
applyTheme();
applyScale();

// ---- opening a library -----------------------------------------------------

// `source` resolves to an entry list, or to { entries, title } for a manifest.
async function loadLibrary(source, label) {
  main.replaceChildren(el('div', { class: 'loading' }, `Reading ${label}…`));
  state.loading = true;
  try {
    const got = await source;
    const entries = Array.isArray(got) ? got : got.entries;
    if (!Array.isArray(got) && got.title) label = got.title;
    const lib = await buildLibrary(entries);
    if (!lib.books.size) throw new Error(`no .boo books found in ${label}`);
    for (const url of state.images.values()) URL.revokeObjectURL(url);
    state.images.clear();
    if (state.book) call('close', { key: state.book.key }).catch(() => {});
    state.index?.dispose();
    Object.assign(state, { library: lib, sourceLabel: label, book: null, info: null,
      topic: null, search: null, opening: null, highlight: null,
      index: new LibraryIndex(lib) });
    $('#lib-search').hidden = false;
    if (lib.duplicates.length) {
      toast(`${lib.duplicates.length} book file(s) share a name with another and were skipped`);
    }
    state.loading = false;
    route(); // the hash still names wherever the reader was headed
    probeTitles(lib);
  } catch (e) {
    state.loading = false;
    console.error(e);
    renderStart(e.message);
  }
}

// Books no shelf describes show only a file name; read their titles from the
// books themselves. Rows fill in one at a time, in the order the table shows
// them, so a big folder visibly makes progress. Results are remembered per
// file (path, size, date), so reopening the same folder fills at once. Local
// files only: over HTTP this would download every book.
const probeKey = (b, f) => `probe:${b.entry.path}:${f.size}:${f.lastModified}`;

async function probeTitles(lib) {
  const pending = [];
  for (const b of lib.books.values()) {
    if (b.title || b.entry.remote || titleCache.get(b)) continue;
    const f = await b.entry.getFile().catch(() => null);
    const hit = f && prefs.get(probeKey(b, f), null);
    if (hit) Object.assign(b, { title: hit.title, doc: b.doc || hit.doc, date: b.date || hit.date });
    else pending.push(b);
  }
  if (state.library !== lib) return;
  if (!pending.length) {
    libView()?.fill();
    return;
  }
  const probe = lib.probe = { pending: new Set(pending), total: pending.length, current: null };
  libView()?.fill();
  while (probe.pending.size && state.library === lib) {
    // Next: the first waiting book in the table as it is now (the reader may
    // have changed shelf, filter or sort meanwhile), else any waiting book.
    const b = libView()?.order().find((x) => probe.pending.has(x)) ?? probe.pending.values().next().value;
    probe.current = b;
    libView()?.update(b);
    try {
      const f = await b.entry.getFile();
      const p = await call('probe', { file: f });
      b.title = p.title || p.shortTitle || '';
      b.doc ||= p.documentNumber || '';
      b.date ||= p.date || '';
      if (b.title) prefs.set(probeKey(b, f), { title: b.title, doc: p.documentNumber || '', date: p.date || '' });
    } catch (e) {
      b.title = `${b.key} (unreadable: ${e.message})`;
    }
    probe.pending.delete(b);
    probe.current = null;
    libView()?.update(b, true);
  }
  if (state.library !== lib) return;
  lib.probe = null;
  libView()?.fill(); // titles are in: sort by them
}

// The library table on screen, if it is showing.
const libView = () => (state.libView?.tbody.isConnected ? state.libView : null);

async function pickDirectory() {
  if (window.showDirectoryPicker) {
    let dir;
    try {
      dir = await window.showDirectoryPicker({ id: 'boo-library', mode: 'read' });
    } catch (e) {
      if (e.name !== 'AbortError') toast(e.message);
      return;
    }
    handles.save(dir);
    loadLibrary(entriesFromDirectoryHandle(dir), dir.name);
  } else {
    $('#pick-dir').click();
  }
}
$('#pick-dir').onchange = (e) => {
  const files = [...e.target.files];
  const root = files[0]?.webkitRelativePath.split('/')[0] || 'folder';
  loadLibrary(Promise.resolve(entriesFromFileList(files)), root);
  e.target.value = '';
};
$('#pick-files').onchange = (e) => {
  const files = [...e.target.files];
  loadLibrary(Promise.resolve(entriesFromFileList(files)),
    files.length === 1 ? files[0].name : `${files.length} files`);
  e.target.value = '';
};

// Drag and drop anywhere.
let dragDepth = 0;
addEventListener('dragenter', (e) => {
  if (![...(e.dataTransfer?.types ?? [])].includes('Files')) return;
  dragDepth++;
  $('#drop-veil').hidden = false;
});
addEventListener('dragleave', () => {
  if (--dragDepth <= 0) { dragDepth = 0; $('#drop-veil').hidden = true; }
});
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('#drop-veil').hidden = true;
  const items = [...e.dataTransfer.items];
  if (!items.length) return;
  const label = items.length === 1 ? (items[0].webkitGetAsEntry?.()?.name ?? 'dropped files')
    : `${items.length} dropped items`;
  loadLibrary(entriesFromDataTransfer(e.dataTransfer), label);
});

// ---- start screen ----------------------------------------------------------

async function renderStart(error) {
  setCrumbs([]);
  const saved = await handles.load();
  const reopen = saved && el('button', {
    class: 'primary',
    onclick: async () => {
      try {
        if ((await saved.requestPermission?.({ mode: 'read' })) === 'denied') return;
        loadLibrary(entriesFromDirectoryHandle(saved), saved.name);
      } catch (e) {
        toast(e.message);
        handles.clear();
      }
    },
  }, `Reopen “${saved.name}”`);

  main.replaceChildren(el('div', { class: 'start' },
    el('div', { class: 'start-card' },
      el('h1', {}, 'IBM BookManager books, in your browser'),
      el('p', {}, 'Open a folder of .boo books — a softcopy CD-ROM, a disk image you have mounted, or a directory you copied them to. ',
        'Shelves (.bks) are picked up automatically.'),
      error && el('p', { class: 'error' }, error),
      el('div', { class: 'start-actions' },
        reopen,
        el('button', { class: reopen ? '' : 'primary', onclick: pickDirectory }, 'Open folder…'),
        el('button', { onclick: () => $('#pick-files').click() }, 'Open books…'),
      ),
      el('div', { class: 'dropzone' }, 'or drop a folder or .boo files anywhere on this page'),
      el('p', { class: 'fine' },
        'Books are decoded on this computer by libgeist compiled to WebAssembly; nothing is uploaded.'),
      aboutLine(),
    ),
  ));
}

// ---- about and licences ----------------------------------------------------

const SOURCE_URL = 'https://github.com/thenetworkinglab/boo-reader';

// tools/build-single.py sets __BOO_BUILD and embeds LICENSE and the
// third-party notices; the unbundled app reads them from the source tree.
async function sourceText(blockId, path) {
  const block = document.getElementById(blockId);
  if (block) return block.textContent;
  try {
    const r = await fetch(new URL(path, location.href));
    if (r.ok) return await r.text();
  } catch {}
  return null;
}
let versionPromise;
const appVersion = () => (versionPromise ??= globalThis.__BOO_BUILD?.version
  ? Promise.resolve(globalThis.__BOO_BUILD.version)
  : sourceText('', '../VERSION').then((v) => (v ? `${v.trim()} (development)` : 'development')));

function aboutLine() {
  const v = el('span', {}, 'BOO Reader');
  appVersion().then((ver) => v.append(` ${ver}`));
  return el('p', { class: 'fine about-line' }, v, ' · ', el('a', { href: '#/about' }, 'About & licences'));
}

function renderAbout() {
  setCrumbs([
    { text: state.library ? state.sourceLabel : 'Start', href: '#/' },
    { text: 'About & licences' },
  ]);
  const version = el('span', {});
  appVersion().then((v) => (version.textContent = v));
  const licence = (title, blockId, path) => {
    const pre = el('pre', {}, 'Loading…');
    sourceText(blockId, path).then((t) => {
      pre.textContent = t ?? `Not available here: see ${path.replace(/^\.\.\//, '')} in the source.`;
    });
    return el('details', {}, el('summary', {}, title), pre);
  };
  main.replaceChildren(el('div', { class: 'start' },
    el('div', { class: 'start-card about' },
      el('h1', {}, 'BOO Reader'),
      el('p', { class: 'version' }, 'Version ', version),
      el('p', {}, 'Reads IBM BookManager .boo books in the browser. Books are decoded on this computer; nothing is uploaded.'),
      el('p', {},
        'BOO Reader is free software: you can redistribute it and/or modify it under the terms of the ',
        'GNU General Public License as published by the Free Software Foundation, either version 3 of the ',
        'License, or (at your option) any later version. It is distributed WITHOUT ANY WARRANTY.'),
      el('p', {}, 'Source code: ', el('a', { href: SOURCE_URL, target: '_blank', rel: 'noopener' }, SOURCE_URL)),
      el('p', {},
        'The BookManager format is decoded by ',
        el('a', { href: 'https://github.com/cyberdotgent/geist', target: '_blank', rel: 'noopener' }, 'Geist'),
        ' (libgeist, Apache-2.0), compiled to WebAssembly with Emscripten, with libpng, zlib and giflib.'),
      licence('GNU General Public License, version 3', 'boo-license', '../LICENSE'),
      licence('Third-party notices', 'boo-notices', '../THIRD-PARTY-NOTICES.md'),
      el('p', {}, el('a', { href: '#/' }, state.library ? '← Back to the library' : '← Back')),
    )));
}

// ---- breadcrumbs -----------------------------------------------------------

function setCrumbs(parts) {
  const c = $('#crumbs');
  c.replaceChildren();
  parts.forEach((p, i) => {
    if (i) c.append(el('span', { class: 'sep' }, '›'));
    c.append(p.href ? el('a', { href: p.href, title: p.text }, p.text)
      : el('span', { class: 'here', title: p.text }, p.text));
  });
  document.title = parts.length ? `${parts.at(-1).text} — BOO Reader` : 'BOO Reader';
}

// ---- library view ----------------------------------------------------------

function renderLibrary(shelfKey) {
  const lib = state.library;
  const shelf = shelfKey ? lib.shelves.find((s) => s.key === shelfKey) : null;
  const books = shelf ? shelf.books.map((k) => lib.books.get(k))
    : [...lib.books.values()];
  setCrumbs([
    { text: state.sourceLabel, href: shelf ? '#/' : null },
    ...(shelf ? [{ text: shelf.title }] : []),
  ]);

  const side = el('aside', { class: 'side' },
    el('div', { class: 'side-head' },
      el('h2', {}, state.library.title || state.sourceLabel),
      el('div', { class: 'sub' }, `${lib.books.size} books · ${lib.shelves.filter((s) => !s.synthetic).length} shelves`),
      el('div', { class: 'start-actions', style: { margin: 0 } },
        el('button', { onclick: pickDirectory }, 'Open folder…'),
        el('button', { onclick: () => $('#pick-files').click() }, 'Open books…'))),
    el('div', { class: 'side-body' },
      el('a', { class: 'shelf' + (shelf ? '' : ' current'), href: '#/' },
        el('span', {}, 'All books'), el('span', { class: 'n' }, lib.books.size)),
      // A catch-all shelf holding every book would just repeat "All books".
      lib.shelves.filter((s) => !(s.synthetic && s.books.length === lib.books.size)).map((s) => el('a', {
        class: 'shelf' + (s === shelf ? ' current' : ''), href: `#/shelf/${enc(s.key)}`, title: s.key,
      }, el('span', {}, s.title), el('span', { class: 'n' }, s.books.length)))),
    el('div', { class: 'side-foot' }, aboutLine()));

  const filter = el('input', {
    type: 'search', placeholder: 'Filter by title, number or file…',
    value: state.filter ?? '', 'aria-label': 'Filter books',
  });
  const tbody = el('tbody');
  const cols = [
    ['title', 'Title', (b) => bookTitle(b).toLowerCase().replace(/^[^a-z0-9]+/, '')],
    ['doc', 'Document', (b) => b.doc],
    ['key', 'File', (b) => b.key],
    ['date', 'Date', (b) => dateKey(b.date)],
  ];
  const thead = el('thead', {}, el('tr', {}, cols.map(([k, label]) => el('th', {
    'aria-sort': state.sort.col === k ? (state.sort.dir > 0 ? 'ascending' : 'descending') : null,
    onclick: () => {
      state.sort = { col: k, dir: state.sort.col === k ? -state.sort.dir : 1 };
      prefs.set('sort', state.sort);
      renderLibrary(shelfKey);
    },
  }, label))));

  const rows = new Map(); // book key -> its <tr>
  let shown = [];
  function row(b) {
    const probe = lib.probe;
    const cls = probe?.current === b ? 'reading' : probe?.pending.has(b) ? 'pending' : null;
    const tr = el('tr', { class: cls, onclick: () => (location.hash = bookHref(b.key)) },
      el('td', { class: 'title' }, el('a', { href: bookHref(b.key) }, bookTitle(b))),
      el('td', { class: 'mono' }, b.doc),
      el('td', { class: 'mono', title: b.entry.path }, b.key),
      el('td', { class: 'mono' }, /^\d\d\/\d\d\/\d\d/.test(b.date) ? b.date.slice(0, 8) : b.date));
    if (cls) tr.title = cls === 'reading' ? 'Reading this book\u2019s title\u2026' : 'Waiting to read this book\u2019s title';
    rows.set(b.key, tr);
    return tr;
  }
  function showProgress() {
    const p = lib.probe;
    status.hidden = !p;
    if (!p) return;
    const done = p.total - p.pending.size;
    status.replaceChildren(`Reading titles\u2026 ${done} of ${p.total}`,
      el('progress', { max: p.total, value: done }));
  }
  function fill() {
    const q = filter.value.trim().toLowerCase();
    state.filter = filter.value;
    const [, , keyOf] = cols.find(([k]) => k === state.sort.col) ?? cols[0];
    shown = books
      .filter((b) => !q || `${bookTitle(b)} ${b.doc} ${b.key}`.toLowerCase().includes(q))
      .sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0) * state.sort.dir);
    rows.clear();
    tbody.replaceChildren(...shown.map(row));
    count.textContent = shown.length === books.length ? `${books.length} books` : `${shown.length} of ${books.length}`;
    showProgress();
  }
  // One book's row changed: redraw it in place, without re-sorting, so rows
  // don't jump about while titles arrive.
  function update(b, filled) {
    const old = rows.get(b.key);
    if (old?.isConnected) {
      const tr = row(b);
      if (filled) tr.classList.add('filled');
      old.replaceWith(tr);
    }
    showProgress();
  }
  const count = el('span', { class: 'sub' });
  const status = el('span', { class: 'probe-status', role: 'status', hidden: true });
  filter.addEventListener('input', fill);
  state.libView = { tbody, fill, update, order: () => shown };

  main.replaceChildren(el('div', { class: 'split' }, side,
    el('section', { class: 'pane lib' },
      el('div', { class: 'lib-head' }, el('h1', {}, shelf ? shelf.title : 'All books'), count, status, filter),
      el('table', { class: 'books' }, thead, tbody))));
  fill();
  filter.focus({ preventScroll: true });
}

// ---- opening a book --------------------------------------------------------

async function openBook(key) {
  if (state.book?.key === key && state.info) return true;
  const book = state.library.books.get(key);
  if (!book) return false;
  if (state.opening?.key !== key) {
    state.opening = {
      key,
      promise: (async () => {
        const file = await book.entry.getFile();
        return call('open', { key, file });
      })(),
    };
  }
  const opening = state.opening;
  const info = await opening.promise.finally(() => {
    if (state.opening === opening) state.opening = null;
  });
  if (info.documentNumber && !book.doc) book.doc = info.documentNumber;
  if (info.title) titleCache.set(book, info.title);
  state.book = book;
  state.info = info;
  state.tocIndex = new Map(info.toc.map((t, i) => [t.id, i]));
  state.search = null;
  return true;
}

// ---- reader ----------------------------------------------------------------

let reader = null; // DOM handles of the reader view while it is shown

function buildReader() {
  const book = state.book;
  const info = state.info;

  const searchInput = el('input', { type: 'search', placeholder: 'Search this book', 'aria-label': 'Search this book' });
  const searchForm = el('form', { class: 'side-search', onsubmit: (e) => { e.preventDefault(); runSearch(searchInput.value); } },
    searchInput, el('button', { type: 'submit' }, 'Find'));
  const tocBody = el('div', { class: 'side-body', role: 'tree' });
  const side = el('aside', { class: 'side' },
    el('div', { class: 'side-head' },
      el('h2', {}, el('a', { href: bookHref(book.key), style: { color: 'inherit', textDecoration: 'none' } }, info.title || bookTitle(book))),
      el('div', { class: 'sub' }, [info.documentNumber, `${info.toc.length} topics`].filter(Boolean).join(' · ')),
      searchForm),
    tocBody);
  const pane = el('section', { class: 'pane' });
  main.replaceChildren(el('div', { class: 'split reading' }, side, pane));

  // Contents: a flat list indented by level, children collapsed under a
  // twisty. Flat keeps 2,000-topic books quick to build and toggle.
  const rows = info.toc.map((t, i) => {
    const hasKids = info.toc[i + 1] && info.toc[i + 1].level > t.level;
    const tw = el('button', {
      class: 'tw' + (hasKids ? '' : ' leaf'), tabindex: -1, 'aria-label': 'Expand',
      onclick: (e) => { e.preventDefault(); e.stopPropagation(); toggle(i); },
    }, '▸');
    // Show numbered ids (1.2.3, A.1) as section numbers; named ones are noise.
    const idLabel = /^([0-9]+|[A-Z])(\.[0-9]+)+$/.test(t.id) ? el('span', { class: 'id' }, t.id) : null;
    const title = t.title.startsWith(t.id + ' ') ? t.title.slice(t.id.length + 1) : t.title;
    return el('a', { class: 'toc-row', href: bookHref(book.key, t.id), style: { '--lvl': t.level }, role: 'treeitem', 'data-i': i },
      tw, el('span', {}, idLabel, title || t.id));
  });
  const expanded = new Set();
  info.toc.forEach((t, i) => { if (t.level === 0 && info.toc.length < 60) expanded.add(i); });

  function layout() {
    // A row is visible when every ancestor is expanded.
    const stack = []; // [level, visibleChildren]
    rows.forEach((row, i) => {
      const lvl = info.toc[i].level;
      while (stack.length && stack.at(-1).lvl >= lvl) stack.pop();
      const visible = stack.every((s) => s.open);
      row.hidden = !visible;
      const tw = row.firstChild;
      tw.textContent = expanded.has(i) ? '▾' : '▸';
      tw.setAttribute('aria-label', expanded.has(i) ? 'Collapse' : 'Expand');
      stack.push({ lvl, open: visible && expanded.has(i) });
    });
  }
  function toggle(i) {
    expanded.has(i) ? expanded.delete(i) : expanded.add(i);
    layout();
  }
  function reveal(id) {
    const i = state.tocIndex.get(id);
    if (i == null) return;
    // Expand every ancestor.
    let lvl = info.toc[i].level;
    for (let j = i - 1; j >= 0 && lvl > 0; j--) {
      if (info.toc[j].level < lvl) { expanded.add(j); lvl = info.toc[j].level; }
    }
    layout();
    for (const r of tocBody.querySelectorAll('.toc-row.current')) r.classList.remove('current');
    rows[i].classList.add('current');
    rows[i].scrollIntoView({ block: 'nearest' });
  }
  function showToc() {
    tocBody.replaceChildren(...rows);
    layout();
    if (state.topic) reveal(state.topic);
  }

  async function runSearch(query) {
    query = query.trim();
    if (!query) { state.search = null; showToc(); return; }
    tocBody.replaceChildren(el('div', { class: 'side-note' }, 'Searching…'));
    try {
      const hits = await call('search', { key: book.key, query });
      if (state.book !== book) return;
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      state.search = { query, terms, hits };
      showHits();
    } catch (e) {
      tocBody.replaceChildren(el('div', { class: 'side-note' }, e.message));
    }
  }
  function showHits() {
    const { query, hits } = state.search;
    tocBody.replaceChildren(
      el('div', { class: 'side-note' },
        `${hits.length} topic${hits.length === 1 ? '' : 's'} match “${query}” · `,
        el('a', { href: '#', onclick: (e) => { e.preventDefault(); searchInput.value = ''; state.search = null; showToc(); } }, 'show contents')),
      ...hits.map((h) => el('a', { class: 'hit', href: bookHref(book.key, h.id) },
        el('span', { class: 'c' }, `${h.count}×`),
        el('div', { class: 't' }, h.title || h.id),
        h.snippet && el('div', { class: 's' }, h.snippet))));
  }

  showToc();
  reader = { book, pane, reveal, searchInput, showToc };
  return reader;
}

function renderBookInfo() {
  const { book, info } = state;
  const r = reader?.book === book ? reader : buildReader();
  state.topic = null;
  r.showToc();
  setCrumbs([{ text: state.sourceLabel, href: '#/' }, { text: info.title || bookTitle(book) }]);
  const last = positions.get(book);
  const first = info.toc.find((t) => !/^(COVER|TITLE|NOTICES|EDITION|CONTENTS|FIGURES|TABLES)$/i.test(t.id)) ?? info.toc[0];
  const row = (k, v) => v ? [el('dt', {}, k), el('dd', {}, v)] : [];
  r.pane.replaceChildren(el('div', { class: 'info-card' },
    el('h1', {}, info.title || bookTitle(book)),
    info.shortTitle && info.shortTitle !== info.title && el('div', { class: 'short' }, info.shortTitle),
    el('dl', {},
      row('Document', info.documentNumber),
      row('Built', info.date || book.date),
      row('Copyright', info.copyright),
      row('Authors', info.authors.join(', ')),
      row('File', `${book.entry.path} (${fmtSize(info.fileSize)})`),
      row('Contents', `${info.toc.length} topics, ${info.resources.length} images`),
      row('Shelves', book.shelves.map((k) => state.library.shelves.find((s) => s.key === k)?.title).filter(Boolean).join('; ')),
    ),
    el('div', { class: 'actions' },
      last && state.tocIndex.has(last) && el('button', { class: 'primary', onclick: () => (location.hash = bookHref(book.key, last)) },
        `Continue: ${info.toc[state.tocIndex.get(last)].title}`),
      first && el('button', { class: last ? '' : 'primary', onclick: () => (location.hash = bookHref(book.key, first.id)) }, 'Start reading'),
      info.toc.some((t) => t.id === 'CONTENTS') && el('button', { onclick: () => (location.hash = bookHref(book.key, 'CONTENTS')) }, 'Table of contents'),
    )));
  r.pane.scrollTop = 0;
}

let renderSeq = 0;
async function renderTopic(id, frag) {
  const { book, info } = state;
  const r = reader?.book === book ? reader : buildReader();
  const i = state.tocIndex.get(id);
  if (i == null) {
    toast(`Topic ${id} is not in this book`);
    location.replace(bookHref(book.key));
    return;
  }
  const t = info.toc[i];
  const sameTopic = state.topic === id && r.pane.querySelector('.geist-book');
  state.topic = id;
  r.reveal(id);
  setCrumbs([{ text: state.sourceLabel, href: '#/' },
    { text: info.title || bookTitle(book), href: bookHref(book.key) }, { text: t.title || id }]);
  positions.set(book, id);

  if (sameTopic) { scrollToFragment(r.pane, frag); return; }

  const seq = ++renderSeq;
  const loadingTimer = setTimeout(() => {
    if (seq === renderSeq) r.pane.replaceChildren(el('div', { class: 'loading' }, 'Rendering…'));
  }, 150);
  let out;
  try {
    out = await call('html', { key: book.key, id });
  } catch (e) {
    clearTimeout(loadingTimer);
    r.pane.replaceChildren(el('div', { class: 'loading' }, `Could not render ${id}: ${e.message}`));
    return;
  }
  clearTimeout(loadingTimer);
  if (seq !== renderSeq) return;

  const tpl = document.createElement('template');
  tpl.innerHTML = out.html;
  const content = tpl.content;
  rewriteLinks(content, book);
  const imgs = [...content.querySelectorAll('img[data-object]')];

  const prev = info.toc[i - 1];
  const next = info.toc[i + 1];
  const nav = el('div', { class: 'topic-nav' },
    el('button', { disabled: !prev, title: prev ? `Previous: ${prev.title}` : null, onclick: () => prev && (location.hash = bookHref(book.key, prev.id)) }, '‹ Prev'),
    el('span', { class: 'where' }, `${i + 1} / ${info.toc.length}`),
    out.severity !== 'typed' && el('span', { class: 'badge', title: 'libgeist could not fully structure this topic and shows its source layout instead' }, 'source layout'),
    el('button', { disabled: !next, title: next ? `Next: ${next.title}` : null, onclick: () => next && (location.hash = bookHref(book.key, next.id)) }, 'Next ›'));
  const article = el('article', { class: 'geist-book' });
  article.append(content);
  r.pane.replaceChildren(nav, el('div', { class: 'topic-wrap' }, article));

  const terms = state.search?.terms ?? state.highlight;
  if (terms?.length) highlight(article, terms);
  r.pane.scrollTop = 0;
  if (frag) scrollToFragment(r.pane, frag);
  else if (terms?.length) article.querySelector('mark')?.scrollIntoView({ block: 'center' });

  for (const img of imgs) loadImage(book, img);
}

function scrollToFragment(pane, frag) {
  if (!frag) { pane.scrollTop = 0; return; }
  const target = [...pane.querySelectorAll('[id]')].find((n) => n.id === frag);
  if (!target) return;
  target.scrollIntoView({ block: 'start' });
  pane.scrollTop -= 48; // clear the sticky nav
  const flash = target.closest('p, li, figure, table, h1, h2, h3, h4, div') ?? target;
  flash.classList.remove('flash');
  void flash.offsetWidth;
  flash.classList.add('flash');
}

// libgeist emits neutral geist: URLs; turn them into this app's routes.
function rewriteLinks(root, book) {
  for (const a of root.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href');
    if (href.startsWith('geist:topic/')) {
      const [id, frag] = href.slice('geist:topic/'.length).split('#');
      a.setAttribute('href', bookHref(book.key, decodeURIComponent(id), frag && decodeURIComponent(frag)));
    } else if (href.startsWith('geist:anchor/')) {
      // Not resolved at render time (the book-wide map was still building).
      a.setAttribute('href', `#/a/${enc(book.key)}/${href.slice('geist:anchor/'.length)}`);
    } else if (href.startsWith('geist:object/')) {
      a.dataset.object = decodeURIComponent(href.slice('geist:object/'.length));
      a.setAttribute('href', '#');
    } else if (href.startsWith('geist:book?')) {
      const q = new URLSearchParams(href.slice('geist:book?'.length));
      a.setAttribute('href', `#/xref?${q}`);
      a.classList.add('xref');
      const target = findBookByDoc(state.library, q.get('doc') ?? '');
      if (target) a.title = `In ${bookTitle(target)} (${target.doc})`;
      else { a.title = `${q.get('doc')} is not in this library`; a.classList.add('missing'); }
    } else if (href.startsWith('#')) {
      a.dataset.local = decodeURIComponent(href.slice(1));
      a.setAttribute('href', bookHref(book.key, state.topic, a.dataset.local));
    } else if (/^(https?|ftp):/i.test(href)) {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
  }
  for (const img of root.querySelectorAll('img[src^="geist:object/"]')) {
    img.dataset.object = decodeURIComponent(img.getAttribute('src').slice('geist:object/'.length));
    img.removeAttribute('src');
    img.classList.add('pending');
    img.decoding = 'async';
  }
}

async function imageUrl(book, id) {
  const k = `${book.key}\u0000${id}`;
  let url = state.images.get(k);
  if (!url) {
    const png = await call('png', { key: book.key, id });
    url = URL.createObjectURL(new Blob([png], { type: 'image/png' }));
    state.images.set(k, url);
  }
  return url;
}

async function loadImage(book, img) {
  try {
    img.src = await imageUrl(book, img.dataset.object);
  } catch (e) {
    img.alt = `[image ${img.dataset.object} could not be decoded: ${e.message}]`;
  } finally {
    img.classList.remove('pending');
  }
}

function highlight(root, terms) {
  const re = new RegExp(terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) if (re.test(walker.currentNode.data)) nodes.push(walker.currentNode);
  for (const node of nodes) {
    re.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const m of node.data.matchAll(re)) {
      frag.append(node.data.slice(last, m.index), el('mark', {}, m[0]));
      last = m.index + m[0].length;
    }
    frag.append(node.data.slice(last));
    node.replaceWith(frag);
  }
}

// Clicks inside a topic: stored images open in the lightbox.
main.addEventListener('click', async (e) => {
  const a = e.target.closest('a[data-object]');
  if (!a || !state.book) return;
  e.preventDefault();
  try {
    const lb = $('#lightbox');
    $('img', lb).src = await imageUrl(state.book, a.dataset.object);
    lb.hidden = false;
  } catch (err) {
    toast(err.message);
  }
});
$('#lightbox').onclick = () => ($('#lightbox').hidden = true);

// A link into another book: find it on the shelves, then the destination.
async function followXref(params) {
  const doc = params.get('doc') ?? '';
  const target = findBookByDoc(state.library, doc);
  if (!target) {
    toast(`${doc || 'That book'} is not in this library`);
    history.length > 1 ? history.back() : location.replace('#/');
    return;
  }
  main.replaceChildren(el('div', { class: 'loading' }, `Opening ${target.doc}…`));
  await openBook(target.key);
  const heading = params.get('heading');
  const spot = params.get('spot');
  const ids = [
    heading && `HDR${heading}`, spot && `SPT${spot}`, params.get('anchor'),
    params.get('target'), heading, spot,
  ];
  let dest = null;
  if (ids.some(Boolean)) {
    try { dest = await call('anchor', { key: target.key, ids }); } catch {}
  }
  location.replace(dest?.topic ? bookHref(target.key, dest.topic, dest.fragment) : bookHref(target.key));
}

// ---- keyboard ----------------------------------------------------------------

addEventListener('keydown', (e) => {
  if (e.target.closest('input, textarea, select') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'Escape') { $('#lightbox').hidden = true; return; }
  if (!state.book || !reader) return;
  if (e.key === '/') { e.preventDefault(); reader.searchInput.focus(); return; }
  const i = state.tocIndex.get(state.topic);
  if (i == null) return;
  const step = e.key === 'ArrowRight' || e.key === ']' ? 1 : e.key === 'ArrowLeft' || e.key === '[' ? -1 : 0;
  const t = step && state.info.toc[i + step];
  if (t) { e.preventDefault(); location.hash = bookHref(state.book.key, t.id); }
});

// ---- library-wide search ----------------------------------------------------

$('#lib-search').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = e.target.q.value.trim();
  if (q) location.hash = `#/search?q=${enc(q)}`;
});

let searchView = null; // { q, unsubscribe } while the results page is shown

function markTerms(text, terms) {
  if (!terms.length) return [text];
  const re = new RegExp(terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
  const out = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    out.push(text.slice(last, m.index), el('mark', {}, m[0]));
    last = m.index + m[0].length;
  }
  out.push(text.slice(last));
  return out;
}

async function renderSearch(q) {
  reader = null;
  searchView?.unsubscribe();
  const index = state.index;
  $('#lib-search').q.value = q;
  setCrumbs([{ text: state.sourceLabel, href: '#/' }, { text: `Search: ${q}` }]);

  const status = el('div', { class: 'search-status' });
  const results = el('div', { class: 'search-results' });
  main.replaceChildren(el('section', { class: 'pane lib search-page' },
    el('div', { class: 'lib-head' }, el('h1', {}, 'Search all books')), status, results));

  const expanded = new Set();
  let seq = 0;
  let lastShown = -1;

  async function run() {
    const mySeq = ++seq;
    let res;
    try {
      res = await index.query(q, 2000);
    } catch (e) {
      status.replaceChildren(el('div', { class: 'error' }, e.message));
      return;
    }
    if (mySeq !== seq || state.index !== index) return;
    const p = index.progress();
    lastShown = p.ready;
    const parts = [];
    if (!res.terms.length) parts.push('Type something to search for.');
    else {
      parts.push(el('strong', {}, `${res.topics.toLocaleString()} topic${res.topics === 1 ? '' : 's'}`),
        ` in ${res.books} book${res.books === 1 ? '' : 's'}`);
      if (res.topics > res.hits.length) parts.push(` (best ${res.hits.length.toLocaleString()} shown)`);
    }
    const prog = !p.complete ? el('div', { class: 'index-progress' },
      el('progress', { max: p.total, value: p.ready + p.failed }),
      el('span', {}, p.building
        ? `Reading books for search: ${p.ready + p.failed} of ${p.total}. Results so far cover the books read.`
        : `${p.ready} of ${p.total} books are indexed.`)) : null;
    const failed = p.failed ? el('div', { class: 'sub' }, `${p.failed} book(s) could not be read for search.`) : null;
    status.replaceChildren(...[el('div', {}, ...parts), prog, failed].filter(Boolean));

    // Group hits by book, books ordered by their best hit.
    const groups = new Map();
    for (const h of res.hits) {
      if (!groups.has(h.book)) groups.set(h.book, []);
      groups.get(h.book).push(h);
    }
    results.replaceChildren(...[...groups].map(([key, hits]) => {
      const book = state.library.books.get(key);
      const open = expanded.has(key);
      const shown = open ? hits : hits.slice(0, 4);
      return el('div', { class: 'search-group' },
        el('div', { class: 'search-book' },
          el('a', { href: bookHref(key) }, bookTitle(book)),
          el('span', { class: 'mono' }, book.doc || key),
          el('span', { class: 'sub' }, `${hits.length} topic${hits.length === 1 ? '' : 's'}`)),
        ...shown.map((h) => el('a', {
          class: 'hit', href: bookHref(key, h.id),
          onclick: () => { state.highlight = res.terms; state.search = null; },
        },
          el('div', { class: 't' }, h.title || h.id),
          el('div', { class: 's' }, ...markTerms(h.snippet, res.terms)))),
        hits.length > shown.length && el('button', {
          class: 'more', onclick: () => { expanded.add(key); run(); },
        }, `${hits.length - shown.length} more in this book`));
    }));
    if (res.terms.length && !res.hits.length && p.complete) {
      results.replaceChildren(el('div', { class: 'empty' }, `Nothing in this library matches “${q}”.`));
    }
  }

  // Refresh while books are still being read, at most every 750 ms.
  let timer = null;
  const unsubscribe = index.onProgress((p) => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (searchView?.unsubscribe === unsubscribe && (p.ready !== lastShown || !p.building)) run();
    }, 750);
  });
  searchView = { q, unsubscribe };
  await index.cachedLoad;
  if (searchView?.unsubscribe !== unsubscribe) return;
  run();
  if (!index.complete) index.build();
}

// ---- router ------------------------------------------------------------------

async function route() {
  const hash = location.hash || '#/';
  if (hash === '#/about') {
    searchView?.unsubscribe(); searchView = null;
    renderAbout();
    return;
  }
  if (!state.library) {
    if (!state.loading) renderStart();
    return;
  }
  if (!hash.startsWith('#/search')) { searchView?.unsubscribe(); searchView = null; }
  if (hash.startsWith('#/search')) {
    const q = new URLSearchParams(hash.split('?')[1] ?? '').get('q') ?? '';
    renderSearch(q);
    return;
  }
  if (hash.startsWith('#/xref?')) {
    await followXref(new URLSearchParams(hash.slice('#/xref?'.length)));
    return;
  }
  const parts = hash.slice(2).split('/').map(decodeURIComponent);
  if (parts[0] === 'a' && parts[1] && parts[2]) {
    // Deferred in-book anchor: look it up, then go there.
    const key = parts[1].toUpperCase();
    try {
      await openBook(key);
      const dest = await call('anchor', { key, ids: [parts[2]] });
      if (dest?.resource) {
        location.replace(bookHref(key, state.topic));
        const id = dest.resource.replace(/^resource:/, '');
        $('img', $('#lightbox')).src = await imageUrl(state.book, id);
        $('#lightbox').hidden = false;
      } else if (dest?.topic) {
        location.replace(bookHref(key, dest.topic, dest.fragment));
      } else {
        toast(`Nothing in this book is named ${parts[2]}`);
        history.back();
      }
    } catch (e) {
      toast(e.message);
      history.back();
    }
    return;
  }
  if (parts[0] === 'b' && parts[1]) {
    const key = parts[1].toUpperCase();
    if (!state.library.books.has(key)) {
      toast(`${key} is not in this library`);
      location.replace('#/');
      return;
    }
    if (state.book?.key !== key) {
      reader = null;
      main.replaceChildren(el('div', { class: 'loading' }, `Opening ${key}…`));
    }
    try {
      await openBook(key);
    } catch (e) {
      main.replaceChildren(el('div', { class: 'loading' }, `Could not open ${key}: ${e.message}`));
      return;
    }
    if (location.hash !== hash) return; // the user moved on meanwhile
    if (parts[2]) await renderTopic(parts[2], parts[3]);
    else renderBookInfo();
    return;
  }
  reader = null;
  state.highlight = null;
  renderLibrary(parts[0] === 'shelf' ? parts[1] : null);
}
addEventListener('hashchange', route);

// ---- boot --------------------------------------------------------------------

(async function boot() {
  const manifest = new URLSearchParams(location.search).get('library');
  if (manifest) {
    loadLibrary(entriesFromManifest(manifest), manifest.replace(/^.*\//, '').replace(/\.json$/, ''));
    return;
  }
  // Reopen the last folder without a prompt when the browser still grants it.
  const saved = await handles.load();
  if (saved && (await saved.queryPermission?.({ mode: 'read' })) === 'granted') {
    loadLibrary(entriesFromDirectoryHandle(saved), saved.name);
    return;
  }
  route();
})();

// For debugging from the console.
window.booReader = { state, call, loadLibrary, entriesFromFileList };
