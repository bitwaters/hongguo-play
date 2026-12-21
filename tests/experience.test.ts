import assert from "node:assert/strict";
import { test } from "node:test";
import { Experience } from "../apps/api/media/experience.ts";

const intent = "a".repeat(32);
const event = {
  intent,
  state: "exit",
  started: false,
  first: false,
  retries: 0,
  stalls: 0,
  stallMs: 0,
  network: 0,
  decode: 0,
};
test("one click survives a retry and track changes, active exits are not startup failures", () => {
  const e = new Experience();
  const a = e.open("a", intent, 1);
  const b = e.open("b", intent, 1);
  e.open("c", intent, 1);
  e.open("d", intent, 1);
  e.open("e", intent, 1);
  e.frame(a);
  e.open("a", intent, 2);
  e.frame(a, true);
  assert.equal(b, e.open("b", intent, 2));
  e.frame(b, true);
  e.report("b", {
    ...event,
    started: true,
    retries: 1,
    stalls: 2,
    stallMs: 700,
    decode: 1,
  });
  e.report("b", {
    ...event,
    state: "sample",
    started: true,
    stallMs: 300,
    stalls: 1,
  });
  e.report("b", {
    ...event,
    started: true,
    retries: 1,
    stalls: 2,
    stallMs: 700,
    decode: 1,
  });
  e.report("c", { ...event, state: "fail" });
  e.report("d", event);
  const m = e.snapshot(3);
  assert.deepEqual(
    [
      m.attempts,
      m.first,
      m.started,
      m.recovered,
      m.cancelled,
      m.failed,
      m.unresolved,
    ],
    [5, 1, 2, 1, 1, 1, 1],
  );
  assert.deepEqual(
    [m.firstPct, m.successPct, m.recoveryPct],
    [33.33, 66.67, 50],
  );
  assert.deepEqual(
    [m.stalls, m.stallMs, m.retries, m.decodeDownshifts],
    [2, 700, 1, 1],
  );
  assert.equal(e.snapshot(1800002).attempts, 0);
});
test("visitor boundaries, malformed reports, old clients, memory bound and zero denominators", () => {
  const e = new Experience();
  e.open("old", undefined, 1);
  e.open("a", intent, 1);
  e.report("b", { ...event, state: "fail" });
  assert.equal(e.snapshot(2).failed, 0);
  assert.equal(e.snapshot(2).successPct, null);
  for (const fields of [
    { state: "invalid" },
    { stalls: -1 },
    { intent: "bad" },
    { stallMs: 1e12 },
    { decode: 1.5 },
  ]) {
    assert.throws(() => e.report("a", { ...event, ...fields }), {
      status: 400,
    });
  }
  for (let i = 0; i < 4100; i++) e.open(String(i), intent, 3);
  assert.equal(e.snapshot(4).attempts, 4096);
});

test("a delayed measurement after a heartbeat still records exactly one first frame", () => {
  const e = new Experience();
  const key = e.open("owner", intent);
  e.report("owner", { ...event, state: "sample", started: true, first: true });
  assert.equal(e.frame(key), true);
  assert.equal(e.frame(e.open("owner", intent), true), false);
});
