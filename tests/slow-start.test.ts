import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { StartupRate, Store } from "../apps/api/media/store.ts";

test("slow start requires sustained low throughput, known length and duration", () => {
  const slow = new StartupRate();
  const sample = (seconds: number, received: number) =>
    slow.sample(seconds * 1000, received, 12917866, 169000);
  assert.equal(sample(0, 10000), false);
  assert.equal(sample(5, 80000), false);
  assert.equal(sample(6, 90000), false);
  assert.equal(sample(12, 160000), true);
  assert.equal(sample(18, 1200000), false);
  assert.equal(sample(24, 1240000), false);
  assert.equal(sample(30, 1300000), false);
  for (const [bytes, duration] of [
    [0, 45000],
    [2000000, 0],
    [400000, 45000],
  ]) {
    const monitor = new StartupRate();
    for (let i = 0; i < 4; i++)
      assert.equal(
        monitor.sample(i * 6100, (i + 1) * 20000, bytes, duration),
        false,
      );
  }
});

test("slow startup only interrupts an unshared stalled first attempt before output", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hg-slow-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const bytes = 12_900_000;
  const media = {
    url: "",
    track: {
      trackId: "t",
      codec: "hevc" as const,
      resourceVersion: "v",
      width: 1080,
      height: 1920,
      bytes,
      duration: 169000,
      bitrate: null,
    },
  };
  for (const mode of [
    "blocked",
    "playing",
    "shared",
    "retry",
    "resumable",
    "idle",
    "prewarm",
  ]) {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const store = new Store(
      root,
      async () =>
        new Response(stream, { headers: { "content-length": String(bytes) } }),
    );
    const { job } = await store.attach(
      "show",
      mode,
      media,
      mode === "prewarm",
      "rate",
      mode === "retry" ? 1 : 0,
    );
    if (mode === "shared") await store.attach("show", mode, media);
    if (mode === "playing") job.presented = true;
    if (mode === "resumable") job.canResume = true;
    controller.enqueue(Buffer.alloc(1024));
    const reader = await job.ready.promise;
    const stop = new AbortController();
    const pending =
      mode === "idle"
        ? null
        : store.waitReadable(job, reader, 500000, stop.signal).catch((e) => e);
    for (let i = 0; i < 3; i++) {
      controller.enqueue(Buffer.alloc(25000));
      await setImmediate();
      now += 6100;
    }
    if (mode === "blocked") {
      assert.equal((await pending).code, "MEDIA_SLOW_START");
      assert.equal(job.retryBudget.used, 0);
    } else {
      assert.equal(job.failure, undefined, mode);
      stop.abort();
      await pending;
      controller.error(new Error("test end"));
    }
    await setImmediate();
    assert.equal(job.blocked, 0);
    if (mode === "shared") store.detach(job);
    store.detach(job, mode === "prewarm");
    assert.equal(store.jobs.size, 0);
  }
});
