import unittest
from unittest.mock import patch

from changed_coverage import report
from changes import ALL, select
from policy import JS_RULE, PY_RULE
from shards import assign, timings, verify


class PolicyTest(unittest.TestCase):
    def test_isolated_changes(self):
        self.assertEqual(select(["README.md", "docs/guide.md"]), set())
        self.assertEqual(
            select(["frontend/src/view.ts"]), {"frontend", "browser", "contract"}
        )
        self.assertEqual(
            select(["backend/app/main.py"]),
            {"backend", "benchmark", "contract", "api", "browser"},
        )
        self.assertEqual(select(["cli-js/test/tls.test.js"]), {"cli", "api", "browser"})
        self.assertEqual(select(["e2e/tests/login.spec.ts"]), {"browser"})

    def test_mixed_and_unknown_changes(self):
        for paths in [
            [],
            ["scripts/deploy"],
            ["docs/sample.ts"],
            ["locales/en.json"],
            ["frontend/src/a", ".github/workflows/e2e.yml"],
        ]:
            self.assertEqual(select(paths), ALL)
        self.assertEqual(
            select(["frontend/a", "cli-js/b", "docs/file.md"]),
            {"frontend", "cli", "api", "browser", "contract"},
        )
        self.assertIn("dependencies", select(["backend/uv.lock"]))

    def test_suppressions(self):
        for line in [
            "it.only(",
            "test.skip(",
            "pytest.mark.xfail",
            "# noqa",
            "// @ts-nocheck",
        ]:
            self.assertTrue(JS_RULE.search(line) or PY_RULE.search(line))
        for line in [
            "test('regression'",
            "# noqa: F401",
            "// eslint-disable-next-line no-console",
        ]:
            self.assertFalse(JS_RULE.search(line) or PY_RULE.search(line))

    @patch("changed_coverage.subprocess.check_output")
    def test_coverage(self, run):
        run.return_value = "@@ -5 +5,2 @@\n@@ -9,2 +10,0 @@\n@@ -20 +19 @@"
        source = "SF:app/file.py\nDA:4,1\nDA:5,1\nDA:6,0\nDA:10,0\nDA:19,1\n"
        self.assertEqual(report("base", source), (2, 3))

    def test_balance(self):
        weights = {"big": 10, "next": 9, "other": 6, "small": 5, "last": 4}
        shards = assign(weights)
        self.assertCountEqual([f for group in shards for f in group], weights.keys())
        self.assertEqual(shards[-1], ["small", "last"])

    def test_timing_includes_nested_suites(self):
        spec = {"tests": [{"results": [{"duration": 15}]}]}
        suite = {"file": "a.ts", "specs": [spec], "suites": [{"specs": [spec]}]}
        self.assertEqual(timings({"suites": [suite]}), {"a.ts": 30})

    def test_shard_verification(self):
        suite = {"file": "a.ts", "specs": [{"id": "t"}]}
        listing = {"suites": [suite]}
        verify(listing, ["a.ts"], {"suites": [suite], "stats": {"skipped": 0}})
        for actual, skipped in [([], 0), ([suite, suite], 0), ([suite], 1)]:
            with self.assertRaises(ValueError):
                verify(
                    listing, ["a.ts"], {"suites": actual, "stats": {"skipped": skipped}}
                )
