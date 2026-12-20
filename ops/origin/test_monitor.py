import unittest
from monitor import Window, targets, counters


class Tests(unittest.TestCase):
    def test_targets(self):
        self.assertEqual(list(targets("100.64.0.3_100.64.0.4")), ["local", "hk", "sh"])
        self.assertEqual(targets("watch.example.com"), {"site": "https://watch.example.com/"})
        for bad in ("localhost", "http://example.com", "100.64.0.1_127.0.0.1", "host.net/path", "a@b.com"):
            with self.assertRaises(ValueError):
                targets(bad)
        self.assertIn("RetransSegs", counters())

    def test_timeline(self):
        w = Window()
        results = [event for i in range(0, 310, 5) for event in w.record(i, dict(at=i), i == 150)]
        self.assertEqual([e["at"] for e in results if e["window"] == "before"], list(range(30, 150, 5)))
        self.assertEqual([e["at"] for e in results if e["window"] == "after"], list(range(155, 275, 5)))


if __name__ == "__main__":
    unittest.main()
