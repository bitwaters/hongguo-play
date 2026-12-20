import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  production,
  type Source,
  type Media,
} from "../apps/api/catalog/index.ts";
import { Sessions, type Session } from "../apps/api/media/sessions.ts";
import type { Store } from "../apps/api/media/store.ts";
const require = createRequire(import.meta.url);
const ep = {
  id: "12345678901",
  index: 1,
  title: "test",
  duration: 5000,
  available: true,
};
const url = "https://first.fqnovelvod.com/a";
const track = {
  codec: "hevc" as const,
  trackId: "720",
  width: 720,
  height: 1280,
  resourceVersion: "rev",
  bytes: 50000,
  bitrate: 80000,
};
const sample: Media = { url, track };

test("only a confirmed failed pair can spend a remaining retry on a different source", async () => {
  const attempts: boolean[] = [];
  const source = {
    detail: async () => ({ episodes: [ep] }),
    resolve: async (_: string, __: unknown, pair: boolean) => {
      attempts.push(pair);
      return [sample];
    },
  } as unknown as Source;
  const sessions = new Sessions(source, {
    cached: () => [],
  } as unknown as Store);
  const ability = { h264: true, hevc: true, soft: true, samples: [] };
  await sessions.select("show", ep.id, ability, 720);
  for (const [errorCode, used, recovery] of [
    ["MEDIA_ENDPOINTS_FAILED", 1, false],
    ["MEDIA_BACKUP_COOLDOWN", 0, false],
    ["MEDIA_CONNECT", 0, false],
    ["MEDIA_DENIED", 0, false],
    ["MEDIA_WAIT", 0, false],
    ["MEDIA_ENDPOINTS_FAILED", 2, false],
    ["MEDIA_ENDPOINTS_FAILED", 1, true],
  ] as const) {
    const failed = {
      failure: { errorCode },
      job: {
        retryBudget: { used },
        media: { ...sample, recovery: recovery ? "single" : undefined },
      },
    } as Session;
    await sessions.select("show", ep.id, ability, 720, failed);
  }
  assert.deepEqual(attempts, [
    false,
    true,
    true,
    false,
    false,
    false,
    false,
    false,
  ]);
});

test("recovery metadata coalesces separately and cannot replace the normal model", async (t) => {
  const compat = require("../packages/source/service/app-source.js");
  const http = require("../packages/source/util/http.js"),
    device = require("../packages/source/service/playback-device.js");
  const tab = require("../packages/source/kid/tab.cjs");
  const guard = require("../packages/source/service/upstream-guard.js");
  guard.reset();
  t.after(() => guard.reset());
  t.mock.method(device, "getPlaybackDevice", async () => ({}));
  t.mock.method(tab, "request", () => ({}));
  const raw = {
    main_url: url,
    video_meta: {
      codec_type: "hevc",
      vwidth: 720,
      vheight: 1280,
      definition: "720p",
    },
  };
  t.mock.method(http, "send", async () => ({
    status: 200,
    text: () =>
      JSON.stringify({
        data: { [ep.id]: { video_model: { video_list: [raw] } } },
      }),
  }));
  let calls = 0;
  t.mock.method(
    compat,
    "fetch",
    async (id: string, quality: string, opts: any) => {
      calls++;
      assert.equal(id, ep.id);
      assert.equal(quality, "best");
      assert.deepEqual(opts, { all: true, singleOnly: true });
      return [
        {
          url: "https://other.fqnovelvod.com/alt",
          codec: "hevc",
          width: 720,
          height: 1280,
          size: 50000,
          definition: "720p",
        },
      ];
    },
  );
  const defaults = production("kid", "refresh");
  await defaults.resolve("s", ep, true);
  assert.equal(calls, 0);
  const app = production("kid", "single");
  const ordinary = await app.resolve("s", ep);
  const [a, b] = await Promise.all([
    app.resolve("s", ep, true),
    app.resolve("s", ep, true),
  ]);
  assert.equal(calls, 1);
  assert.equal(a, b);
  assert.equal(a[0].recovery, "single");
  assert.notEqual(
    a[0].track.resourceVersion,
    ordinary[0].track.resourceVersion,
  );
  app.invalidate?.(ep.id, a[0]);
  await Promise.resolve();
  await app.resolve("s", ep, true);
  assert.equal(calls, 2);
  assert.equal(await app.resolve("s", ep), ordinary);
  app.invalidate?.(ep.id);
  assert.notEqual(await app.resolve("s", ep), ordinary);
  assert.throws(() => production("kid", "unknown"), /PLAYBACK_RECOVERY/);
});

test("recovery preserves refusal, rate limits and cooldown without trying another route", async (t) => {
  const compat = require("../packages/source/service/app-source.js");
  let error: unknown;
  const calls = t.mock.method(compat, "fetch", async () => {
    throw error;
  });
  const source = production("kid", "single");
  for (const [issue, code] of [
    [{ status: 401 }, "SOURCE_DENIED"],
    [{ status: 403 }, "SOURCE_DENIED"],
    [{ status: 429, retryAfterMs: 3000 }, "SOURCE_LIMIT"],
    [{ code: "BUSINESS_REJECTED" }, "SOURCE_DENIED"],
    [{ code: "PLAYBACK_CIRCUIT_OPEN" }, "SOURCE_COOLDOWN"],
    [{ code: "PLAYBACK_EMPTY_RESPONSE" }, "SOURCE_EMPTY"],
  ] as const) {
    error = Object.assign(Error("temporary detail"), issue);
    await assert.rejects(source.resolve("s", ep, true), { code });
  }
  assert.equal(calls.mock.calls.length, 6);
});

test("an empty Single ends the attempt and pauses only new Single calls for one model TTL", async (t) => {
  let now = 10000;
  t.mock.method(Date, "now", () => now);
  const compat = require("../packages/source/service/app-source.js");
  const http = require("../packages/source/util/http.js");
  const device = require("../packages/source/service/playback-device.js");
  const tab = require("../packages/source/kid/tab.cjs");
  const guard = require("../packages/source/service/upstream-guard.js");
  guard.reset();
  t.after(() => guard.reset());
  t.mock.method(device, "getPlaybackDevice", async () => ({}));
  t.mock.method(tab, "request", () => ({}));
  const empty = { ...ep, id: "12345678902" };
  const next = { ...ep, id: "12345678903" };
  const normal = t.mock.method(http, "send", async () => ({
    status: 200,
    text: () =>
      JSON.stringify({
        data: {
          [next.id]: {
            video_model: {
              video_list: [
                {
                  main_url: url,
                  video_meta: {
                    codec_type: "hevc",
                    vwidth: 720,
                    vheight: 1280,
                    definition: "720p",
                  },
                },
              ],
            },
          },
        },
      }),
  }));
  const single = t.mock.method(compat, "fetch", async (id: string) => {
    if (id === empty.id) {
      guard.reportEmpty(id);
      throw Object.assign(Error("empty"), {
        code: "PLAYBACK_EMPTY_RESPONSE",
        retryAfterMs: 5000,
      });
    }
    return [
      {
        url,
        codec: "hevc",
        width: 720,
        height: 1280,
        size: 50000,
        definition: "720p",
      },
    ];
  });
  const app = production("kid", "single");
  const cached = await app.resolve("s", ep, true);
  await assert.rejects(app.resolve("s", empty, true), {
    code: "SOURCE_EMPTY",
    delay: 5000,
  });
  await assert.rejects(app.resolve("s", empty, true), {
    code: "SOURCE_COOLDOWN",
  });
  assert.equal(normal.mock.calls.length, 0);
  assert.equal(await app.resolve("s", ep, true), cached);
  now += 299999;
  const rows = await app.resolve("s", next, true);
  assert.equal(rows[0].recovery, undefined);
  assert.equal(single.mock.calls.length, 2);
  assert.equal(normal.mock.calls.length, 1);
  now++;
  assert.equal((await app.resolve("s", next, true))[0].recovery, "single");
  assert.equal(single.mock.calls.length, 3);
});
