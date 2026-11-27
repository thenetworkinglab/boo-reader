// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 thenetworkinglab
// Persistence: small preferences and reading positions in localStorage, the
// last directory handle (Chromium only) in IndexedDB, since handles are
// structured-cloneable but not JSON.

const PREFIX = 'boo_reader:';

export const prefs = {
  get(k, dflt) {
    try {
      const v = localStorage.getItem(PREFIX + k);
      return v === null ? dflt : JSON.parse(v);
    } catch { return dflt; }
  },
  set(k, v) {
    try { localStorage.setItem(PREFIX + k, JSON.stringify(v)); } catch {}
  },
};

// Reading position per book, keyed by file stem plus document number so a
// different book that happens to share a file name doesn't inherit it.
export const positions = {
  get: (book) => prefs.get(`pos:${book.key}:${book.doc}`, null),
  set: (book, topic) => prefs.set(`pos:${book.key}:${book.doc}`, topic),
};

function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('boo_reader', 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('text')) db.createObjectStore('text');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

let dbPromise = null;
async function kv(mode, fn, store = 'kv') {
  const db = await (dbPromise ??= idb());
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  });
}

export const handles = {
  async save(handle) {
    try { await kv('readwrite', (s) => s.put(handle, 'lastDirectory')); } catch {}
  },
  async load() {
    try { return (await kv('readonly', (s) => s.get('lastDirectory'))) ?? null; } catch { return null; }
  },
  async clear() {
    try { await kv('readwrite', (s) => s.delete('lastDirectory')); } catch {}
  },
};

// Extracted topic text per book, keyed by a fingerprint of the book file, so
// a library is read for search once and not again until a book changes.
export const texts = {
  async get(fp) {
    try { return (await kv('readonly', (s) => s.get(fp), 'text')) ?? null; } catch { return null; }
  },
  async put(fp, value) {
    try { await kv('readwrite', (s) => s.put(value, fp), 'text'); } catch (e) { console.warn('index cache', e); }
  },
  async clear() {
    try { await kv('readwrite', (s) => s.clear(), 'text'); } catch {}
  },
};
