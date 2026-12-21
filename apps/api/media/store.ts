import {
  setTimeout as wait,
  setImmediate as yieldToIO,
} from "node:timers/promises";
import type { RetryBudget } from "./nodes.ts";
import { download, retryDelay } from "./transport.ts";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { totalmem } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import type { Media } from "../catalog/index.ts";
import { Fault, hash, number, issue } from "../common.ts";
const require = createRequire(import.meta.url);
const { produce } = require("../../../packages/source/service/progressive.js");
const offline = require("../../../packages/source/service/offline.js");
const mp4 = require("../../../packages/source/core/mp4.js");
export type Reader = {
  file: string;
  size: number;
  finished: boolean;
  available: number;
  wait: (position: number, signal: AbortSignal) => Promise<void>;
};
const MiB = 1048576;
const transferLimitMs = 120_000;

// Some cgroup v2 hosts expose "max" to Node as UINT64_MAX. Comparing
// available RAM with that sentinel would permanently suppress prewarming.
export function memoryPressure(
  limit: number,
  physical: number,
  available: number,
  rss: number,
) {
  const memory =
    limit > 0 && Number.isSafeInteger(limit)
      ? Math.min(limit, physical)
      : physical;
  return memory > 0 && (available < memory * 0.15 || rss > memory * 0.85);
}

// Slow trickles can keep the inactivity timer alive for the entire transfer.
// Use two independent windows of actual payload, excluding setup and TTFB.
export class StartupRate {
  private previous?: { time: number; bytes: number };
  private slowWindows = 0;
  sample(time: number, bytes: number, total: number, durationMs: number) {
    const previous = this.previous;
    if (!previous) {
      this.previous = { time, bytes };
      return false;
    }
    const elapsed = time - previous.time;
    if (elapsed < 6000) return false;
    this.previous = { time, bytes };
    const delta = bytes - previous.bytes;
    const slow =
      total > 0 &&
      durationMs > 0 &&
      bytes < total / 10 &&
      delta > 0 &&
      delta * 2 * Math.max(transferLimitMs, durationMs) < total * elapsed;
    this.slowWindows = slow ? this.slowWindows + 1 : 0;
    return this.slowWindows >= 2;
  }
}

class InvalidCache extends Error {}
function validate(file: string) {
  const f = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(f).size;
    const reader = new mp4.FileHeadReader(f, { strictIO: true });
    const moov = mp4.findMoov(reader, size);
    if (!moov || moov.size > 16 * MiB || moov.start + moov.size > size)
      throw new InvalidCache("invalid index");
    let pos = 0,
      body = false;
    for (let i = 0; pos < size && i < 5000; i++) {
      const h = reader(pos, Math.min(size - pos, 16));
      if (h.length < 8) throw new InvalidCache("short header");
      let len = h.readUInt32BE(0);
      if (len === 1) {
        if (h.length < 16) throw new InvalidCache("short extended header");
        len = Number(h.readBigUInt64BE(8));
        if (len < 16) throw new InvalidCache("invalid extended header");
      } else if (!len) len = size - pos;
      if (len < 8 || len > size - pos) throw new InvalidCache("bad size");
      body ||= h.toString("latin1", 4, 8) === "mdat" && len > 8;
      pos += len;
    }
    if (!body || pos !== size) throw new InvalidCache("bad media");
    return size;
  } finally {
    fs.closeSync(f);
  }
}
const indexBytes = 4096;
async function digest(file: string) {
  const sha = createHash("sha256");
  for await (const chunk of fs.createReadStream(file, {
    highWaterMark: 256 * 1024,
  }))
    sha.update(chunk);
  return sha.digest("hex");
}
const cacheKey = (show: string, ep: string, m: Media) =>
  hash([show, ep, m.track.trackId, m.track.resourceVersion].join(":"));
async function publishIndex(file: string, show: string, ep: string, m: Media) {
  const tmp = file + ".index.part";
  try {
    const value = JSON.stringify({
      schema: 1,
      series: hash(show),
      episode: hash(ep),
      track: m.track,
      encrypted: !!m.encrypt,
      sum: await digest(file),
    });
    if (Buffer.byteLength(value) > indexBytes) throw Error("invalid index");
    fs.writeFileSync(tmp, value, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file + ".json");
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
const completed = (file: string, size: number): Reader => ({
  file,
  size,
  available: size,
  finished: true,
  async wait() {},
});
export type Job = {
  key: string;
  show: string;
  ep: string;
  request: string;
  retryBudget: RetryBudget;
  queued: number;
  started?: number;
  first?: number;
  lastByte?: number;
  canResume?: boolean;
  adoptionFloor?: number;
  finished?: number;
  media: Media;
  dest: string;
  warm: number;
  nextEpisode?: boolean;
  warmRetried?: boolean;
  watchers: number;
  handles: number;
  blocked: number;
  presented?: boolean;
  publishing?: boolean;
  reserved: number;
  received: number;
  abort: AbortController;
  ready: PromiseWithResolvers<Reader>;
  done: boolean;
  delivery: "pending" | "full" | "progressive";
  timer?: NodeJS.Timeout;
  reader?: Reader;
  failure?: unknown;
  running: boolean;
};
export type Open = (m: Media, options: RequestInit) => Promise<Response>;
export type Disposition = "new" | "inflight" | "resident" | "disk";
export type Attachment = { job: Job; disposition: Disposition };
export class Store {
  // Pin the file during asynchronous validation and share one pass per version.
  private checks = new Map<string, Promise<number | undefined>>();
  onFailure?: (j: Job) => void;
  onEvent?: (data: Record<string, unknown>) => void;
  root: string;
  openSource?: Open;
  // The resolved Media object lives only for the source memo lifetime. Keep
  // its server-directed wait across viewers without retaining signed URLs.
  private pauses = new WeakMap<Media, { until: number; status: number }>();
  jobs = new Map<string, Job>();
  queue: Job[] = [];
  limit = number("DOWNLOAD_LIMIT", 0, 0) || Infinity;
  get pressure() {
    return memoryPressure(
      process.constrainedMemory(),
      totalmem(),
      process.availableMemory(),
      process.memoryUsage.rss(),
    );
  }
  shedBackground() {
    if (!this.pressure) return;
    for (const j of this.load)
      if (!j.watchers && !j.handles && !j.abort.signal.aborted) j.abort.abort();
  }
  cap = number("CACHE_MIB", 4096) * MiB;
  reserve = number("MIN_FREE_MIB", 256, 0) * MiB;
  ttl = number("CACHE_HOURS", 72) * 3600000;
  grace = number("GRACE_MS", 10000, 0);
  counters = {
    hit: 0,
    merged: 0,
    started: 0,
    bytes: 0,
    failed: 0,
    cancelled: 0,
    downstream: 0,
    afterExit: 0,
    warmBytes: 0,
    warmRetries: 0,
  };
  constructor(root: string, openSource?: Open) {
    this.root = path.resolve(root, "media");
    this.openSource = openSource;
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(this.root))
      if (/^[a-f0-9]{64}\.mp4\.[\w.-]+\.part$/.test(name))
        fs.unlinkSync(path.join(this.root, name));
    for (const name of fs.readdirSync(this.root))
      if (
        /^[a-f0-9]{64}\.mp4\.json$/.test(name) &&
        !fs.existsSync(path.join(this.root, name.slice(0, -5)))
      )
        fs.unlinkSync(path.join(this.root, name));
    try {
      this.makeRoom(0);
    } catch (e) {
      if (!(e instanceof Fault && e.status === 507)) throw e;
    }
  }
  // Coalesce outage lookups across episodes, without retaining metadata
  // beyond the scan. Exact disk opens still verify the file and its digest.
  private scanning?: Promise<Map<string, { name: string; media: Media }[]>>;
  private async scanIndexes() {
    const byEpisode = new Map<string, { name: string; media: Media }[]>();
    const names = (await readdir(this.root)).filter((name) =>
      /^[a-f0-9]{64}\.mp4\.json$/.test(name),
    );
    const read = (name: string) => {
      try {
        const info = JSON.parse(
          fs.readFileSync(path.join(this.root, name), "utf8"),
        );
        if (info.schema !== 1 || !info.track) return;
        const key = info.series + ":" + info.episode;
        const list = byEpisode.get(key) ?? [];
        list.push({
          name,
          media: {
            url: "",
            track: info.track,
            encrypt: info.encrypted,
            cachedOnly: true,
          },
        });
        byEpisode.set(key, list);
      } catch {
        // A sidecar may expire during the scan.
      }
    };
    // Sidecars are tiny. Yield between short batches instead of queuing
    // thousands of independent opens and reads on the shared I/O pool.
    let slice = performance.now();
    for (const name of names) {
      read(name);
      if (performance.now() - slice >= 2) {
        await yieldToIO();
        slice = performance.now();
      }
    }
    return byEpisode;
  }
  async cached(show: string, ep: string): Promise<Media[]> {
    const result: { m: Media; time: number }[] = [];
    const index = await (this.scanning ??= this.scanIndexes().finally(() => {
      this.scanning = undefined;
    }));
    for (const { name, media: m } of index.get(hash(show) + ":" + hash(ep)) ??
      []) {
      try {
        const full = path.join(this.root, name);
        if (cacheKey(show, ep, m) + ".mp4.json" !== name) continue;
        const time = (await stat(full.slice(0, -5))).mtimeMs;
        if (Date.now() - time < this.ttl) result.push({ m, time });
      } catch {
        /* incomplete or incompatible sidecar */
      }
    }
    const seen = new Set<string>();
    return result
      .sort((a, b) => b.time - a.time)
      .map((v) => v.m)
      .filter((m) => !seen.has(m.track.trackId) && !!seen.add(m.track.trackId));
  }
  get load() {
    return [...this.jobs.values()].filter((j) => j.running);
  }
  makeRoom(add: number, except?: Job) {
    if (add > this.cap) throw new Fault(507, "NO_SPACE", "缓存空间不足");
    const stat = fs.statfsSync(this.root);
    let free = stat.bavail * stat.bsize,
      used = 0;
    const files = fs
      .readdirSync(this.root)
      .filter((f) => /^[a-f0-9]{64}\.mp4$/.test(f))
      .map((n) => {
        const file = path.join(this.root, n),
          s = fs.statSync(file),
          size =
            s.size +
            (fs.statSync(file + ".json", { throwIfNoEntry: false })?.size || 0);
        used += size;
        return { file, mtime: s.mtimeMs, size, key: n.slice(0, 64) };
      })
      .sort((a, b) => a.mtime - b.mtime);
    const active = this.load.filter((j) => !j.publishing);
    const needed =
      active.reduce((n, j) => n + (j === except ? add : j.reserved), 0) +
      (except ? 0 : add);
    const written = active.reduce((n, j) => n + j.received, 0);
    const full = () =>
      used + needed > this.cap ||
      free < Math.max(0, needed - written) + this.reserve;
    const eligible = files.filter(
      (f) => !this.jobs.has(f.key) && !this.checks.has(f.key),
    );
    if (full()) {
      const reclaimable = eligible.reduce((n, f) => n + f.size, 0);
      // Do not evict usable episodes for a reservation that cannot succeed.
      if (
        used - reclaimable + needed > this.cap ||
        free + reclaimable < Math.max(0, needed - written) + this.reserve
      )
        throw new Fault(507, "NO_SPACE", "缓存空间不足");
    }
    if (full())
      for (const j of active)
        if (j !== except && !j.watchers && !j.handles) j.abort.abort();
    for (const f of eligible) {
      if (!full() && Date.now() - f.mtime < this.ttl) break;
      fs.unlinkSync(f.file);
      fs.rmSync(f.file + ".json", { force: true });
      used -= f.size;
      free += f.size;
    }
    if (full()) throw new Fault(507, "NO_SPACE", "缓存空间不足");
  }
  private async validateCache(
    dest: string,
    show: string,
    ep: string,
    media: Media,
  ) {
    let size: number;
    try {
      const file = fs.statSync(dest, { throwIfNoEntry: false });
      if (!file) return;
      if (Date.now() - file.mtimeMs >= this.ttl)
        throw new InvalidCache("expired cache");
      size = validate(dest);
      if (!media.encrypt && media.track.bytes && size !== media.track.bytes)
        throw new InvalidCache("bad cache");
      if (fs.statSync(dest + ".json", { throwIfNoEntry: false })) {
        let index;
        try {
          index = JSON.parse(fs.readFileSync(dest + ".json", "utf8"));
        } catch (e) {
          if (e instanceof SyntaxError) throw new InvalidCache("invalid index");
          throw e;
        }
        if (index?.schema !== 1 || index.sum !== (await digest(dest)))
          throw new InvalidCache("cache checksum");
      } else await publishIndex(dest, show, ep, media);
    } catch (e) {
      if (!(e instanceof InvalidCache)) {
        this.onEvent?.({ event: "cache_read_failed", code: "CACHE_IO" });
        throw new Fault(503, "CACHE_IO", "缓存读取暂时失败，请稍后重试", 1000);
      }
      fs.rmSync(dest, { force: true });
      fs.rmSync(dest + ".json", { force: true });
      return;
    }
    try {
      fs.utimesSync(dest, new Date(), new Date());
    } catch {
      this.onEvent?.({ event: "cache_touch_failed" });
    }
    return size;
  }
  async attach(
    show: string,
    ep: string,
    media: Media,
    warm = false,
    request = "",
    priorRetries: number | RetryBudget = 0,
    nextEpisode = false,
  ): Promise<Attachment> {
    const key = cacheKey(show, ep, media);
    const dest = path.join(this.root, key + ".mp4");
    let size: number | undefined;
    if (!this.jobs.has(key)) {
      let check = this.checks.get(key);
      if (!check) {
        check = this.validateCache(dest, show, ep, media);
        this.checks.set(key, check);
      }
      try {
        size = await check;
      } finally {
        if (this.checks.get(key) === check) this.checks.delete(key);
      }
    }
    const hit = this.jobs.get(key);
    if (hit) {
      if (hit.abort.signal.aborted || hit.failure)
        throw new Fault(503, "RELEASING", "资源正在释放", 1000);
      clearTimeout(hit.timer);
      hit.timer = undefined;
      if (warm) hit.warm++;
      else {
        // A prewarm can be just about to time out. If its prefix cannot be
        // safely resumed, confirm new published bytes before serving it. Never
        // stall an existing viewer or restart the upstream stall timer.
        if (
          !hit.watchers &&
          hit.warm &&
          !hit.done &&
          hit.lastByte != null &&
          hit.reader
        ) {
          const idleMs = Math.round(performance.now() - hit.lastByte);
          const defer =
            !hit.canResume &&
            idleMs >= 5000 &&
            hit.reader.available < hit.reader.size;
          if (defer) hit.adoptionFloor = hit.reader.available;
          this.onEvent?.({
            event: "prewarm_adopt",
            request: hit.request,
            idleMs,
            remainingStallMs: Math.max(0, 15000 - idleMs),
            resumable: !!hit.canResume,
            defer,
          });
        }
        hit.watchers++;
      }
      if (hit.done) this.counters.hit++;
      else this.counters.merged++;
      return { job: hit, disposition: hit.done ? "resident" : "inflight" };
    }
    const j: Job = {
      media,
      key,
      show,
      ep,
      request,
      retryBudget:
        typeof priorRetries === "number"
          ? { used: priorRetries }
          : priorRetries,
      queued: performance.now(),
      dest,
      nextEpisode,
      watchers: warm ? 0 : 1,
      warm: warm ? 1 : 0,
      handles: 0,
      blocked: 0,
      reserved: 0,
      received: 0,
      abort: new AbortController(),
      ready: Promise.withResolvers<Reader>(),
      done: false,
      delivery: "pending",
      running: false,
    };
    j.ready.promise.catch(() => {});
    if (size !== undefined) {
      j.done = true;
      j.delivery = "progressive";
      j.reader = completed(dest, size);
      j.ready.resolve(j.reader);
      this.counters.hit++;
      this.jobs.set(key, j);
      return { job: j, disposition: "disk" };
    }
    if (media.cachedOnly)
      throw new Fault(503, "SOURCE_COOLDOWN", "缓存已失效，稍后重试", 30000);
    if (warm && this.pressure)
      throw new Fault(503, "WARM_PAUSED", "内存紧张，暂缓预加载");
    if (!warm) this.shedBackground();
    if (this.load.length >= this.limit) {
      if (warm) throw new Fault(429, "NO_SLOT", "暂无空闲下载名额");
      this.load.find((x) => !x.watchers && !x.handles)?.abort.abort();
    }
    this.jobs.set(key, j);
    this.queue.push(j);
    this.pump();
    return { job: j, disposition: "new" };
  }
  pump() {
    while (this.queue.length && this.load.length < this.limit) {
      const j = this.queue.shift()!;
      if (j.abort.signal.aborted) {
        this.retire(j);
        continue;
      }
      j.running = true;
      void this.fill(j);
    }
  }
  private async receive(m: Media, options: RequestInit, job: Job) {
    const { request, retryBudget } = job;
    const hold = this.pauses.get(m);
    if (hold && hold.until > Date.now())
      throw new Fault(
        hold.status,
        "MEDIA_WAIT",
        "视频服务器暂不可用",
        hold.until - Date.now(),
      );
    let response: Response;
    try {
      response = this.openSource
        ? await this.openSource(m, options)
        : await download(m.url, options.signal!, {
            warm: !!job.warm && !job.watchers,
            backupUrl: m.backupUrl,
            budget: retryBudget,
            representation: (enabled) => {
              job.canResume = enabled;
            },
            trace: (fields) =>
              this.onEvent?.({
                event: "media_request",
                request,
                recovery: m.recovery,
                ...fields,
              }),
            pause: (status, ms) =>
              this.pauses.set(m, { status, until: Date.now() + ms }),
          });
    } catch (e) {
      if (e instanceof Fault || options.signal?.aborted) throw e;
      throw new Fault(502, "MEDIA_NETWORK", "视频连接中断，请重试");
    }
    const status = response.status;
    if (
      status === 200 &&
      response.body &&
      response.headers.get("content-length") !== "0"
    )
      return response;
    await response.body?.cancel().catch(() => {});
    if (status === 401 || status === 403)
      throw new Fault(424, "MEDIA_DENIED", "视频服务器拒绝访问本集");
    if (status === 404 || status === 410)
      throw new Fault(410, "MEDIA_EXPIRED", "视频地址已失效");
    const hint = response.headers.get("retry-after")?.trim();
    if (status === 429 || (status === 503 && hint)) {
      const now = Date.now();
      const delay = retryDelay(hint || null, now);
      this.pauses.set(m, { status, until: now + delay });
      throw new Fault(status, "MEDIA_WAIT", "视频服务器暂不可用", delay);
    }
    throw new Fault(502, "MEDIA_HTTP", "视频服务器未返回可用内容");
  }
  private async openMedia(m: Media, options: RequestInit, j: Job) {
    try {
      return await this.receive(m, options, j);
    } catch (error) {
      // Only the speculative next episode, before publishing any bytes.
      // Share the original retry budget and cancellation signal. No
      // compensation for a denial, Retry-After, or a representation error.
      if (
        !(error instanceof Fault) ||
        !j.nextEpisode ||
        !j.warm ||
        j.watchers ||
        j.received ||
        j.warmRetried ||
        j.retryBudget.used >= 2 ||
        this.pressure ||
        this.queue.length ||
        options.signal?.aborted ||
        ![
          "MEDIA_CONNECT_TIMEOUT",
          "MEDIA_DNS",
          "MEDIA_ENDPOINTS_FAILED",
        ].includes(error.code) ||
        (error.delay ?? 0) > 2000
      )
        throw error;
      const delay = Math.max(650, error.delay ?? 0);
      if (performance.now() - j.queued + delay > 10000) throw error;
      await wait(delay, undefined, { signal: options.signal ?? undefined });
      if (
        this.pressure ||
        this.queue.length ||
        j.retryBudget.used >= 2 ||
        (!j.warm && !j.watchers)
      )
        throw error;
      j.retryBudget.used++;
      j.warmRetried = true;
      this.counters.warmRetries++;
      return this.receive(m, options, j);
    }
  }
  async fill(j: Job) {
    const multiplier = j.media.encrypt ? 3 : 1;
    const signal = AbortSignal.any([
      j.abort.signal,
      AbortSignal.timeout(transferLimitMs),
    ]);
    const startup = new StartupRate();
    let expected = 0;
    const reserve = (amount: number) => {
      this.makeRoom(amount * multiplier + indexBytes, j);
      j.reserved = amount * multiplier + indexBytes;
    };
    try {
      j.started = performance.now();
      this.counters.started++;
      const dest = await produce(
        j.media,
        { out: j.dest, play: j.dest },
        (g: Reader) => {
          j.delivery = "progressive";
          j.reader = g;
          j.ready.resolve(g);
        },
        async (raw: string) => {
          j.delivery = "full";
          const tmp = raw + ".play.part";
          try {
            await offline(j.media.spadeA, raw, raw);
            if (!mp4.stripEncryption(raw, tmp)) throw Error("Invalid layout");
            validate(tmp);
            signal.throwIfAborted();
            fs.renameSync(tmp, j.dest);
            return j.dest;
          } finally {
            fs.rmSync(tmp, { force: true });
          }
        },
        {
          open: (m: Media, opts: RequestInit) => this.openMedia(m, opts, j),
          signal,
          validate,
          start: (n: number) => {
            expected = n;
            reserve(n || MiB);
            if (!n) j.delivery = "full";
          },
          account: (n: number, delta: number) => {
            if (n * multiplier + indexBytes > j.reserved)
              reserve(Math.ceil(n / MiB) * MiB);
            j.lastByte = performance.now();
            j.first ??= j.lastByte;
            if (!j.watchers) {
              if (j.warm) this.counters.warmBytes += delta;
              else this.counters.afterExit += delta;
            }
            j.received = n;
            this.counters.bytes += delta;
            // Only a single viewer blocked before first output may retry.
            // Leave ongoing playback, shared transfers, resume and retries alone.
            if (
              !j.presented &&
              !j.canResume &&
              !j.retryBudget.used &&
              j.delivery === "progressive" &&
              startup.sample(
                j.lastByte,
                n,
                expected,
                j.media.track.duration ?? 0,
              ) &&
              j.watchers === 1 &&
              !j.warm &&
              j.blocked > 0
            )
              throw new Fault(
                503,
                "MEDIA_SLOW_START",
                "媒体传输过慢，稍后重试",
                1000,
              );
          },
        },
      );
      try {
        // The renamed file now counts towards used space, not future writes.
        j.publishing = true;
        await publishIndex(dest, j.show, j.ep, j.media);
      } catch (e) {
        fs.rmSync(dest, { force: true });
        throw e;
      }
      if (!j.reader) {
        j.delivery = "full";
        j.reader = completed(dest, fs.statSync(dest).size);
        j.ready.resolve(j.reader);
      }
    } catch (e) {
      j.failure =
        (e as any)?.code === "MEDIA_CHANGED"
          ? new Fault(410, "MEDIA_CHANGED", "视频版本已变化")
          : e;
      j.ready.reject(j.failure);
      this.onFailure?.(j);
      if (j.abort.signal.aborted) this.counters.cancelled++;
      else this.counters.failed++;
    } finally {
      j.finished = performance.now();
      this.onEvent?.({
        event: "source",
        nextEpisode: !!j.nextEpisode,
        warmRetried: !!j.warmRetried,
        retriesUsed: j.retryBudget.used,
        retriesExhausted: !!j.failure && j.retryBudget.used >= 2,
        request: j.request,
        queueMs: Math.round(j.started! - j.queued),
        firstByteMs: j.first ? Math.round(j.first - j.queued) : null,
        elapsedMs: Math.round(j.finished - j.queued),
        bytes: j.received,
        delivery: j.delivery,
        errorCode:
          j.failure && !j.abort.signal.aborted
            ? issue(j.failure).code
            : undefined,
        retryAfterMs: j.failure instanceof Fault ? j.failure.delay : undefined,
        result: j.abort.signal.aborted
          ? "cancelled"
          : j.failure
            ? "failed"
            : "complete",
      });
      j.done = true;
      j.running = false;
      this.retire(j);
      this.pump();
    }
  }
  detach(j: Job, warm = false) {
    if (warm) j.warm--;
    else j.watchers--;
    if (j.watchers + j.warm) return;
    if (!j.done) {
      if (!j.running) {
        // A queued job has no fill() to settle its pending Range readers.
        // Remove the exact job now, even when all download slots stay busy.
        const i = this.queue.indexOf(j);
        if (i >= 0) this.queue.splice(i, 1);
        j.abort.abort();
        j.ready.reject(j.abort.signal.reason);
        j.done = true;
      } else if (warm || !this.grace || this.pressure) j.abort.abort();
      else j.timer = setTimeout(() => j.abort.abort(), this.grace).unref();
    }
    this.retire(j);
  }
  retire(j: Job) {
    if (j.handles || j.running || j.watchers || j.warm) return;
    clearTimeout(j.timer);
    if (this.jobs.get(j.key) === j) this.jobs.delete(j.key);
  }
  async waitReadable(
    job: Job,
    reader: Reader,
    start: number,
    signal: AbortSignal,
  ) {
    const position = Math.max(start, job.adoptionFloor ?? 0);
    const blocked = position >= reader.available;
    if (blocked) job.blocked++;
    try {
      await reader.wait(position, signal);
      signal.throwIfAborted();
    } finally {
      if (blocked) job.blocked--;
    }
  }
  async *read(
    j: Job,
    reader: Reader,
    start: number,
    end: number,
    signal: AbortSignal,
  ) {
    j.handles++;
    let file;
    try {
      if (j.adoptionFloor != null)
        await this.waitReadable(j, reader, start, signal);
      const name = reader.file;
      try {
        file = await open(name, "r");
      } catch (e) {
        if (name === reader.file) throw e;
        file = await open(reader.file, "r");
      }
      for (let pos = start; pos <= end;) {
        signal.throwIfAborted();
        await this.waitReadable(j, reader, pos, signal);
        const n = Math.min(128 * 1024, end - pos + 1, reader.available - pos);
        const { bytesRead, buffer } = await file.read(
          Buffer.allocUnsafe(n),
          0,
          n,
          pos,
        );
        signal.throwIfAborted();
        if (!bytesRead) throw Error("incomplete media");
        pos += bytesRead;
        this.counters.downstream += bytesRead;
        yield buffer.subarray(0, bytesRead);
      }
    } finally {
      await file?.close();
      j.handles--;
      this.retire(j);
    }
  }
}
export function range(header: string | undefined, size: number) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header?.trim() || "");
  if (!m || (!m[1] && !m[2])) return { status: 200, start: 0, end: size - 1 };
  const start = m[1] ? +m[1] : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(size - 1, +m[2]) : size - 1;
  if (m[1] && m[2] && +m[1] > +m[2])
    return { status: 200, start: 0, end: size - 1 };
  if (start >= size || start > end)
    throw new Fault(416, "RANGE_INVALID", "请求超出文件范围");
  return { status: 206, start, end };
}
