"""Tailscale-only media CONNECT server. Never terminates the upstream TLS session."""
import asyncio
import datetime
import ipaddress
import json
import os
from pathlib import Path
import re
import socket
import time

TAILNET = ipaddress.ip_network("100.64.0.0/10")
LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
VOD = re.compile(rf"(?:{LABEL}\.)*(?:qznovelvod|fqnovelvod|douyinvod)\.com|{LABEL}\.(?:bdcgslb|vegslb)\.com")
RESERVED = "sv local site source cold cached new disk resident inflight click constructor".split()


def target(line):
    match = re.fullmatch(rb"CONNECT ([a-z0-9.-]{1,253}):443 HTTP/1\.1", line)
    if match:
        host = match[1].decode("ascii")
        if VOD.fullmatch(host):
            return host
    return None


def addresses(records):
    ips = list(dict.fromkeys(r[4][0] for r in records))
    if not ips:
        raise OSError("no address")
    for ip in ips:
        addr = ipaddress.IPv4Address(ip)
        if not addr.is_global or addr.is_multicast or addr.is_reserved:
            raise ValueError("non-public destination")
    return ips


async def connect(host):
    loop = asyncio.get_running_loop()
    async with asyncio.timeout(3):
        records = await loop.getaddrinfo(host, 443, family=socket.AF_INET, type=socket.SOCK_STREAM)
        # Dial only an address from this exact validation, never re-resolve the name.
        candidates = addresses(records)
        for ip in candidates[:2]:
            try:
                async with asyncio.timeout(1.4):
                    return await asyncio.open_connection(ip, 443, family=socket.AF_INET)
            except OSError:
                continue
        raise OSError("connect failed")


def month():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m")


class Traffic:
    def __init__(self, path):
        self.path = path
        self.data = json.loads(path.read_text()) if path.exists() else {}
        self.dirty = False

    def current(self):
        return self.data.setdefault(month(), {"to_sv": 0, "from_sv": 0})

    def today(self):
        stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
        if self.data.get("day", {}).get("date") != stamp:
            previous = self.data.get("day")
            if previous and previous["date"] < stamp:
                archive = self.data.setdefault("history", {})
                archive[previous["date"]] = previous
                self.data["history"] = {k: archive[k] for k in sorted(archive)[-7:]}
            self.data["day"] = dict(date=stamp, to_sv=0, from_sv=0)
            self.dirty = True
        return self.data["day"]

    def add(self, key, n):
        self.current()[key] += n
        self.today()[key] += n
        self.dirty = True

    def save(self):
        if self.dirty:
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.data))
            tmp.replace(self.path)
            self.dirty = False


def link_state():
    try:
        status = json.loads(Path("/link/peer.json").read_text())
        if 0 <= time.time() - status["time"] < 50:
            return status["path"]
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return "unknown"


class Gateway:
    idle_seconds = 20
    write_seconds = 20
    lifetime_seconds = 135

    def __init__(self, role, peer, traffic, dial=connect):
        self.role, self.peer, self.traffic, self.dial = role, peer, traffic, dial
        if not isinstance(role, str) or not re.fullmatch("[a-z][a-z0-9-]{0,30}", role) or role in RESERVED:
            raise ValueError("invalid role")
        self.active = self.opened = self.failed = self.interrupted = 0
        self.last = (time.monotonic(), self.traffic.current()["to_sv"])
        self.speed = 0

    def stats(self):
        now, n = time.monotonic(), self.traffic.current()["to_sv"]
        if now - self.last[0] > 1:
            self.speed = round(max(0, n - self.last[1]) / (now - self.last[0]) / 125000, 3)
            self.last = now, n
        return dict(role=self.role, path=link_state(), active=self.active, limit=0, unlimited=True,
                    opened=self.opened, failed=self.failed, interrupted=self.interrupted,
                    mbps=self.speed, cap=0, month=month(), day=self.traffic.today(),
                    history=list(self.traffic.data.get("history", {}).values()), **self.traffic.current())

    async def relay(self, reader, writer, remote, upstream):
        # After a GET, only the response side may be active for many seconds.
        # Idle time belongs to the tunnel. Bound each blocked write separately.
        last_progress = time.monotonic()

        async def pipe(source, target, key):
            nonlocal last_progress
            while data := await source.read(32768):
                target.write(data)
                self.traffic.add(key, len(data))
                async with asyncio.timeout(self.write_seconds):
                    await target.drain()
                last_progress = time.monotonic()

        async def idle():
            while True:
                remaining = last_progress + self.idle_seconds - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("idle tunnel")
                await asyncio.sleep(remaining)

        tasks = [asyncio.create_task(pipe(reader, upstream, "from_sv")),
                 asyncio.create_task(pipe(remote, writer, "to_sv")),
                 asyncio.create_task(idle())]
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED,
                                         timeout=self.lifetime_seconds)
            if not done or any(t.cancelled() or t.exception() for t in done):
                self.interrupted += 1
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def handle(self, reader, writer):
        async def reply(code, body=b""):
            writer.write(f"HTTP/1.1 {code} Status\r\nContent-Length: {len(body)}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n".encode()+body)
            await writer.drain()

        upstream = None
        reserved = False
        try:
            if writer.get_extra_info("peername")[0] != self.peer:
                return
            async with asyncio.timeout(3):
                header = await reader.readuntil(b"\r\n\r\n")
            line = header.split(b"\r\n", 1)[0]
            if line == b"GET /health HTTP/1.1":
                return await reply(200, json.dumps(self.stats()).encode())
            host = target(line)
            if not host:
                return await reply(403)
            reserved = True
            self.active += 1
            try:
                remote, upstream = await self.dial(host)
            except ValueError:
                self.failed += 1
                return await reply(403)
            except OSError:
                self.failed += 1
                return await reply(502)
            self.opened += 1
            writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            await writer.drain()
            await self.relay(reader, writer, remote, upstream)
        except (OSError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            pass
        finally:
            if reserved:
                self.active -= 1
            if upstream:
                upstream.close()
            writer.close()
            self.traffic.save()


async def main():
    import signal
    bind, peer = [ipaddress.IPv4Address(os.environ[key]) for key in ("BIND_IP", "SV_IP")]
    if bind not in TAILNET or peer not in TAILNET or bind == peer:
        raise ValueError("distinct Tailscale addresses required")
    gateway = Gateway(os.environ["ROLE"], str(peer), Traffic(Path("/stats/monthly.json")))
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, b"tailscale0\0")
    sock.bind((str(bind), int(os.getenv("ORIGIN_PORT", "18443"))))
    server = await asyncio.start_server(gateway.handle, sock=sock, limit=8192)
    shutdown = asyncio.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        asyncio.get_running_loop().add_signal_handler(sig, shutdown.set)
    async with server:
        while not shutdown.is_set():
            try:
                await asyncio.wait_for(shutdown.wait(), 5)
            except TimeoutError:
                pass
            gateway.traffic.save()


if __name__ == "__main__":
    asyncio.run(main())
