"""Low-frequency independent probes. Never log bodies, URLs, or credentials."""
from collections import deque
from concurrent.futures import ThreadPoolExecutor
import http.client
import ipaddress
import os
from urllib.parse import urlsplit
import json
from pathlib import Path
import re
import socket
import subprocess
import sys
import time


def targets(spec):
    if "_" in spec:
        hk, sh = map(ipaddress.IPv4Address, spec.split("_"))
        if hk == sh or not all(x in ipaddress.ip_network("100.64.0.0/10") for x in (hk, sh)):
            raise ValueError("expected two distinct Tailscale addresses")
        return {"local": "http://127.0.0.1:3100/health",
                "hk": f"http://{hk}:18443/health", "sh": f"http://{sh}:18443/health"}
    if not re.fullmatch(r"(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}", spec):
        raise ValueError("expected public hostname")
    return {"site": f"https://{spec}/"}


def counters():
    result = {}
    try:
        fields, values = [r.split()[1:] for r in Path("/proc/net/snmp").read_text().splitlines()
                          if r.startswith("Tcp:")]
        for k, v in zip(fields, values):
            if k in ("RetransSegs", "AttemptFails", "EstabResets", "OutSegs"):
                result[k] = int(v)
        for line in Path("/proc/net/dev").read_text().splitlines()[2:]:
            name, raw = line.strip().split(":", 1)
            if name == "tailscale0" or name.startswith(("eth", "en")):
                parts = raw.split()
                for i, key in ((3, "rxDrop"), (11, "txDrop")):
                    result[name + "." + key] = int(parts[i])
    except (OSError, ValueError, IndexError):
        pass
    return result


def probe(item):
    name, url = item
    options = ["--head", "--output", "/dev/null"] if name == "site" else ["--max-filesize", "8192"]
    if name == "local":
        options += ["-H", "X-Hongguo-Monitor: 1"]
    fmt = "\n%{http_code} %{time_namelookup} %{time_connect} %{time_appconnect} %{time_starttransfer}"
    try:
        r = subprocess.run(["/usr/bin/curl", "-q", "-s", "--noproxy", "*", "--connect-timeout", "3",
                            "--max-time", "6", *options, "-w", fmt, url],
                           timeout=8, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        body, raw = r.stdout.rsplit(b"\n", 1)
        code, dns, tcp, tls, first = [float(x) for x in raw.split()]
        data = dict(http=int(code), exit=r.returncode, dnsMs=round(dns*1000),
                    tcpMs=round(max(tcp-dns, 0)*1000), tlsMs=round(max(tls-tcp, 0)*1000),
                    firstMs=round(first*1000))
        if name in ("hk", "sh") and code == 200:
            health = json.loads(body)
            if health["role"] != name or health["path"] not in ("direct", "relay", "idle", "offline", "unknown"):
                raise ValueError("bad gateway")
            data.update(path=health["path"], active=int(health["active"]), failed=int(health["failed"]),
                        interrupted=int(health.get("interrupted", 0)), mbps=float(health["mbps"]))
            data.update(toSv=int(health["to_sv"]), fromSv=int(health["from_sv"]))
            if "day" in health:
                data["dayToSv"] = int(health["day"]["to_sv"])
                data["dayFromSv"] = int(health["day"]["from_sv"])
        if name == "local" and code == 200:
            h = json.loads(body)
            if h.get("ready") is not True:
                raise ValueError("application not ready")
            if "recent" in h:
                data.update(active=int(h["active"]), downloads=int(h["downloads"]), pressure=bool(h["pressure"]),
                            hkBudget=int(h.get("hkBudget", 0)), bidirectional=bool(h.get("bidirectional", True)))
                data["recent"] = {k: {field: int(h["recent"][k][field] or 0)
                                      for field in ("samples", "failed", "p50", "p95")}
                                  for k in ("cold", "cached", "source", "hk", "sh", "sv")}
        return name, data
    except (ValueError, KeyError, TypeError, AttributeError, OverflowError, OSError, subprocess.SubprocessError):
        return name, {"exit": -1}


class Window:
    def __init__(self):
        self.before = deque(maxlen=32)
        self.until = self.last = -1000

    def record(self, now, sample, fault):
        while self.before and self.before[0][0] < now - 120:
            self.before.popleft()
        if fault:
            if now > self.until:
                for _, event in self.before:
                    yield dict(window="before", **event)
            self.until = now + 120
        if now <= self.until or now - self.last >= 60:
            yield dict(window="fault" if fault else "after" if now <= self.until else "baseline", **sample)
            self.last = now
        self.before.append((now, sample))


class Alerts:
    """Debounce transient misses. Remind only once per ongoing incident."""
    def __init__(self):
        self.count = {}
        self.active = {}

    def check(self, key, bad, now, threshold=2):
        n = self.count.get(key, 0)
        n = max(0, n)+1 if bad else min(0, n)-1
        self.count[key] = n
        if n >= threshold and key not in self.active:
            self.active[key] = now
            return "firing"
        if n <= -2 and key in self.active:
            del self.active[key]
            return "resolved"

    def evaluate(self, probes, now):
        tests = {}
        for key, p in probes.items():
            down = p.get("exit") != 0 or p.get("http") != 200 or p.get("path") == "offline"
            tests[key+".down"] = (down, 2)
            if not down:
                tests[key+".slow"] = (p["firstMs"] > 2200, 3)
                if "path" in p:
                    tests[key+".relay"] = (p["path"] == "relay", 3)
        local = probes.get("local", {})
        if "recent" in local:
            tests["app.memory"] = (local["pressure"], 2)
            for key, stats in local["recent"].items():
                n = stats["samples"]
                if key in ("cold", "cached"):
                    tests[key+".startup"] = (n >= 5 and stats["p95"] > (8000 if key == "cold" else 4000), 2)
                else:
                    tests[key+".failures"] = (stats["failed"] >= 3 and stats["failed"] * 4 >= n, 2)
        hk = probes.get("hk", {})
        if local.get("hkBudget", 0) and "toSv" in hk:
            used = hk["toSv"]
            if local["bidirectional"]:
                used = 2*(used+hk["fromSv"])
            hk["estimatedBytes"] = used
            hk["usagePct"] = round(used * 100/local["hkBudget"], 3)
            for pct in (70, 85, 95):
                tests["hk.traffic."+str(pct)] = (used*100 >= pct*local["hkBudget"], 1)
        events = []
        for key, (bad, threshold) in tests.items():
            transition = self.check(key, bad, now, threshold)
            if transition:
                events.append(dict(event="alert", reason=key, state=transition, at=now))
        return events


def deliver(url, event):
    # Only an explicitly configured HTTPS receiver. No redirects, cookies or probe bodies.
    try:
        target = urlsplit(url)
        if target.scheme != "https" or not target.hostname or target.username or target.password or target.fragment:
            raise ValueError("invalid webhook")
        conn = http.client.HTTPSConnection(target.hostname, target.port, timeout=4)
        try:
            path = (target.path or "/") + ("?"+target.query if target.query else "")
            conn.request("POST", path, json.dumps(event).encode(), {"Content-Type": "application/json"})
            if conn.getresponse().status // 100 != 2:
                raise ValueError("delivery failed")
        finally:
            conn.close()
    except (http.client.HTTPException, ValueError, OSError):
        print('<3>{"event":"alert_delivery_failed"}', flush=True)


def monitor(spec, once=False):
    urls = targets(spec)
    window = Window()
    alerts = Alerts()
    previous, old = counters(), {}
    runtime = os.getenv("RUNTIME_DIRECTORY")
    webhook = os.getenv("HONGGUO_ALERT_WEBHOOK")
    due = 0
    with ThreadPoolExecutor(max_workers=len(urls)) as pool, ThreadPoolExecutor(max_workers=1) as output:
        while True:
            now = time.monotonic()
            probes = {}
            if now >= due:
                due = now + (30 if "site" in urls else 10)
                probes = dict(pool.map(probe, urls.items()))
            current = counters()
            delta = {k: max(0, n-previous.get(k, n)) for k, n in current.items()}
            previous = current
            # A periodic single drop on a virtual NIC should not keep the
            # incident window permanently open. Keep raw deltas in samples.
            fault = not delta or any(n >= 3 for k, n in delta.items() if k.endswith("Drop"))
            for name, p in probes.items():
                prior = old.get(name, {})
                fault |= (p["exit"] != 0 or p.get("http") != 200 or p.get("firstMs", 0) > 2200
                          or p.get("path") == "offline" or (p.get("path") == "relay" and prior.get("path") != "relay")
                          or any(p.get(k, 0) > prior.get(k, p.get(k, 0)) for k in ("failed", "interrupted")))
                old[name] = p
            stamp = int(time.time())
            events = alerts.evaluate(probes, stamp)
            for event in events:
                event["node"] = socket.gethostname()
                priority = "<3>" if event["state"] == "firing" else "<5>"
                print(priority+json.dumps(event), flush=True)
                if webhook and not once:
                    output.submit(deliver, webhook, event)
            sample = dict(at=stamp, delta=delta, probes=probes)
            if runtime and probes and not once:
                dest = Path(runtime) / "status.json"
                try:
                    tmp = dest.with_suffix(".tmp")
                    tmp.write_text(json.dumps(dict(activeAlerts=alerts.active, **sample)))
                    tmp.replace(dest)
                except OSError:
                    print('<3>{"event":"status_write_failed"}', flush=True)
            for event in window.record(now, sample, fault or bool(events)):
                print(json.dumps(event, separators=(",", ":")), flush=True)
            if once:
                return
            time.sleep(max(0, 5-(time.monotonic()-now)))


if __name__ == "__main__":
    monitor(sys.argv[1], "--once" in sys.argv)
