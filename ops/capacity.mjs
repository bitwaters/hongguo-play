// Loopback benchmark for a disposable container. Only the MP4 received on stdin
// is served. No production source, network, volume or user credentials needed.
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { server } from "../apps/api/server.ts";

const inputs = [];
let size = 0;
for await (const part of process.stdin) {
  size += part.length;
  if (size > 1024 * 1024) throw Error("Use an MP4 smaller than 1 MiB");
  inputs.push(part);
}
assert(size >= 262144, "Use at least 256 KiB");
const data = Buffer.concat(inputs);
const root = fs.mkdtempSync(join(tmpdir(), "hg-loopback-"));
const episodes = Array.from({ length: 102 }, (_, i) => ({
  index: i + 1,
  id: "e" + i,
  available: true,
}));
const legacy = process.env.CAPACITY_LEGACY === "1";
const stats = {};
const source = {
  async list() {
    return { items: [], next: null };
  },
  async detail() {
    return { episodes };
  },
  async resolve() {
    return [
      {
        url: "",
        track: {
          trackId: "local",
          width: 720,
          height: 1280,
          codec: "hevc",
          bytes: data.length,
          resourceVersion: "v1",
        },
      },
    ];
  },
};
const ability = { soft: true, hevc: false, h264: true, samples: [] };
const { app, sessions, store } = server({
  root,
  source,
  async open(_, opts) {
    await wait(50, undefined, { signal: opts.signal });
    return new Response(data, { headers: { "content-length": String(size) } });
  },
});
store.reserve = 8 * 1024 * 1024;
store.cap = 140 * 1024 * 1024;
const base = await app.listen({ host: "127.0.0.1", port: 0 });
const api = "/api/v1";
const post = async (path, cookie, body, method = "POST") =>
  fetch(base + api + path, {
    method,
    headers: { cookie, origin: base, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const p95 = (values) =>
  values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1] ?? 0;
async function group(cookies, mode, count, hit) {
  const same = mode === "shared";
  const mixed = mode === "mixed";
  const show = mode + count;
  const queue = [];
  const counts = { ...store.counters };
  const start = performance.now();
  const cpu = process.cpuUsage();
  let peak = 0,
    backlog = 0,
    downloads = 0;
  const sample = () => {
    peak = Math.max(peak, process.memoryUsage.rss());
    backlog = Math.max(backlog, store.queue.length);
    downloads = Math.max(downloads, store.load.length);
  };
  const timer = setInterval(sample, 15);
  store.onEvent = (e) => {
    if (e.event === "source") queue.push(e.queueMs);
  };
  const infos = [];
  const ids = [];
  const read = async (p, cookie) => {
    const r = await fetch(base + p.path, {
      headers: { cookie, range: "bytes=0-262143" },
    });
    assert.equal(r.status, 206);
    const b = Buffer.from(await r.arrayBuffer());
    assert(b.equals(data.subarray(0, 262144)));
  };
  const play = async (i) => {
    const cookie = cookies[i],
      input = {
        ability,
        seriesId: show,
        episodeId: episodes[same ? 0 : i].id,
        quality: 720,
      };
    const r = await post("/playbacks", cookie, input);
    assert.equal(r.status, 200);
    const p = await r.json();
    ids.push([p, cookie]);
    if (mixed && i % 2 === 0) {
      const q = await fetch(base + api + "/catalog?q=local", {
        headers: { cookie },
      });
      assert.equal(q.status, 200);
      await q.json();
    }
    await read(p, cookie);
    infos.push(Math.round(performance.now() - start));
    if (mixed && i % 3 === 0) {
      const warm = await post("/prewarm", cookie, {
        sessionId: p.sessionId,
        episodeId: episodes[i + 1].id,
        ability,
        quality: 720,
      });
      assert.equal(warm.status, 200);
      await warm.json();
    }
  };
  try {
    await Promise.all(Array.from({ length: count }, (_, i) => play(i)));
    sample();
    const ms = Math.round(performance.now() - start);
    if (count === 5 && mixed && !legacy) {
      const sixth = await post("/playbacks", cookies[5], {
        seriesId: show,
        episodeId: "e0",
        ability,
        quality: 720,
      });
      assert.equal(sixth.status, 200);
      ids.push([await sixth.json(), cookies[5]]);
      await Promise.all(ids.map(([p, cookie]) => read(p, cookie)));
      stats.limitCheck = "sixth admitted and all six returned 206";
    }
    if (legacy && count === 5 && mixed) {
      const extra = { seriesId: show, episodeId: "e0", ability, quality: 720 };
      const deny = await post("/playbacks", cookies[5], extra);
      assert.equal(deny.status, 429);
      await deny.json();
      await read(...ids[0]);
      const [last, cookie] = ids.pop();
      assert.equal(
        (await post("/playbacks/" + last.sessionId, cookie, {}, "DELETE"))
          .status,
        204,
      );
      const retry = await post("/playbacks", cookies[5], extra);
      assert.equal(retry.status, 200);
      ids.push([await retry.json(), cookies[5]]);
      stats.limitCheck = "429 + active read + re-entry";
    }
    const cost = process.cpuUsage(cpu);
    console.log(
      JSON.stringify({
        count,
        mode,
        hit,
        ok: infos.length,
        p95: p95(infos),
        max: Math.max(...infos),
        queueP95: p95(queue),
        peakQueued: backlog,
        peakDownloads: downloads,
        rssMiB: Math.ceil(peak / 1048576),
        cpuMs: Math.round((cost.user + cost.system) / 1000),
        ms,
        merged: store.counters.merged - counts.merged,
        hits: store.counters.hit - counts.hit,
        sourceBytes: store.counters.bytes - counts.bytes,
        servedBytes: store.counters.downstream - counts.downstream,
      }),
    );
  } finally {
    clearInterval(timer);
    await Promise.all(
      ids.map(async ([p, cookie]) =>
        assert.equal(
          (await post("/playbacks/" + p.sessionId, cookie, {}, "DELETE"))
            .status,
          204,
        ),
      ),
    );
  }
  await wait(100);
  assert.equal(sessions.count, 0);
  assert.equal(store.load.length, 0);
  assert.equal(store.queue.length, 0);
  assert.equal(sessions.warming.size, 0);
  assert.equal(store.jobs.size, 0);
}
try {
  const cookies = [];
  for (let i = 0; i < 100; i++) {
    const r = await fetch(base + api + "/instance");
    assert.equal(r.status, 200);
    await r.json();
    cookies.push(r.headers.get("set-cookie").split(";")[0]);
  }
  for (const count of [1, 5, 10, 30, 50, 100]) {
    if (legacy) sessions.limit = count;
    else {
      assert.equal(sessions.limit, Infinity);
      assert.equal(store.limit, Infinity);
    }
    for (const mode of ["shared", "distinct", "mixed"]) {
      await group(cookies, mode, count, false);
      await group(cookies, mode, count, true);
    }
  }
  console.log(JSON.stringify({ result: "pass", ...stats }));
} finally {
  await app.close();
  fs.rmSync(root, { recursive: true, force: true });
}
