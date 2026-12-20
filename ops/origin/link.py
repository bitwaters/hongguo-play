"""Unprivileged host process. Expose only the path to this one peer to Docker."""
import ipaddress
import json
import subprocess
import sys
import time
from pathlib import Path

def path(peer):
    raw = subprocess.check_output(["/usr/bin/tailscale", "status", "--json"], timeout=5)
    for node in json.loads(raw)["Peer"].values():
        if peer in node["TailscaleIPs"]:
            if not node.get("Online"):
                return "offline"
            if node.get("CurAddr"):
                return "direct"
            return "relay" if node.get("Active") else "idle"
    return "unknown"


if __name__ == "__main__":
    target = str(ipaddress.IPv4Address(sys.argv[1]))
    file = Path("/var/lib/hongguo-link/peer.json")
    while True:
        try:
            link = path(target)
        except (OSError, ValueError, KeyError, subprocess.SubprocessError):
            link = "unknown"
        tmp = file.with_suffix(".tmp")
        tmp.write_text(json.dumps(dict(path=link, time=time.time())))
        tmp.replace(file)
        time.sleep(12)
