// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 thenetworkinglab
// A library is the set of .boo books (and .bks shelves) found under whatever
// the user opened: a directory handle, a webkitdirectory FileList, dropped
// folders, loose files, or an HTTP manifest. Every source is reduced to the
// same "entry" shape:
//
//   { path: 'BOOKS/A3A4FM01.BOO', name: 'A3A4FM01.BOO', size?, getFile(): Promise<File> }

const BOOK_RE = /\.boo$/i;
const SHELF_RE = /\.bks$/i;
const MAX_DEPTH = 6;

export const stem = (name) => name.replace(/\.[^.]*$/, '').toUpperCase();

// ---- sources ---------------------------------------------------------------

// File System Access API directory handle (Chromium).
export async function entriesFromDirectoryHandle(dir) {
  const out = [];
  async function walk(handle, prefix, depth) {
    for await (const child of handle.values()) {
      const path = prefix + child.name;
      if (child.kind === 'directory') {
        if (depth < MAX_DEPTH) await walk(child, path + '/', depth + 1);
      } else if (BOOK_RE.test(child.name) || SHELF_RE.test(child.name)) {
        out.push({ path, name: child.name, getFile: () => child.getFile() });
      }
    }
  }
  await walk(dir, '', 0);
  return out;
}

// <input type=file webkitdirectory> or <input type=file multiple>.
export function entriesFromFileList(files) {
  const out = [];
  for (const f of files) {
    if (!BOOK_RE.test(f.name) && !SHELF_RE.test(f.name)) continue;
    out.push({ path: f.webkitRelativePath || f.name, name: f.name, size: f.size,
      getFile: async () => f });
  }
  return out;
}

// Drag and drop: folders arrive as FileSystemEntry trees in every browser.
export async function entriesFromDataTransfer(dt) {
  const roots = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  const out = [];
  const fileOf = (e) => new Promise((res, rej) => e.file(res, rej));
  const readAll = async (dir) => {
    const reader = dir.createReader();
    const all = [];
    for (;;) {
      const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) return all;
      all.push(...batch);
    }
  };
  async function walk(entry, depth) {
    if (entry.isDirectory) {
      if (depth < MAX_DEPTH) for (const c of await readAll(entry)) await walk(c, depth + 1);
    } else if (BOOK_RE.test(entry.name) || SHELF_RE.test(entry.name)) {
      const file = await fileOf(entry);
      out.push({ path: entry.fullPath.replace(/^\//, ''), name: entry.name,
        size: file.size, getFile: async () => file });
    }
  }
  for (const r of roots) await walk(r, 0);
  return out;
}

// A library served over HTTP: a JSON manifest (see tools/make-manifest.py)
// listing paths relative to the manifest. Books are fetched when opened.
export async function entriesFromManifest(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const manifest = await res.json();
  const base = new URL(manifest.base ?? '.', new URL(url, location.href));
  const entries = manifest.files.map((f) => {
    const path = typeof f === 'string' ? f : f.path;
    const name = path.split('/').pop();
    let file = null;
    return {
      path, name, size: f.size, remote: true,
      // Books being read stay cached; { transient: true } (the search
      // indexer) fetches without keeping the whole library in memory.
      getFile: async ({ transient = false } = {}) => {
        if (file) return file;
        const r = await fetch(new URL(path.split('/').map(encodeURIComponent).join('/'), base));
        if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
        const got = new File([await r.blob()], name);
        if (!transient) file = got;
        return got;
      },
    };
  });
  return { title: manifest.title, entries };
}

// ---- shelves ---------------------------------------------------------------

// A .BKS shelf is plain text (code page 850, CRLF, ^Z-terminated):
//   BKSHELF=<name>  BKSTITLE=<title>  BKSDATETIME=…  BKSINDEX=…  BKIBOOKS=<n>
// then per book:  SH<doc number> / ST <title> / BKNAME=<file stem> /
//                 BKDATETIME=… / BKFLAG=…
export function parseShelf(text, fallbackName) {
  const shelf = { key: stem(fallbackName), title: '', date: '', books: [] };
  let cur = null;
  for (const raw of text.replace(/\x1a.*$/s, '').split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) continue;
    const eq = line.indexOf('=');
    const k = eq > 0 ? line.slice(0, eq) : '';
    const v = eq > 0 ? line.slice(eq + 1).trim() : '';
    if (k === 'BKSHELF') shelf.key = v.toUpperCase() || shelf.key;
    else if (k === 'BKSTITLE') shelf.title = v;
    else if (k === 'BKSDATETIME') shelf.date = v;
    else if (k === 'BKNAME') { cur = cur ?? {}; cur.name = v.toUpperCase(); }
    else if (k === 'BKDATETIME') { if (cur) cur.date = v; }
    else if (k === 'BKFLAG') { if (cur) cur.flag = v; }
    else if (line.startsWith('SH')) {
      if (cur?.name) shelf.books.push(cur);
      cur = { doc: line.slice(2).trim() };
    } else if (line.startsWith('ST')) {
      cur = cur ?? {};
      cur.title = line.slice(2).trim();
    }
  }
  if (cur?.name) shelf.books.push(cur);
  if (!shelf.title) shelf.title = shelf.key;
  return shelf;
}

// Code page 850, which the Web's TextDecoder does not offer.
const CP850_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´\u00ad±‗¾¶§÷¸°¨·¹³²■\u00a0';
const cp850 = {
  decode(buf) {
    const bytes = new Uint8Array(buf);
    let s = '';
    for (const b of bytes) s += b < 128 ? String.fromCharCode(b) : CP850_HIGH[b - 128];
    return s;
  },
};

// ---- the library -----------------------------------------------------------

export async function buildLibrary(entries, title = '') {
  const books = new Map();
  const duplicates = [];
  for (const e of entries.filter((e) => BOOK_RE.test(e.name))
                         .sort((a, b) => a.path.localeCompare(b.path))) {
    const key = stem(e.name);
    if (books.has(key)) { duplicates.push(e.path); continue; }
    books.set(key, { key, entry: e, title: '', doc: '', date: '', shelves: [] });
  }

  const shelves = [];
  for (const e of entries.filter((e) => SHELF_RE.test(e.name))) {
    try {
      const file = await e.getFile();
      const shelf = parseShelf(cp850.decode(await file.arrayBuffer()), e.name);
      shelf.books = shelf.books.filter((b) => {
        const book = books.get(b.name);
        if (!book) return false;
        book.title ||= b.title ?? '';
        book.doc ||= b.doc ?? '';
        book.date ||= b.date ?? '';
        if (!book.shelves.includes(shelf.key)) book.shelves.push(shelf.key);
        return true;
      }).map((b) => b.name);
      if (shelf.books.length && !shelves.some((s) => s.key === shelf.key)) shelves.push(shelf);
    } catch (err) {
      console.warn('shelf', e.path, err);
    }
  }
  shelves.sort((a, b) => a.title.localeCompare(b.title));

  // Group books no shelf claims under their folder, so loose collections
  // still read as something.
  const unshelved = [...books.values()].filter((b) => !b.shelves.length);
  if (unshelved.length) {
    const key = '~UNSHELVED';
    shelves.push({ key, title: shelves.length ? 'Books on no shelf' : 'All books',
      date: '', books: unshelved.map((b) => b.key), synthetic: true });
    for (const b of unshelved) b.shelves.push(key);
  }

  return { title, books, shelves, duplicates };
}

// Book key from a cross-book document number. A reference omits the edition
// suffix the book's own number carries (SC31-6055 names SC31-6055-01), and
// shelf numbers sometimes carry a level letter, so compare stems.
export function findBookByDoc(library, doc) {
  const norm = (d) => d.toUpperCase().replace(/\s+/g, '');
  const want = norm(doc);
  const stemOf = (d) => norm(d).split('-').slice(0, 2).join('-');
  let best = null;
  for (const b of library.books.values()) {
    if (!b.doc) continue;
    const have = norm(b.doc);
    if (have === want) return b;
    if (stemOf(have) === stemOf(want)) {
      // Prefer the newest edition the library holds.
      if (!best || have > norm(best.doc)) best = b;
    }
  }
  return best;
}
