import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import type { Media, Source } from "../apps/api/catalog/index.ts";

// Enable the actual fleet in this test's isolated Node process. Every HTTP
// transport is replaced before use, including the background health checks.
test("three routes share the retry budget across refresh, prewarm and capacity rejection", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hg-reserve-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.MEDIA_HK_IP = "100.64.0.101";
  process.env.MEDIA_SH_IP = "100.64.0.102";
  delete process.env.https_proxy;
  let mode: "reset" | "timeout" | "body" = "reset";
  const calls: string[] = [];
  let destroyed = 0;
  const fail = () =>
    Object.assign(Error("network"), {
      code: mode === "reset" ? "ECONNRESET" : "ETIMEDOUT",
    });
  t.mock.method(globalThis, "fetch", async (input: string) => {
    if (input.endsWith("/health")) {
      return Response.json({
        role: input.includes(".101:") ? "hk" : "sh",
        active: 0,
        limit: 0,
        unlimited: true,
        mbps: 0,
        cap: 0,
        to_sv: 0,
        from_sv: 0,
        path: "direct",
      });
    }
    calls.push("sv");
    throw fail();
  });
  const { fleet } = await import("../apps/api/media/nodes.ts");
  assert.ok(fleet);
  const { Store } = await import("../apps/api/media/store.ts");
  const { Sessions } = await import("../apps/api/media/sessions.ts");
  for (const role of ["hk", "sh"] as const) {
    t.mock.method(fleet.agents[role], "request", async () => {
      calls.push(role);
      if (mode !== "body") throw fail();
      const body = new Readable({
        read() {},
        destroy(_e, done) {
          destroyed++;
          done(null);
        },
      });
      body.push(Buffer.alloc(64));
      return { statusCode: 200, headers: { "content-length": "100000" }, body };
    });
  }
  const media: Media = {
    track: {
      codec: "h264",
      trackId: "test",
      resourceVersion: "v",
      width: 720,
      height: 1280,
      bytes: 100000,
      bitrate: 660000,
    },
    url: "https://v26-test.qznovelvod.com/m",
    backupUrl: "https://v5-test.qznovelvod.com/m",
  };
  const refreshed: boolean[] = [];
  const source = {
    detail: async () => ({
      episodes: [{ id: "ep", index: 1, available: true }],
    }),
    resolve: async (_s: string, _e: unknown, refresh: boolean) => {
      refreshed.push(refresh);
      return [media];
    },
  } as unknown as Source;
  const input = {
    seriesId: "show",
    episodeId: "ep",
    ability: { hevc: false, h264: true, soft: true, samples: [] },
    quality: 0,
  };
  const store = new Store(root);
  store.reserve = 0;
  store.cap = 85000;
  const sessions = new Sessions(source, store);
  store.onFailure = (j) => sessions.failed(j);
  const a = await sessions.start("me", input, "r1", () => true);
  const session = sessions.lookup("me", a.sessionId);
  await assert.rejects(session.job.ready.promise, {
    code: "MEDIA_ENDPOINTS_FAILED",
  });
  const state = sessions.view(session);
  assert.equal(state.retryCount, 1);
  assert.equal(state.lastError?.retryable, true);
  assert.deepEqual(calls, ["hk", "sh"]);
  const b = await sessions.start(
    "me",
    { ...input, previous: a.sessionId, retryCount: 2 },
    "r2",
    () => true,
  );
  const last = sessions.lookup("me", b.sessionId);
  await assert.rejects(last.job.ready.promise, {
    code: "MEDIA_ENDPOINTS_FAILED",
  });
  assert.deepEqual(refreshed, [false, true]);
  assert.equal(last.failure?.retryable, false);
  assert.deepEqual(calls, ["hk", "sh", "sv"]);
  fleet.history.clear();
  calls.length = 0;
  const { job: w } = await store.attach(
    "demo",
    "warm",
    media,
    true,
    "w",
    0,
    true,
  );
  await assert.rejects(w.ready.promise, { code: "MEDIA_ENDPOINTS_FAILED" });
  assert.equal(store.counters.warmRetries, 1);
  assert.equal(w.retryBudget.used, 2);
  assert.equal(calls.length, 3);
  store.detach(w, true);
  fleet.history.clear();
  calls.length = 0;
  mode = "timeout";
  const { job: slow } = await store.attach("demo", "timeout", media);
  await assert.rejects(slow.ready.promise, { code: "MEDIA_ENDPOINTS_FAILED" });
  assert.equal(slow.retryBudget.used, 2);
  assert.deepEqual(calls, ["hk", "sh", "sv"]);
  store.detach(slow);
  fleet.history.clear();
  calls.length = 0;
  mode = "body";
  const x = await sessions.start(
    "other",
    { ...input, seriesId: "second" },
    "req",
    () => true,
  );
  const j = sessions.lookup("other", x.sessionId).job;
  await assert.rejects(j.ready.promise, { code: "NO_SPACE" });
  await wait(25);
  assert.equal(store.load.length, 0);
  assert.equal(sessions.count, 0);
  assert.deepEqual(fleet.downloads, { sv: 0, hk: 0, sh: 0 });
  assert.equal(destroyed, 1);
});
