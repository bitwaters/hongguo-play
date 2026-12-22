import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Fault, hash } from "../apps/api/common.ts";
import { parseTracks, kidTracks } from "../apps/api/catalog/kid.ts";
import type { Media, Source } from "../apps/api/catalog/index.ts";
import { Sessions, type Session } from "../apps/api/media/sessions.ts";
import { Store } from "../apps/api/media/store.ts";
import { download } from "../apps/api/media/transport.ts";

const require = createRequire(import.meta.url);
const primary = "https://a.fqnovelvod.com/test.mp4",
  backup = "https://b.fqnovelvod.com/v";
const fingerprint = "1234567890abcdef".repeat(2);
function resource(url: string, file_hash: unknown, size = 30000) {
  const item = {
    main_url: url,
    video_meta: {
      definition: "720p",
      codec_type: "hevc",
      vwidth: 720,
      vheight: 1280,
      file_hash,
      size,
    },
  };
  const row = parseTracks(
    JSON.stringify({ data: { ep: { video_model: { video_list: [item] } } } }),
    "ep",
  )[0];
  return row.resource;
}
test("a renewed URL with the same file fingerprint keeps its cache key", () => {
  assert.equal(
    resource(primary, fingerprint),
    resource(backup + "?rotated=1", fingerprint.toUpperCase()),
  );
  assert.notEqual(
    resource(primary, fingerprint),
    resource(primary, "a".repeat(32)),
  );
  assert.notEqual(
    resource(primary, fingerprint),
    resource(primary, fingerprint, 30001),
  );
  for (const invalid of [undefined, null, "0".repeat(32), "unknown", 23, {}])
    assert.notEqual(resource(primary, invalid), resource(backup, invalid));
  assert.notEqual(
    resource(primary, fingerprint, 0),
    resource(backup, fingerprint, 0),
  );
});
test("metadata transport errors are distinct from bad payloads, TLS, and access controls", async (t) => {
  const device = require("../packages/source/service/playback-device.js");
  const http = require("../packages/source/util/http.js");
  const tab = require("../packages/source/kid/tab.cjs");
  t.mock.method(device, "getPlaybackDevice", async () => ({}));
  t.mock.method(tab, "request", () => ({}));
  let result: any;
  t.mock.method(http, "send", async () => {
    if (result instanceof Error) throw result;
    return result;
  });
  for (const [code, expected] of [
    ["ECONNRESET", "SOURCE_NETWORK"],
    ["EAI_AGAIN", "SOURCE_NETWORK"],
    ["ETIMEDOUT", "SOURCE_NETWORK"],
    ["CERT_HAS_EXPIRED", "SOURCE_MODEL"],
  ]) {
    result = Object.assign(new Error("private detail"), { code });
    await assert.rejects(kidTracks("12345678901"), { code: expected });
  }
  result = { status: 200, text: () => "{" };
  await assert.rejects(kidTracks("12345678901"), { code: "SOURCE_MODEL" });
  result = { status: 403 };
  await assert.rejects(kidTracks("12345678901"), { code: "SOURCE_DENIED" });
});
test("temporary endpoint outage exposes a bounded delay with only one alternate", async () => {
  const budget = { used: 0 };
  let calls = 0;
  await assert.rejects(
    download(primary, new AbortController().signal, {
      budget,
      backoffMs: 0,
      backupUrl: backup,
      request: async () => {
        calls++;
        throw Object.assign(Error("reset"), { code: "ECONNRESET" });
      },
    }),
    { status: 503, code: "MEDIA_ENDPOINTS_FAILED", delay: 2000 },
  );
  assert.equal(calls, 2);
  assert.equal(budget.used, 1);
});
function video(width: number, url: string, version = "rev1"): Media {
  return {
    url,
    backupUrl: backup,
    track: {
      codec: "hevc",
      trackId: "v" + width,
      resourceVersion: version,
      width,
      height: width * 2,
      bitrate: null,
      bytes: null,
    },
  };
}
const current = video(720, primary);
const small = video(540, "https://c.fqnovelvod.com/v");
const mid = video(480, backup);
const ability = { soft: true, h264: false, hevc: false, samples: [] };
function recovery(cached: Media[] = [], error?: Fault) {
  const rows = [current, small, mid];
  const source = {
    detail: async () => ({ episodes: [{ id: "ep", available: true }] }),
    resolve: async () => {
      if (error) throw error;
      return rows;
    },
  } as unknown as Source;
  const store = { cached: () => cached } as unknown as Store;
  const sessions = new Sessions(source, store);
  const failed = {
    job: { media: current },
    tracks: rows.map((m) => m.track),
  } as Session;
  return (quality = 0, retry = true) =>
    sessions.select(
      "series",
      "ep",
      ability,
      quality,
      retry ? failed : undefined,
    );
}
test("automatic recovery prefers an exact cache version then a different host, never changes fixed quality", async () => {
  assert.equal((await recovery([mid])()).media, mid);
  assert.equal((await recovery([video(480, backup, "old")])()).media, small);
  assert.equal((await recovery([])()).media, small);
  assert.equal((await recovery([mid])(720)).media, current);
  assert.equal((await recovery([mid])(0, false)).media, current);
});
test("metadata outage recovery excludes unlisted versions, denials and rate limits", async () => {
  const transient = new Fault(503, "SOURCE_NETWORK", "temporary");
  assert.equal((await recovery([small], transient)()).media, small);
  for (const attempt of [
    recovery([small], transient)(720),
    recovery([small], transient)(0, false),
    recovery([video(540, primary, "old")], transient)(),
  ])
    await assert.rejects(attempt, { code: "SOURCE_NETWORK" });
  for (const code of ["SOURCE_DENIED", "SOURCE_LIMIT", "SOURCE_MODEL"])
    await assert.rejects(
      recovery([current], new Fault(403, code, "protected"))(),
      { code },
    );
});
test("a repeated URL cannot revive an expired file or mix two versions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hg-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  const key = (m: Media) =>
    join(
      store.root,
      hash(["s", "e", m.track.trackId, m.track.resourceVersion].join(":")) +
        ".mp4",
    );
  const m = { ...current, cachedOnly: true };
  const box = (type: string) =>
    Buffer.concat([
      Buffer.from([0, 0, 0, 12]),
      Buffer.from(type),
      Buffer.alloc(4),
    ]);
  writeFileSync(key(m), Buffer.concat([box("ftyp"), box("moov"), box("mdat")]));
  const { job: j, disposition } = await store.attach("s", "e", m);
  assert.equal(disposition, "disk");
  store.detach(j);
  await assert.rejects(
    () =>
      store.attach("s", "e", {
        ...video(720, primary, "rev2"),
        cachedOnly: true,
      }),
    { code: "SOURCE_COOLDOWN" },
  );
  utimesSync(key(m), new Date(0), new Date(0));
  await assert.rejects(() => store.attach("s", "e", m), {
    code: "SOURCE_COOLDOWN",
  });
  assert.deepEqual(await store.cached("s", "e"), []);
});

test("a pending Range request gets the source fault and delay before the session closes", async (t) => {
  const { server } = await import("../apps/api/server.ts");
  const root = mkdtempSync(join(tmpdir(), "hg-pending-"));
  const pending = Promise.withResolvers<Response>();
  const source = {
    detail: async () => ({ episodes: [{ id: "ep", available: true }] }),
    resolve: async () => [current],
  } as unknown as Source;
  const { app, sessions } = server({
    root,
    source,
    open: () => pending.promise,
  });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  // Make the upstream fail only after the HTTP handler is awaiting job.ready.
  app.addHook("preHandler", async (r) => {
    if (r.url.startsWith("/stream/"))
      setImmediate(() =>
        pending.reject(
          new Fault(503, "MEDIA_ENDPOINTS_FAILED", "暂时不可用", 2000),
        ),
      );
  });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const home = await fetch(origin + "/api/v1/instance");
  const cookie = home.headers.get("set-cookie")!.split(";")[0];
  await home.json();
  const result = await fetch(origin + "/api/v1/playbacks", {
    method: "POST",
    headers: { origin, cookie, "content-type": "application/json" },
    body: JSON.stringify({
      seriesId: "series",
      episodeId: "ep",
      ability,
      quality: 720,
    }),
  });
  assert.equal(result.status, 200);
  const p = (await result.json()) as { path: string; sessionId: string };
  const r = await fetch(origin + p.path, {
    headers: { cookie, range: "bytes=0-262143" },
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(r.status, 503);
  assert.equal(r.headers.get("retry-after"), "2");
  assert.equal(
    ((await r.json()) as { errorCode: string }).errorCode,
    "MEDIA_ENDPOINTS_FAILED",
  );
  assert.equal(sessions.count, 0);
  const state = await fetch(origin + "/api/v1/playbacks/" + p.sessionId, {
    headers: { cookie },
  });
  assert.equal(((await state.json()) as { state: string }).state, "failed");
});

function stages(t: import("node:test").TestContext) {
  const root = mkdtempSync(join(tmpdir(), "hg-downshift-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = {
    detail: async () => ({
      episodes: [
        { index: 1, id: "ep", available: true },
        { index: 2, id: "next", available: true },
      ],
    }),
    resolve: async () => [current, small, mid],
  } as unknown as Source;
  const incoming = Promise.withResolvers<Response>();
  const store = new Store(root, async () => incoming.promise);
  const sessions = new Sessions(source, store);
  store.onFailure = (job) => sessions.failed(job);
  const large = { ...current, cachedOnly: true };
  const box = (type: string) =>
    Buffer.concat([
      Buffer.from([0, 0, 0, 12]),
      Buffer.from(type),
      Buffer.alloc(4),
    ]);
  const file = Buffer.concat([box("ftyp"), box("moov"), box("mdat")]);
  writeFileSync(
    join(
      store.root,
      hash(
        ["show", "ep", large.track.trackId, large.track.resourceVersion].join(
          ":",
        ),
      ) + ".mp4",
    ),
    file,
  );
  const open = { seriesId: "show", episodeId: "ep", quality: 720, ability };
  const start = async () => {
    const parent = await sessions.start("me", open, "first", () => true);
    return {
      parent,
      request: {
        ...open,
        quality: 540,
        sessionId: parent.sessionId,
        downshift: true,
      },
    };
  };
  return { store, sessions, file, incoming, start };
}
test("a failed optional downshift does not close playback or leave a warm slot", async (t) => {
  const { sessions, store, start, incoming } = stages(t);
  const { parent, request } = await start();
  const wait = sessions.prewarm("me", request);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sessions.warming.size, 1);
  assert.equal(sessions.count, 1);
  incoming.reject(new Fault(503, "MEDIA_ENDPOINTS_FAILED", "failed", 2000));
  assert.deepEqual(await wait, { state: "skipped" });
  assert.equal(sessions.lookup("me", parent.sessionId, true).state, "ready");
  assert.equal(sessions.warming.size, 0);
  assert.equal(store.jobs.size, 1);
  assert.equal(sessions.count, 1);
});
test("downshift requires a lower listed track for the same viewer, ready before atomic adoption", async (t) => {
  const { sessions, store, start, incoming, file } = stages(t);
  const { request, parent } = await start();
  await assert.rejects(sessions.prewarm("other", request), { status: 404 });
  for (const invalid of [
    { quality: 720 },
    { quality: 1080 },
    { quality: 0 },
    { quality: 520 },
    { episodeId: "next" },
    { downshift: false },
  ])
    await assert.rejects(sessions.prewarm("me", { ...request, ...invalid }), {
      status: 400,
    });
  const wait = sessions.prewarm("me", request);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sessions.count, 1);
  assert.equal(sessions.warming.size, 1);
  const job = Array.from(sessions.warming.values())[0].job;
  let push!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      push = ctrl;
    },
  });
  incoming.resolve(
    new Response(stream, {
      headers: { "Content-Length": String(file.length) },
    }),
  );
  push.enqueue(file.subarray(0, 10));
  await job.ready.promise;
  let returned = false;
  void wait.then(() => {
    returned = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(returned, false);
  push.enqueue(file.subarray(10));
  push.close();
  const result = await wait;
  assert.equal(result.state, "ready");
  assert.ok(result.id);
  assert.equal(sessions.lookup("me", parent.sessionId, true).state, "ready");
  const child = await sessions.start(
    "me",
    { ...request, previous: parent.sessionId, prewarmId: result.id },
    "adopt",
    () => true,
  );
  assert.equal(sessions.lookup("me", child.sessionId, true).job, job);
  assert.equal(sessions.count, 1);
  assert.equal(sessions.warming.size, 0);
  assert.equal(store.counters.started, 1);
  assert.equal(job.warm, 0);
  assert.equal(job.watchers, 1);
});
test("closing the player while the lower track is pending cannot resurrect a session", async (t) => {
  const { sessions, start, incoming } = stages(t);
  const { request, parent } = await start();
  const wait = sessions.prewarm("me", request);
  await new Promise((resolve) => setImmediate(resolve));
  sessions.release(sessions.lookup("me", parent.sessionId));
  incoming.reject(new Fault(503, "MEDIA_CONNECT", "failed"));
  assert.deepEqual(await wait, { state: "skipped" });
  assert.equal(sessions.warming.size, 0);
  assert.equal(sessions.count, 0);
});

test("unsupported ByteVC2 entries cannot be offered as HEVC or displace AVC", () => {
  const item = (codec_type: string) => ({
    main_url: primary,
    video_meta: { definition: "720p", vwidth: 720, vheight: 1280, codec_type },
  });
  const list = (...codecs: string[]) =>
    parseTracks(
      JSON.stringify({
        data: { ep: { video_model: { video_list: codecs.map(item) } } },
      }),
      "ep",
    );
  for (const codec of ["bytevc2", "vvc", "h266"]) {
    assert.throws(() => list(codec), { status: 415, code: "UNSUPPORTED" });
    assert.deepEqual(
      list(codec, "h264").map((row) => row.codec),
      ["h264"],
    );
  }
});
test("an expired media URL invalidates only its descriptor and opens the new version", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hg-expired-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const replacement = video(720, backup, "rev2");
  let selected = current;
  const invalidated: string[] = [];
  const source = {
    detail: async () => ({ episodes: [{ id: "ep", available: true }] }),
    resolve: async () => [selected],
    invalidate: (ep: string, old?: Media) => {
      assert.equal(ep, "ep");
      assert.equal(old, current);
      invalidated.push(old.track.resourceVersion);
      selected = replacement;
    },
  } as unknown as Source;
  const first = Promise.withResolvers<Response>();
  const next = Promise.withResolvers<Response>();
  const store = new Store(root, (m) => (m === current ? first : next).promise);
  const sessions = new Sessions(source, store);
  store.onFailure = (job) => sessions.failed(job);
  const input = { seriesId: "show", episodeId: "ep", quality: 720, ability };
  const p = await sessions.start("me", input, "first", () => true);
  const old = sessions.lookup("me", p.sessionId).job;
  first.resolve(new Response(null, { status: 410 }));
  await assert.rejects(old.ready.promise, {
    status: 410,
    code: "MEDIA_EXPIRED",
  });
  assert.deepEqual(invalidated, ["rev1"]);
  assert.equal(sessions.count, 0);
  const q = await sessions.start(
    "me",
    { ...input, previous: p.sessionId, retryCount: 1 },
    "replace",
    () => true,
  );
  const fresh = sessions.lookup("me", q.sessionId);
  assert.equal(q.resourceVersion, "rev2");
  assert.equal(q.cacheHit, false);
  assert.notEqual(fresh.job.key, old.key);
  assert.equal(fresh.job.retryBudget.used, 1);
  next.resolve(new Response(null, { status: 403 }));
  await assert.rejects(fresh.job.ready.promise, { code: "MEDIA_DENIED" });
  assert.deepEqual(invalidated, ["rev1"]);
  assert.equal(sessions.count, 0);
});

test("next episode is counted once at readiness and once when adopted", async (t) => {
  const { sessions, start, incoming, file, store } = stages(t);
  const { request, parent } = await start();
  const next = {
    ...request,
    episodeId: "next",
    downshift: false,
    quality: 720,
  };
  const warm = await sessions.prewarm("me", next);
  assert.ok(warm.id);
  incoming.resolve(
    new Response(file, { headers: { "Content-Length": String(file.length) } }),
  );
  const job = sessions.warming.get(warm.id)!.job;
  await job.ready.promise;
  const child = await sessions.start(
    "me",
    { ...next, previous: parent.sessionId, prewarmId: warm.id },
    "next",
    () => true,
  );
  assert.equal(sessions.lookup("me", child.sessionId, true).job, job);
  assert.equal(sessions.warmStats.requested, 1);
  assert.equal(sessions.warmStats.ready, 1);
  assert.equal(sessions.warmStats.adopted, 1);
  assert.equal(store.counters.started, 1);
});

test("closing the first HTTP range before readiness leaves the shared session healthy", async (t) => {
  const { server } = await import("../apps/api/server.ts");
  const root = mkdtempSync(join(tmpdir(), "hg-cancel-"));
  const source = {
    detail: async () => ({ episodes: [{ id: "ep", available: true }] }),
    resolve: async () => [
      { ...current, track: { ...current.track, bytes: 36 } },
    ],
  } as unknown as Source;
  const pending = Promise.withResolvers<Response>();
  const { app, sessions, store } = server({
    root,
    source,
    open: () => pending.promise,
  });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  const seen = Promise.withResolvers<void>(),
    closed = Promise.withResolvers<void>();
  app.addHook("preHandler", async (r, reply) => {
    if (r.url.startsWith("/stream/")) {
      seen.resolve();
      reply.raw.once("close", () => closed.resolve());
    }
  });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const home = await fetch(origin + "/api/v1/instance");
  const cookie = home.headers.get("set-cookie")!.split(";")[0];
  await home.json();
  const open = await fetch(origin + "/api/v1/playbacks", {
    method: "POST",
    headers: { origin, cookie, "content-type": "application/json" },
    body: JSON.stringify({
      seriesId: "series",
      episodeId: "ep",
      ability,
      quality: 720,
    }),
  });
  assert.equal(open.status, 200);
  const p = (await open.json()) as { path: string; sessionId: string };
  const ctrl = new AbortController();
  const headers = { cookie, range: "bytes=0-35" };
  const request = fetch(origin + p.path, { headers, signal: ctrl.signal });
  await seen.promise;
  ctrl.abort();
  await assert.rejects(request, { name: "AbortError" });
  await closed.promise;
  const data = Buffer.concat(
    ["ftyp", "moov", "mdat"].map((x) =>
      Buffer.concat([
        Buffer.from([0, 0, 0, 12]),
        Buffer.from(x),
        Buffer.alloc(4),
      ]),
    ),
  );
  pending.resolve(new Response(data, { headers: { "content-length": "36" } }));
  const session = sessions.active.get(p.sessionId)!;
  await session.job.ready.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.state, "ready");
  assert.equal(session.failure, null);
  const ok = await fetch(origin + p.path, { headers });
  assert.equal(ok.status, 206);
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), data);
  assert.equal(store.counters.started, 1);
});

async function standbyFixture(t: import("node:test").TestContext) {
  const { sessions, start, incoming, file } = stages(t);
  sessions.limit = 1;
  const { request, parent } = await start();
  const body = {
    ...request,
    episodeId: "next",
    quality: 720,
    downshift: false,
    preview: true,
    previous: parent.sessionId,
  };
  const warm = await sessions.prewarm("me", body);
  assert.ok(warm.id && warm.preview);
  const id = warm.id;
  assert.equal(warm.preview.path, "/stream/" + id);
  incoming.resolve(
    new Response(file, { headers: { "Content-Length": String(file.length) } }),
  );
  const preview = sessions.preview("me", id);
  await preview.job.ready.promise;
  return {
    sessions,
    id,
    preview,
    body: { ...body, prewarmId: id, activate: true },
  };
}
test("candidate reads and the playback grant never take a second slot, activation is idempotent", async (t) => {
  const { sessions, id, body, preview } = await standbyFixture(t);
  const open = () => sessions.start("me", body, "next", () => true);
  assert.throws(() => sessions.preview("other", id));
  assert.throws(() => sessions.lookup("me", id, true));
  await assert.rejects(open());
  await assert.rejects(sessions.authorize("other", id, body));
  await assert.rejects(sessions.authorize("me", id, { ...body, quality: 360 }));
  const grant = await sessions.authorize("me", id, body);
  assert.ok(grant.validMs > 0 && grant.validMs <= 5500);
  assert.equal(sessions.count, 1);
  assert.equal(sessions.lookup("me", body.previous, true).ep, "ep");
  assert.equal(preview.job.presented || false, false);
  for (const key of ["episodeId", "seriesId", "previous"])
    await assert.rejects(
      sessions.start("me", { ...body, [key]: "wrong" }, "x", () => true),
    );
  await assert.rejects(sessions.start("me", body, "denied", () => false));
  assert.equal((await open()).sessionId, id);
  assert.equal((await open()).sessionId, id);
  assert.throws(() => sessions.lookup("me", body.previous, true));
  assert.equal(sessions.warmStats.activated, 1);
  assert.equal(sessions.count, 1);
  assert.equal(preview.job.watchers, 1);
  assert.equal(preview.job.warm, 0);
  sessions.release(preview);
  assert.equal(sessions.count, 0);
  assert.equal(preview.job.watchers, 0);
});
test("changed version, expiry and cancellation invalidate the candidate without stopping its parent", async (t) => {
  const { sessions, id, body, preview } = await standbyFixture(t);
  const resolve = sessions.source.resolve;
  sessions.source.resolve = async () => [video(720, backup, "changed")];
  await assert.rejects(sessions.authorize("me", id, body));
  sessions.source.resolve = resolve;
  await sessions.authorize("me", id, body);
  sessions.warming.get(id)!.authorizedUntil = Date.now() - 1;
  await assert.rejects(sessions.start("me", body, "late", () => true));
  assert.throws(() => sessions.drop(id, "someone-else"));
  sessions.drop(id, "me");
  assert.equal(preview.stop.signal.aborted, true);
  assert.throws(() => sessions.preview("me", id));
  assert.equal(sessions.count, 1);
  sessions.release(sessions.lookup("me", body.previous, true));
});
test("candidate endpoint restricts anonymous, full, stale and middle ranges until activation", async (t) => {
  const { server } = await import("../apps/api/server.ts");
  const root = mkdtempSync(join(tmpdir(), "hg-preview-"));
  const source = {
    detail: async () => ({
      episodes: [
        { id: "ep", index: 1, available: true },
        { id: "next", index: 2, available: true },
      ],
    }),
    resolve: async () => [
      {
        ...current,
        cachedOnly: true,
        track: { ...current.track, bytes: 2 ** 21 },
      },
    ],
  } as unknown as Source;
  const { app, store } = server({ root, source });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  const box = (size: number, type: string) => {
    const b = Buffer.alloc(size);
    b.writeUInt32BE(size);
    b.write(type, 4);
    return b;
  };
  const file = Buffer.concat([
    box(12, "ftyp"),
    box(12, "moov"),
    box(2 ** 21 - 24, "mdat"),
  ]);
  for (const ep of ["ep", "next"])
    writeFileSync(
      join(
        store.root,
        hash(
          [
            "show",
            ep,
            current.track.trackId,
            current.track.resourceVersion,
          ].join(":"),
        ) + ".mp4",
      ),
      file,
    );
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const home = await fetch(origin + "/api/v1/instance");
  const cookie = home.headers.get("set-cookie")!.split(";")[0];
  await home.json();
  const body = { ability, seriesId: "show", episodeId: "ep", quality: 720 };
  const post = async (path: string, props: object) => {
    const r = await fetch(origin + "/api/v1/" + path, {
      method: "POST",
      headers: { origin, cookie, "content-type": "application/json" },
      body: JSON.stringify({ ...body, ...props }),
    });
    assert.equal(r.status, 200);
    return (await r.json()) as { sessionId: string; id: string };
  };
  const { sessionId } = await post("playbacks", {});
  const { id } = await post("prewarm", {
    sessionId,
    episodeId: "next",
    preview: true,
  });
  assert.ok(id);
  const get = async (headers: Record<string, string>, status: number) => {
    const r = await fetch(origin + "/stream/" + id, { headers });
    await r.arrayBuffer();
    assert.equal(r.status, status);
    return r.headers.get("etag");
  };
  const range = "bytes=0-262143";
  await get({ range }, 401);
  await get({ cookie }, 416);
  await get({ cookie, range: "bytes=0-262144" }, 416);
  const middle = "bytes=1048576-1310719";
  await get({ cookie, range: middle }, 416);
  await get({ cookie, range, "if-range": '"old"' }, 416);
  const etag = await get({ cookie, range }, 206);
  assert.ok(etag);
  await get({ cookie, range: "bytes=1835008-2097151", "if-range": etag }, 206);
  await post("prewarm/" + id + "/authorize", {
    previous: sessionId,
    episodeId: "next",
  });
  await post("playbacks", {
    previous: sessionId,
    episodeId: "next",
    prewarmId: id,
    activate: true,
  });
  assert.equal(await get({ cookie, range: middle }, 206), etag);
});
