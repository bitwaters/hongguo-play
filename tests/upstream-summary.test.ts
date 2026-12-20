import { spawnSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { test } from "node:test";

test("offline diagnostics keep API failures, connection attempts, jobs and frames separate", () => {
  const host = "0123456789ab";
  const event = "media_request",
    stage = "headers";
  const hidden = "private-value";
  const rows = [
    { route: "/api/v1/playbacks", code: "SOURCE_EMPTY", reason: hidden },
    { route: "/stream/:id", code: "MEDIA_CONNECT" },
    { event: "open", cacheHit: false },
    { event: "open", cacheHit: true },
    { event, stage, host, connection: "ECONNRESET", code: "MEDIA_CONNECT" },
    { event, stage, host, connection: "ECONNREFUSED" },
    {
      event,
      stage: "selection",
      primaryHost: host,
      backupHost: host,
      choice: "primary",
    },
    {
      event,
      stage: "selection",
      primaryHost: host,
      backupHost: hidden,
      choice: "backup",
    },
    { event, stage: "first-byte", host, ms: 28 },
    { event, stage: "first-byte", host: hidden, ms: 32 },
    { event, stage, host, status: 429 },
    { event, stage: "retry", host, reason: hidden },
    { event, stage, host: hidden, status: 200, url: hidden },
    { event: "source", result: "failed", errorCode: "MEDIA_WAIT" },
    { event: "source", result: "complete" },
    { event: "source", result: "cancelled" },
    { event: "first-frame", cacheHit: true },
    { route: "/api/v1/playbacks", code: hidden },
  ];
  const input = rows.map((r) => JSON.stringify(r)).join("\n") + "\n" + hidden;
  const run = spawnSync(process.execPath, ["ops/upstream-summary.mjs"], {
    input,
    encoding: "utf8",
  });
  assert.equal(run.status, 0);
  assert.equal((run.stdout + run.stderr).includes(hidden), false);
  const out = JSON.parse(run.stdout);
  assert.deepEqual(out.opens, { miss: 1, hit: 1 });
  assert.deepEqual(out.playbackErrors, { SOURCE_EMPTY: 1, other: 1 });
  assert.deepEqual(out.hostGroups[host], {
    ECONNRESET: 1,
    ECONNREFUSED: 1,
    http429: 1,
  });
  assert.deepEqual(out.hostGroups.other, { http200: 1 });
  assert.deepEqual(out.selections, { primary: 1, backup: 1 });
  assert.deepEqual(out.candidates, { [host]: 2, other: 1 });
  assert.deepEqual(out.firstBytes, { [host]: 1, other: 1 });
  assert.deepEqual(out.downloads, {
    "failed:MEDIA_WAIT": 1,
    complete: 1,
    cancelled: 1,
  });
  assert.deepEqual(out.firstFrames, { hit: 1 });
  assert.equal(out.invalidLines, 1);
});
