// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 thenetworkinglab
// Smoke test: open every .boo in a directory with the WASM build, render every
// topic to HTML and every stored image to PNG, and report what happened.
//
//   node wasm/test/smoke.mjs /path/to/BOOKS [more .boo files or dirs]
import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import createGeist from '../build/geist.mjs';

const G = await createGeist();
console.log('libgeist', G.libraryVersion());

const books = [];
for (const arg of process.argv.slice(2)) {
  const p = resolve(arg);
  if (statSync(p).isDirectory()) {
    for (const f of readdirSync(p).sort())
      if (/\.boo$/i.test(f)) books.push(join(p, f));
  } else books.push(p);
}

const mounts = new Map();
function mount(dir) {
  if (!mounts.has(dir)) {
    const at = `/m${mounts.size}`;
    G.FS.mkdir(at);
    G.FS.mount(G.NODEFS, { root: dir }, at);
    mounts.set(dir, at);
  }
  return mounts.get(dir);
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47];
const totals = { books: 0, openFail: 0, topics: 0, topicFail: 0, images: 0,
  imageFail: 0, sev: {}, links: {}, unresolved: 0, ms: 0 };
const failures = [];
const slow = [];

for (const path of books) {
  const name = basename(path);
  const t0 = performance.now();
  let book;
  try {
    book = new G.Book(`${mount(dirname(path))}/${name}`);
  } catch (e) {
    totals.openFail++; failures.push(`${name}: open: ${e.message}`); continue;
  }
  totals.books++;
  const info = JSON.parse(book.info());
  for (const t of info.toc) {
    totals.topics++;
    try {
      const html = book.topicHtml(t.id);
      const sev = book.topicDiagnostic(t.id);
      totals.sev[sev] = (totals.sev[sev] || 0) + 1;
      for (const m of html.matchAll(/(?:href|src)="(geist:[a-z]+|#)/g))
        totals.links[m[1]] = (totals.links[m[1]] || 0) + 1;
      totals.unresolved += (html.match(/geist-link--unresolved/g) || []).length;
      book.topicText(t.id);
    } catch (e) {
      totals.topicFail++; failures.push(`${name} ${t.id}: ${e.message}`);
    }
  }
  for (const r of info.resources) {
    totals.images++;
    try {
      const png = book.resourcePng(r.id);
      if (!PNG_SIG.every((b, i) => png[i] === b)) throw new Error('not a PNG');
    } catch (e) {
      totals.imageFail++; failures.push(`${name} resource ${r.id}: ${e.message}`);
    }
  }
  book.delete();
  const ms = performance.now() - t0;
  totals.ms += ms;
  slow.push([name, Math.round(ms), info.toc.length, info.resources.length]);
  process.stdout.write(`${name}\t${info.toc.length} topics\t${info.resources.length} images\t${Math.round(ms)} ms\t${info.title}\n`);
}

totals.ms = Math.round(totals.ms);
console.log('\nTOTALS', JSON.stringify(totals, null, 1));
console.log('slowest', slow.sort((a, b) => b[1] - a[1]).slice(0, 5));
console.log('heap MB', Math.round(G.HEAPU8.length / 1048576));
if (failures.length) {
  console.log(`\n${failures.length} FAILURES`);
  for (const f of failures.slice(0, 40)) console.log('  ' + f);
}
process.exit(failures.length ? 1 : 0);
