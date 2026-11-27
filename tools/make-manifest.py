#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 thenetworkinglab
"""Write a library manifest so BOO Reader can open a library over HTTP.

    tools/make-manifest.py <library-dir> <manifest.json> [--base URL] [--title TITLE]

The manifest lists every .boo and .bks file under <library-dir>. Paths are
relative to --base, which is resolved against the manifest's own URL; by
default it is the library directory's path relative to the manifest. Open the
library with  app/?library=<manifest URL>.
"""
import argparse
import json
import os
import sys


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("library")
    ap.add_argument("manifest")
    ap.add_argument("--base", help="URL of the library, relative to the manifest")
    ap.add_argument("--title", help="library title (default: first shelf's title or folder name)")
    args = ap.parse_args()

    root = os.path.abspath(args.library)
    files = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=True):
        dirnames.sort()
        for name in sorted(filenames):
            if name.lower().endswith((".boo", ".bks")):
                full = os.path.join(dirpath, name)
                files.append({
                    "path": os.path.relpath(full, root).replace(os.sep, "/"),
                    "size": os.path.getsize(full),
                })
    if not files:
        print(f"no .boo or .bks files under {root}", file=sys.stderr)
        return 1

    base = args.base
    if base is None:
        rel = os.path.relpath(root, os.path.dirname(os.path.abspath(args.manifest)))
        base = rel.replace(os.sep, "/").rstrip("/") + "/"
    title = args.title or os.path.basename(root.rstrip("/"))

    with open(args.manifest, "w") as out:
        json.dump({"title": title, "base": base, "files": files}, out, indent=1)
    books = sum(f["path"].lower().endswith(".boo") for f in files)
    print(f"{args.manifest}: {books} books, {len(files) - books} shelves, base {base}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
