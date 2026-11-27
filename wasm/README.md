# geist.wasm

[libgeist](https://github.com/cyberdotgent/geist) (the `../geist` submodule) compiled to WebAssembly with Emscripten, plus a small
Embind wrapper (`geist_wasm.cpp`) that the BOO Reader app calls from a Web
Worker.

## Build

Requires Emscripten (tested with 7.0.1 from Homebrew). libpng, giflib and zlib
come from Emscripten's ports, so nothing else is needed.

```sh
emcmake cmake -S wasm -B wasm/build      # from the repository root
cmake --build wasm/build -j8
```

This produces `wasm/build/geist.mjs` (an ES module exporting the factory
`createGeist`) and `wasm/build/geist.wasm` (about 3.4 MB).
`CMakeLists.txt` reads the library's source list from `../geist/CMakeLists.txt`,
so pulling a newer Geist needs only a rebuild.

## API

```js
import createGeist from './geist.mjs';
const G = await createGeist();

// In a worker, mount a File or Blob without copying it:
G.FS.mkdir('/b');
G.FS.mount(G.WORKERFS, { blobs: [{ name: 'BOOK.BOO', data: file }] }, '/b');
// (Node: G.FS.mount(G.NODEFS, { root: dir }, '/b'))

const book = new G.Book('/b/BOOK.BOO');     // throws Error on a bad book
const info = JSON.parse(book.info());        // title, shortTitle, documentNumber,
                                             // date, copyright,
                                             // toc[{id,title,level,heading,hidden?}]: every
                                             //   topic in reading order; hidden = not in the
                                             //   book's own contents list,
                                             // resources[{id,format,kind,width,height,...}]
book.topicHtml(id)        // HTML fragment (geist/doc/html-styling.md classes)
book.topicText(id)        // Markdown, for search indexing
book.topicDiagnostic(id)  // "typed" | "typed-degraded" | "best-effort" | "failed"
book.resourcePng(id)      // Uint8Array holding a PNG
book.delete();            // free it: Embind objects are not garbage collected
```

### Links in topic HTML

The wrapper doesn't know the SPA's routes, so every link it emits uses a
neutral `geist:` URL. The page intercepts these, or rewrites them before
inserting the HTML. Insert through a `<template>` so the browser never tries
to fetch a `geist:` image.

| URL | Meaning |
|---|---|
| `geist:topic/<id>[#<frag>]` | a topic of this book |
| `geist:object/<id>` | a stored image; get the bytes with `resourcePng(id)` |
| `geist:book?doc=<docnum>&level=&heading=&spot=&anchor=&target=` | another book. Match on the doc-number stem; an empty level means any |
| `#<frag>` | a place inside the current topic |

All components are percent-encoded.

## Tests

```sh
node wasm/test/smoke.mjs /path/to/BOOKS [more .boo files or directories]
```

This opens every book, renders every topic (HTML and Markdown) and every image,
then prints totals.

`wasm/test/browser.html` tests the browser path: a module worker mounts a
`Blob` with WORKERFS. Serve the repository root over HTTP (`python3 tools/serve.py`) and open
`/wasm/test/browser.html`.
