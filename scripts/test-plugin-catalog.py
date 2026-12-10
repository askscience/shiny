#!/usr/bin/env python3
"""Tests for scripts/plugin-catalog.py. Run: python3 scripts/test-plugin-catalog.py"""
import json
import importlib.util
import pathlib
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("plugin_catalog", HERE / "plugin-catalog.py")
catalog = importlib.util.module_from_spec(spec)
spec.loader.exec_module(catalog)


def entry(name, version, min_host=None, arch="amd64", sha="x"):
    made = {"name": name, "version": version, "arch": arch, "sha256": sha}
    if min_host:
        made["min_host"] = min_host
    return made


def index(*entries):
    return {"format": 2, "release": "0.3.0", "plugins": list(entries)}


def listed(merged):
    return [(e["name"], e["version"]) for e in merged["plugins"]]


class Pending(unittest.TestCase):
    plugins = {
        "image": {"version": "0.1.2", "runtime": "process"},
        "calc": {"version": "0.1.4", "runtime": "process"},
    }

    def test_everything_is_pending_before_the_first_publication(self):
        self.assertEqual(catalog.pending(index(), self.plugins, "amd64"), ["image", "calc"])

    def test_only_a_version_that_went_up_is_pending(self):
        published = index(entry("image", "0.1.2"), entry("calc", "0.1.3"))
        self.assertEqual(catalog.pending(published, self.plugins, "amd64"), ["calc"])

    def test_versions_compare_by_number_not_by_text(self):
        plugins = {"image": {"version": "0.1.10", "runtime": "process"}}
        self.assertEqual(catalog.pending(index(entry("image", "0.1.9")), plugins, "amd64"), ["image"])

    def test_an_older_version_in_the_repository_is_not_published(self):
        published = index(entry("image", "0.2.0"), entry("calc", "0.1.4"))
        self.assertEqual(catalog.pending(published, self.plugins, "amd64"), [])

    def test_another_architecture_does_not_count_as_published(self):
        published = index(entry("image", "0.1.2", arch="arm64"), entry("calc", "0.1.4"))
        self.assertEqual(catalog.pending(published, self.plugins, "amd64"), ["image"])

    def test_a_malformed_version_or_min_host_stops_the_publication(self):
        with self.assertRaises(ValueError):
            catalog.pending(index(), {"image": {"version": "next", "runtime": "process"}}, "amd64")
        with self.assertRaises(ValueError):
            catalog.pending(
                index(), {"image": {"version": "0.1.2", "min_host": "soon", "runtime": "process"}}, "amd64"
            )

    def test_replaces_must_name_other_plugins(self):
        good = {"music": {"version": "0.1.0", "runtime": "process", "replaces": ["radio"]}}
        self.assertEqual(catalog.pending(index(), good, "amd64"), ["music"])
        for bad in (["music"], "radio", ["../x"], [3]):
            with self.assertRaises(ValueError):
                catalog.pending(index(), {"music": {"version": "0.1.0", "runtime": "process", "replaces": bad}}, "amd64")


class Merge(unittest.TestCase):
    def test_a_new_version_for_every_server_replaces_the_old_one(self):
        merged = catalog.merge(index(entry("image", "0.1.1"), entry("calc", "0.1.3")), index(entry("image", "0.1.2")))
        self.assertEqual(listed(merged), [("calc", "0.1.3"), ("image", "0.1.2")])

    def test_a_version_for_newer_servers_keeps_the_one_older_servers_run(self):
        merged = catalog.merge(index(entry("image", "0.1.2")), index(entry("image", "0.1.3", "0.3.1")))
        self.assertEqual(listed(merged), [("image", "0.1.2"), ("image", "0.1.3")])

    def test_a_version_no_server_would_pick_is_dropped(self):
        published = index(entry("image", "0.1.2"), entry("image", "0.1.3", "0.3.1"))
        # 0.1.4 also needs 0.3.1: every server that could run 0.1.3 takes 0.1.4.
        merged = catalog.merge(published, index(entry("image", "0.1.4", "0.3.1")))
        self.assertEqual(listed(merged), [("image", "0.1.2"), ("image", "0.1.4")])
        # A later version that runs everywhere supersedes all of them.
        merged = catalog.merge(merged, index(entry("image", "0.1.5")))
        self.assertEqual(listed(merged), [("image", "0.1.5")])

    def test_a_rebuilt_version_replaces_its_published_entry(self):
        merged = catalog.merge(index(entry("image", "0.1.2", sha="old")), index(entry("image", "0.1.2", sha="new")))
        self.assertEqual([e["sha256"] for e in merged["plugins"]], ["new"])

    def test_architectures_are_kept_apart(self):
        merged = catalog.merge(index(entry("image", "0.1.1", arch="arm64")), index(entry("image", "0.1.2")))
        self.assertEqual(
            [(e["arch"], e["version"]) for e in merged["plugins"]], [("amd64", "0.1.2"), ("arm64", "0.1.1")]
        )

    def test_a_successor_keeps_the_plugin_it_replaces_for_older_servers(self):
        music = dict(entry("music", "0.2.0", "0.4.0"), replaces=["radio"])
        merged = catalog.merge(index(entry("radio", "0.1.3")), index(music))
        self.assertEqual(listed(merged), [("music", "0.2.0"), ("radio", "0.1.3")])
        self.assertEqual(merged["plugins"][0]["replaces"], ["radio"])

    def test_the_first_publication_starts_from_nothing(self):
        merged = catalog.merge(catalog.load_index("/nonexistent/index.json"), index(entry("image", "0.1.2")))
        self.assertEqual(listed(merged), [("image", "0.1.2")])
        self.assertEqual(merged["format"], 2)


class Repository(unittest.TestCase):
    def test_the_repository_plugins_are_process_plugins_with_valid_versions(self):
        plugins = catalog.repo_plugins()
        self.assertIn("photos", plugins)
        self.assertNotIn("image", plugins)
        self.assertNotIn("hello", plugins)
        for library in ("terminal", "updates", "installer"):
            self.assertNotIn(library, plugins)
        # Nothing raises: every version and min_host in the tree is well formed.
        catalog.pending(index(), plugins, "amd64")

    def test_a_plugin_in_development_is_not_published(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = pathlib.Path(tmp)
            for name, extra in (("ready", ""), ("draft", "publish = false\n")):
                folder = repo / "plugins" / name
                folder.mkdir(parents=True)
                (folder / "plugin.toml").write_text(
                    f'name = "{name}"\nversion = "0.1.0"\nruntime = "process"\n{extra}'
                )
            self.assertEqual(sorted(catalog.repo_plugins(repo)), ["ready"])


class Store(unittest.TestCase):
    PNG = (b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + (640).to_bytes(4, "big")
           + (400).to_bytes(4, "big") + b"\x08\x02\x00\x00\x00")

    def repo(self, root):
        plugin = pathlib.Path(root) / "plugins" / "word"
        (plugin / "web" / "i18n").mkdir(parents=True)
        (plugin / "store" / "screenshots").mkdir(parents=True)
        (plugin / "web" / "i18n" / "it.json").write_text(
            '{"plugin.word.meta.description": "Scrivi", "other": "x"}')
        (plugin / "store" / "changes.json").write_text(
            '{"version": "1.2.0", "changes": {"en": ["Faster"], "it": ["Più veloce"]}}')
        (plugin / "store" / "screenshots" / "1-main.png").write_bytes(self.PNG)
        (plugin / "store" / "screenshots" / "notes.txt").write_text("not a picture")
        return pathlib.Path(root)

    manifest = {"version": "1.2.0", "description": "Write", "summary": "Docs", "runtime": "process"}

    def test_a_bundle_holds_texts_changes_and_screenshots(self):
        with tempfile.TemporaryDirectory() as root:
            repo = self.repo(root)
            body, assets = catalog.store_bundle("word", self.manifest, "https://h/r/", repo)
            bundle = catalog.json.loads(body)
            self.assertEqual(bundle["i18n"]["it"], {"description": "Scrivi"})
            self.assertEqual(bundle["i18n"]["en"], {"description": "Write", "summary": "Docs"})
            self.assertEqual(bundle["changes"]["it"], ["Più veloce"])
            self.assertEqual(bundle["version"], "1.2.0")
            [shot] = bundle["screenshots"]
            self.assertEqual((shot["width"], shot["height"]), (640, 400))
            self.assertTrue(shot["url"].startswith("https://h/r/word-shot-"))
            self.assertEqual(list(assets.values()), [self.PNG])

    def test_attaching_points_entries_and_reports_only_changes(self):
        with tempfile.TemporaryDirectory() as root:
            repo = self.repo(root)
            idx = index(entry("word", "1.2.0"), entry("word", "1.0.0"), entry("calc", "0.1.0"))
            plugins = {"word": self.manifest, "notes": self.manifest}
            changed, assets = catalog.attach_store(idx, plugins, "https://h/r", repo)
            self.assertEqual(changed, ["word"])
            self.assertEqual(len(assets), 2)
            refs = [e.get("store") for e in idx["plugins"]]
            self.assertEqual(refs[0], refs[1])
            self.assertIsNone(refs[2])
            self.assertEqual(catalog.attach_store(idx, plugins, "https://h/r", repo), ([], {}))
            # A merge keeps the published page.
            merged = catalog.merge(idx, index())
            self.assertTrue(all(e.get("store") for e in merged["plugins"] if e["name"] == "word"))

    def test_changes_need_english_and_a_version(self):
        with tempfile.TemporaryDirectory() as root:
            repo = self.repo(root)
            changes = repo / "plugins" / "word" / "store" / "changes.json"
            changes.write_text('{"version": "1.2.0", "changes": {"it": ["x"]}}')
            with self.assertRaises(ValueError):
                catalog.store_bundle("word", self.manifest, "https://h", repo)
            changes.write_text('{"changes": {"en": ["x"]}}')
            with self.assertRaises(ValueError):
                catalog.store_bundle("word", self.manifest, "https://h", repo)


class FamilyRules(unittest.TestCase):
    TABLE = {"version": 1, "updated": "2026-12-10", "countries": {
        "AU": [{"rule": "social", "age": 16, "from": "2025-12-10", "status": "in_force"}]}}

    def test_the_laws_ride_in_the_catalogue_and_survive_a_merge(self):
        published = index(entry("image", "0.1.1"))
        self.assertTrue(catalog.attach_family_rules(published, self.TABLE))
        self.assertFalse(catalog.attach_family_rules(published, self.TABLE), "unchanged")
        merged = catalog.merge(published, index(entry("image", "0.1.2")))
        self.assertEqual(merged["family_rules"], self.TABLE)

    def test_a_table_servers_cannot_read_is_refused(self):
        for bad in (
            {**self.TABLE, "version": 2},
            {**self.TABLE, "updated": "soon"},
            {**self.TABLE, "countries": {"au": []}},
            {**self.TABLE, "countries": {"AU": [{"age": 16, "status": "in_force"}]}},
            {**self.TABLE, "countries": {"AU": [{"age": 40, "from": "2025-01-01", "status": "in_force"}]}},
        ):
            with self.assertRaises(SystemExit):
                catalog.attach_family_rules(index(), bad)

    def test_the_repository_table_is_valid(self):
        catalog.check_family_rules(json.loads((catalog.REPO / "packaging/family-rules.json").read_text()))


if __name__ == "__main__":
    unittest.main()
