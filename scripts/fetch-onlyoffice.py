#!/usr/bin/env python3
"""Fetch a trimmed subset of the OnlyOffice editor build into the CryptPad runtime.

Why not just download the release zip
-------------------------------------
`onlyoffice-editor.zip` for v9.3.2+3 is 608,725,432 bytes and unpacks to
1,117,364,539 bytes. Almost all of that is content the acceptance path never
loads:

  * ``web-apps/apps/*/main/resources/help/``  364,260,360 B  (offline help docs)
  * ``dictionaries/`` (50 languages)             283,937,626 B  (spellcheck)
  * ``sdkjs/{pdf,word,slide,visio}``             116,962,494 B
  * ``web-apps/apps/documenteditor``             101,924,893 B
  * ``web-apps/apps/presentationeditor``          68,945,779 B
  * ``web-apps/vendor/monaco/``                   28,206,854 B
  * every ``*.br`` brotli twin                     68,719,350 B

So instead of downloading 580 MB we read the zip's central directory with two
range requests and then pull exactly the entries we want, one range request
each. The result is a ``dist/v9`` tree that mirrors the upstream unzip layout.

Modes
-----
``p3``   spreadsheet editor only (CryptPad's ``sheet`` app)
``p4``   spreadsheet + word + presentation (also ``doc`` and ``presentation``)
``p4m``  p4 plus the monaco vendor tree (keeps the code-cell editor alive)

Every mode keeps: the ``api`` tree, ``apps/common``, ``web-apps/vendor``,
``sdkjs/{cell,common,vendor}``, all fonts, and the ``en_US`` dictionary.

Usage
-----
    python scripts/fetch-onlyoffice.py --mode p4 --out .onlyoffice/v9
    python scripts/fetch-onlyoffice.py --mode p4 --out .onlyoffice/v9 --cache .onlyoffice/entries.json

Requires Python 3.8+ (stdlib only).
"""

from __future__ import annotations

import argparse
import json
import os
import struct
import sys
import threading
import time
import urllib.request
import zlib
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Dict, List

VERSION = "v9.3.2+3"
RELEASE = "cryptpad/onlyoffice-editor"

# Direct GitHub release assets crawl (~30 KB/s from this network); the ghfast
# mirror is ~400 KB/s. Try the mirror first, fall back to the canonical URL.
MIRRORS = [
    f"https://ghfast.top/https://github.com/{RELEASE}/releases/download/{VERSION}/onlyoffice-editor.zip",
    f"https://github.com/{RELEASE}/releases/download/{VERSION.replace('+', '%2B')}/onlyoffice-editor.zip",
]

UA = {"User-Agent": "curl/8.13.0"}
SLACK = 512  # bytes of slack after the 30 byte local header, for name+extra

EDUCATORS = {
    "p3": ("spreadsheeteditor",),
    "p4": ("spreadsheeteditor", "documenteditor", "presentationeditor"),
    "p4m": ("spreadsheeteditor", "documenteditor", "presentationeditor"),
}

_lock = threading.Lock()
_state = {"done": 0, "bytes": 0, "fail": 0, "total": 0}


def _ranged(start: int, end: int, attempts: int = 6) -> bytes:
    """GET a byte range, trying each mirror and retrying with backoff."""
    span = end - start + 1
    last = "unknown"
    for i in range(attempts):
        for base in MIRRORS:
            try:
                req = urllib.request.Request(base, headers={**UA, "Range": f"bytes={start}-{end}"})
                with urllib.request.urlopen(req, timeout=180) as resp:
                    data = resp.read()
                if len(data) == span:
                    return data
                last = f"short read {len(data)}!={span}"
            except Exception as exc:  # noqa: BLE001 - report the last failure
                last = f"{type(exc).__name__}: {exc}"
        time.sleep(1.5 + i * 1.5)
    raise RuntimeError(f"range {start}-{end} failed: {last}")


def read_central_directory(cache_path: str) -> List[Dict]:
    """Parse (and cache) the zip central directory with two range requests."""
    if os.path.exists(cache_path):
        with open(cache_path, encoding="utf-8") as fh:
            return json.load(fh)["entries"]

    total, effective = _head(MIRRORS[0])
    tail = _ranged(effective, total - min(65536, total), total - 1)
    pos = tail.rfind(b"PK\x05\x06")
    if pos < 0:
        raise SystemExit("no end-of-central-directory record found")
    fields = struct.unpack("<IHHHHIIH", tail[pos:pos + 22])
    cd_size, cd_offset = fields[5], fields[6]
    cd = _ranged(effective, cd_offset, cd_offset + cd_size - 1)

    entries: List[Dict] = []
    p = 0
    while p + 46 <= len(cd):
        if cd[p:p + 4] != b"PK\x01\x02":
            break
        v = struct.unpack("<4sHHHHHHIIIHHHHHII", cd[p:p + 46])
        name_len, extra_len, comment_len = v[10], v[11], v[12]
        name = cd[p + 46:p + 46 + name_len].decode("utf-8", "replace")
        entries.append({
            "n": name,
            "c": v[8],   # compressed size
            "u": v[9],   # uncompressed size
            "m": v[4],   # compression method
            "f": v[3],   # flags
            "o": v[16],  # local header offset
        })
        p += 46 + name_len + extra_len + comment_len

    os.makedirs(os.path.dirname(os.path.abspath(cache_path)) or ".", exist_ok=True)
    with open(cache_path, "w", encoding="utf-8") as fh:
        json.dump({"total": total, "url": effective, "entries": entries}, fh)
    print(f"central directory: {len(entries):,} entries, zip is {total:,} bytes")
    return entries


def _head(url: str) -> tuple:
    req = urllib.request.Request(url, headers=UA, method="HEAD")
    with urllib.request.urlopen(req, timeout=180) as resp:
        return int(resp.headers.get("Content-Length") or 0), resp.geturl()


def select(entries: List[Dict], mode: str) -> List[Dict]:
    """Return the entries kept for `mode`, mirroring the upstream unzip layout."""
    editors = EDUCATORS[mode]
    keep_monaco = mode == "p4m"
    kept: List[Dict] = []
    for e in entries:
        n = e["n"]
        if n.endswith("/"):
            continue
        if n.endswith(".br"):
            continue                                   # brotli twin of a plain file
        parts = n.split("/")
        if parts[0] == "web-apps":
            if parts[1] == "apps":
                if parts[2] == "api":
                    kept.append(e)
                    continue
                if parts[2] == "common":
                    if "resources/help" in n:
                        continue                       # 364 MB of offline help
                    kept.append(e)
                    continue
                if parts[2] in editors:
                    if "resources/help" in n:
                        continue
                    if "/main/ie/" in n:
                        continue                       # IE-only editor variant
                    kept.append(e)
                    continue
                continue
            if parts[1] == "vendor":
                if n.startswith("web-apps/vendor/monaco/") and not keep_monaco:
                    continue
                kept.append(e)
                continue
            continue
        if parts[0] == "sdkjs":
            if parts[1] in ("cell", "common", "vendor"):
                if n == "sdkjs/cell/sdk-all.js":
                    continue                           # unminified twin, unused
                if n.endswith("/libfont/engine/fonts_ie.js"):
                    continue
                if n.endswith("/libfont/engine/fonts_native.js"):
                    continue
                if n.endswith("/spell/spell/spell_ie.js"):
                    continue
                kept.append(e)
                continue
            if mode in ("p4", "p4m") and parts[1] in ("word", "slide"):
                kept.append(e)
                continue
            continue
        if parts[0] == "fonts":
            # CGlobalFontLoader.fontFilesPath = "../../../../fonts/", resolved
            # from web-apps/apps/<editor>/main/ to dist/v9/fonts/.
            kept.append(e)
            continue
        if parts[0] == "dictionaries":
            if n.startswith("dictionaries/en_US/"):
                kept.append(e)
            continue
    return kept


def fetch_one(entry: Dict, target: str) -> None:
    start = entry["o"]
    end = start + 30 + SLACK + entry["c"] - 1
    blob = _ranged(start, end)
    if blob[:4] != b"PK\x03\x04":
        raise RuntimeError(f"bad local header for {entry['n']}")
    name_len, extra_len = struct.unpack("<HH", blob[26:30])
    data_start = 30 + name_len + extra_len
    raw = blob[data_start:data_start + entry["c"]]
    if len(raw) != entry["c"]:
        raise RuntimeError(f"truncated data for {entry['n']}")
    if entry["m"] == 8:
        data = zlib.decompress(raw, -15)
    elif entry["m"] == 0:
        data = raw
    else:
        raise RuntimeError(f"unsupported compression method {entry['m']}")
    out = os.path.join(target, entry["n"].replace("/", os.sep))
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "wb") as fh:
        fh.write(data)
    with _lock:
        _state["done"] += 1
        _state["bytes"] += len(data)
        if _state["done"] % 50 == 0:
            print(f"  {_state['done']}/{_state['total']} entries, "
                  f"{_state['bytes']:,} bytes written", flush=True)


def verify(kept: List[Dict], target: str) -> int:
    """Return the number of size mismatches; 0 means the tree is complete."""
    bad = 0
    for e in kept:
        path = os.path.join(target, e["n"].replace("/", os.sep))
        if not os.path.exists(path):
            bad += 1
            print(f"  MISSING {e['n']}")
            continue
        if os.path.getsize(path) != e["u"]:
            bad += 1
            print(f"  SIZE {e['n']}: {os.path.getsize(path)} != {e['u']}")
    return bad


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--mode", default="p3", choices=sorted(EDUCATORS),
                    help="which editors to include")
    ap.add_argument("--out", required=True, help="destination directory for the dist/v9 tree")
    ap.add_argument("--cache", default=None,
                    help="where to cache the parsed central directory")
    ap.add_argument("--jobs", type=int, default=8, help="parallel range requests")
    args = ap.parse_args()

    cache = args.cache or os.path.join(os.path.dirname(os.path.abspath(args.out)),
                                       "entries.json")
    entries = read_central_directory(cache)
    kept = select(entries, args.mode)
    _state["total"] = len(kept)
    raw_bytes = sum(e["u"] for e in kept)
    print(f"mode={args.mode} entries={len(kept):,} uncompressed={raw_bytes:,} "
          f"({raw_bytes / 1048576:.1f} MiB)", flush=True)

    os.makedirs(args.out, exist_ok=True)
    errors = []
    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        futures = {pool.submit(fetch_one, e, args.out): e for e in kept}
        for fut in as_completed(futures):
            e = futures[fut]
            try:
                fut.result()
            except Exception as exc:  # noqa: BLE001
                with _lock:
                    _state["fail"] += 1
                errors.append((e["n"], str(exc)))
                print(f"  FAIL {e['n']}: {exc}", flush=True)

    print(f"done={_state['done']} fail={_state['fail']} bytes={_state['bytes']:,}")
    if errors:
        return 2

    with open(os.path.join(args.out, ".version"), "w", encoding="utf-8") as fh:
        fh.write(VERSION)

    bad = verify(kept, args.out)
    print(f"verify: {len(kept) - bad}/{len(kept)} entries match the central directory")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
