import { test } from "node:test";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import assert from "node:assert/strict";

test("catalog redirects reject malformed locations without losing the next request", async (t) => {
  const http = createRequire(import.meta.url)(
    "../packages/source/util/http.js",
  );
  const server = createServer((r, res) => {
    if (r.url === "/ok") {
      res.end("ok");
      return;
    }
    res.writeHead(302, { Location: r.url === "/bad" ? "http://[" : "/ok" });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const url = "http://127.0.0.1:" + addr.port;
  await assert.rejects(http.send({ url: url + "/bad" }), {
    code: "INVALID_REDIRECT",
  });
  assert.equal((await http.send({ url: url + "/relative" })).text(), "ok");
  assert.equal((await http.send({ url: url + "/ok" })).status, 200);
});
