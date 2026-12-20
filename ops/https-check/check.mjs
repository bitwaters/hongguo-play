import https from "node:https";
import { readFileSync, mkdtempSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { server } from "../apps/api/server.ts";

// Run only in the temporary, network-isolated namespace created by check.sh.
const publicHost = "edge.example.test";
const originHost = "origin.example.test";
const cert = readFileSync("/run/lab/cert.pem");
const origin = "https://" + publicHost;
// An offline fixture only. Never open a user-provided URL.
const chunks = [];
let size = 0;
for await (const chunk of process.stdin) {
  size += chunk.length;
  assert(size <= 1048576, "Use a synthetic MP4 no larger than 1 MiB");
  chunks.push(chunk);
}
assert(size >= 262144, "Use at least 256 KiB");
const seed = Buffer.concat(chunks);
const root = mkdtempSync("/tmp/hg-fixture-");
const ep = Array.from({ length: 12 }, (_, i) => ({
  id: "episode" + i,
  available: true,
  index: i + 1,
}));
const source = {
  async detail() {
    return { episodes: ep };
  },
  async resolve(_, episode) {
    return [
      {
        url: episode.id,
        track: {
          codec: "hevc",
          trackId: "720",
          width: 720,
          height: 1280,
          resourceVersion: "v1",
          bitrate: 1000000,
          bytes: seed.length,
        },
      },
    ];
  },
};
const hold = Promise.withResolvers();
let held = true;
const fetched = [];
const { app, sessions, store } = server({
  root,
  source,
  cloudflareHost: publicHost,
  publicIp: "192.0.2.10",
  async open(m) {
    fetched.push(m.url);
    if (held) await hold.promise;
    return new Response(seed, { headers: { "content-length": seed.length } });
  },
});
const edge = https.createServer(
  { key: readFileSync("/run/lab/key.pem"), cert },
  (req, res) => {
    const headers = {
      ...req.headers,
      host: publicHost,
      "cf-visitor": JSON.stringify({ scheme: "https" }),
      "cf-connecting-ip": "198.51.100.5",
    };
    const fwd = https.request(
      {
        hostname: "127.0.0.1",
        port: 8443,
        servername: originHost,
        ca: cert,
        path: req.url,
        headers,
        method: req.method,
      },
      (reply) => {
        assert.equal(reply.socket.authorized, true);
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      },
    );
    fwd.on("error", (err) => {
      console.log("edge failure", err.code);
      res.writeHead(502);
      res.end();
    });
    req.pipe(fwd);
  },
);
const cookies = new Map();
const state = "/api/v1/playbacks";
const instance = "/api/v1/instance";
const ability = { soft: true, h264: true, hevc: false, samples: [] };
const calls = { api: 0, media: 0, state: 0 };
async function client(
  i,
  path,
  code = 200,
  method = "GET",
  payload,
  extras = {},
) {
  const headers = { host: publicHost, origin, ...extras };
  if (cookies.has(i)) headers.cookie = cookies.get(i);
  if (payload) headers["content-type"] = "application/json";
  const kind = path.startsWith("/stream/")
    ? "media"
    : (path.startsWith(state + "/") && method === "GET") || method === "DELETE"
      ? "state"
      : "api";
  calls[kind]++;
  const res = await new Promise((resolve, reject) => {
    const c = https.request(
      {
        hostname: "127.0.0.1",
        port: 9443,
        servername: publicHost,
        ca: cert,
        method,
        headers,
        path,
        timeout: 10000,
      },
      resolve,
    );
    c.on("timeout", () => c.destroy(new Error("timeout")));
    c.on("error", reject);
    c.end(payload ? JSON.stringify(payload) : undefined);
  });
  assert.ok(res.socket.authorized);
  const chunks = [];
  for await (const c of res) chunks.push(c);
  const data = Buffer.concat(chunks);
  if (res.headers["set-cookie"]) {
    const [raw] = res.headers["set-cookie"];
    assert.match(raw, /^__Host-hg_view=/);
    assert.match(raw, /; Secure/);
    assert.match(raw, /; HttpOnly/);
    cookies.set(i, raw.split(";")[0]);
  }
  const result = res.headers["content-type"]?.includes("json")
    ? JSON.parse(data.toString())
    : {};
  assert.equal(
    res.statusCode,
    code,
    [kind, res.statusCode, result.errorCode, "expected", code].join(" "),
  );
  if (code === 429) {
    const seconds = Number(res.headers["retry-after"]);
    assert.ok(Number.isInteger(seconds) && seconds >= 1 && seconds <= 60);
  }
  if (code === 206) {
    const [start, end] = extras.range.slice(6).split("-").map(Number);
    assert.equal(
      res.headers["content-range"],
      "bytes " + start + "-" + end + "/" + seed.length,
    );
    assert.ok(data.equals(seed.subarray(start, end + 1)));
  }
  return { result, headers: res.headers };
}
const opened = new Map();
async function start(i, num, status = 200) {
  const { result, headers } = await client(i, state, status, "POST", {
    ability,
    seriesId: "demo",
    episodeId: ep[num].id,
    quality: 720,
  });
  if (status === 200) opened.set(i, result);
  if (status === 429) assert.equal(headers["retry-after"], "2");
  return result;
}
async function release(i) {
  const p = opened.get(i);
  await client(i, state + "/" + p.sessionId, 204, "DELETE");
  opened.delete(i);
}
const read = (i, code = 206, range = "bytes=0-262143", extra = {}) =>
  client(i, opened.get(i).path, code, "GET", undefined, { range, ...extra });
async function idle() {
  for (let n = 0; n < 100 && store.load.length; n++) await sleep(20);
  assert.equal(store.load.length, 0);
}
async function run() {
  await app.listen({ host: "127.0.0.1", port: 3210 });
  await new Promise((done) => edge.listen(9443, "127.0.0.1", done));
  for (let i = 0; i < 6; i++) await client(i, instance);
  assert.equal(new Set(cookies.values()).size, 6);
  assert.equal(store.limit, 3);
  assert.equal(sessions.limit, 5);
  console.log(
    "both TLS hops verified, secure distinct anonymous cookies",
    cookies.size,
  );
  for (let i = 0; i < 5; i++) await start(i, i);
  assert.equal(store.load.length, 3);
  assert.equal(store.queue.length, 2);
  await start(5, 6, 429);
  assert.equal(
    (
      await client(0, "/api/v1/prewarm", 200, "POST", {
        sessionId: opened.get(0).sessionId,
        episodeId: ep[1].id,
        quality: 720,
        ability,
      })
    ).result.state,
    "skipped",
  );
  await release(3);
  assert.equal(store.queue.length, 1);
  held = false;
  hold.resolve();
  await Promise.all([0, 1, 2, 4].map((i) => read(i)));
  await idle();
  assert.deepEqual(fetched, ["episode0", "episode1", "episode2", "episode4"]);
  await sleep(2100);
  await start(5, 6);
  await read(5);
  assert.equal(sessions.count, 5);
  await Promise.all(
    [0, 1, 2, 4, 5].map((i) => read(i, 206, "bytes=131072-196607")),
  );
  console.log(
    "3 active downloads, queue 2 -> 1 on exit, prewarm skipped; sixth 429 then reentry; five verified 206 second ranges",
  );
  await Promise.all([1, 2, 4, 5].map(release));
  await idle();
  const budget = { reserve: store.reserve, cap: store.cap };
  for (const kind of ["cap", "reserve"]) {
    store[kind] = kind === "cap" ? seed.length : Number.MAX_SAFE_INTEGER;
    await start(1, 7);
    const r = await read(1, 507);
    assert.equal(r.result.errorCode, "NO_SPACE");
    assert.equal(sessions.count, 1);
    assert.equal(store.jobs.size, 1);
    Object.assign(store, budget);
    await read(0, 206, "bytes=64-255");
  }
  await start(1, 7);
  await read(1);
  await release(1);
  await idle();
  console.log("storage: cap 507, reserve 507; ongoing 206, recovery 206");
  const part = await read(0, 206, "bytes=16-31");
  assert.match(part.headers.etag, /^".+"$/);
  await read(0, 206, "bytes=32-47", { "if-range": part.headers.etag });
  await read(0, 416, "bytes=9000000-9000001");
  console.log("matching If-Range 206, unsatisfiable range 416");
  // Separate the frequency checks from preparation failures. In particular
  // a failed session lookup can complete before the media throttle runs.
  await release(0);
  await idle();
  assert.equal(sessions.count, 0);
  assert.equal(store.jobs.size, 0);
  console.log(
    "closed fixtures, waiting for new full minute before measuring quotas",
  );
  await sleep(60500);
  calls.api = calls.media = calls.state = 0;
  await client(0, instance);
  await start(0, 0);
  const statusPath = state + "/" + opened.get(0).sessionId;
  const limits = { api: 180, state: 180, media: 1200 };
  const check = {
    api: (status) => client(0, instance, status),
    state: (status) => client(0, statusPath, status),
    media: (status) => read(0, status, "bytes=0-0"),
  };
  let wait = 0;
  for (const kind of Object.keys(limits)) {
    while (calls[kind] < limits[kind])
      await check[kind](kind === "media" ? 206 : 200);
    const res = await check[kind](429);
    wait = Math.max(wait, Number(res.headers["retry-after"]));
    assert.equal(res.result.errorCode, "RATE_LIMITED");
    console.log(
      kind,
      calls[kind] - 1,
      "accepted, next 429; reset in",
      res.headers["retry-after"],
    );
  }
  assert.equal(sessions.count, 1);
  await sleep(wait * 1000 + 300);
  await client(0, instance);
  await read(0);
  await client(0, statusPath);
  const fresh = await start(1, 8);
  await read(1);
  await client(1, state + "/" + fresh.sessionId, 200);
  await release(1);
  await release(0);
  await idle();
  assert.equal(sessions.count, 0);
  assert.equal(store.jobs.size, 0);
  assert.equal(store.queue.length, 0);
  assert.equal(sessions.warming.size, 0);
  console.log(
    "new minute all budgets recovered; active, queue and downloads zero",
  );
}
try {
  await run();
} finally {
  hold.resolve();
  edge.close();
  edge.closeAllConnections();
  https.globalAgent.destroy();
  await app.close();
}
