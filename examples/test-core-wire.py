"""Run without a real provider: python3 -B examples/test-core-wire.py."""
import json
import runpy
import tempfile
import unittest
from pathlib import Path

Core = runpy.run_path(str(Path(__file__).with_name("core-wire.py")))["Core"]

# Deterministic malformed stream after a durably recorded synthetic mutation.
LAUNCHER = '''#!/usr/bin/env python3
import json, pathlib, sys
profile = pathlib.Path(sys.argv[2])
profile.mkdir(exist_ok=True)
ledger = profile / "messages.json"
for line in sys.stdin:
    request = json.loads(line)
    method = request["method"]
    if method == "core.hello":
        result = {"version": {"major": 1, "minor": None if profile.name == "bad-version" else 0}, "instanceId": "fixture", "capabilities": ["send", "listChatSummaries"]}
    elif method == "send":
        messages = json.loads(ledger.read_text()) if ledger.exists() else []
        messages.append(request["params"][1])
        ledger.write_text(json.dumps(messages))
        print(json.dumps({"jsonrpc": "2.0", "method": "core.change", "params": {"instanceId": "fixture", "sequence": 2, "event": {"type": "completed"}}}), flush=True)
        result = messages
    elif method == "listChatSummaries":
        if profile.name == "read-gap":
            print(json.dumps({"jsonrpc": "2.0", "method": "core.change", "params": {"instanceId": "fixture", "sequence": 2, "event": {"type": "completed"}}}), flush=True)
        result = json.loads(ledger.read_text()) if ledger.exists() else []
    else:
        raise RuntimeError(method)
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
'''


class RecoveryTest(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory(prefix="jai-wire-recovery-")
        self.addCleanup(self.scratch.cleanup)
        self.root = Path(self.scratch.name)
        self.launcher = self.root / "fixture"
        self.launcher.write_text(LAUNCHER)
        self.launcher.chmod(0o700)

    def test_admitted_mutation_is_unknown_after_gap_and_never_replayed(self):
        profile = self.root / "profile"
        with Core(self.launcher, profile) as core:
            with self.assertRaisesRegex(RuntimeError, "OUTCOME_UNKNOWN"):
                core.request("send", "chat", "one action")
            self.assertIsNotNone(core.child.poll())
            with self.assertRaisesRegex(RuntimeError, "RESYNC_REQUIRED"):
                core.request("send", "chat", "replayed action")
        with Core(self.launcher, profile) as reopened:
            self.assertEqual(reopened.request("listChatSummaries"), ["one action"])
        self.assertEqual(json.loads((profile / "messages.json").read_text()), ["one action"])

    def test_read_gap_closes_and_blocks_new_mutations(self):
        with Core(self.launcher, self.root / "read-gap") as core:
            with self.assertRaisesRegex(RuntimeError, "RESYNC_REQUIRED"):
                core.request("listChatSummaries")
            with self.assertRaisesRegex(RuntimeError, "RESYNC_REQUIRED"):
                core.request("send", "chat", "must not write")
            self.assertIsNotNone(core.child.poll())

    def test_invalid_negotiated_minor_is_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "VERSION_UNSUPPORTED"):
            Core(self.launcher, self.root / "bad-version")


if __name__ == "__main__":
    unittest.main()
