import io
import json
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import rollout


def status(**fields):
    sample = dict(month="2026-12", role="hk", active=0, path="direct",
                  to_sv=15, from_sv=5, unlimited=True, limit=0, cap=0)
    return {**sample, **fields}


class RolloutTests(unittest.TestCase):
    def test_identity_and_counter_continuity(self):
        for item in (status(role="sh"), status(path="offline"), status(to_sv=14),
                     status(from_sv=2), status(limit=1), status(unlimited=False)):
            with patch.object(rollout, "remote", return_value=json.dumps(item)):
                with self.assertRaises(ValueError):
                    rollout.probe("main", "100.64.0.1", "hk", status())
        reset = status(month="2027-01", from_sv=0, to_sv=0)
        with patch.object(rollout, "remote", return_value=json.dumps(reset)):
            self.assertEqual(rollout.probe("main", "100.64.0.1", "hk", status()), reset)

    def test_confirm_after_two_checks(self):
        child = SimpleNamespace(stdin=io.StringIO(), wait=lambda: 0,
                                stdout=["HG_PREPARED existing", "HG_CANDIDATE", "HG_COMMITTED"])
        with patch.object(rollout.time, "sleep"), patch.object(
                rollout, "probe", side_effect=[status(), ValueError(), status(), status()]) as check:
            rollout.exchange(child, "hk", "sv", "100.64.0.1")
            self.assertEqual(check.call_count, 4)
            self.assertEqual(child.stdin.getvalue(), "SWITCH\nACCEPT\n")

    def test_active_or_failed_gateway_never_accepted(self):
        for before, sent in ((status(active=1), ""), (status(), "SWITCH\n")):
            child = SimpleNamespace(stdin=io.StringIO(), stdout=["HG_PREPARED existing", "HG_CANDIDATE"])
            with patch.object(rollout.time, "sleep"), patch.object(
                    rollout.time, "monotonic", side_effect=[0, 45]), patch.object(
                    rollout, "probe", side_effect=[before, ValueError()]):
                with self.assertRaises(RuntimeError):
                    rollout.exchange(child, "hk", "sv", "100.64.0.1")
                self.assertEqual(child.stdin.getvalue(), sent)

    def test_switch_rollback_and_commit(self):
        # Execute the real shell state machine with isolated names and fake
        # host tools. A failed candidate must restore the previous container.
        script = Path(__file__).with_name("deploy.sh").read_text()
        tail = script[script.index("name=hongguo-origin\n"):]
        self.assertNotIn("/opt/", tail)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            tool = root / "docker"
            tool.write_text("""#!/bin/bash
set -eu
case "$1" in
  inspect)
    name=${!#}
    test -f "$name" || exit 1
    case "$*" in
      *hongguo.role*) echo hk;;
      *hongguo.revision*) cat "$name";;
      *RestartCount*) echo "true:$RESTARTS";;
      *Running*) echo true;;
    esac;;
  stop) touch stopped;;
  rename) mv "$2" "$3";;
  run) echo candidate >hongguo-origin; test "$START" = ok;;
  start) rm -f stopped;;
  rm) rm "${!#}";;
  *) exit 2;;
esac
""")
            tool.chmod(0o700)
            env = {"PATH": folder + ":/usr/bin:/bin", "bind": "100.64.0.2",
                   "peer": "100.64.0.1", "image": "test", "revision": "candidate"}
            for start, restarts, confirm, ok in (("fail", "0", "", False), ("ok", "0", "", False),
                                                ("ok", "1", "ACCEPT", False), ("ok", "0", "ACCEPT", True)):
                current = root / "hongguo-origin"
                current.write_text("original")
                result = subprocess.run(["bash", "-euc", tail, "deploy", "hk"], cwd=root, text=True,
                                        env=dict(env, START=start, RESTARTS=restarts), timeout=5,
                                        input="SWITCH\n" + confirm + "\n", capture_output=True)
                self.assertEqual(result.returncode == 0, ok, result.stderr)
                self.assertEqual(current.read_text().strip(), "candidate" if ok else "original")
                self.assertFalse((root / "hongguo-origin-previous").exists())
                if not ok:
                    self.assertFalse((root / "stopped").exists())


if __name__ == "__main__":
    unittest.main()
