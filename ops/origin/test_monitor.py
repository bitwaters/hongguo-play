import unittest
from monitor import forecast, app_metrics, Window, targets, counters, Alerts, deliver, probe
from unittest.mock import patch
import json
import datetime


class Tests(unittest.TestCase):
    def test_directory_alert_is_independent_of_liveness(self):
        alerts = Alerts()
        local = dict(exit=0, http=200, firstMs=5, directory=dict(alert=True))
        events = alerts.evaluate({"local": local}, 10)
        self.assertEqual([event["reason"] for event in events], ["directory.unavailable"])
        self.assertEqual(alerts.evaluate({"local": local}, 20), [])
        local["directory"]["alert"] = False
        alerts.evaluate({"local": local}, 30)
        self.assertEqual(alerts.evaluate({"local": local}, 40)[0]["state"], "resolved")

    def test_targets(self):
        self.assertEqual(list(targets("100.64.0.3_100.64.0.4")), ["local", "hk", "sh"])
        self.assertEqual(targets("watch.example.com"), {"site": "https://watch.example.com/"})
        for bad in ("localhost", "http://example.com", "100.64.0.1_127.0.0.1", "host.net/path", "a@b.com"):
            with self.assertRaises(ValueError):
                targets(bad)
        self.assertIn("RetransSegs", counters())

    def test_forecast_ignores_missing_days_and_tracks_utc_boundaries(self):
        hk = dict(toSv=50, fromSv=5, dayToSv=15, dayFromSv=1)
        def utc(month, day, hour):
            return datetime.datetime(2026,month,day,hour,tzinfo=datetime.timezone.utc).timestamp()
        self.assertIsNone(forecast(hk, 1000, True, utc(1,31,5))["monthEndBytes"])
        partial = forecast(hk, 1000, True, utc(1,31,12))
        self.assertEqual(partial["monthEndBytes"], 142)
        self.assertEqual(partial["forecastBasis"], "today")
        hk.update(history=[dict(date="2026-01-31",toSv=20,fromSv=5),
                           dict(date="2026-01-25",toSv=10,fromSv=0),
                           dict(date="2026-01-24",toSv=600,fromSv=0)])
        estimate = forecast(hk,1000,True,utc(2,1,0))
        self.assertEqual(estimate["observedDays"],2)
        self.assertEqual(estimate["dailyAverage7d"],35)
        self.assertEqual(estimate["monthEndBytes"],1090)
        self.assertEqual(estimate["remainingBytes"],890)
        self.assertEqual(forecast(hk,50,False,utc(2,1,0))["remainingDays"],0)

    def test_metric_allowlist(self):
        self.assertEqual(app_metrics(dict(warm=dict(ready=3,failed=1,private="hidden"),
                                          experience=dict(started=4,intent=1,retries="hidden"),
                                          routeMbps=dict(hk=2.8,other=1))),
                         dict(warm=dict(ready=3,failed=1,readyPct=75),
                              experience=dict(started=4),routeMbps=dict(hk=2.8)))

    def test_timeline(self):
        w = Window()
        results = [event for i in range(0, 310, 5) for event in w.record(i, dict(at=i), i == 150)]
        self.assertEqual([e["at"] for e in results if e["window"] == "before"], list(range(30, 150, 5)))
        self.assertEqual([e["at"] for e in results if e["window"] == "after"], list(range(155, 275, 5)))


    def test_alerts_require_confirmation_and_recover(self):
        a = Alerts()
        failed = {"hk": {"exit": 7}}
        ok = {"hk": {"exit": 0, "http": 200, "firstMs": 510}}
        self.assertEqual(a.evaluate(failed, 1), [])
        self.assertEqual(a.evaluate(failed, 2)[0]["state"], "firing")
        self.assertEqual(a.evaluate({}, 3), [])
        self.assertEqual(a.evaluate(failed, 4), [])
        self.assertEqual(a.evaluate(ok, 5), [])
        self.assertEqual(a.evaluate(ok, 6)[0]["state"], "resolved")
        self.assertFalse(a.active)

    def test_pressure_slow_and_quota(self):
        a = Alerts()
        p = dict(exit=0, http=200, firstMs=2400)
        local = dict(p, recent={"cold": dict(samples=6, p95=8800, failed=0),
                                 "hk": dict(samples=8, p95=900, failed=3)},
                     pressure=True, hkBudget=1000, bidirectional=True)
        samples = dict(hk=dict(p, toSv=400, fromSv=35), local=local)
        event = a.evaluate(samples, 1)
        self.assertEqual(samples["hk"]["usagePct"], 87)
        self.assertEqual([r["reason"] for r in event], ["hk.traffic.70", "hk.traffic.85"])
        self.assertEqual({r["reason"] for r in a.evaluate(samples, 2)},
                         {"cold.startup", "hk.failures", "app.memory"})
        self.assertEqual(len(a.evaluate(samples, 3)), 2)
        self.assertEqual(a.evaluate(samples, 4), [])
        samples["hk"].update(toSv=0, fromSv=0)
        a.evaluate(samples, 5)
        self.assertEqual([e["state"] for e in a.evaluate(samples, 6)], ["resolved", "resolved"])

    @patch("monitor.http.client.HTTPSConnection")
    def test_https_notifications_use_no_redirect(self, connect):
        event = {"reason":"sh.down","state":"firing"}
        client = connect.return_value
        client.getresponse.return_value.status = 302
        with patch("builtins.print") as log:
            deliver("https://example.org/alert?test=local", event)
            self.assertNotIn("test=local", str(log.call_args))
            self.assertIn("alert_delivery_failed", str(log.call_args))
        client.request.assert_called_once()
        self.assertEqual(json.loads(client.request.call_args[0][2]), event)
        client.close.assert_called_once()

    @patch("monitor.subprocess.run")
    def test_monitor_logs_only_whitelisted_fields(self, run):
        run.return_value.returncode = 0
        run.return_value.stdout = b'{"ready":true,"private":"not logged"}\n200 0 0.001 0 0.002'
        name, data = probe(("local","http://127.0.0.1:3100/health"))
        self.assertEqual(name,"local")
        self.assertEqual(data["http"], 200)
        self.assertNotIn("private", data)


if __name__ == "__main__":
    unittest.main()

class NamedOrigins(unittest.TestCase):
    def test_local_port_and_alerts(self):
        self.assertEqual(targets("local-13100"), {"local": "http://127.0.0.1:13100/health"})
        for bad in ("local-0", "local-65536", "local-test"):
            with self.assertRaises(ValueError):
                targets(bad)
        alerts = Alerts()
        p = {"local": dict(exit=0, http=200, firstMs=1,
                           origins={"east": dict(path="offline", usage=.86)})}
        alerts.evaluate(p, 10)
        alerts.evaluate(p, 20)
        self.assertIn("east.down", alerts.active)
        self.assertIn("east.traffic.85", alerts.active)
