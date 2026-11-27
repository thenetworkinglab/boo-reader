# The app

Developer notes for `app/`. For using and building BOO Reader, see the
[top-level README](../README.md).

The app is plain ES modules with no npm, no framework and no build step
during development. `tools/build-single.py` bundles it into the single
`dist/boo-reader.html`: it inlines the stylesheets, every module, both
workers, and `geist.wasm` (gzipped and base64-encoded), because a page
opened from `file://` can't load other files.

## Develop it

Edit the files in `app/` and serve them. Module workers need `http://`, so
the unbundled app won't run from `file://`.

```sh
python3 tools/serve.py 8770      # then open http://localhost:8770/app/
```

`tools/serve.py` is `http.server` plus `Cache-Control: no-cache`. Plain
`python3 -m http.server` works too, but browsers then cache the ES modules
heuristically and can keep running old code after an update.

`app/geist/geist.mjs` and `app/geist/geist.wasm` are copied in by the WASM
build (`cmake --build wasm/build`) and are not committed. They are the only generated files.

## Opening a library

| How | Where it works |
|---|---|
| **Open folder…** | Chromium browsers use the File System Access API, and the folder is offered again next visit ("Reopen …"). Other browsers fall back to `<input webkitdirectory>` |
| **Open books…** | Any `.boo`/`.bks` files |
| Drag and drop | Folders or files, in any browser |
| `?library=<manifest.json>` | A library hosted over HTTP. Generate the manifest with `tools/make-manifest.py <dir> <out.json>`; books are fetched as they are opened |

`.bks` shelves are parsed for shelf names, titles and document numbers. Books
no shelf mentions are grouped under "Books on no shelf", and their titles are
read from the books themselves: the list fills in one row at a time, top down,
with a "Reading titles… n of N" count (about 10 books a second). Titles read
this way are remembered per file, so reopening the same folder fills at once.

## Reading

- Contents tree, previous/next (← → or [ ]), deep links
  (`#/b/<BOOK>/<topic>/<anchor>`), and the last position per book is remembered.
- Links inside a book, links to figures and tables, and **links between
  books**: these are resolved by document number against the open library
  and land on the target heading (`#/xref?doc=…`).
- Images: libgeist converts IBM's legacy GDF vector and MMR bitmap formats to
  PNG. Click an image link to open it in a lightbox.
- **Search all books** (box in the top bar, `#/search?q=…`): words and
  `"quoted phrases"`, all of which must appear in a topic. Results are
  grouped by book and ranked by matches, with title matches weighted up.
  The first search reads every book's text with a pool of libgeist workers
  (smallest books first). Results appear while that runs, and the text is
  cached in IndexedDB per book file, so later visits search immediately.
  Opening a result highlights the terms in the topic.
- Search this book (`/` focuses the box in the contents pane). Its first
  search builds that book's text (about 2 s for an 11 MB book); later
  searches are instant.
- Font size, and light/dark/auto theme.

## Layout

| File | Role |
|---|---|
| `index.html`, `app.css` | Shell and chrome |
| `vendor/geist-html.css` | libgeist's published topic stylesheet (Apache-2.0), themed by `app.css` |
| `src/main.js` | Router, library view, reader |
| `src/library.js` | Library sources, `.bks` parser, cross-book lookup by document number |
| `src/geist-worker.js` | Owns the WASM module: WORKERFS mounts, an LRU of 4 open books, background anchor map, search |
| `src/search.js`, `src/search-worker.js` | Library-wide search: extraction pool, IndexedDB text cache, in-memory scan |
| `src/rpc.js` | Promise RPC to workers |
| `src/store.js` | Preferences and positions (localStorage), the directory handle (IndexedDB) |
