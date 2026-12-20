import asyncio
import json
import socket
import tempfile
import time
import unittest
from pathlib import Path
from gateway import Gateway, Traffic, addresses, target, ROLES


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
        if await r.read(1):
            w.write(bytes(500000))
            await w.drain()
        w.close()

    async def request(self,line=b"CONNECT v5.qznovelvod.com:443 HTTP/1.1"):
        r,w=await asyncio.open_connection("127.0.0.1",self.s.sockets[0].getsockname()[1])
        w.write(line+b"\r\nHost: test\r\n\r\n")
        return r,w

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

    async def test_cap_meter_and_busy(self):
        self.assertEqual(ROLES["hk"],(5,40))
        r,w=await self.request()
        self.assertIn(b"200",await r.readuntil(b"\r\n\r\n"))
        busy,other=await self.request()
        self.assertIn(b"503",await busy.read())
        other.close()
        check,client=await self.request(b"GET /health HTTP/1.1")
        self.assertEqual(json.loads((await check.read()).split(b"\r\n\r\n")[1])["active"],1)
        client.close()
        start=time.monotonic()
        w.write(b'x')
        self.assertEqual(len(await r.read()),500000)
        self.assertGreaterEqual(time.monotonic()-start,.99)
        w.close()
        self.assertEqual(Traffic(self.path).current(),dict(to_sv=500000,from_sv=1))
        self.assertEqual(self.g.active,0)


if __name__=="__main__":
    unittest.main()
