import assert from "node:assert/strict";
import { test } from "node:test";
import { Diagnostics, startupTimes } from "../apps/api/media/diagnostics.ts";
test("five minute measurements isolate cached frames, route failures and completed jobs", () => {
  const d = new Diagnostics();
  for (const ms of [1, 5, 50, 40])
    d.observe({ event: "first-frame", cacheHit: false, ms }, 1000);
  d.observe({ event: "first-frame", cacheHit: true, ms: 100 }, 1000);
  d.observe({ event: "source", result: "cancelled" }, 1000);
  d.observe({ event: "source", result: "failed" }, 1000);
  for (const status of [200, 403, 429])
    d.observe(
      { event: "media_request", stage: "route", route: "hk", status, ms: 300 },
      1000,
    );
  d.observe(
    {
      event: "media_request",
      stage: "route",
      route: "hk",
      code: "TIMEOUT",
      ms: 3000,
    },
    1000,
  );
  d.observe(
    { event: "media_request", stage: "route-stall", route: "sh" },
    1000,
  );
  const view = d.snapshot(2000);
  assert.deepEqual(view.cold, { samples: 4, failed: 0, p50: 5, p95: 50 });
  assert.equal(view.cached.p95, 100);
  assert.equal(view.source.samples, 1);
  assert.equal(view.sh.failed, 1);
  assert.deepEqual(view.hk, { samples: 2, failed: 1, p50: 300, p95: 300 });
  assert.equal(d.snapshot(301000).hk.samples, 0);
  for (let i = 0; i < 5000; i++)
    d.observe({ event: "first-frame", ms: i }, 302000);
  assert.equal(d.snapshot(303000).cold.samples, 4096);
});

test("first frames preserve legacy counts and separate clicks, downloads and replacements", () => {
  const d = new Diagnostics();
  for (const disposition of ["new", "inflight", "disk", "resident"]) {
    const sample = {
      event: "first-frame",
      cacheHit: ["disk", "resident"].includes(disposition),
      disposition,
      ms: 90,
      clickMs: 117,
    };
    d.observe(sample);
    d.observe({ ...sample, replacement: true });
  }
  const v = d.snapshot();
  assert.equal(v.cold.samples, 2);
  assert.equal(v.cached.samples, 2);
  assert.equal(v.click.samples, 4);
  for (const key of ["new", "inflight", "disk", "resident"] as const)
    assert.equal(v[key].samples, 1);
  assert.deepEqual(
    startupTimes({
      clickMs: 1,
      beforeMs: -1,
      url: "private",
      headers: "private",
      indexMs: 600001,
      audioMs: NaN,
      decoderMs: 15.3,
      rangeMs: "0",
      workerMs: 0,
    }),
    { clickMs: 1, workerMs: 0 },
  );
});
