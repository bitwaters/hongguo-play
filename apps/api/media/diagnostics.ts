// Only aggregate timings and outcomes. Don't retain IDs, hosts or URLs.
// These values are browser-relative offsets, not additive durations.
// Ignore malformed extensions from older or untrusted clients.
const stages = [
  "clickMs",
  "beforeMs",
  "requestMs",
  "sessionMs",
  "workerMs",
  "rangeMs",
  "indexMs",
  "decoderMs",
  "audioMs",
  "firstDecodedMs",
  "fifthDecodedMs",
  "warmLeadMs",
  "previewLeadMs",
  "previewRangeMs",
  "previewIndexMs",
  "previewFirstMs",
  "previewFifthMs",
  "previewAudioMs",
  "previewPaintMs",
  "permitMs",
  "swapMs",
  "visibleMs",
  "ackMs",
] as const;
export function startupTimes(value: Record<string, unknown>) {
  const accepted: Partial<Record<(typeof stages)[number], number>> = {};
  for (const name of stages) {
    const v = value[name];
    if (
      typeof v === "number" &&
      Number.isSafeInteger(v) &&
      v >= 0 &&
      v <= 600000
    )
      accepted[name] = v;
  }
  return accepted;
}
const dispositions = ["new", "inflight", "disk", "resident"] as const;
type Kind = string;
type Sample = {
  disposition?: string;
  clickMs?: number;
  at: number;
  kind: Kind;
  ms: number;
  failed: boolean;
};

export class Diagnostics {
  private readonly names: Set<string>;
  constructor(remotes: string[] = []) {
    this.names = new Set(["hk", "sh", "sv", ...remotes]);
  }
  private events: Sample[] = [];
  private earliest = 0;
  private prune(now: number) {
    while (
      this.earliest < this.events.length &&
      this.events[this.earliest].at <= now - 300000
    )
      this.earliest++;
    if (this.earliest >= 512) {
      this.events = this.events.slice(this.earliest);
      this.earliest = 0;
    }
  }
  observe(v: Record<string, unknown>, now = Date.now()) {
    let kind: Kind;
    let failed = false;
    let ms = Number(v.ms);
    let disposition, clickMs;
    if (v.event === "first-frame") {
      if (v.replacement === true) return;
      kind = v.cacheHit ? "cached" : "cold";
      disposition = dispositions.find((x) => x === v.disposition);
      clickMs = startupTimes(v).clickMs;
    } else if (
      v.event === "source" &&
      (v.result === "complete" || v.result === "failed")
    ) {
      kind = "source";
      failed = v.result === "failed";
      ms = Number(v.firstByteMs);
    } else if (
      v.event === "media_request" &&
      (v.stage === "route" || v.stage === "route-stall") &&
      typeof v.route === "string" &&
      this.names.has(v.route)
    ) {
      kind = v.route;
      failed = v.stage === "route-stall" || !!v.code;
      if (!failed && v.status !== 200) return;
    } else return;
    if (!failed && (!Number.isFinite(ms) || ms < 0)) return;
    this.prune(now);
    this.events.push({
      at: now,
      kind,
      failed,
      disposition,
      clickMs,
      ms: failed ? 0 : ms,
    });
    if (this.events.length - this.earliest > 4096) this.earliest++;
  }
  snapshot(now = Date.now()) {
    this.prune(now);
    const active = this.events.slice(this.earliest);
    const stats = (kind: Kind | (typeof dispositions)[number] | "click") => {
      const items = active.filter((x) =>
        kind === "click"
          ? x.clickMs !== undefined
          : x.kind === kind || x.disposition === kind,
      );
      const ms = items
        .filter((x) => !x.failed)
        .map((x) => (kind === "click" ? x.clickMs! : x.ms))
        .sort((a, b) => a - b);
      const quantile = (p: number) => ms[Math.ceil(ms.length * p) - 1] ?? null;
      return {
        samples: items.length,
        failed: items.length - ms.length,
        p50: quantile(0.5),
        p95: quantile(0.95),
      };
    };
    return {
      click: stats("click"),
      new: stats("new"),
      inflight: stats("inflight"),
      disk: stats("disk"),
      resident: stats("resident"),
      cold: stats("cold"),
      cached: stats("cached"),
      source: stats("source"),
      ...Object.fromEntries(Array.from(this.names, (n) => [n, stats(n)])),
      hk: stats("hk"),
      sh: stats("sh"),
      sv: stats("sv"),
    };
  }
}
