#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 thenetworkinglab
"""Bundle BOO Reader into one self-contained HTML file.

    tools/build-single.py [out.html]        # default: dist/boo-reader.html

The result runs from file:// (double-click it) as well as from any web
server. A file:// page may not load other files, so everything is inlined:

  * both stylesheets, as <style>;
  * the app's ES modules, each wrapped in its own scope and linked through a
    small registry, as one inline module script;
  * the two workers, as text blocks the page turns into blob: URLs;
  * geist.wasm, gzipped and base64-encoded, for the libgeist worker to
    instantiate itself (see geistOptions() in src/geist-worker.js);
  * the version from VERSION, plus LICENSE and THIRD-PARTY-NOTICES.md, which
    the page shows under "About & licences".

It understands only the import/export forms the app uses; it is not a
general bundler.
"""
import base64
import gzip
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP = os.path.join(ROOT, "app")

# App modules in dependency order (each may import only earlier ones).
MODULES = ["store", "library", "rpc", "search", "main"]

IMPORT_RE = re.compile(
    r"^import\s*\{([^}]*)\}\s*from\s*'\./([a-z-]+)\.js';\s*$", re.M | re.S)
EXPORT_RE = re.compile(
    r"^export\s+(?:(async\s+)?function\s*\*?\s*|class\s+|const\s+|let\s+)([A-Za-z_$][\w$]*)",
    re.M)


HEADER = """<!--
  BOO Reader {version}: reads IBM BookManager .boo books in the browser.
  https://github.com/thenetworkinglab/boo-reader

  Copyright (C) 2026 thenetworkinglab. Free software under the GNU General
  Public License, version 3 or later, WITHOUT ANY WARRANTY. This file also
  contains Geist/libgeist (Apache-2.0), libpng, zlib, giflib, the Hershey
  font data, musl and the Emscripten runtime under their own licences. The
  full texts are embedded below and shown under "About & licences".
-->
"""


def read(*parts: str) -> str:
    with open(os.path.join(*parts), encoding="utf-8") as f:
        return f.read()


def wrap_module(name: str, src: str) -> str:
    def imp(m: re.Match) -> str:
        names = ", ".join(n.strip() for n in m.group(1).split(",") if n.strip())
        dep = m.group(2)
        if dep not in MODULES[: MODULES.index(name)]:
            sys.exit(f"{name}.js imports {dep}.js, which is not bundled before it")
        return f"const {{ {names} }} = __m[{dep!r}];"

    src = IMPORT_RE.sub(imp, src)
    if re.search(r"^\s*import\b", src, re.M):
        sys.exit(f"{name}.js has an import form this bundler does not handle")
    exported = [m.group(2) for m in EXPORT_RE.finditer(src)]
    src = re.sub(r"^export\s+", "", src, flags=re.M)
    if re.search(r"\bexport\b\s*[{*d]", src):
        sys.exit(f"{name}.js has an export form this bundler does not handle")
    return (f"// ---- {name}.js\n__m[{name!r}] = (() => {{\n{src}\n"
            f"return {{ {', '.join(exported)} }};\n}})();\n")


def text_block(block_id: str, body: str) -> str:
    if "</script" in body.lower():
        sys.exit(f"{block_id}: contains </script, cannot be inlined")
    return f'<script type="text/plain" id="{block_id}">{body}</script>\n'


def main() -> None:
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "dist", "boo-reader.html")
    html = read(APP, "index.html")
    version = read(ROOT, "VERSION").strip()
    if not re.fullmatch(r"\d{4}\.\d{2}\.\d{2}-\d+", version):
        sys.exit(f"VERSION: {version!r} is not YYYY.MM.DD-N")

    # Stylesheets.
    for href in ("vendor/geist-html.css", "app.css"):
        tag = f'<link rel="stylesheet" href="{href}">'
        if tag not in html:
            sys.exit(f"index.html no longer links {href}")
        html = html.replace(tag, f"<style>\n{read(APP, href)}\n</style>")

    # Workers.
    glue = read(APP, "geist", "geist.mjs")
    glue, n = re.subn(r"export\s+default\s+createGeist\s*;?", "", glue)
    if n != 1:
        sys.exit("geist.mjs: expected one 'export default createGeist'")
    gworker = read(APP, "src", "geist-worker.js")
    gworker, n = re.subn(r"^import createGeist from '[^']+';\s*$", "", gworker, flags=re.M)
    if n != 1:
        sys.exit("geist-worker.js: expected one createGeist import")
    sworker = read(APP, "src", "search-worker.js")
    if re.search(r"^\s*(import|export)\b", sworker, re.M):
        sys.exit("search-worker.js must stay free of imports and exports")

    with open(os.path.join(APP, "geist", "geist.wasm"), "rb") as f:
        wasm = f.read()
    wasm_b64 = base64.b64encode(gzip.compress(wasm, 9, mtime=0)).decode("ascii")

    blocks = (text_block("boo-license", read(ROOT, "LICENSE")) +
              text_block("boo-notices", read(ROOT, "THIRD-PARTY-NOTICES.md")) +
              text_block("boo-wasm", wasm_b64) +
              text_block("boo-worker-geist", glue + "\n" + gworker) +
              text_block("boo-worker-search", sworker))

    boot = f"globalThis.__BOO_BUILD = {{ version: {json.dumps(version)} }};\n" + """
const __text = (id) => document.getElementById(id).textContent;
const __blob = (src) => URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
globalThis.__BOO_WORKER_URLS = {
  geist: __blob(`self.__GEIST_WASM_GZ_B64 = ${JSON.stringify(__text('boo-wasm'))};\\n` + __text('boo-worker-geist')),
  search: __blob(__text('boo-worker-search')),
};
const __m = {};
"""
    bundle = boot + "".join(wrap_module(m, read(APP, "src", f"{m}.js")) for m in MODULES)
    if "</script" in bundle.lower():
        sys.exit("app code contains </script, cannot be inlined")

    tag = '<script type="module" src="src/main.js"></script>'
    if tag not in html:
        sys.exit("index.html no longer loads src/main.js")
    html = html.replace(tag, "")
    html = html.replace("</body>", blocks + f'<script type="module">\n{bundle}</script>\n</body>')
    if not html.startswith("<!doctype html>\n"):
        sys.exit("index.html no longer starts with <!doctype html>")
    html = html.replace("<!doctype html>\n", "<!doctype html>\n" + HEADER.format(version=version), 1)

    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        f.write(html)
    print(f"{out}: {len(html.encode()) / 1048576:.1f} MB "
          f"(wasm {len(wasm) / 1048576:.1f} MB -> {len(wasm_b64) / 1048576:.1f} MB inline)")


if __name__ == "__main__":
    main()
