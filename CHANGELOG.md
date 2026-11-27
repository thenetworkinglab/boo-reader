# Changelog

All notable changes to BOO Reader are listed here. Versions are calendar
versions, `YYYY.MM.DD-N`, where `N` counts releases made that day.

## [2026.11.27-1] - 2026-11-27

First release.

### Added

- The whole app as one self-contained HTML file, `boo-reader.html`, which
  runs from a double-click (`file://`) as well as from a web server.
- Opening libraries from a folder (File System Access API where available,
  with `webkitdirectory` as the fallback), from individual `.boo` and `.bks`
  files, by drag and drop, or over HTTP from a JSON manifest
  (`tools/make-manifest.py`).
- `.bks` bookshelves with shelf names, titles and document numbers. Books no
  shelf mentions show their titles read from the books themselves. Rows fill
  in top-down with a progress count, and the titles are remembered per file.
- A reader with the full contents tree, including sections the book's own
  contents list omits, previous/next navigation, deep links, a remembered
  position per book, font size, and light, dark and automatic themes.
- Links inside a book, to its figures and tables, and between books in the
  same library, resolved by document number.
- GDF vector and MMR bitmap pictures converted to PNG, with a lightbox.
- Search within a book, and across the whole library, with words and quoted
  phrases. Text extracted for library search is cached in IndexedDB.
- An About & licences page showing the version, the GPL and the third-party
  notices.
- libgeist ([Geist](https://github.com/cyberdotgent/geist) 0.4.0, commit
  `a32a4ff5`) compiled to WebAssembly with an Embind wrapper.

[2026.11.27-1]: https://github.com/thenetworkinglab/boo-reader/releases/tag/2026.11.27-1
