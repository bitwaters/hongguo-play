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
  const j = store.attach("s", "e", m);
  assert.equal(j.cacheHit, true);
  store.detach(j);
  assert.throws(
    () =>
      store.attach("s", "e", {
        ...video(720, primary, "rev2"),
        cachedOnly: true,
      }),
    { code: "SOURCE_COOLDOWN" },
  );
  utimesSync(key(m), new Date(0), new Date(0));
  assert.throws(() => store.attach("s", "e", m), { code: "SOURCE_COOLDOWN" });
  assert.deepEqual(store.cached("s", "e"), []);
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
