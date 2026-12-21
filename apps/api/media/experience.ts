import { createHash } from "node:crypto";
import { bad } from "../common.ts";

type Intent = {
  at: number;
  opens: number;
  measured?: boolean;
  first: boolean;
  started: boolean;
  closed: boolean;
  failed: boolean;
  retries: number;
  stalls: number;
  stallMs: number;
  network: number;
  decode: number;
};
const fields = ["retries", "stalls", "stallMs", "network", "decode"] as const;

// One user action can create multiple HTTP sessions. Retain only an opaque,
// visitor-scoped correlation key for a short window, never a media URL.
export class Experience {
  private intents = new Map<string, Intent>();
  private key(owner: string, id: unknown) {
    if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) throw bad();
    return createHash("sha256")
      .update(owner)
      .update(":")
      .update(id)
      .digest("hex");
  }
  private prune(now: number) {
    for (const [key, entry] of this.intents) {
      if (entry.at > now - 1800000) break;
      this.intents.delete(key);
    }
  }
  open(owner: string, id: unknown, now = Date.now()) {
    if (id === undefined) return;
    const key = this.key(owner, id);
    this.prune(now);
    let entry = this.intents.get(key);
    if (!entry) {
      if (this.intents.size >= 4096)
        this.intents.delete(this.intents.keys().next().value!);
      entry = {
        at: now,
        opens: 0,
        first: false,
        started: false,
        closed: false,
        failed: false,
        retries: 0,
        stalls: 0,
        stallMs: 0,
        network: 0,
        decode: 0,
      };
      this.intents.set(key, entry);
    }
    entry.opens++;
    return key;
  }
  frame(key: string | undefined, recovered = false, measurement = true) {
    if (!key) return;
    const entry = this.intents.get(key);
    if (!entry) return;
    const firstMeasurement = !entry.measured;
    if (measurement) entry.measured = true;
    if (!entry.started) {
      entry.started = true;
      entry.first = entry.opens === 1 && !recovered;
    }
    return firstMeasurement;
  }
  report(owner: string, data: Record<string, unknown>) {
    const key = this.key(owner, data.intent);
    if (
      !["sample", "exit", "fail", "ended"].includes(String(data.state)) ||
      typeof data.state !== "string" ||
      typeof data.started !== "boolean" ||
      typeof data.first !== "boolean"
    )
      throw bad();
    for (const field of fields) {
      const value = data[field] as number;
      if (
        !Number.isSafeInteger(value) ||
        value < 0 ||
        value > (field === "stallMs" ? 1800000 : 1000)
      )
        throw bad();
    }
    const entry = this.intents.get(key);
    if (!entry) return;
    // Cumulative counters tolerate repeated, delayed and reordered reports.
    if (data.started) this.frame(key, !data.first, false);
    for (const field of fields)
      entry[field] = Math.max(entry[field], data[field] as number);
    if (data.state !== "sample" && !entry.closed) {
      entry.closed = true;
      entry.failed = data.state === "fail";
    }
  }
  snapshot(now = Date.now()) {
    this.prune(now);
    const entries = [...this.intents.values()];
    const count = (fn: (x: Intent) => boolean) => entries.filter(fn).length;
    const sum = (field: (typeof fields)[number]) =>
      entries.reduce((a, x) => a + x[field], 0);
    const started = count((x) => x.started),
      first = count((x) => x.first);
    const failed = count((x) => x.failed && !x.started);
    const cancelled = count((x) => x.closed && !x.started && !x.failed);
    const eligible = started + failed;
    const pct = (n: number, d: number) =>
      d ? Math.round((10000 * n) / d) / 100 : null;
    return {
      attempts: entries.length,
      started,
      first,
      failed,
      cancelled,
      unresolved: entries.length - eligible - cancelled,
      firstPct: pct(first, eligible),
      successPct: pct(started, eligible),
      recovered: started - first,
      recoveryPct: pct(started - first, eligible - first),
      afterStartFailures: count((x) => x.started && x.failed),
      retries: sum("retries"),
      stalls: sum("stalls"),
      stallMs: sum("stallMs"),
      networkDownshifts: sum("network"),
      decodeDownshifts: sum("decode"),
    };
  }
}
