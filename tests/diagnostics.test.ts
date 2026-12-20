import assert from "node:assert/strict";
import { test } from "node:test";
import { Diagnostics } from "../apps/api/media/diagnostics.ts";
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
