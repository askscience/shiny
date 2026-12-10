#!/usr/bin/env python3
"""The published plugin catalogue (index.json), kept across publications.

A plugin is published when its version in plugins/<name>/plugin.toml goes up
on main (.github/workflows/publish-plugins.yml). The catalogue therefore
grows one plugin at a time instead of being rewritten by a release:

  plugin-catalog.py pending <published-index.json> [--arch amd64]
      Names of the process plugins whose version in the repository is newer
      than anything the catalogue has for them, one per line. A missing or
      empty catalogue file means nothing is published yet.

  plugin-catalog.py merge <published-index.json> <built-index.json> <out.json>
      The published catalogue plus what was just built.

  plugin-catalog.py store <index.json> <out-dir> <base-url> [--check]
      Give each published plugin its store page: localized description and
      summary (web/i18n), the changes of this version (store/changes.json)
      and screenshots (store/screenshots/). Writes the bundles and pictures
      into <out-dir>, content-addressed, points the index entries at them
      (`store` in the entry) and rewrites <index.json>. Prints the names
      whose store page changed; --check only prints them. A store page is
      published without raising the plugin's version.

  plugin-catalog.py family <index.json> <family-rules.json> [--check]
      Put the social media age laws (packaging/family-rules.json) into the
      catalogue as `family_rules`, so they are signed with it and reach
      systems without a release (shiny-users-helper --refresh-lists checks
      the signature). Prints "family-rules" when they changed; --check only
      prints it.

A catalogue may hold several versions of one plugin: a version can need a
newer server (`min_host`), and servers that were not updated keep the last
version made for them. `merge` keeps, per plugin and architecture, each
version that is the newest one some server can run and drops the rest.

A plugin may take over from another (`replaces = ["radio"]` in its
plugin.toml, copied into its index entry): servers that understand it stop
offering the replaced plugin and move its users over; older servers ignore
the field. The replaced plugin's entries stay in the catalogue for them.
"""
import hashlib
import json
import pathlib
import struct
import re
import sys
import tomllib

REPO = pathlib.Path(__file__).resolve().parent.parent
FORMAT = 2


def version_key(text):
    """Order versions as the server does (semver, numeric components)."""
    match = re.fullmatch(r"\s*(\d+)\.(\d+)\.(\d+)\s*", str(text or ""))
    if not match:
        raise ValueError(f"not a version: {text!r}")
    return tuple(int(part) for part in match.groups())


def min_host_key(entry):
    """The oldest server an entry runs on; none stated means any."""
    text = str(entry.get("min_host") or "").strip()
    return version_key(text) if text else (0, 0, 0)


NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")


def check_replaces(name, manifest):
    """`replaces` must be a list of other plugins' names."""
    replaces = manifest.get("replaces", [])
    if not isinstance(replaces, list) or not all(isinstance(r, str) and NAME.fullmatch(r) for r in replaces):
        raise ValueError(f"{name}: replaces must be a list of plugin names, got {replaces!r}")
    if name in replaces:
        raise ValueError(f"{name}: a plugin cannot replace itself")
    return replaces


def load_index(path):
    file = pathlib.Path(path)
    if not file.is_file() or not file.read_text().strip():
        return {"format": FORMAT, "release": "", "plugins": []}
    index = json.loads(file.read_text())
    index.setdefault("plugins", [])
    return index


def repo_plugins(repo=REPO):
    """name -> manifest of every process plugin the catalogue publishes."""
    found = {}
    for manifest in sorted(repo.glob("plugins/*/plugin.toml")):
        name = manifest.parent.name
        if name == "hello":
            continue
        with manifest.open("rb") as handle:
            data = tomllib.load(handle)
        if data.get("runtime") != "process":
            continue
        # A plugin still in development says `publish = false`: it lives on
        # main without being offered to anybody.
        if data.get("publish") is False:
            continue
        found[name] = data
    return found


def pending(index, plugins, arch):
    """Plugins whose repository version the catalogue does not have yet."""
    names = []
    for name, manifest in plugins.items():
        version = version_key(manifest["version"])
        min_host_key(manifest)  # a malformed min_host fails here, not on users
        check_replaces(name, manifest)
        published = [
            version_key(entry["version"])
            for entry in index["plugins"]
            if entry.get("name") == name and entry.get("arch") == arch
        ]
        if not published or version > max(published):
            names.append(name)
        elif version < max(published):
            print(
                f"warning: {name} {manifest['version']} is older than the published version; not published",
                file=sys.stderr,
            )
    return names


def merge(published, built):
    """`published` with the entries of `built` added, superseded ones dropped."""
    entries = {}
    for entry in list(published["plugins"]) + list(built["plugins"]):
        # A rebuilt version replaces the published one of the same number.
        entries[(entry["name"], entry["arch"], version_key(entry["version"]))] = entry

    kept = []
    groups = {}
    for (name, arch, _version), entry in entries.items():
        groups.setdefault((name, arch), []).append(entry)
    for group in groups.values():
        group.sort(key=lambda e: version_key(e["version"]), reverse=True)
        lowest = None
        for entry in group:
            need = min_host_key(entry)
            # Kept only when it reaches servers no newer version reaches.
            if lowest is None or need < lowest:
                kept.append(entry)
                lowest = need
    kept.sort(key=lambda e: (e["name"], e["arch"], version_key(e["version"])))
    merged = {
        "format": FORMAT,
        "release": built.get("release") or published.get("release", ""),
        "plugins": kept,
    }
    if "family_rules" in published:
        merged["family_rules"] = published["family_rules"]
    return merged


def check_family_rules(table):
    """Refuse a law table a server could not read."""
    if not isinstance(table, dict) or table.get("version") != 1:
        raise SystemExit("family-rules: version must be 1")
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(table.get("updated", ""))):
        raise SystemExit("family-rules: updated must be YYYY-MM-DD")
    for country, laws in table.get("countries", {}).items():
        if not re.fullmatch(r"[A-Z]{2}", country):
            raise SystemExit(f"family-rules: bad country {country!r}")
        for law in laws:
            if law.get("status") not in ("in_force", "planned", "proposed"):
                raise SystemExit(f"family-rules: {country}: bad status {law.get('status')!r}")
            if not isinstance(law.get("age"), int) or not 0 < law["age"] < 19:
                raise SystemExit(f"family-rules: {country}: bad age")
            if law.get("status") == "in_force" and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(law.get("from", ""))):
                raise SystemExit(f"family-rules: {country}: a law in force needs its date")


def attach_family_rules(index, table):
    """Set `family_rules`; True when it changed."""
    check_family_rules(table)
    if index.get("family_rules") == table:
        return False
    index["family_rules"] = table
    return True


LANG = re.compile(r"[a-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})?")
SHOT_TYPES = {".png": "png", ".jpg": "jpg", ".jpeg": "jpg", ".webp": "webp"}
MAX_SHOT_BYTES = 4 * 1024 * 1024
MAX_BUNDLE_BYTES = 1024 * 1024


def image_size(data):
    """(width, height) of a PNG, JPEG or WebP, (0, 0) when unknown."""
    if data[:8] == b"\x89PNG\r\n\x1a\n" and len(data) >= 24:
        return struct.unpack(">II", data[16:24])
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        chunk = data[12:16]
        if chunk == b"VP8X" and len(data) >= 30:
            w = int.from_bytes(data[24:27], "little") + 1
            h = int.from_bytes(data[27:30], "little") + 1
            return w, h
        if chunk == b"VP8 " and len(data) >= 30:
            w, h = struct.unpack("<HH", data[26:30])
            return w & 0x3FFF, h & 0x3FFF
        if chunk == b"VP8L" and len(data) >= 25:
            bits = int.from_bytes(data[21:25], "little")
            return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
        return 0, 0
    if data[:2] == b"\xff\xd8":
        i = 2
        while i + 9 < len(data):
            if data[i] != 0xFF:
                i += 1
                continue
            marker = data[i + 1]
            length = struct.unpack(">H", data[i + 2:i + 4])[0]
            if marker in (0xC0, 0xC1, 0xC2):
                h, w = struct.unpack(">HH", data[i + 5:i + 9])
                return w, h
            i += 2 + length
    return 0, 0


def plugin_texts(name, manifest, repo=REPO):
    """language -> {description, summary} from the plugin's web catalogue."""
    texts = {}
    folder = repo / "plugins" / name / "web" / "i18n"
    for file in sorted(folder.glob("*.json")) if folder.is_dir() else []:
        code = file.stem
        if not LANG.fullmatch(code):
            continue
        try:
            table = json.loads(file.read_text())
        except (OSError, ValueError):
            continue
        entry = {}
        for field in ("description", "summary"):
            value = table.get(f"plugin.{name}.meta.{field}")
            if isinstance(value, str) and value.strip():
                entry[field] = value.strip()
        if entry:
            texts[code] = entry
    english = texts.setdefault("en", {})
    for field in ("description", "summary"):
        if not english.get(field) and str(manifest.get(field) or "").strip():
            english[field] = str(manifest[field]).strip()
    return texts


def plugin_changes(name, repo=REPO):
    """(version, language -> [line]) from store/changes.json, if any."""
    file = repo / "plugins" / name / "store" / "changes.json"
    if not file.is_file():
        return None, {}
    data = json.loads(file.read_text())
    version = str(data.get("version") or "")
    version_key(version)
    changes = {}
    for code, lines in (data.get("changes") or {}).items():
        if not LANG.fullmatch(code) or not isinstance(lines, list):
            raise ValueError(f"{name}: changes.json: bad entry for {code!r}")
        lines = [str(line).strip() for line in lines if str(line).strip()]
        if lines:
            changes[code] = lines
    if changes and "en" not in changes:
        raise ValueError(f"{name}: changes.json needs English changes")
    return version, changes


def plugin_screenshots(name, repo=REPO):
    """[(file name, bytes)] of the plugin's screenshots, in name order."""
    folder = repo / "plugins" / name / "store" / "screenshots"
    shots = []
    for file in sorted(folder.iterdir()) if folder.is_dir() else []:
        if file.suffix.lower() not in SHOT_TYPES:
            continue
        data = file.read_bytes()
        if len(data) > MAX_SHOT_BYTES:
            raise ValueError(f"{file}: larger than {MAX_SHOT_BYTES} bytes")
        shots.append((file, data))
    return shots


def store_bundle(name, manifest, base_url, repo=REPO):
    """(bundle bytes, {asset name: bytes}) for one plugin."""
    base = base_url.rstrip("/")
    version, changes = plugin_changes(name, repo)
    assets = {}
    screenshots = []
    for file, data in plugin_screenshots(name, repo):
        sha = hashlib.sha256(data).hexdigest()
        asset = f"{name}-shot-{sha[:16]}.{SHOT_TYPES[file.suffix.lower()]}"
        assets[asset] = data
        width, height = image_size(data)
        screenshots.append({
            "url": f"{base}/{asset}", "sha256": sha, "size": len(data),
            "width": width, "height": height,
        })
    bundle = {
        "name": name,
        "version": version or str(manifest.get("version") or ""),
        "i18n": plugin_texts(name, manifest, repo),
        "changes": changes,
        "screenshots": screenshots,
    }
    body = (json.dumps(bundle, ensure_ascii=False, sort_keys=True, indent=1) + "\n").encode()
    if len(body) > MAX_BUNDLE_BYTES:
        raise ValueError(f"{name}: store page larger than {MAX_BUNDLE_BYTES} bytes")
    return body, assets


def attach_store(index, plugins, base_url, repo=REPO):
    """Point each published plugin's entries at its store page.

    Returns (names whose page changed, {asset name: bytes} to upload)."""
    base = base_url.rstrip("/")
    changed = []
    assets = {}
    published = {entry.get("name") for entry in index["plugins"]}
    for name, manifest in plugins.items():
        if name not in published:
            continue
        body, shots = store_bundle(name, manifest, base, repo)
        sha = hashlib.sha256(body).hexdigest()
        asset = f"{name}-store-{sha[:16]}.json"
        ref = {"url": f"{base}/{asset}", "sha256": sha, "size": len(body)}
        touched = False
        for entry in index["plugins"]:
            if entry.get("name") == name and entry.get("store") != ref:
                entry["store"] = ref
                touched = True
        if touched:
            changed.append(name)
            assets[asset] = body
            assets.update(shots)
    return changed, assets


def main(argv):
    if len(argv) >= 2 and argv[0] == "pending":
        arch = "amd64"
        if "--arch" in argv:
            arch = argv[argv.index("--arch") + 1]
        for name in pending(load_index(argv[1]), repo_plugins(), arch):
            print(name)
        return 0
    if len(argv) == 4 and argv[0] == "merge":
        merged = merge(load_index(argv[1]), load_index(argv[2]))
        pathlib.Path(argv[3]).write_text(json.dumps(merged, indent=2) + "\n")
        print(f"catalogue: {argv[3]} ({len(merged['plugins'])} entries)", file=sys.stderr)
        return 0
    if len(argv) >= 4 and argv[0] == "store":
        index = load_index(argv[1])
        changed, assets = attach_store(index, repo_plugins(), argv[3])
        for name in changed:
            print(name)
        if "--check" in argv:
            return 0
        out = pathlib.Path(argv[2])
        out.mkdir(parents=True, exist_ok=True)
        for asset, data in assets.items():
            (out / asset).write_bytes(data)
        pathlib.Path(argv[1]).write_text(json.dumps(index, indent=2) + "\n")
        print(f"store: {len(changed)} pages, {len(assets)} files in {out}", file=sys.stderr)
        return 0
    if len(argv) >= 3 and argv[0] == "family":
        index = load_index(argv[1])
        table = json.loads(pathlib.Path(argv[2]).read_text())
        if attach_family_rules(index, table):
            print("family-rules")
            if "--check" not in argv:
                pathlib.Path(argv[1]).write_text(json.dumps(index, indent=2) + "\n")
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
