// Only aggregate timings and outcomes. Don't retain IDs, hosts or URLs.
type Kind = "cold" | "cached" | "hk" | "sh" | "sv" | "source";
type Sample = { at: number; kind: Kind; ms: number; failed: boolean };

export class Diagnostics {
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
    if (v.event === "first-frame") kind = v.cacheHit ? "cached" : "cold";
    else if (
      v.event === "source" &&
      (v.result === "complete" || v.result === "failed")
    ) {
      kind = "source";
      failed = v.result === "failed";
      ms = Number(v.firstByteMs);
    } else if (
      v.event === "media_request" &&
      (v.stage === "route" || v.stage === "route-stall") &&
      (v.route === "sv" || v.route === "hk" || v.route === "sh")
    ) {
      kind = v.route;
      failed = v.stage === "route-stall" || !!v.code;
      if (!failed && v.status !== 200) return;
    } else return;
    if (!failed && (!Number.isFinite(ms) || ms < 0)) return;
    this.prune(now);
    this.events.push({ at: now, kind, failed, ms: failed ? 0 : ms });
    if (this.events.length - this.earliest > 4096) this.earliest++;
  }
  snapshot(now = Date.now()) {
    this.prune(now);
    const active = this.events.slice(this.earliest);
    const stats = (kind: Kind) => {
      const items = active.filter((x) => x.kind === kind);
      const ms = items
        .filter((x) => !x.failed)
        .map((x) => x.ms)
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
      cold: stats("cold"),
      cached: stats("cached"),
      source: stats("source"),
      hk: stats("hk"),
      sh: stats("sh"),
      sv: stats("sv"),
    };
  }
}
