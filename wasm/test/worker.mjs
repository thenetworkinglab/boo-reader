// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 thenetworkinglab
// Browser smoke-test worker: mount a Blob with WORKERFS, open it, render.
import createGeist from '../build/geist.mjs';

const G = await createGeist();
let n = 0;

self.onmessage = ({ data: { name, blob } }) => {
  const at = `/b${n++}`;
  const t0 = performance.now();
  try {
    G.FS.mkdir(at);
    G.FS.mount(G.WORKERFS, { blobs: [{ name, data: blob }] }, at);
    const book = new G.Book(`${at}/${name}`);
    const info = JSON.parse(book.info());
    const tOpen = performance.now() - t0;
    const pick = info.toc.find((t) => /^[0-9]/.test(t.id)) ?? info.toc[0];
    const html = book.topicHtml(pick.id);
    const firstImg = info.resources[0] ? book.resourcePng(info.resources[0].id) : null;
    let allMs = performance.now();
    for (const t of info.toc) book.topicHtml(t.id);
    allMs = performance.now() - allMs;
    book.delete();
    self.postMessage({
      ok: true, version: G.libraryVersion(), title: info.title,
      doc: info.documentNumber, topics: info.toc.length,
      images: info.resources.length, topic: pick, html,
      png: firstImg, openMs: Math.round(tOpen), allTopicsMs: Math.round(allMs),
    }, firstImg ? [firstImg.buffer] : []);
  } catch (e) {
    self.postMessage({ ok: false, error: String(e?.message ?? e) });
  }
};
self.postMessage({ ready: true });
