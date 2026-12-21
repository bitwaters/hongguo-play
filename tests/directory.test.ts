import assert from "node:assert/strict";
import { test } from "node:test";
import { Memo } from "../apps/api/common.ts";

test("directory requests coalesce and refresh on expiry or mismatch, one-use click timestamps stay scoped", async (t) => {
  // No persistent channel between Node test processes.
  const bc = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel")!;
  Object.defineProperty(globalThis, "BroadcastChannel", {
    value: undefined,
    configurable: true,
  });
  t.after(() => Object.defineProperty(globalThis, "BroadcastChannel", bc));
  const { info, markPlayback, takePlayback } =
    await import("../apps/web/src/data.ts");
  let clock = 1000,
    requests = 0,
    version = 1,
    id = "one";
  t.mock.method(performance, "now", () => clock);
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests++;
    return Response.json(
      url.endsWith("/episodes")
        ? { items: [{ id: "e" + version, available: true }] }
        : { id },
    );
  });
  const a = info("one");
  assert.equal(a, info("one"));
  assert.equal((await a).episodes[0].id, "e1");
  clock += 29999;
  assert.equal(await info("one"), await a);
  assert.equal(requests, 2);
  version++;
  clock++;
  assert.equal((await info("one")).episodes[0].id, "e2");
  version++;
  assert.equal((await info("one", { refresh: true })).episodes[0].id, "e3");
  assert.equal(requests, 6);
  version++;
  assert.equal((await info("one", { episode: "e3" })).episodes[0].id, "e3");
  assert.equal((await info("one", { episode: "e4" })).episodes[0].id, "e4");
  assert.equal(requests, 8);
  await assert.rejects(info("two"));
  id = "two";
  assert.equal((await info("two")).meta.id, id);
  markPlayback("one", "e3");
  assert.equal(takePlayback("two", "e3"), undefined);
  assert.equal(takePlayback("one", "e3"), undefined);
  markPlayback("one", "e3");
  assert.equal(takePlayback("one", "e3"), clock);
  assert.equal(takePlayback("one", "e3"), undefined);
});

test("source memo distinguishes shared loads, hits and expiry without serving stale models", async (t) => {
  let now = 999;
  t.mock.method(Date, "now", () => now);
  const memo = new Memo<number>();
  let loads = 0;
  const states: string[] = [];
  const get = () =>
    memo.get(
      "e1",
      300000,
      async () => ++loads,
      (s) => states.push(s),
    );
  assert.deepEqual(await Promise.all([get(), get()]), [1, 1]);
  assert.equal(await get(), 1);
  now += 300000;
  assert.equal(await get(), 2);
  assert.deepEqual(states, ["fresh", "pending", "hit", "expired"]);
});
