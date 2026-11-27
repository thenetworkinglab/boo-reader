# BOO Reader

Read IBM BookManager `.boo` books in a web browser. Open a softcopy CD-ROM, a
folder of books or a few loose files, then browse the shelves, read with the
book's own contents tree, follow links between books, and search the whole
library.

The whole app is **one HTML file**. Download it, double-click it, and open
your books. There's no server, nothing to install, and nothing is uploaded:
books are decoded on your own computer by
[libgeist](https://github.com/cyberdotgent/geist) compiled to WebAssembly.

## Using it

1. Download `boo-reader.html` from the
   [latest release](https://github.com/thenetworkinglab/boo-reader/releases/latest).
2. Open it in a browser.
3. Choose **Open folder…** for a CD-ROM or a directory of books, or
   **Open books…** for individual `.boo` and `.bks` files. You can also drag
   folders or files onto the page.

The file is self-contained, so you can also put it on a USB stick, at the root
of a CD image beside the books, or on any web server.

### Browsers

| Browser | Opened from disk (`file://`) |
|---|---|
| Firefox | Works |
| Safari | Works after turning on Safari's developer features (Settings → Advanced → *Show features for web developers*) and then *Disable Local File Restrictions* in the Develop menu (under *Developer Settings…* in recent versions). Served over HTTP it needs neither. |
| Chrome, Edge | Not tested yet |

## What it does

- **Libraries.** `.bks` bookshelf files supply shelf names, titles and
  document numbers. Books that no shelf mentions are listed with their titles
  read from the books themselves, filling in row by row as they are read.
- **Reading.** The book's contents tree, including the sections a book's own
  contents list leaves out, previous/next with ← → or `[` `]`, font size, and
  a light, dark or automatic theme. The last position in each book is
  remembered.
- **Links.** Links within a book, to its figures and tables, and to other
  books in the library (matched by document number), landing on the target
  heading.
- **Pictures.** IBM's GDF vector and MMR bitmap images are converted to PNG.
  Click one to enlarge it.
- **Search.** Search one book, or every book in the library, for words and
  `"quoted phrases"`. The first library-wide search reads every book's text
  once. The text is then kept in the browser, so later searches are
  immediate.
- **Deep links.** Every book, topic and search has its own `#` address, so the
  browser's back button and bookmarks work.

## Building

You need Git, Python 3, CMake 3.20 or later, and
[Emscripten](https://emscripten.org/) (tested with 7.0.1). libpng, giflib and
zlib come from Emscripten's ports.

```sh
git clone --recurse-submodules https://github.com/thenetworkinglab/boo-reader.git
cd boo-reader
emcmake cmake -S wasm -B wasm/build      # libgeist → app/geist/geist.{mjs,wasm}
cmake --build wasm/build -j8
python3 tools/build-single.py            # → dist/boo-reader.html
```

[Geist](https://github.com/cyberdotgent/geist) is a submodule in `geist/`,
pinned to the commit this release was built and tested against. To work on the
app without rebuilding the single file each time, serve the source tree:

```sh
python3 tools/serve.py 8770              # then open http://localhost:8770/app/
```

More detail is in [app/README.md](app/README.md) (the app) and
[wasm/README.md](wasm/README.md) (the WebAssembly wrapper and its API).

## Project layout

| Path | Contents |
|---|---|
| `app/` | The app: HTML shell, CSS, and plain ES modules (no npm, no framework) |
| `wasm/` | Emscripten build of libgeist and the Embind wrapper the app calls |
| `tools/` | `build-single.py` (bundles the single HTML file), `serve.py` (development server), `make-manifest.py` (library manifest for hosting books over HTTP) |
| `geist/` | Geist, as a git submodule |

## Known limits

- One very large topic (a single 786 KB topic listing every LAN Server error
  message) takes about 9 seconds to render. The time is spent in libgeist,
  not in the page.
- In about 0.4% of topics libgeist falls back to the source layout. Those are
  marked "source layout" in the topic bar, and a figure set beside text can
  appear as a `PICTURE n` placeholder.
- The first library-wide search of a full CD takes a few minutes, because
  every topic is rendered to text once.
- `.bki` search indexes are not used.

## Versioning

Releases use calendar versions, `YYYY.MM.DD-N`, where `N` counts releases
made on that day, starting at 1. The current version is in [VERSION](VERSION),
changes are listed in [CHANGELOG.md](CHANGELOG.md), and each release is
tagged with its version. The app shows its version under **About &
licences**.

## Licence

Copyright (C) 2026 thenetworkinglab.

BOO Reader is free software: you can redistribute it and/or modify it under
the terms of the GNU General Public License as published by the Free Software
Foundation, either version 3 of the License, or (at your option) any later
version. See [LICENSE](LICENSE).

The built `boo-reader.html` also contains Geist (Apache-2.0), libpng, zlib,
giflib, the Hershey font data, musl and the Emscripten runtime, each under its
own licence. See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). The HTML
file embeds both texts.

## Acknowledgements

The BookManager format work is all [Geist](https://github.com/cyberdotgent/geist)'s:
its library, and its specification of the format in `doc/boo-spec`. BOO
Reader is the browser front end.

IBM and BookManager are trademarks of International Business Machines
Corporation. This project is not affiliated with or endorsed by IBM.
