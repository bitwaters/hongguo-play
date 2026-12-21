import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate, setTimeout } from "node:timers/promises";
import type { Media, Source } from "../apps/api/catalog/index.ts";
import { hash, Fault } from "../apps/api/common.ts";
import { Store, memoryPressure } from "../apps/api/media/store.ts";
import { server } from "../apps/api/server.ts";

test("unlimited cgroups use host RAM while smaller container limits remain effective", () => {
  const host = 4096 * 1048576;
  const container = host / 4;
  for (const limit of [0, Number(2n ** 64n - 1n), host * 2]) {
    assert.equal(memoryPressure(limit, host, host / 2, host / 32), false);
    assert.equal(memoryPressure(limit, host, host / 10, host / 32), true);
  }
  assert.equal(
    memoryPressure(container, host, container / 2, host / 32),
    false,
  );
  assert.equal(
    memoryPressure(container, host, container / 10, host / 32),
    true,
  );
  assert.equal(
    memoryPressure(container, host, container / 2, container * 0.9),
    true,
  );
});

async function drain(store: Store) {
  for (let i = 0; i < 200 && store.load.length; i++) await setTimeout(10);
  assert.equal(store.load.length, 0);
}

const video: Media = {
  url: "",
  track: {
    codec: "h264",
    trackId: "avc",
    resourceVersion: "v1",
    width: 720,
    height: 1280,
    bytes: 36,
    bitrate: null,
  },
};
const data = Buffer.concat(
  ["ftyp", "moov", "mdat"].map((type) =>
    Buffer.concat([
      Buffer.from([0, 0, 0, 12]),
      Buffer.from(type),
      Buffer.alloc(4),
    ]),
  ),
);
const response = () =>
  new Response(data, { headers: { "content-length": String(data.length) } });

test("the last viewer leaving a queued download cancels waiting reads without affecting the next job", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hg-queue-"));
  const gate = Promise.withResolvers<void>();
  const opened: string[] = [];
  const store = new Store(root, async (media) => {
    opened.push(media.url);
    await gate.promise;
    return response();
  });
  store.limit = 1;
  store.reserve = 0;
  t.after(async () => {
    gate.resolve();
    await drain(store);
    rmSync(root, { force: true, recursive: true });
  });
  const attach = async (ep: string) =>
    (await store.attach("show", ep, { ...video, url: ep })).job;
  const first = await attach("first"),
    waiting = await attach("second"),
    other = await attach("second"),
    last = await attach("third");
  assert.equal(waiting, other);
  assert.equal(store.queue.length, 2);
  await assert.rejects(() => store.attach("show", "warm", video, true), {
    status: 429,
    code: "NO_SLOT",
  });
  store.detach(waiting);
  assert.equal(store.queue.length, 2);
  assert.equal(waiting.abort.signal.aborted, false);
  const settled = waiting.ready.promise.then(
    () => "ready",
    (err) => err.name,
  );
  store.detach(other);
  assert.equal(store.queue.length, 1);
  assert.equal(store.queue[0], last);
  assert.equal(
    await Promise.race([settled, setImmediate("pending")]),
    "AbortError",
  );
  assert.equal(store.jobs.has(waiting.key), false);
  gate.resolve();
  await Promise.all([first.ready.promise, last.ready.promise]);
  await drain(store);
  assert.deepEqual(opened, ["first", "third"]);
  assert.equal(store.queue.length, 0);
  store.detach(first);
  store.detach(last);
  assert.equal(store.jobs.size, 0);
});

test("storage pressure rejects only the new transfer, preserves active reads and admits a retry after recovery", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hg-space-"));
  const source = {
    detail: async () => ({
      episodes: ["playing", "next"].map((id) => ({ id, available: true })),
    }),
    resolve: async () => [video],
  } as unknown as Source;
  const { app, store, sessions } = server({
    root,
    source,
    limit: 2,
    open: async () => response(),
    publicIp: "192.0.2.10",
  });
  t.after(async () => {
    await app.close();
    rmSync(root, { force: true, recursive: true });
  });
  const headers = {
    host: "192.0.2.10",
    origin: "https://192.0.2.10",
    "x-real-ip": "198.51.100.10",
  };
  const [viewer] = (await app.inject({ url: "/api/v1/instance", headers }))
    .cookies;
  const cookies = { [viewer.name]: viewer.value };
  const start = async (episodeId: string) => {
    const r = await app.inject({
      url: "/api/v1/playbacks",
      method: "POST",
      headers,
      cookies,
      payload: {
        episodeId,
        seriesId: "show",
        quality: 720,
        ability: { h264: true, soft: false, hevc: false, samples: [] },
      },
    });
    assert.equal(r.statusCode, 200);
    return r.json();
  };
  const read = (url: string) =>
    app.inject({ url, headers: { ...headers, range: "bytes=0-11" }, cookies });
  const check = async (path: string) => {
    const r = await read(path);
    assert.equal(r.statusCode, 206);
    assert.deepEqual(r.rawPayload, data.subarray(0, 12));
  };
  writeFileSync(join(store.root, hash("show:playing:avc:v1") + ".mp4"), data);
  const playing = await start("playing");
  await check(playing.path);
  for (const kind of ["reserve", "cap"] as const) {
    store.reserve = 0;
    store.cap = 1048576;
    store[kind] = kind === "cap" ? data.length : Number.MAX_SAFE_INTEGER;
    const rejected = await read((await start("next")).path);
    assert.equal(rejected.statusCode, 507);
    assert.equal(rejected.json().errorCode, "NO_SPACE");
    assert.equal(sessions.count, 1);
    assert.equal(store.jobs.size, 1);
    assert.ok(readdirSync(store.root).every((f) => !f.endsWith(".part")));
    await check(playing.path);
  }
  store.cap = 1048576;
  store.reserve = 0;
  const next = await start("next");
  await check(next.path);
  await check(playing.path);
  assert.equal(sessions.count, 2);
  for (const p of [playing, next]) {
    const close = await app.inject({
      url: "/api/v1/playbacks/" + p.sessionId,
      method: "DELETE",
      headers,
      cookies,
    });
    assert.equal(close.statusCode, 204);
  }
  await drain(store);
  assert.equal(sessions.count, 0);
  assert.equal(store.jobs.size, 0);
});

test("V2.1 admits eight viewers and starts four distinct cold downloads together", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hg-open-"));
  const gate = Promise.withResolvers<void>();
  const ids = ["a", "b", "c", "d"];
  const source = {
    detail: async () => ({
      episodes: ids.map((id) => ({ id, available: true })),
    }),
    resolve: async () => [video],
  } as unknown as Source;
  let requests = 0;
  const { app, store, sessions } = server({
    root,
    source,
    publicIp: "192.0.2.10",
    open: async () => {
      requests++;
      await gate.promise;
      return response();
    },
  });
  t.after(async () => {
    gate.resolve();
    await app.close();
    rmSync(root, { force: true, recursive: true });
  });
  const clients = await Promise.all(
    Array.from({ length: 8 }, async (_, i) => {
      const headers = {
        host: "192.0.2.10",
        origin: "https://192.0.2.10",
        "x-real-ip": "198.51.100." + (i + 1),
      };
      const [v] = (await app.inject({ url: "/api/v1/instance", headers }))
        .cookies;
      const cookies = { [v.name]: v.value };
      const r = await app.inject({
        method: "POST",
        url: "/api/v1/playbacks",
        headers,
        cookies,
        payload: {
          seriesId: "show",
          episodeId: ids[i % 4],
          quality: 720,
          ability: { h264: true, soft: false, hevc: false, samples: [] },
        },
      });
      assert.equal(r.statusCode, 200);
      return { headers, cookies, url: r.json().path };
    }),
  );
  for (let i = 0; i < 100 && requests < 4; i++) await setTimeout(10);
  assert.equal(sessions.count, 8);
  assert.equal(store.load.length, 4);
  assert.equal(store.queue.length, 0);
  assert.equal(requests, 4);
  gate.resolve();
  for (const c of clients) {
    const r = await app.inject({
      ...c,
      headers: { ...c.headers, range: "bytes=0-11" },
    });
    assert.equal(r.statusCode, 206);
    assert.deepEqual(r.rawPayload, data.subarray(0, 12));
  }
});

test("only a transient next episode prewarm gets one retry within the shared budget", async (t) => {
  for (const [code, next, used, expected] of [
    ["MEDIA_CONNECT_TIMEOUT", true, 0, 2],
    ["MEDIA_CONNECT_TIMEOUT", true, 2, 1],
    ["MEDIA_CONNECT_TIMEOUT", false, 0, 1],
    ["MEDIA_DENIED", true, 0, 1],
    ["MEDIA_RATE_LIMIT", true, 0, 1],
    ["MEDIA_TLS", true, 0, 1],
  ] as const) {
    const root = mkdtempSync(join(tmpdir(), "hg-warm-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    let calls = 0;
    const store = new Store(root, async () => {
      if (++calls === 1) throw new Fault(504, code, "error");
      return response();
    });
    store.reserve = 0;
    const { job } = await store.attach(
      "show",
      "episode",
      video,
      true,
      "req",
      used,
      next,
    );
    if (expected === 2) await job.ready.promise;
    else await assert.rejects(job.ready.promise);
    await drain(store);
    assert.equal(calls, expected);
    assert.equal(job.retryBudget.used, used + expected - 1);
    assert.equal(store.counters.warmRetries, expected - 1);
    store.detach(job, true);
  }
});

test("closing a prewarm during backoff cancels its retry", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hg-cancel-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let calls = 0;
  const store = new Store(root, async () => {
    calls++;
    throw new Fault(504, "MEDIA_DNS", "error");
  });
  store.reserve = 0;
  const { job } = await store.attach(
    "show",
    "episode",
    video,
    true,
    "req",
    0,
    true,
  );
  const stopped = assert.rejects(job.ready.promise);
  await setTimeout(50);
  store.detach(job, true);
  await stopped;
  await drain(store);
  assert.equal(calls, 1);
  assert.equal(store.jobs.size, 0);
});

test("capacity failure cancels the body and cannot evict media for an impossible reservation", async (t) => {
  const fs = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "hg-no-space-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let cancels = 0;
  const store = new Store(root, async (m) =>
    m === video
      ? response()
      : new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(data);
            },
            cancel() {
              cancels++;
            },
          }),
          { headers: { "content-length": "100000" } },
        ),
  );
  store.reserve = 0;
  store.cap = 80000;
  const { job } = await store.attach("s", "old", video);
  await drain(store);
  store.detach(job);
  const { job: big } = await store.attach("s", "big", {
    ...video,
    track: { ...video.track, bytes: 100000 },
  });
  await assert.rejects(big.ready.promise, { status: 507, code: "NO_SPACE" });
  await drain(store);
  store.detach(big);
  assert.equal(cancels, 1);
  assert.equal(store.counters.failed, 1);
  assert.equal(store.counters.cancelled, 0);
  assert.equal(fs.existsSync(job.dest), true);
  store.reserve = Number.MAX_SAFE_INTEGER;
  assert.throws(() => store.makeRoom(1), { code: "NO_SPACE" });
  assert.equal(fs.existsSync(job.dest), true);
  store.reserve = 0;
  store.makeRoom(store.cap);
  assert.equal(fs.existsSync(job.dest), false);
});

test("disk startup failure releases an already opened response", async (t) => {
  const fs = (await import("node:fs")).default;
  const root = mkdtempSync(join(tmpdir(), "hg-disk-error-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let cancels = 0;
  const store = new Store(
    root,
    async () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancels++;
          },
        }),
        { headers: { "content-length": "36" } },
      ),
  );
  const original = fs.openSync;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof original>) => {
    if (String(args[0]).endsWith(".part"))
      throw Object.assign(Error("too many files"), { code: "EMFILE" });
    return original(...args);
  });
  const { job } = await store.attach("s", "a", video);
  await assert.rejects(job.ready.promise, { code: "EMFILE" });
  assert.equal(cancels, 1);
  store.detach(job);
});

test("cache disposition is per viewer, verified once and retained on a failed time update", async (t) => {
  const fs = (await import("node:fs")).default;
  const root = mkdtempSync(join(tmpdir(), "hg-cache-hit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gate = Promise.withResolvers<void>();
  const store = new Store(root, async () => {
    await gate.promise;
    return response();
  });
  const a = await store.attach("s", "e", video);
  const b = await store.attach("s", "e", video);
  gate.resolve();
  await drain(store);
  const c = await store.attach("s", "e", video);
  assert.deepEqual(
    [a.disposition, b.disposition, c.disposition],
    ["new", "inflight", "resident"],
  );
  assert.equal(store.counters.merged, 1);
  assert.equal(store.counters.hit, 1);
  for (const item of [a, b, c]) store.detach(item.job);
  const read = t.mock.method(fs, "createReadStream");
  const touch = t.mock.method(fs, "utimesSync", () => {
    throw Object.assign(Error("time"), { code: "EIO" });
  });
  const cached = { ...video, cachedOnly: true };
  const one = store.attach("s", "e", cached),
    two = store.attach("s", "e", cached);
  // A file under verification must be pinned even while its readers are pending.
  store.makeRoom(0);
  assert.throws(() => store.makeRoom(store.cap), { code: "NO_SPACE" });
  const [d, e] = await Promise.all([one, two]);
  assert.deepEqual([d.disposition, e.disposition], ["disk", "resident"]);
  assert.equal(d.job, e.job);
  assert.equal(touch.mock.calls.length, 1);
  assert.equal(read.mock.calls.length, 1);
  assert.equal(fs.existsSync(d.job.dest), true);
  store.detach(d.job);
  store.detach(e.job);
  const broken = Buffer.from(data);
  broken[broken.length - 1] ^= 1;
  writeFileSync(d.job.dest, broken);
  await assert.rejects(store.attach("s", "e", cached), {
    code: "SOURCE_COOLDOWN",
  });
  assert.equal(fs.existsSync(d.job.dest), false);
});

test("I/O errors reading cache headers or checksum never evict the file or trigger another download", async (t) => {
  const fs = (await import("node:fs")).default;
  const root = mkdtempSync(join(tmpdir(), "hg-cache-io-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root, async () => response());
  const a = await store.attach("s", "e", video);
  await drain(store);
  store.detach(a.job);
  const names = fs.readdirSync(store.root);
  assert.equal(names.length, 2);
  const badRead = () => {
    throw Object.assign(Error("temporary"), { code: "EIO" });
  };
  for (const which of [
    "statSync",
    "readSync",
    "fstatSync",
    "createReadStream",
  ] as const) {
    if (which === "fstatSync") {
      const actual = fs.fstatSync;
      let calls = 0;
      const stat = t.mock.method(fs, "fstatSync", (fd: number) =>
        ++calls === 2 ? badRead() : actual(fd),
      );
      await assert.rejects(store.attach("s", "e", video), { code: "CACHE_IO" });
      stat.mock.restore();
    } else {
      const fault = t.mock.method(fs, which, badRead, { times: 1 });
      await Promise.all(
        [1, 2].map(() =>
          assert.rejects(store.attach("s", "e", video), { code: "CACHE_IO" }),
        ),
      );
      fault.mock.restore();
    }
    assert.deepEqual(fs.readdirSync(store.root), names);
    const ok = await store.attach("s", "e", video);
    assert.equal(ok.disposition, "disk");
    store.detach(ok.job);
  }
  assert.equal(store.counters.started, 1);
  const [hit, other] = await Promise.all([
    store.cached("s", "e"),
    store.cached("s", "e2"),
  ]);
  assert.equal(hit.length, 1);
  assert.equal(other.length, 0);
  const filename = a.job.dest;
  fs.writeFileSync(filename, Buffer.from("000000016d6f6f76", "hex"));
  await assert.rejects(store.attach("s", "e", { ...video, cachedOnly: true }), {
    code: "SOURCE_COOLDOWN",
  });
  assert.deepEqual(fs.readdirSync(store.root), []);
});
