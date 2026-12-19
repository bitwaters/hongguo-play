import { randomUUID } from "node:crypto";
import type { Source } from "../catalog/index.ts";
import {
  choose,
  usable,
  type Ability,
  type Playback,
  type Failure,
} from "../../../packages/contracts/index.ts";
import { bad, Fault, issue, limited, number, unavailable } from "../common.ts";
import { Store, type Job } from "./store.ts";
export type Session = {
  id: string;
  request: string;
  waiting: number;
  owner: string;
  show: string;
  ep: string;
  expires: number;
  job: Job;
  state: Playback["state"];
  stop: AbortController;
  rev: number;
  failure: Failure | null;
  warm?: string;
  tracks: Playback["tracks"];
  seq: number;
  latest: number;
};
type Warm = {
  id: string;
  parent: Session;
  job: Job;
  ep: string;
  expires: number;
};
export class Sessions {
  instance = randomUUID();
  active = new Map<string, Session>();
  warming = new Map<string, Warm>();
  store: Store;
  source: Source;
  limit = number("PLAY_LIMIT", 1);
  lease = number("LEASE_MS", 90000);
  private readonly failedRetention = number("FAILED_SESSION_MS", 60000, 60000);
  pending = 0;
  constructor(source: Source, store: Store) {
    this.source = source;
    this.store = store;
  }
  get count() {
    let n = 0;
    for (const s of this.active.values()) if (!s.stop.signal.aborted) n++;
    return n;
  }
  revoke(identity: string) {
    for (const s of this.active.values())
      if (s.owner.startsWith(identity + ":")) this.release(s);
  }
  sweep() {
    const now = Date.now();
    for (const w of this.warming.values())
      if (w.expires <= now) this.drop(w.id);
    for (const s of this.active.values())
      if (s.expires <= now) {
        if (s.stop.signal.aborted) this.active.delete(s.id);
        else this.release(s, "expired");
      }
  }
  lookup(owner: string, id: string, read = false) {
    const s = this.active.get(id);
    if (!s || s.owner !== owner) throw unavailable();
    if (!s.stop.signal.aborted && s.expires <= Date.now())
      this.release(s, "expired");
    if (read && s.stop.signal.aborted) {
      // Preparation can fail before the first Range arrives. Only the owner
      // may see the same sanitized cause as the read already in progress.
      if (s.state === "failed" && s.failure) {
        const f = s.failure;
        throw new Fault(
          f.httpStatus || 502,
          f.errorCode,
          f.reason,
          f.retryAfterMs,
        );
      }
      throw new Fault(410, "EXPIRED", "播放会话已结束");
    }
    return s;
  }
  drop(id: string, owner?: string) {
    const w = this.warming.get(id);
    if (!w) return;
    if (owner && owner !== w.parent.owner) throw unavailable();
    this.store.detach(w.job, true);
    this.warming.delete(id);
    w.parent.warm = undefined;
  }
  release(s: Session, state: Playback["state"] = "closed") {
    if (s.stop.signal.aborted) return;
    s.stop.abort();
    s.state = state;
    s.rev++;
    // The proxy can delay the browser's retry for 60s. Keep the failed ID
    // available for replacement without holding a slot or a media reader.
    s.expires =
      Date.now() + (state === "failed" ? this.failedRetention : 60000);
    if (s.warm) this.drop(s.warm);
    this.store.detach(s.job);
  }
  fail(
    s: Session,
    error: unknown,
    request: string,
    stage: string,
    status?: number | null,
    seq = s.seq,
  ) {
    if (seq < s.latest || s.stop.signal.aborted) return;
    s.latest = seq;
    const e = issue(error);
    s.failure = {
      errorCode: e.code,
      reason: e.message,
      httpStatus: status === undefined ? e.status : status,
      stage,
      requestId: request,
      revision: ++s.rev,
      retryable:
        s.job.retryBudget.used < 2 && (e.status >= 500 || e.status === 429),
      retryAfterMs: e.delay,
    };
  }
  view(s: Session): Playback {
    return {
      instance: this.instance,
      requestId: s.request,
      awaitingBytes: s.waiting > 0,
      sessionId: s.id,
      state: s.state,
      path: "/stream/" + s.id,
      tracks: s.tracks,
      track: s.job.media.track,
      resourceVersion: s.job.media.track.resourceVersion,
      cacheHit: s.job.cacheHit,
      retryCount: s.job.retryBudget.used || undefined,
      delivery: s.job.delivery,
      revision: s.rev,
      expiresAt: new Date(s.expires).toISOString(),
      lastError: s.failure,
    };
  }
  async select(show: string, id: string, ability: Ability, quality: number) {
    if (
      !ability ||
      !Array.isArray(ability.samples) ||
      ability.samples.length > 3 ||
      ["hevc", "h264", "soft"].some(
        (k) => typeof ability[k as keyof Ability] !== "boolean",
      )
    )
      throw bad();
    if (
      typeof show !== "string" ||
      typeof id !== "string" ||
      !/^[-\w]{1,80}$/.test(show) ||
      !/^[-\w]{1,80}$/.test(id) ||
      (quality !== undefined &&
        (!Number.isSafeInteger(quality) || quality < 0 || quality > 16384))
    )
      throw bad();
    if (ability.samples.some((x) => !Number.isFinite(x) || x <= 0)) throw bad();
    const details = await this.source.detail(show);
    const ep = details.episodes.find((e) => e.id === id && e.available);
    if (!ep) throw unavailable();
    const rows = await this.source.resolve(show, ep).catch((e) => {
      if (
        e instanceof Fault &&
        ["SOURCE_EMPTY", "SOURCE_COOLDOWN"].includes(e.code)
      ) {
        const existing = this.store.cached(show, id);
        if (existing.length) return existing;
      }
      throw e;
    });
    const tracks = rows.map((m) => m.track).filter((t) => usable(t, ability));
    const chosen = choose(tracks, ability, quality);
    if (!chosen)
      throw new Fault(
        415,
        "UNSUPPORTED",
        "当前浏览器无法播放该轨道，请检查视频与音频支持",
      );
    return { media: rows.find((m) => m.track === chosen)!, tracks };
  }
  async start(
    owner: string,
    input: any,
    request: string,
    allowed: () => boolean,
  ) {
    const {
      seriesId,
      episodeId,
      ability,
      quality,
      prewarmId,
      retryCount = 0,
    } = input;
    if (!Number.isSafeInteger(retryCount) || retryCount < 0 || retryCount > 2)
      throw bad();
    this.sweep();
    const warm: Warm | undefined = prewarmId
      ? this.warming.get(prewarmId)
      : undefined;
    if (
      warm &&
      (warm.parent.owner !== owner ||
        warm.parent.show !== seriesId ||
        warm.ep !== episodeId)
    )
      throw unavailable();
    const prior = input.previous
      ? this.lookup(owner, input.previous)
      : warm?.parent;
    if (
      input.previous &&
      prior?.stop.signal.aborted &&
      prior.state === "closed"
    )
      throw new Fault(410, "EXPIRED", "播放会话已结束");
    if (warm && warm.parent !== prior) throw unavailable();
    if (
      this.count +
        this.pending -
        (prior && !prior.stop.signal.aborted ? 1 : 0) >=
      this.limit
    )
      throw limited();
    this.pending++;
    try {
      const { media, tracks } = await this.select(
        seriesId,
        episodeId,
        ability,
        quality,
      );
      if (prior?.state === "closed")
        throw new Fault(410, "EXPIRED", "播放会话已结束");
      if (!allowed()) throw new Fault(403, "CLOSED", "本次请求已取消");
      if (
        this.count - (prior && !prior.stop.signal.aborted ? 1 : 0) >=
        this.limit
      )
        throw limited();
      const job = this.store.attach(
        seriesId,
        episodeId,
        media,
        false,
        request,
        retryCount,
      );
      const s: Session = {
        id: randomUUID(),
        request,
        waiting: 0,
        owner,
        show: seriesId,
        ep: episodeId,
        job,
        tracks,
        expires: Date.now() + this.lease,
        state: job.reader ? "ready" : "preparing",
        stop: new AbortController(),
        rev: 1,
        seq: 0,
        latest: 0,
        failure: null,
      };
      this.active.set(s.id, s);
      if (warm) this.drop(warm.id);
      if (prior) this.release(prior);
      job.ready.promise.then(
        () => {
          if (s.state === "preparing") {
            s.state = "ready";
            s.rev++;
          }
        },
        () => {},
      );
      return this.view(s);
    } finally {
      this.pending--;
    }
  }
  failed(job: Job) {
    // Drop a dead endpoint pair before the next budgeted playback attempt.
    // A single connection failure or a partial read keeps the descriptor.
    if (
      job.failure instanceof Fault &&
      ["MEDIA_EXPIRED", "MEDIA_CHANGED", "MEDIA_ENDPOINTS_FAILED"].includes(
        job.failure.code,
      )
    )
      this.source.invalidate?.(job.ep, job.media);
    for (const s of this.active.values())
      if (s.job === job && !s.stop.signal.aborted) {
        this.fail(s, job.failure, s.request, "prepare");
        this.release(s, "failed");
      }
  }
  async prewarm(owner: string, input: any) {
    const s = this.lookup(owner, input.sessionId, true);
    if (
      s.warm ||
      this.source.canPrewarm?.() === false ||
      this.store.load.length >= this.store.limit ||
      this.store.queue.length
    )
      return { state: "skipped" };
    const { episodes } = await this.source.detail(s.show);
    const curr = episodes.find((e) => e.id === s.ep);
    if (
      !curr ||
      !episodes.some(
        (e) =>
          e.id === input.episodeId && e.index === curr.index + 1 && e.available,
      )
    )
      throw bad();
    const { media } = await this.select(
      s.show,
      input.episodeId,
      input.ability,
      input.quality,
    );
    if (s.stop.signal.aborted || s.warm || s.expires <= Date.now())
      return { state: "skipped" };
    let job;
    try {
      job = this.store.attach(s.show, input.episodeId, media, true, s.request);
    } catch {
      return { state: "skipped" };
    }
    const id = randomUUID();
    s.warm = id;
    this.warming.set(id, {
      id,
      job,
      ep: input.episodeId,
      parent: s,
      expires: Math.min(s.expires, Date.now() + 30000),
    });
    job.ready.promise.catch(() => this.drop(id));
    return { id, state: job.cacheHit ? "cached" : "preparing" };
  }
}
