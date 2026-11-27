// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 thenetworkinglab
// Web Worker that owns libgeist (WASM). Books are mounted one at a time with
// WORKERFS, which reads straight from the File/Blob the page hands over, and
// kept open in a small LRU because each open book holds its bytes in the
// WASM heap.
import createGeist from '../geist/geist.mjs';

const MAX_OPEN = 4;
// The single-file build (tools/build-single.py) carries the WASM inline,
// gzipped and base64-encoded, because a page opened from file:// can fetch
// nothing; Emscripten's instantiateWasm hook then skips its own loader.
async function geistOptions() {
  const b64 = globalThis.__GEIST_WASM_GZ_B64;
  if (!b64) return {};
  const gz = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const bytes = await new Response(
    new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  return {
    instantiateWasm(imports, receive) {
      WebAssembly.instantiate(bytes, imports).then((r) => receive(r.instance, r.module));
      return {};
    },
  };
}
const geistReady = geistOptions().then(createGeist).then((m) => (G = m));
const open = new Map(); // key -> { book, info, dir, texts?: Map }
let mounts = 0;

let G = null; // set once the module is ready

function evict() {
  while (open.size > MAX_OPEN) close(open.keys().next().value);
}

// Synchronous, so evict() sees the map shrink.
function close(key) {
  const entry = open.get(key);
  if (!entry) return;
  open.delete(key);
  try { entry.book.delete(); } catch {}
  try { G.FS.unmount(entry.dir); G.FS.rmdir(entry.dir); } catch {}
}

async function get(key) {
  const entry = open.get(key);
  if (!entry) throw new Error(`book ${key} is not open`);
  // Touch for LRU order.
  open.delete(key);
  open.set(key, entry);
  return entry;
}

// The book-wide anchor map means lowering every topic, which takes seconds on
// a big book. Build it a few topics at a time so rendering requests queued
// behind it still get answered promptly.
async function linkInBackground(key, entry) {
  await new Promise((r) => setTimeout(r, 300)); // let the first topic render first
  while (open.get(key) === entry) {
    try {
      if (entry.book.buildLinks(4)) return;
    } catch { return; }
    await new Promise((r) => setTimeout(r, 5));
  }
}

const ops = {
  async version() {
    return (await geistReady).libraryVersion();
  },

  async open({ key, file }) {
    if (open.has(key)) return (await get(key)).info;
    await geistReady;
    const dir = `/b${mounts++}`;
    G.FS.mkdir(dir);
    G.FS.mount(G.WORKERFS, { blobs: [{ name: 'book.boo', data: file }] }, dir);
    let book;
    try {
      book = new G.Book(`${dir}/book.boo`);
    } catch (e) {
      try { G.FS.unmount(dir); G.FS.rmdir(dir); } catch {}
      throw e;
    }
    const info = JSON.parse(book.info());
    const entry = { book, info, dir };
    open.set(key, entry);
    evict();
    linkInBackground(key, entry);
    return info;
  },

  // Read a book's identity without keeping it open (for books no shelf names).
  async probe({ file }) {
    await geistReady;
    const dir = `/p${mounts++}`;
    G.FS.mkdir(dir);
    G.FS.mount(G.WORKERFS, { blobs: [{ name: 'book.boo', data: file }] }, dir);
    let book;
    try {
      book = new G.Book(`${dir}/book.boo`);
      const { title, shortTitle, documentNumber, date } = JSON.parse(book.info());
      return { title, shortTitle, documentNumber, date };
    } finally {
      try { book?.delete(); } catch {}
      try { G.FS.unmount(dir); G.FS.rmdir(dir); } catch {}
    }
  },

  // Every topic's plain text, for the library-wide search index. The book is
  // opened only for this and closed again.
  async extract({ file }) {
    await geistReady;
    const dir = `/x${mounts++}`;
    G.FS.mkdir(dir);
    G.FS.mount(G.WORKERFS, { blobs: [{ name: 'book.boo', data: file }] }, dir);
    let book;
    try {
      book = new G.Book(`${dir}/book.boo`);
      const info = JSON.parse(book.info());
      const topics = [];
      for (const t of info.toc) {
        let text = '';
        try { text = plain(book.topicText(t.id)); } catch {}
        topics.push([t.id, t.title, text]);
      }
      return { title: info.title, documentNumber: info.documentNumber, topics };
    } finally {
      try { book?.delete(); } catch {}
      try { G.FS.unmount(dir); G.FS.rmdir(dir); } catch {}
    }
  },

  async html({ key, id }) {
    const { book } = await get(key);
    return { html: book.topicHtml(id), severity: book.topicDiagnostic(id) };
  },

  async png({ key, id }) {
    const { book } = await get(key);
    const bytes = book.resourcePng(id);
    return { result: bytes, transfer: [bytes.buffer] };
  },

  async anchor({ key, ids }) {
    const { book } = await get(key);
    for (const id of ids) {
      if (!id) continue;
      const found = book.findAnchor(id);
      if (found) return JSON.parse(found);
    }
    return null;
  },

  // Case-insensitive search over every topic's text. Topic text is built on
  // the first search of a book and kept while the book stays open.
  async search({ key, query, limit = 500 }) {
    const entry = await get(key);
    const { book, info } = entry;
    if (!entry.texts) {
      entry.texts = new Map();
      for (const t of info.toc) {
        let text = '';
        try { text = plain(book.topicText(t.id)); } catch {}
        entry.texts.set(t.id, text);
      }
    }
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    const hits = [];
    for (const t of info.toc) {
      const text = entry.texts.get(t.id);
      const lower = text.toLowerCase();
      const title = t.title.toLowerCase();
      if (!terms.every((w) => lower.includes(w) || title.includes(w))) continue;
      let count = 0;
      for (const w of terms) {
        for (let i = lower.indexOf(w); i >= 0; i = lower.indexOf(w, i + w.length)) count++;
      }
      const at = lower.indexOf(terms[0]);
      const start = Math.max(0, at - 60);
      const snippet = at < 0 ? '' :
        (start ? '…' : '') + text.slice(start, at + 120).replace(/\s+/g, ' ').trim() + '…';
      hits.push({ id: t.id, title: t.title, count, snippet });
      if (hits.length >= limit) break;
    }
    return hits;
  },

  async close({ key }) {
    close(key);
    return true;
  },
};

// Markdown to plain text, near enough for search and snippets.
function plain(md) {
  return md
    .replace(/<a id="[^"]*"><\/a>/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!|<>~])/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/^\s*\|?[\s:|-]{3,}\|?\s*$/gm, '') // table rules
    .replace(/\|/g, ' ')
    .replace(/[*_`]+/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

self.onmessage = async ({ data: { id, op, args } }) => {
  try {
    const out = await ops[op](args ?? {});
    if (out && typeof out === 'object' && 'transfer' in out) {
      self.postMessage({ id, result: out.result }, out.transfer);
    } else {
      self.postMessage({ id, result: out });
    }
  } catch (e) {
    self.postMessage({ id, error: String(e?.message ?? e) });
  }
};
