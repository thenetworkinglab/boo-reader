// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 thenetworkinglab
// Library-wide full-text search. Holds every indexed topic's text in memory
// and answers queries by scanning it: a full CD is tens of MB of text, which
// a linear scan covers in well under a second, with no index to build or
// keep consistent.

const books = new Map(); // book key -> [{ id, title, text, lower, titleLower }]

// "quoted phrases" and bare words; every one must appear in the topic.
function parse(q) {
  const terms = [];
  const re = /"([^"]+)"|(\S+)/g;
  for (const m of q.toLowerCase().matchAll(re)) {
    const t = (m[1] ?? m[2]).trim();
    if (t && !terms.includes(t)) terms.push(t);
  }
  return terms;
}

function count(hay, needle, cap) {
  let n = 0;
  for (let i = hay.indexOf(needle); i >= 0 && n < cap; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

function snippet(t, terms) {
  // Centre on the rarest term's first hit: it is the most telling.
  let best = -1, at = -1;
  for (const w of terms) {
    const i = t.lower.indexOf(w);
    if (i < 0) continue;
    const c = count(t.lower, w, 50);
    if (best < 0 || c < best) { best = c; at = i; }
  }
  if (at < 0) return t.text.slice(0, 200);
  const start = Math.max(0, t.text.lastIndexOf(' ', Math.max(0, at - 80)) + 1);
  let end = Math.min(t.text.length, at + 160);
  const sp = t.text.indexOf(' ', end);
  if (sp > 0 && sp - end < 20) end = sp;
  return (start > 0 ? '…' : '') + t.text.slice(start, end).replace(/\s+/g, ' ').trim() +
    (end < t.text.length ? '…' : '');
}

const ops = {
  add({ book, topics }) {
    books.set(book, topics.map(([id, title, text]) => ({
      id, title, text, lower: text.toLowerCase(), titleLower: title.toLowerCase(),
    })));
    return books.size;
  },

  clear() {
    books.clear();
    return true;
  },

  query({ q, limit = 1000 }) {
    const terms = parse(q);
    if (!terms.length) return { terms, hits: [], topics: 0, books: 0 };
    const t0 = performance.now();
    const hits = [];
    const hitBooks = new Set();
    for (const [book, topics] of books) {
      for (const t of topics) {
        let score = 0;
        let ok = true;
        for (const w of terms) {
          const inTitle = t.titleLower.includes(w);
          const n = count(t.lower, w, 25);
          if (!n && !inTitle) { ok = false; break; }
          score += n + (inTitle ? 15 : 0);
        }
        if (!ok) continue;
        hitBooks.add(book);
        hits.push({ book, id: t.id, title: t.title, score, t });
      }
    }
    hits.sort((a, b) => b.score - a.score);
    const top = hits.slice(0, limit).map(({ t, ...h }) => ({ ...h, snippet: snippet(t, terms) }));
    return {
      terms, hits: top, topics: hits.length, books: hitBooks.size,
      searched: books.size, ms: Math.round(performance.now() - t0),
    };
  },
};

self.onmessage = ({ data: { id, op, args } }) => {
  try {
    self.postMessage({ id, result: ops[op](args ?? {}) });
  } catch (e) {
    self.postMessage({ id, error: String(e?.message ?? e) });
  }
};
