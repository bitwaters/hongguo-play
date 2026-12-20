"""Low-frequency independent probes. Never log bodies, URLs, or credentials."""
from collections import deque
from concurrent.futures import ThreadPoolExecutor
import ipaddress
import json
from pathlib import Path
import re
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
        return name, data
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError):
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


def monitor(spec, once=False):
    urls = targets(spec)
    window = Window()
    previous, old = counters(), {}
    due = 0
    with ThreadPoolExecutor(max_workers=len(urls)) as pool:
        while True:
            now = time.monotonic()
            probes = {}
            if now >= due:
                due = now + (30 if "site" in urls else 10)
                probes = dict(pool.map(probe, urls.items()))
            current = counters()
            delta = {k: max(0, n-previous.get(k, n)) for k, n in current.items()}
            previous = current
            fault = not delta or any(n for k, n in delta.items() if k.endswith("Drop"))
            for name, p in probes.items():
                prior = old.get(name, {})
                fault |= (p["exit"] != 0 or p.get("http") != 200 or p.get("firstMs", 0) > 2200
                          or p.get("path") == "offline" or (p.get("path") == "relay" and prior.get("path") != "relay")
                          or any(p.get(k, 0) > prior.get(k, p.get(k, 0)) for k in ("failed", "interrupted")))
                old[name] = p
            sample = dict(at=int(time.time()), delta=delta, probes=probes)
            for event in window.record(now, sample, fault):
                print(json.dumps(event, separators=(",", ":")), flush=True)
            if once:
                return
            time.sleep(max(0, 5-(time.monotonic()-now)))


if __name__ == "__main__":
    monitor(sys.argv[1], "--once" in sys.argv)
