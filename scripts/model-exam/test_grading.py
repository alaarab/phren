"""Offline semantic and negative controls for the historical expression exam."""

import json
import unittest
from collections import Counter
from pathlib import Path

from grading import grade, reference


class GradingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        rows = json.loads(Path(__file__).with_name("coding.json").read_text(encoding="utf-8"))
        cls.rows = {row["id"]: row for row in rows}

    def test_corpus(self):
        self.assertEqual(Counter(r["repo"] for r in self.rows.values()),
                         {"alaarab/phren": 20, "alaarab/amper": 20, "alaarab/koob": 20})
        self.assertEqual(len({reference(r) for r in self.rows.values()}), 60)
        for key, row in self.rows.items():
            with self.subTest(key=key):
                self.assertEqual(row["task"].count("___"), 1)
                self.assertNotIn(reference(row), row["before"])
                self.assertNotIn(reference(row), row["task"])
                self.assertGreaterEqual(len(row["tests"]), 3)
                self.assertGreaterEqual(len({str(t[-1]) for t in row["tests"]}), 2)
                self.assertTrue(grade(row, reference(row)), key)
                self.assertFalse(grade(row, "false"))
                self.assertFalse(grade(row, "0"))
                # A neighbouring answer cannot solve the same problem.
                self.assertFalse(grade(row, reference(row) + " + 1"))

    def test_alternatives_and_boundaries(self):
        self.assertTrue(grade(self.rows["phren-11"], "confidence < .6 ? .6 : confidence"))
        self.assertTrue(grade(self.rows["amper-07"], "!(sent || peer.terminal)"))
        self.assertTrue(grade(self.rows["koob-09"], "y % 400 == 0 || y % 4 == 0 && y % 100 != 0"))
        self.assertFalse(grade(self.rows["koob-09"], "y % 4 == 0"))
        self.assertFalse(grade(self.rows["koob-11"], "s.length"))
        self.assertFalse(grade(self.rows["koob-08"], "rows[ids[0]][0]"))
        self.assertFalse(grade(self.rows["amper-19"], "total - own_total > DIR_LIMIT"))
        self.assertFalse(grade(self.rows["koob-04"], "w.mids[i].leaves[i].xs[i]"))

    def test_equivalent_arithmetic(self):
        for key, alternative in [
            ("phren-15", 'Math.sqrt((d.x - x) ** 2 + (d.y - y) ** 2) - (node.kind === "project" ? 4 : 0)'),
            ("amper-02", "std::cmp::max(slot.requested, slot.unloaded_through) + 1"),
            ("amper-03", "(layout.width / (1 << level)).max(1)"),
            ("amper-18", "(v / alpha).max(0.0).min(1.0)"),
        ]:
            with self.subTest(key=key):
                self.assertTrue(grade(self.rows[key], alternative))
        self.assertFalse(grade(self.rows["phren-15"], "2 ** 999999999"))
        self.assertFalse(grade(self.rows["amper-03"], "1 << 999999999"))

    def test_invalid_input_is_a_failed_answer(self):
        row = self.rows["phren-11"]
        for bad in ["", "confidence", "Math.max(confidence, .6); doSomething()",
                    "Math.max(confidence, .6) junk", "eval('confidence')", "1 / 0",
                    "1 << 999999999", "!" * 10000, "(" * 10000, "Math.max(", "Math.pow(2, 999)"]:
            with self.subTest(bad=bad[:40]):
                self.assertFalse(grade(row, bad))

    def test_language_specific_methods_and_places(self):
        for key, wrong in [
            ("phren-02", 'key !== "" && archivedSet.includes(key)'),
            ("amper-02", "slot.requested.max(slot.unloaded_through, 0) + 1"),
            ("koob-04", reference(self.rows["koob-04"]) + " + 0"),
            ("koob-11", 's.split("").length()'),
            ("koob-18", "waits.sort()[position - 1].length"),
        ]:
            with self.subTest(key=key):
                self.assertFalse(grade(self.rows[key], wrong))
        self.assertTrue(grade(self.rows["koob-11"], 's.slice(0).split("").length'))


if __name__ == "__main__":
    unittest.main()
