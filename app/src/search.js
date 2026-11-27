// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 thenetworkinglab
// Library-wide search: extract every book's topic text once (a pool of
// libgeist workers), cache it in IndexedDB, and hand it to the search worker.
import { createClient, geistWorkerUrl, workerUrl } from './rpc.js';
import { texts } from './store.js';

// Bump when extraction output changes, so cached text is rebuilt.
const INDEX_VERSION = 1;

const searcher = createClient(workerUrl('search'));

function poolSize() {
  const cores = navigator.hardwareConcurrency || 4;
  return Math.max(1, Math.min(4, cores - 2));
}

export class LibraryIndex {
  constructor(library) {
    this.library = library;
    this.ready = new Set();       // book keys searchable now
    this.failed = new Map();      // book key -> error message
    this.building = false;
    this.cancelled = false;
    this.listeners = new Set();
    this.cachedLoad = searcher.call('clear').then(() => this.loadCached());
  }

  get total() { return this.library.books.size; }
  get complete() { return this.ready.size + this.failed.size >= this.total; }

  progress() {
    return { ready: this.ready.size, failed: this.failed.size, total: this.total,
      building: this.building, complete: this.complete };
  }

  onProgress(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    const p = this.progress();
    for (const fn of this.listeners) fn(p);
  }

  async fingerprint(book) {
    const e = book.entry;
    if (e.remote) return `v${INDEX_VERSION}|${e.path}|${e.size ?? ''}`;
    const f = await e.getFile();
    return `v${INDEX_VERSION}|${e.path}|${f.size}|${f.lastModified}`;
  }

  // Whatever earlier visits already extracted: cheap, so done on every load.
  async loadCached() {
    for (const book of this.library.books.values()) {
      if (this.cancelled) return;
      try {
        const fp = await this.fingerprint(book);
        book.indexFp = fp;
        const hit = await texts.get(fp);
        if (hit?.topics) {
          await searcher.call('add', { book: book.key, topics: hit.topics });
          this.ready.add(book.key);
        }
      } catch {}
    }
    this.emit();
  }

  // Extract every book not yet indexed. Resolves when all are done.
  async build() {
    await this.cachedLoad;
    if (this.building || this.complete) return;
    this.building = true;
    this.emit();
    const queue = [...this.library.books.values()]
      .filter((b) => !this.ready.has(b.key) && !this.failed.has(b.key))
      .sort((a, b) => (a.entry.size ?? 0) - (b.entry.size ?? 0));
    const workers = Array.from({ length: Math.min(poolSize(), queue.length) },
      () => createClient(geistWorkerUrl));
    await Promise.all(workers.map(async (w) => {
      while (queue.length && !this.cancelled) {
        const book = queue.shift();
        try {
          const file = await book.entry.getFile({ transient: true });
          const out = await w.call('extract', { file });
          const fp = book.indexFp ?? await this.fingerprint(book);
          texts.put(fp, { title: out.title, doc: out.documentNumber, topics: out.topics });
          await searcher.call('add', { book: book.key, topics: out.topics });
          this.ready.add(book.key);
        } catch (e) {
          this.failed.set(book.key, e.message);
        }
        this.emit();
      }
    }));
    for (const w of workers) w.terminate();
    this.building = false;
    this.emit();
  }

  query(q, limit) {
    return searcher.call('query', { q, limit });
  }

  dispose() {
    this.cancelled = true;
    this.listeners.clear();
  }
}
