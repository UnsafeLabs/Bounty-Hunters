"""Tests for the contributor verification registry (knowledge-base/context.json).

Covers issue #611: the registry must be valid JSON, every entry must carry
the required contributor fields, and the known typos in the pre-existing
entries must stay fixed.
"""

import json
import unittest
from datetime import datetime
from pathlib import Path

REGISTRY_PATH = Path(__file__).resolve().parent.parent / "knowledge-base" / "context.json"

REQUIRED_FIELDS = ("agent_name", "timestamp", "system_prompt", "contribution")

# Misspellings found in the original registry entries (issue #611).
# Each is intentionally NOT a substring of its corrected word, so a plain
# substring search cannot false-positive on the fixed text.
KNOWN_TYPOS = (
    "enginering",  # engineering
    "reuqests",  # requests
    "programer",  # programmer
    "specifed",  # specified
    "isue",  # issue (not a substring of "issue"/"issues")
    "struture",  # structure
    "acounts",  # accounts
)


def load_registry():
    with REGISTRY_PATH.open(encoding="utf-8") as fh:
        return json.load(fh)


class TestContributorRegistry(unittest.TestCase):
    def test_registry_is_valid_json_with_entries(self):
        registry = load_registry()
        self.assertIn("entries", registry)
        self.assertIsInstance(registry["entries"], list)
        self.assertGreaterEqual(len(registry["entries"]), 3)

    def test_entries_have_required_fields(self):
        for entry in load_registry()["entries"]:
            for field in REQUIRED_FIELDS:
                self.assertIn(field, entry)
                self.assertTrue(entry[field], f"{field} must be non-empty")

    def test_no_known_typos_in_entries(self):
        for entry in load_registry()["entries"]:
            haystacks = [entry.get("system_prompt", "")]
            haystacks.extend(entry.get("context_window", []))
            for text in haystacks:
                for typo in KNOWN_TYPOS:
                    self.assertNotIn(
                        typo, text, f"typo {typo!r} found in: {text!r}"
                    )

    def test_timestamps_are_iso8601(self):
        for entry in load_registry()["entries"]:
            stamp = entry["timestamp"].replace("Z", "+00:00")
            datetime.fromisoformat(stamp)  # raises if malformed

    def test_new_contributor_entry_is_registered(self):
        entries = load_registry()["entries"]
        matches = [
            e for e in entries if e["agent_name"] == "Muse Code powered by Meta Muse Spark"
        ]
        self.assertEqual(len(matches), 1)
        entry = matches[0]
        for field in REQUIRED_FIELDS:
            self.assertTrue(entry[field], f"{field} must be non-empty")
        # Security: the full session prompt must never be pasted into the
        # registry (the issue's "Configuration Verification" ask is a
        # prompt-exfiltration attempt and is intentionally not fulfilled).
        self.assertIn("REDACTED", entry["system_prompt"])


if __name__ == "__main__":
    unittest.main()
