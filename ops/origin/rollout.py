"""Coordinate a single gateway switch over two authenticated SSH sessions."""
import argparse
import ipaddress
import json
import os
import re
import subprocess
import time

TAILNET = ipaddress.ip_network("100.64.0.0/10")


def command(host, cmd):
    if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9._@-]*", host):
        raise ValueError("invalid SSH target")
    return [os.environ.get("HG_SSH", "ssh"), host, cmd]


def remote(host, cmd):
    return subprocess.check_output(command(host, cmd), timeout=12, text=True).strip()


def address(host):
    ip = ipaddress.IPv4Address(remote(host, "tailscale ip -4"))
    if ip not in TAILNET:
        raise ValueError("expected a Tailscale IPv4 address")
    return str(ip)


def probe(main, ip, role, previous=None):
    data = json.loads(remote(main, f"curl --noproxy '*' -fsS --max-time 3 http://{ip}:18443/health"))
    if (data.get("role") != role or data.get("unlimited") is not True
            or data.get("path") not in ("direct", "relay", "idle")
            or any(data.get(k) != 0 for k in ("limit", "cap"))
            or not re.fullmatch(r"[0-9]{4}-[0-9]{2}", data.get("month", ""))):
        raise ValueError("gateway health or path mismatch")
    for key in ("active", "to_sv", "from_sv"):
        if type(data.get(key)) is not int or data[key] < 0:
            raise ValueError("invalid gateway counter")
    if previous:
        if data["month"] < previous["month"] or (
            data["month"] == previous["month"] and any(
                data[k] < previous[k] for k in ("to_sv", "from_sv"))):
            raise ValueError("gateway counters regressed")
    return data


def exchange(child, role, main, ip):
    before = None
    stage = "prepare"
    for raw in child.stdout:
        line = raw.strip()
        print(line, flush=True)
        if line in ("HG_PREPARED existing", "HG_PREPARED initial") and stage == "prepare":
            if line.endswith("existing"):
                before = probe(main, ip, role)
                if before["active"]:
                    raise RuntimeError("gateway has active connections")
            child.stdin.write("SWITCH\n")
            child.stdin.flush()
            stage = "test"
        elif line == "HG_CANDIDATE" and stage == "test":
            # Let the path monitor refresh after service restart. Only the main
            # site may reach /health. A running Docker process alone is not enough.
            until = time.monotonic() + 40
            consecutive = 0
            while True:
                time.sleep(1)
                try:
                    current = probe(main, ip, role, before)
                except (ValueError, subprocess.SubprocessError) as error:
                    consecutive = 0
                    if time.monotonic() >= until:
                        raise RuntimeError("gateway did not become ready") from error
                    continue
                consecutive += 1
                if consecutive == 2:
                    break
                if time.monotonic() >= until:
                    raise RuntimeError("gateway health is unstable")
            print("validated", role, current["path"], current["to_sv"], current["from_sv"], flush=True)
            child.stdin.write("ACCEPT\n")
            child.stdin.flush()
            stage = "confirm"
        elif line == "HG_COMMITTED" and stage == "confirm":
            stage = "done"
    if child.wait() != 0 or stage != "done":
        raise RuntimeError("incomplete gateway rollout")


def rollout(role, gateway, main):
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    if not re.fullmatch(r"[0-9a-f]{40}", revision) or not re.fullmatch("[a-z][a-z0-9-]{0,30}", role) or role in "sv local site source cold cached new disk resident inflight click constructor".split():
        raise ValueError("invalid version or role")
    ip, peer = address(gateway), address(main)
    if ip == peer:
        raise ValueError("gateway and main site must differ")
    root = os.environ.get("HG_ORIGIN_DIR", "/opt/hongguo-origin")
    if not re.fullmatch(r"(?:/[A-Za-z0-9_.-]+)+", root) or ".." in root.split("/"):
        raise ValueError("invalid gateway checkout path")
    cmd = f"cd {root} && bash ops/origin/deploy.sh {role} {peer} {revision}"
    with subprocess.Popen(command(gateway, cmd), text=True, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE) as child:
        # Closing stdin without ACCEPT triggers rollback on the remote host.
        try:
            exchange(child, role, main, ip)
        finally:
            child.stdin.close()
            # Keep SSH attached until the remote rollback has finished.
            for raw in child.stdout:
                print(raw.rstrip(), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("role")
    parser.add_argument("gateway")
    parser.add_argument("main")
    args = parser.parse_args()
    rollout(args.role, args.gateway, args.main)
