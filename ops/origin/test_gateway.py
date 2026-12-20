import asyncio
import json
import socket
import tempfile
import time
import unittest
from pathlib import Path
from gateway import Gateway, Traffic, addresses, target


class Tests(unittest.IsolatedAsyncioTestCase):
    def test_rules(self):
        for h in ["v26.qznovelvod.com","a.fqnovelvod.com","v5.douyinvod.com","a.bdcgslb.com","a.vegslb.com"]:
            self.assertEqual(target(f"CONNECT {h}:443 HTTP/1.1".encode()), h)
        for bad in ["qznovelvod.com:80","a.qznovelvod.com.evil:443","a.b.vegslb.com:443",
                    "127.0.0.1:443","other.com:443","a..fqnovelvod.com:443","x@y.qznovelvod.com:443"]:
            self.assertIsNone(target(f"CONNECT {bad} HTTP/1.1".encode()))
        public = (None,None,None,None,("8.8.8.8",443))
        self.assertEqual(addresses([public,public]), ["8.8.8.8"])
        for x in ("127.0.0.1","10.0.0.1","169.254.169.254","100.92.0.1","224.0.0.1","192.168.0.1","0.0.0.0"):
            with self.assertRaises(ValueError):
                addresses([public,(None,None,None,None,(x,443))])

    async def asyncSetUp(self):
        self.slow = False
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name)/"traffic.json"
        self.g = Gateway("sh","127.0.0.1",Traffic(self.path),self.dial)
        self.dest = await asyncio.start_server(self.origin,"127.0.0.1",0)
        self.s = await asyncio.start_server(self.g.handle,"127.0.0.1",0,limit=8192)

    async def asyncTearDown(self):
        self.s.close()
        self.dest.close()
        await self.s.wait_closed()
        await self.dest.wait_closed()
        await asyncio.sleep(.04)
        self.tmp.cleanup()

    async def dial(self,name):
        return await asyncio.open_connection("127.0.0.1",self.dest.sockets[0].getsockname()[1])

    async def origin(self,r,w):
        request = await r.read(1)
        if request and self.slow:
            for _ in range(8):
                w.write(b"chunk")
                await w.drain()
                await asyncio.sleep(.06)
        elif request:
            w.write(bytes(500000))
            await w.drain()
        w.close()

    async def request(self,line=b"CONNECT v5.qznovelvod.com:443 HTTP/1.1"):
        r,w=await asyncio.open_connection("127.0.0.1",self.s.sockets[0].getsockname()[1])
        w.write(line+b"\r\nHost: test\r\n\r\n")
        return r,w

    def test_meter_preserves_old_totals_and_resets_only_each_day(self):
        from gateway import month
        self.path.write_text(json.dumps({month(): dict(to_sv=1024, from_sv=9),
                                          "day": dict(date="2001-12-01",to_sv=500,from_sv=7)}))
        meter=Traffic(self.path)
        meter.add("from_sv", 8)
        meter.add("to_sv", 6)
        meter.save()
        reloaded=Traffic(self.path)
        self.assertEqual(reloaded.current(),dict(to_sv=1030,from_sv=17))
        self.assertEqual(reloaded.today()["from_sv"],8)
        self.assertEqual(reloaded.today()["to_sv"],6)

        self.assertEqual(reloaded.data["history"]["2001-12-01"]["to_sv"],500)

    def test_last_seven_utc_days_survive_restart(self):
        meter=Traffic(self.path)
        for n in range(1,10):
            meter.data["day"]=dict(date=f"2001-01-{n:02d}",to_sv=10*n,from_sv=n)
            meter.today()
        meter.save()
        history=Traffic(self.path).data["history"]
        self.assertEqual(len(history),7)
        self.assertEqual(min(history),"2001-01-03")
        self.assertEqual(history["2001-01-09"]["from_sv"],9)

    async def test_deny(self):
        r,w=await self.request(b"CONNECT localhost:443 HTTP/1.1")
        self.assertIn(b"403",await r.read())
        w.close()
        self.g.peer="100.64.1.2"
        r,w=await self.request()
        try:
            self.assertEqual(await r.read(),b"")
        except ConnectionResetError:
            pass
        w.close()
        self.assertEqual(self.g.opened,0)

    async def test_download_outlasts_idle_window(self):
        self.slow = True
        self.g.idle_seconds = .25
        r, w = await self.request()
        await r.readuntil(b"\r\n\r\n")
        w.write(b"x")
        self.assertEqual(await asyncio.wait_for(r.read(), 3), b"chunk" * 8)
        self.assertEqual((self.g.interrupted, self.g.active), (0, 0))
        w.close()

    async def test_idle_disconnect_and_total_deadline(self):
        for reason in ("idle", "disconnect", "lifetime"):
            self.g.idle_seconds = .09 if reason == "idle" else 5
            self.g.lifetime_seconds = .09 if reason == "lifetime" else 5
            r, w = await self.request()
            await r.readuntil(b"\r\n\r\n")
            before = self.g.interrupted
            if reason == "disconnect":
                w.close()
                await w.wait_closed()
                await asyncio.sleep(.05)
            else:
                self.assertEqual(await asyncio.wait_for(r.read(), 2), b"")
                w.close()
            self.assertEqual(self.g.active, 0)
            self.assertEqual(self.g.interrupted - before, int(reason != "disconnect"))

    async def test_unlimited(self):
        for role, count in (("hk", 6), ("sh", 2)):
            self.g.role = role
            clients = await asyncio.gather(*(self.request() for _ in range(count)))
            for r, w in clients:
                self.assertIn(b"200", await r.readuntil(b"\r\n\r\n"))
            check, client = await self.request(b"GET /health HTTP/1.1")
            stats = json.loads((await check.read()).split(b"\r\n\r\n")[1])
            self.assertEqual((stats["active"], stats["limit"], stats["cap"], stats["unlimited"]),
                             (count, 0, 0, True))
            client.close()
            start = time.monotonic()
            for r, w in clients:
                w.write(b'x')
            data = await asyncio.gather(*(r.read() for r, w in clients))
            self.assertEqual([len(d) for d in data], [500000] * count)
            if role == "sh":
                self.assertLess(time.monotonic()-start, 1.7)  # old bucket required 2s
            for r, w in clients:
                w.close()
            self.assertEqual(self.g.active, 0)
        self.assertEqual(Traffic(self.path).current(), dict(to_sv=4000000, from_sv=8))


if __name__=="__main__":
    unittest.main()
