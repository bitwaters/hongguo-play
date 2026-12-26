import { randomUUID } from "node:crypto";
import type { Media, Source } from "../catalog/index.ts";
import {
  choose,
  side,
  usable,
  type Ability,
  type Playback,
  type Failure,
} from "../../../packages/contracts/index.ts";
import {
  bad,
  Fault,
  issue,
  limited,
  type MemoState,
  number,
  unavailable,
} from "../common.ts";
import { Store, type Job, type Disposition } from "./store.ts";
const lostEndpoints = (code?: string) =>
  code === "MEDIA_ENDPOINTS_FAILED" || code === "MEDIA_BACKUP_COOLDOWN";
type OpenTimes = {
  detailMs?: number;
  resolveMs?: number;
  attachMs?: number;
  scanMs?: number;
  descriptor?: MemoState;
};
export type Session = {
  times: OpenTimes;
  id: string;
  request: string;
  waiting: number;
  owner: string;
  show: string;
  ep: string;
  expires: number;
  job: Job;
  disposition: Disposition;
  state: Playback["state"];
  stop: AbortController;
  rev: number;
  failure: Failure | null;
  warm?: string;
  activatedFrom?: string;
  tracks: Playback["tracks"];
  seq: number;
  latest: number;
};
type Warm = {
  id: string;
  parent: Session;
  nextEpisode: boolean;
  preview?: Session;
  quality?: number;
  authorizedUntil?: number;
  job: Job;
  ep: string;
  expires: number;
};
export class Sessions {
  instance = randomUUID();
  active = new Map<string, Session>();
  readonly warmStats = {
    requested: 0,
    authorized: 0,
    activated: 0,
    previewBytes: 0,
    ready: 0,
    failed: 0,
    adopted: 0,
    cancelled: 0,
    cached: 0,
  };
  warming = new Map<string, Warm>();
  store: Store;
  source: Source;
  limit = number("PLAY_LIMIT", 0, 0) || Infinity;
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
    w.preview?.stop.abort();
    this.store.detach(w.job, true);
    this.warming.delete(id);
    w.parent.warm = undefined;
  }
  release(s: Session, state: Playback["state"] = "closed") {
    if (s.stop.signal.aborted) return;
    // Abort listeners run synchronously. An unanswered HTTP Range must see
    // "failed" here so the handler can still send the fault and Retry-After.
    s.state = state;
    s.rev++;
    s.stop.abort();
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
      cacheHit: s.disposition === "disk" || s.disposition === "resident",
      retryCount: s.job.retryBudget.used || undefined,
      delivery: s.job.delivery,
      revision: s.rev,
      expiresAt: new Date(s.expires).toISOString(),
      lastError: s.failure,
    };
  }
  async select(
    show: string,
    id: string,
    ability: Ability,
    quality: number,
    failed?: Session,
    times: OpenTimes = {},
  ) {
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
    const at = performance.now();
    const details = await this.source.detail(show);
    times.detailMs = Math.round(performance.now() - at);
    const ep = details.episodes.find((e) => e.id === id && e.available);
    if (!ep) throw unavailable();
    if (details.meta?.staleAt) this.source.invalidate?.(ep.id);
    // Only start() can supply the same visitor's failed session for this episode.
    const failedPair =
      !!failed &&
      lostEndpoints(failed.failure?.errorCode) &&
      !failed.job.media.recovery &&
      failed.job.retryBudget.used < 2;
    const fallback = async () => {
      const started = performance.now();
      const matches = await this.store.cached(show, id);
      times.scanMs = Math.round(performance.now() - started);
      return matches;
    };
    const resolving = performance.now();
    const rows = await this.source
      .resolve(show, ep, failedPair, (state) => {
        times.descriptor = state;
      })
      .catch(async (e) => {
        if (details.meta?.staleAt) throw e;
        if (failed && e instanceof Fault && e.code === "SOURCE_NETWORK") {
          // A failed refresh may only reuse a representation already listed
          // for this visitor and episode. Never fall back after a denial.
          const existing = (await fallback()).filter(
            ({ track }) =>
              (!quality || side(track) === quality) &&
              failed.tracks.some(
                (t) =>
                  t.trackId === track.trackId &&
                  t.resourceVersion === track.resourceVersion,
              ),
          );
          if (existing.length) return existing;
        }
        if (
          e instanceof Fault &&
          ["SOURCE_EMPTY", "SOURCE_COOLDOWN"].includes(e.code)
        ) {
          const existing = await fallback();
          if (existing.length) return existing;
        }
        throw e;
      });
    times.resolveMs = Math.max(
      0,
      Math.round(performance.now() - resolving) - (times.scanMs ?? 0),
    );
    const tracks = rows.map((m) => m.track).filter((t) => usable(t, ability));
    const chosen = choose(tracks, ability, quality);
    if (!chosen)
      throw new Fault(
        415,
        "UNSUPPORTED",
        "当前浏览器无法播放该轨道，请检查视频与音频支持",
      );
    const media = rows.find((m) => m.track === chosen)!;
    if (failed && !quality && !media.cachedOnly) {
      // On automatic retry, prefer an already complete track of
      // the current version, then a lower track on a different endpoint.
      const options = rows
        .filter(
          (m) => tracks.includes(m.track) && side(m.track) <= side(chosen),
        )
        .sort((a, b) => side(b.track) - side(a.track));
      const cached = await fallback();
      const hit = options.find((m) =>
        cached.some(
          (c) =>
            c.track.trackId === m.track.trackId &&
            c.track.resourceVersion === m.track.resourceVersion,
        ),
      );
      if (hit) return { media: hit, tracks };
      const previous = failed.job.media;
      const hosts = [previous.url, previous.backupUrl]
        .filter(Boolean)
        .map((u) => new URL(u!).hostname);
      const different = (m: Media) =>
        m.url && !hosts.includes(new URL(m.url).hostname);
      if (!different(media)) {
        const alt = options.find(different);
        if (alt) return { media: alt, tracks };
      }
    }
    return { media, tracks };
  }
  // A preview is deliberately absent from active. It cannot renew a lease,
  // count as a presentation, or start its own chain of speculative sessions.
  preview(owner: string, id: string) {
    const w = this.warming.get(id);
    if (
      !w?.preview ||
      w.parent.owner !== owner ||
      w.parent.warm !== id ||
      w.expires <= Date.now() ||
      w.parent.expires <= Date.now() ||
      w.parent.stop.signal.aborted ||
      w.job.failure ||
      w.job.abort.signal.aborted ||
      this.store.pressure
    )
      throw unavailable();
    return w.preview;
  }
  async authorize(owner: string, id: string, input: any) {
    if (process.env.NEXT_DECODE === "0") throw unavailable();
    const s = this.preview(owner, id);
    const w = this.warming.get(id)!;
    if (
      input.previous !== w.parent.id ||
      input.quality !== w.quality ||
      !w.job.reader ||
      input.episodeId !== w.ep
    )
      throw unavailable();
    // Recheck the right to play and the *exact* representation after decoding.
    // A stale or reselected track must never surface on the standby element.
    const { media, tracks } = await this.select(
      s.show,
      s.ep,
      input.ability,
      input.quality,
    );
    const t = s.job.media.track;
    if (
      this.preview(owner, id) !== s ||
      media.track.trackId !== t.trackId ||
      media.track.resourceVersion !== t.resourceVersion ||
      (w.quality && side(t) !== w.quality)
    )
      throw unavailable();
    s.tracks = tracks;
    if (!w.authorizedUntil) this.warmStats.authorized++;
    w.authorizedUntil = Math.min(w.expires, Date.now() + 5500);
    return { validMs: w.authorizedUntil - Date.now() };
  }
  private activate(
    owner: string,
    input: any,
    request: string,
    allowed: () => boolean,
  ) {
    const { prewarmId: id, previous, seriesId, episodeId, quality } = input;
    const ack = this.active.get(id);
    if (!allowed()) throw new Fault(403, "CLOSED", "本次请求已取消");
    if (
      ack &&
      previous &&
      ack.activatedFrom === previous &&
      ack.show === seriesId &&
      ack.ep === episodeId
    )
      return this.view(this.lookup(owner, id, true));
    const s = this.preview(owner, id);
    const w = this.warming.get(id)!;
    if (
      !w.authorizedUntil ||
      w.authorizedUntil <= Date.now() ||
      w.parent.id !== previous ||
      s.show !== seriesId ||
      s.ep !== episodeId ||
      quality !== w.quality
    )
      throw unavailable();
    // No await between validating the pair and exchanging the single slot.
    this.store.adopt(s.job);
    s.activatedFrom = previous;
    s.state = "ready";
    s.expires = Date.now() + this.lease;
    s.request = request;
    this.active.set(id, s);
    w.preview = undefined;
    this.drop(id);
    this.release(w.parent);
    this.warmStats.adopted++;
    this.warmStats.activated++;
    return this.view(s);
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
    if (input.activate === true)
      return this.activate(owner, input, request, allowed);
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
      const failed =
        retryCount > 0 &&
        prior &&
        prior.show === seriesId &&
        prior.ep === episodeId &&
        prior.state === "failed" &&
        lostEndpoints(prior.failure?.errorCode)
          ? prior
          : undefined;
      const times: OpenTimes = {};
      const { media, tracks } = await this.select(
        seriesId,
        episodeId,
        ability,
        quality,
        failed,
        times,
      );
      const admit = () => {
        if (prior?.state === "closed")
          throw new Fault(410, "EXPIRED", "播放会话已结束");
        if (!allowed()) throw new Fault(403, "CLOSED", "本次请求已取消");
        if (
          this.count - (prior && !prior.stop.signal.aborted ? 1 : 0) >=
          this.limit
        )
          throw limited();
      };
      admit();
      const attaching = performance.now();
      const { job, disposition } = await this.store.attach(
        seriesId,
        episodeId,
        media,
        false,
        request,
        failed
          ? {
              used: Math.max(retryCount, failed.job.retryBudget.used),
              tried: new Set(failed.job.retryBudget.tried),
            }
          : retryCount,
      );
      times.attachMs = Math.round(performance.now() - attaching);
      // The request or the replaced session may have closed during validation.
      try {
        admit();
      } catch (error) {
        this.store.detach(job);
        throw error;
      }
      const s: Session = {
        times,
        id: warm?.preview && warm.job === job ? warm.id : randomUUID(),
        request,
        waiting: 0,
        owner,
        show: seriesId,
        ep: episodeId,
        job,
        disposition,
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
      if (warm?.nextEpisode && warm.job === job) this.warmStats.adopted++;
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
    // Drop the descriptor before a budgeted retry only if both endpoints
    // failed, or the backup is cooling down after repeated failures.
    if (
      job.failure instanceof Fault &&
      (lostEndpoints(job.failure.code) ||
        ["MEDIA_EXPIRED", "MEDIA_CHANGED"].includes(job.failure.code))
    )
      this.source.invalidate?.(job.ep, job.media);
    for (const s of this.active.values())
      if (s.job === job && !s.stop.signal.aborted) {
        this.fail(s, job.failure, s.request, "prepare");
        this.release(s, "failed");
      }
  }
  async prewarm(
    owner: string,
    input: any,
  ): Promise<{
    id?: string;
    state: string;
    preview?: Playback;
    decode?: boolean;
  }> {
    const s = this.lookup(owner, input.sessionId, true);
    const downshift = input.downshift === true;
    if (
      s.warm ||
      this.source.canPrewarm?.() === false ||
      this.store.pressure ||
      this.store.load.length >= this.store.limit ||
      this.store.queue.length
    )
      return { state: "skipped" };
    if (downshift) {
      if (
        input.episodeId !== s.ep ||
        !Number.isSafeInteger(input.quality) ||
        input.quality <= 0 ||
        input.quality >= side(s.job.media.track) ||
        !s.tracks.some((t) => side(t) === input.quality)
      )
        throw bad();
      if (s.state !== "ready") return { state: "skipped" };
    } else {
      const { episodes, meta } = await this.source.detail(s.show);
      if (meta?.partial || meta?.staleAt) return { state: "skipped" };
      const curr = episodes.find((e) => e.id === s.ep);
      if (
        !curr ||
        !episodes.some(
          (e) =>
            e.id === input.episodeId &&
            e.index === curr.index + 1 &&
            e.available,
        )
      )
        throw bad();
    }
    const { media, tracks } = await this.select(
      s.show,
      input.episodeId,
      input.ability,
      input.quality,
    );
    if (
      s.stop.signal.aborted ||
      s.warm ||
      s.expires <= Date.now() ||
      (downshift && side(media.track) !== input.quality)
    )
      return { state: "skipped" };
    let attached;
    try {
      attached = await this.store.attach(
        s.show,
        input.episodeId,
        media,
        true,
        randomUUID(),
        downshift ? s.job.retryBudget.used : 0,
        !downshift,
      );
    } catch {
      return { state: "skipped" };
    }
    const { job, disposition } = attached;
    this.store.onEvent?.({
      event: "warm_attach",
      request: s.request,
      jobRequest: job.request,
      disposition,
      downshift,
    });
    if (s.stop.signal.aborted || s.warm || s.expires <= Date.now()) {
      this.store.detach(job, true);
      return { state: "skipped" };
    }
    const cached = disposition === "resident" || disposition === "disk";
    const id = randomUUID();
    s.warm = id;
    const expires = Math.min(s.expires, Date.now() + 30000);
    const preview: Session | undefined =
      !downshift &&
      input.preview === true &&
      process.env.NEXT_READAHEAD !== "0" &&
      (!input.quality || side(media.track) === input.quality)
        ? {
            id,
            owner,
            show: s.show,
            ep: input.episodeId,
            job,
            tracks,
            disposition,
            expires,
            times: {},
            request: job.request,
            waiting: 0,
            state: "preparing",
            stop: new AbortController(),
            rev: 1,
            seq: 0,
            latest: 0,
            failure: null,
          }
        : undefined;
    this.warming.set(id, {
      preview,
      quality: input.quality,
      id,
      job,
      ep: input.episodeId,
      parent: s,
      nextEpisode: !downshift,
      expires,
    });
    if (!downshift) {
      this.warmStats.requested++;
      if (cached) this.warmStats.cached++;
      job.ready.promise.then(
        () => this.warmStats.ready++,
        () => {
          if (job.abort.signal.aborted) this.warmStats.cancelled++;
          else this.warmStats.failed++;
        },
      );
    }
    job.ready.promise.catch(() => this.drop(id));
    if (downshift) {
      // Keep the active playback untouched until the candidate can actually
      // serve its first page. A slow or failed download must not stop it.
      const signal = AbortSignal.any([
        s.stop.signal,
        AbortSignal.timeout(8000),
      ]);
      const stopped = new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
      try {
        const reader = await Promise.race([job.ready.promise, stopped]);
        await reader.wait(Math.min(reader.size, 256 * 1024) - 1, signal);
        if (
          signal.aborted ||
          job.failure ||
          s.warm !== id ||
          s.expires <= Date.now()
        )
          throw unavailable();
        return { id, state: "ready" };
      } catch {
        this.drop(id);
        return { state: "skipped" };
      }
    }
    return {
      id,
      state: cached ? "cached" : "preparing",
      ...(preview && {
        preview: this.view(preview),
        decode: process.env.NEXT_DECODE !== "0",
      }),
    };
  }
}
