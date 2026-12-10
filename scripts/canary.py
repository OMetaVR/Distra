#!/usr/bin/env python3
"""Discord breakage canary: checks everything Distra looks up in Discord against a Discord build.

    python3 scripts/canary.py --ipa NEW.ipa [--baseline OLD.ipa] [--live] [--json out.json]

Static checks (from the decrypted IPA, no device needed):
  - module lookups (findByProps / findByName / findByStoreName / findByFilePath / ...) in src/ and
    every built-in plugin, against an index of Discord's Hermes bundle (tools/index_modules.py)
  - asset names (findAssetId / getAssetIDByName) against the bundle's strings
  - semantic colour tokens used in src/ and the Theme Library against the bundle's object keys
  - Objective-C classes and selectors the tweak names, against the app's Mach-O binaries

With --baseline, every result is compared with the older build, and only lookups that worked
there and fail now are reported as BROKEN (the rest are "already missing", usually fallbacks).

--live runs the lookups on the connected device (through scripts/dt.mjs) with Distra's real
finders, which is exact: it also checks component shapes (toast API arity and so on) and writes
tests/fixtures/semantic-tokens-<version>.json. The IPA is optional with --live.

The bundle index is cached per IPA in ~/.cache/distra-canary/. hermes-dec is installed into a
venv there on first use.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import mmap
import os
import re
import subprocess
import sys
import tempfile
import zipfile
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CACHE = Path(os.environ.get("DISTRA_CANARY_CACHE", Path.home() / ".cache" / "distra-canary"))
HERMES_DEC = "git+https://github.com/P1sec/hermes-dec"

STR = r"""(?:"([^"\\\n]*)"|'([^'\\\n]*)'|`([^`$\\\n]*)`)"""
LOOKUP_RE = re.compile(
    r"\b(findByProps(?:Lazy|All|Proxy|Compat)?|findByName(?:Lazy|All)?|findByDisplayName(?:Lazy|All)?|"
    r"findByTypeName(?:Lazy|All)?|findByTypeDisplayName(?:Lazy)?|findByStoreName(?:Lazy)?|findByFilePath(?:Lazy)?|"
    r"getByProps|getByName|getByDisplayName|getByTypeName|getByStoreName|byProps|byName|byDisplayName|byTypeName|byStoreName)"
    r"\s*\(\s*((?:" + STR + r"\s*,?\s*)+)")
ASSET_RE = re.compile(r"\b(?:findAssetId|getAssetIDByName|getAssetByName|getAssetId)\s*\(\s*" + STR)
TOKEN_RE = re.compile(r"\bsemanticColors\.([A-Z][A-Z0-9_]+)")
STR_ONLY = re.compile(STR)

OBJC_CLASS_RE = re.compile(r'(?:NSClassFromString|objc_getClass|objc_lookUpClass)\s*\(\s*@?"([^"]+)"')
OBJC_HOOK_RE = re.compile(r"^%hook\s+(\w+)", re.M)
OBJC_SEL_RE = re.compile(r'(?:NSSelectorFromString\s*\(\s*@"([^"]+)"|@selector\(([^)]+)\))')
# Literal pairs passed to Distra's own hook helpers: hook(@"Class", @"selector:with:")
OBJC_PAIR_RE = re.compile(r'@"((?:DCD|YY|RCT|_Tt)\w*)"\s*,\s*@"([\w:]+)"')
SYSTEM_PREFIXES = ("NS", "UI", "CA", "AV", "CF", "CG", "WK", "UN", "LA", "SF")

# Component shapes Distra depends on, checked live. Each is JS returning true when the shape still holds.
SHAPES = {
    "toasts.open takes (key, options) [Discord 354 API]": "(distra.metro.findByProps('open','close','popAll') ?? distra.metro.findByProps('open','close'))?.open?.length >= 2",
    "Flux dispatcher has _actionHandlers._nodes (Map)": "distra.metro.findByProps('dispatch','subscribe','_actionHandlers')?._actionHandlers?._nodes instanceof Map",
    "RowManager.prototype.generate exists": "typeof distra.metro.findByName('RowManager')?.prototype?.generate === 'function'",
    "MessagesRenderer module exists": "!!distra.metro.findByFilePath('modules/messages/native/MessagesRenderer.tsx')",
    "UserProfilePrimaryInfo exports ProfileBadgeRows": "typeof distra.metro.findByFilePath('modules/user_profile/native/UserProfilePrimaryInfo.tsx')?.ProfileBadgeRows === 'function'",
    "Favorites guild constants exist": "!!distra.metro.findByFilePath('modules/favorites/FavoritesConstants.tsx')",
    "NativeFastConnectModule present": "!!(globalThis.__turboModuleProxy?.('NativeFastConnectModule') ?? globalThis.nativeModuleProxy?.NativeFastConnectModule)",
    "handleMessagesTapLink exported": "typeof distra.metro.findByFilePath('modules/messages/native/handlers/handleMessagesTapLink.tsx')?.handleMessagesTapLink === 'function'",
}


# ---------------------------------------------------------------- sources

def strings_of(arglist: str) -> list[str]:
    return [next(g for g in m.groups() if g is not None) for m in STR_ONLY.finditer(arglist)]


def source_files(directory: Path):
    for root, dirs, files in os.walk(directory):
        dirs[:] = [d for d in dirs if d not in ("node_modules", "dist", ".git", "build")]
        for f in files:
            if f.endswith((".ts", ".tsx", ".js", ".jsx", ".mjs")):
                yield Path(root) / f


def scan_dir(directory: Path, owner: str, lookups: dict, assets: dict, tokens: dict):
    for file in source_files(directory):
        try:
            text = file.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        rel = os.path.relpath(file, ROOT)
        for m in LOOKUP_RE.finditer(text):
            kind = re.sub(r"(Lazy|All|Proxy|Compat)$", "", m.group(1))
            kind = {"getByProps": "findByProps", "byProps": "findByProps", "getByName": "findByName", "byName": "findByName",
                    "getByDisplayName": "findByDisplayName", "byDisplayName": "findByDisplayName", "getByTypeName": "findByTypeName",
                    "byTypeName": "findByTypeName", "getByStoreName": "findByStoreName", "byStoreName": "findByStoreName"}.get(kind, kind)
            args = strings_of(m.group(2))
            if not args or any(not a for a in args):
                continue
            if kind != "findByProps":
                args = args[:1]
            line = text.count("\n", 0, m.start()) + 1
            lookups[(kind, tuple(args))].append((owner, f"{rel}:{line}"))
        for m in ASSET_RE.finditer(text):
            name = next(g for g in m.groups() if g is not None)
            if name:
                assets[name].append((owner, f"{rel}:{text.count(chr(10), 0, m.start()) + 1}"))
        for m in TOKEN_RE.finditer(text):
            tokens[m.group(1)].append((owner, f"{rel}:{text.count(chr(10), 0, m.start()) + 1}"))


def collect_sources():
    lookups, assets, tokens = defaultdict(list), defaultdict(list), defaultdict(list)
    scan_dir(ROOT / "src", "distra", lookups, assets, tokens)
    catalog = json.loads((ROOT / "builtin-plugins" / "catalog.json").read_text())
    removed = {r["id"] if isinstance(r, dict) else r for r in catalog.get("removed", [])}
    for plugin in catalog["plugins"]:
        if plugin["id"] in removed:
            continue
        repo = catalog["repos"][plugin["repo"]]
        directory = (ROOT / "builtin-plugins" / repo["dir"] / plugin["path"]).resolve()
        if directory.is_dir():
            scan_dir(directory, plugin["id"], lookups, assets, tokens)
    return lookups, assets, tokens


def collect_native():
    classes, selectors = defaultdict(list), defaultdict(list)
    for file in sorted((ROOT / "tweak" / "Sources").glob("*")):
        if file.suffix not in (".m", ".x", ".xm", ".h"):
            continue
        text = file.read_text(errors="ignore")
        rel = os.path.relpath(file, ROOT)
        at = lambda pos: f"{rel}:{text.count(chr(10), 0, pos) + 1}"
        for m in OBJC_CLASS_RE.finditer(text):
            classes[m.group(1)].append(at(m.start()))
        for m in OBJC_HOOK_RE.finditer(text):
            classes[m.group(1)].append(at(m.start()))
        for m in OBJC_SEL_RE.finditer(text):
            sel = (m.group(1) or m.group(2) or "").strip()
            if sel:
                selectors[sel].append(at(m.start()))
        for m in OBJC_PAIR_RE.finditer(text):
            classes[m.group(1)].append(at(m.start()))
            selectors[m.group(2)].append(at(m.start()))
    # Only app classes are checkable; UIKit/Foundation ones aren't in Discord's binaries.
    classes = {k: v for k, v in classes.items() if not k.startswith(SYSTEM_PREFIXES) and not k.startswith("DST")}
    return classes, selectors


# ---------------------------------------------------------------- Discord build

def sha_prefix(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()[:12]


def ensure_hermes_dec() -> Path:
    venv = CACHE / "venv"
    tool = venv / "bin" / "hbc-disassembler"
    if not tool.exists():
        print("[canary] installing hermes-dec into", venv, file=sys.stderr)
        subprocess.run([sys.executable, "-m", "venv", str(venv)], check=True)
        subprocess.run([str(venv / "bin" / "pip"), "install", "-q", HERMES_DEC], check=True)
    return tool


def prepare(ipa: Path) -> dict:
    """Extracts and indexes a decrypted Discord IPA (cached). Returns {version, modules, strings, binary_strings}."""
    work = CACHE / f"{ipa.stem}-{sha_prefix(ipa)}"
    work.mkdir(parents=True, exist_ok=True)
    meta_file = work / "meta.json"
    if not meta_file.exists():
        import plistlib
        with zipfile.ZipFile(ipa) as z:
            app = next(n.split("/")[1] for n in z.namelist() if n.startswith("Payload/") and n.split("/")[1].endswith(".app"))
            info = plistlib.loads(z.read(f"Payload/{app}/Info.plist"))
            executable = info["CFBundleExecutable"]
            (work / "main.jsbundle").write_bytes(z.read(f"Payload/{app}/main.jsbundle"))
            # Every Mach-O the app ships (main binary and embedded frameworks), streamed out.
            binaries = [f"Payload/{app}/{executable}"] + [n for n in z.namelist()
                        if re.match(rf"Payload/{re.escape(app)}/Frameworks/[^/]+\.framework/[^/.]+$", n)]
            bindir = work / "bin"
            bindir.mkdir(exist_ok=True)
            for i, name in enumerate(binaries):
                with z.open(name) as src, open(bindir / f"{i}-{Path(name).name}", "wb") as dst:
                    while chunk := src.read(1 << 20):
                        dst.write(chunk)
        meta_file.write_text(json.dumps({"version": info.get("CFBundleShortVersionString"), "build": info.get("CFBundleVersion")}))
    meta = json.loads(meta_file.read_text())

    modules_file = work / "modules.json"
    bundle_strings_file = work / "bundle-strings.txt"
    if not modules_file.exists() or not bundle_strings_file.exists():
        disasm = work / "main.disasm.txt"
        if not disasm.exists():
            print(f"[canary] disassembling Discord {meta['version']} (a few minutes)", file=sys.stderr)
            subprocess.run([str(ensure_hermes_dec()), str(work / "main.jsbundle"), str(disasm)], check=True,
                           stdout=subprocess.DEVNULL)
        if not modules_file.exists():
            print("[canary] indexing modules", file=sys.stderr)
            subprocess.run([sys.executable, str(ROOT / "tools" / "index_modules.py"), str(disasm), str(modules_file)], check=True)
        # Every string constant and object-literal key/value in the bundle: asset names, colour tokens.
        found = set()
        quoted = re.compile(r"'([^'\\]{1,160})'")
        with open(disasm, encoding="utf-8", errors="ignore") as f:
            for line in f:
                hash_at = line.find("# ")
                if hash_at != -1 and ("# String:" in line or "# Object:" in line or "# Array:" in line):
                    found.update(quoted.findall(line, hash_at))
        bundle_strings_file.write_text("\n".join(sorted(found)))
        disasm.unlink()  # ~500 MB; the index is all that's needed

    strings_file = work / "objc-strings.txt"
    if not strings_file.exists():
        found = set()
        word = re.compile(rb"[A-Za-z_$][\w:$.]{2,200}")
        for binary in sorted((work / "bin").iterdir()):
            with open(binary, "rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as mm:
                for m in word.finditer(mm):
                    found.add(m.group().decode("ascii", "ignore"))
        strings_file.write_text("\n".join(sorted(found)))

    return {"version": f"{meta['version']} ({meta['build']})", "modules": json.loads(modules_file.read_text()),
            "binary_strings": set(strings_file.read_text().split("\n")),
            "bundle_strings": set(bundle_strings_file.read_text().split("\n"))}


def alias_map(file: str, const: str) -> dict:
    """Old name -> new name pairs from one of Distra's rename tables (Distra resolves both)."""
    text = (ROOT / file).read_text()
    start = text.find(const)
    if start == -1:
        return {}
    body = text[start:text.find("};", start)]
    return dict(re.findall(r"""["']?(\w+)["']?\s*:\s*["'](\w+)["']""", body))


RENAMED_ASSETS = alias_map("src/lib/assets.ts", "RENAMED_ASSETS")
RENAMED_COLORS = alias_map("src/lib/colorNames.ts", "RENAMED_COLORS")


class Index:
    def __init__(self, build: dict):
        self.version = build["version"]
        self.binary = build["binary_strings"]
        self.bundle = build["bundle_strings"]
        self.keys, self.names, self.display, self.basenames, self.strings = (defaultdict(set) for _ in range(5))
        self.paths = set()
        for mid, m in build["modules"].items():
            if m["path"]:
                self.paths.add(m["path"])
                self.basenames[re.sub(r"(?:\.(?:native|ios|android))?\.[jt]sx?$", "", os.path.basename(m["path"]))].add(mid)
            for k in m["keys"] + m["names"]:
                self.keys[k].add(mid)
            for n in m["names"]:
                self.names[n].add(mid)
            for d in m["displayNames"] + m.get("strings", []):
                self.display[d].add(mid)
                self.strings[d].add(mid)

    def lookup(self, kind: str, args: tuple) -> bool:
        if kind == "findByProps":
            return bool(set.intersection(*(self.keys.get(a, set()) for a in args)))
        name = args[0]
        if kind in ("findByName", "findByTypeName"):
            return bool(self.names.get(name) or self.basenames.get(name))
        if kind in ("findByDisplayName", "findByTypeDisplayName", "findByStoreName"):
            return bool(self.display.get(name) or self.names.get(name) or self.basenames.get(name))
        if kind == "findByFilePath":
            return name in self.paths
        return True

    def asset(self, name: str) -> bool:
        return name in self.bundle or RENAMED_ASSETS.get(name) in self.bundle

    def token(self, name: str) -> bool:
        return name in self.bundle or RENAMED_COLORS.get(name) in self.bundle

    def objc(self, name: str) -> bool:
        return name in self.binary


# ---------------------------------------------------------------- live

def live_results(lookups, assets, tokens) -> dict:
    payload = {
        "lookups": [[kind, list(args)] for kind, args in lookups],
        "assets": list(assets),
        "tokens": list(tokens),
        "shapes": SHAPES,
    }
    script = """
const input = %s;
const m = distra.metro;
const safe = f => { try { return f(); } catch { return undefined; } };
const call = (kind, args) => {
    switch (kind) {
        case "findByProps": return m.findByProps(...args);
        case "findByName": return m.findByName(args[0]);
        case "findByDisplayName": return m.findByDisplayName(args[0]);
        case "findByTypeName": return m.findByTypeName(args[0]);
        case "findByTypeDisplayName": return m.findByTypeDisplayNameLazy(args[0])?.type;
        case "findByStoreName": return m.findByStoreName(args[0]);
        case "findByFilePath": return m.findByFilePath(args[0]);
    }
    return true;
};
const colors = m.findByProps("colors", "unsafe_rawColors")?.colors ?? {};
const getAsset = vendetta.ui.assets.getAssetIDByName;
const shapes = {};
for (const [label, code] of Object.entries(input.shapes)) shapes[label] = !!safe(() => (0, eval)(code));
return {
    version: distra.loader?.discord?.version + " (" + distra.loader?.discord?.build + ")",
    // Strings: the devtools serializer shortens long arrays.
    lookups: input.lookups.map(([kind, args]) => safe(() => call(kind, args)) != null ? "1" : "0").join(""),
    assets: input.assets.map(name => safe(() => getAsset(name)) != null ? "1" : "0").join(""),
    tokens: input.tokens.map(name => name in vendetta.ui.semanticColors ? "1" : "0").join(""),
    allTokens: Object.keys(colors).sort().join(","),
    shapes,
};
""" % json.dumps(payload)
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as f:
        f.write(script)
        path = f.name
    try:
        out = subprocess.run(["node", str(ROOT / "scripts" / "dt.mjs"), "-f", path], capture_output=True, text=True, timeout=180, cwd=ROOT)
    finally:
        os.unlink(path)
    text = out.stdout.strip()
    end = text.rfind("\n(")
    if end != -1:
        text = text[:end]
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        sys.exit(f"[canary] live run failed:\n{out.stdout}\n{out.stderr}")


# ---------------------------------------------------------------- report

def describe(kind, args):
    return f"{kind}({', '.join(args)})"


def where(owners, limit=3):
    names = sorted({o for o, _ in owners})
    places = [loc for _, loc in owners][:limit]
    return f"{', '.join(names[:4])}{' +' + str(len(names) - 4) if len(names) > 4 else ''}  [{'; '.join(places)}]"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--ipa", type=Path, help="decrypted Discord IPA to check")
    ap.add_argument("--baseline", type=Path, help="older decrypted IPA; only regressions against it count as BROKEN")
    ap.add_argument("--live", action="store_true", help="also run the lookups on the connected device")
    ap.add_argument("--json", type=Path, help="write the full results as JSON")
    ap.add_argument("--all", action="store_true", help="also list lookups that were already missing")
    opts = ap.parse_args()
    if not opts.ipa and not opts.live:
        ap.error("give --ipa, --live, or both")

    lookups, assets, tokens = collect_sources()
    classes, selectors = collect_native()
    results = {"sources": {"lookups": len(lookups), "assets": len(assets), "tokens": len(tokens),
                           "classes": len(classes), "selectors": len(selectors)}}
    broken = 0

    def section(title, items, ok_new, ok_old, label, owners):
        nonlocal broken
        regressions = [i for i in items if not ok_new(i) and (ok_old is None or ok_old(i))]
        stale = [i for i in items if not ok_new(i) and ok_old is not None and not ok_old(i)]
        broken += len(regressions)
        tag = "BROKEN" if ok_old is not None else "MISSING"
        print(f"\n== {title}: {len(items) - len(regressions) - len(stale)}/{len(items)} ok, {len(regressions)} {tag.lower()}"
              + (f", {len(stale)} already missing" if ok_old is not None else ""))
        for i in regressions:
            print(f"  {tag:7} {label(i)}\n          {owners(i)}")
        if opts.all:
            for i in stale:
                print(f"  stale   {label(i)}\n          {owners(i)}")
        return {"regressions": [label(i) for i in regressions], "alreadyMissing": [label(i) for i in stale]}

    if opts.ipa:
        new = Index(prepare(opts.ipa))
        old = Index(prepare(opts.baseline)) if opts.baseline else None
        print(f"Static check: Discord {new.version}" + (f" vs baseline {old.version}" if old else ""))
        static = results["static"] = {"version": new.version, "baseline": old.version if old else None}
        static["lookups"] = section("Module lookups", sorted(lookups), lambda i: new.lookup(*i), old and (lambda i: old.lookup(*i)),
                                    lambda i: describe(*i), lambda i: where(lookups[i]))
        static["assets"] = section("Assets", sorted(assets), new.asset, old and old.asset, str, lambda i: where(assets[i]))
        static["tokens"] = section("Semantic tokens", sorted(tokens), new.token, old and old.token, str, lambda i: where(tokens[i]))
        static["classes"] = section("ObjC classes", sorted(classes), new.objc, old and old.objc, str, lambda i: "; ".join(classes[i][:3]))
        static["selectors"] = section("ObjC selectors", sorted(selectors), new.objc, old and old.objc, str, lambda i: "; ".join(selectors[i][:3]))
        if old:
            gone = sorted(old.paths - new.paths)
            static["removedFiles"] = len(gone)
            print(f"\n   ({len(gone)} Discord source files disappeared since the baseline; {len(new.paths - old.paths)} are new)")

    if opts.live:
        keys = sorted(lookups)
        live = live_results(keys, sorted(assets), sorted(tokens))
        print(f"\nLive check on the device: Discord {live['version']}")
        flags = lambda bits: [b == "1" for b in bits]
        lk = dict(zip(keys, flags(live["lookups"])))
        av = dict(zip(sorted(assets), flags(live["assets"])))
        tv = dict(zip(sorted(tokens), flags(live["tokens"])))
        live["allTokens"] = live["allTokens"].split(",")
        results["live"] = {
            "version": live["version"],
            "lookups": section("Module lookups (live)", keys, lambda i: lk[i], None, lambda i: describe(*i), lambda i: where(lookups[i])),
            "assets": section("Assets (live)", sorted(assets), lambda i: av[i], None, str, lambda i: where(assets[i])),
            "tokens": section("Semantic tokens (live)", sorted(tokens), lambda i: tv[i], None, str, lambda i: where(tokens[i])),
            "shapes": live["shapes"],
        }
        bad_shapes = [k for k, v in live["shapes"].items() if not v]
        broken += len(bad_shapes)
        print(f"\n== Component shapes: {len(live['shapes']) - len(bad_shapes)}/{len(live['shapes'])} ok")
        for k in bad_shapes:
            print(f"  CHANGED {k}")
        version = live["version"].split(" ")[0].split(".")[0]
        fixture = ROOT / "tests" / "fixtures" / f"semantic-tokens-{version}.json"
        fixture.write_text(json.dumps(live["allTokens"]) + "\n")
        print(f"\n   wrote {os.path.relpath(fixture, ROOT)} ({len(live['allTokens'])} tokens)")

    if opts.json:
        opts.json.write_text(json.dumps(results, indent=2))
    print(f"\n{broken} problem(s)" + (" (live misses include plugin fallbacks; check the owners)" if opts.live else ""))
    sys.exit(1 if broken else 0)


if __name__ == "__main__":
    main()
