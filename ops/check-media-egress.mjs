// Run inside the app image with --network none. The fixture only rejects
// CONNECT. No upstream DNS lookup, credentials, TLS interception or relaying.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { once } from "node:events";
import { download } from "../apps/api/media/transport.ts";

assert(
  Object.values(networkInterfaces())
    .flat()
    .every((entry) => entry.internal),
  "Run this check with --network none",
);
assert.equal(process.env.https_proxy, "http://127.0.0.1:18321");
const attempts = [];
const fixture = createServer();
fixture.on("connect", (request, socket) => {
  attempts.push(request.url);
  socket.end(
    "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
  );
});
fixture.listen(18321, "127.0.0.1");
await once(fixture, "listening");
try {
  const attempt = (url) =>
    download(url, AbortSignal.timeout(5000), { budget: { used: 2 } });
  await assert.rejects(attempt("https://outside.invalid/movie"), {
    code: "MEDIA_TARGET",
  });
  await assert.rejects(attempt("http://fixture.fqnovelvod.com/movie"), {
    code: "MEDIA_TARGET",
  });
  assert.equal(attempts.length, 0);
  await assert.rejects(
    attempt("https://fixture.fqnovelvod.com/movie?sample=1"),
    { code: "MEDIA_CONNECT" },
  );
  assert.deepEqual(attempts, ["fixture.fqnovelvod.com:443"]);
  console.log(
    "OK: blocked unsafe targets, one CONNECT, no path or query in its target",
  );
} finally {
  fixture.close();
}
