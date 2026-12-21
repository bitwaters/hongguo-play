import { parseOrigins, tailAddress, type Origin } from "./origins.ts";
import { Readable } from "node:stream";
import { ProxyAgent } from "undici";
import { Fault, hash, number } from "../common.ts";

export type Route = string;
export type RetryBudget = { used: number; tried?: Set<Route> };
type Remote = string;
type Trace = (fields: Record<string, unknown>) => void;
type Health = {
  role: Remote;
  path: string;
  active: number;
  unlimited?: boolean;
  limit: number;
  mbps: number;
  cap: number;
  to_sv: number;
  from_sv: number;
  month: string;
};
type Reading = Health & { at: number; relaySince: number; rtt?: number };
type Outcome = {
  ms: number;
  failures: number;
  until: number;
  loss: number;
  throughput?: number;
  samples: number;
};
export type Send = (
  route: Route,
  url: string,
  init: RequestInit,
) => Promise<Response>;

function address(ip: string) {
  if (!tailAddress(ip)) throw Error("Invalid Tailscale IPv4");
  const port = number("MEDIA_ORIGIN_PORT", 18443);
  if (port > 65535) throw Error("Invalid origin port");
  return "http://" + ip + ":" + port;
}

// fetch() discards CONNECT rejection codes. Keep them distinct from HTTP
// responses from the CDN, including 401, 403 and Retry-After.
export async function tunnelRequest(
  agent: ProxyAgent,
  input: string,
  init: RequestInit,
) {
  const url = new URL(input);
  const { statusCode, headers, body } = await agent.request({
    origin: url.origin,
    path: url.pathname + url.search,
    method: "GET",
    headers: Object.fromEntries(new Headers(init.headers)),
    signal: init.signal ?? undefined,
  });
  const normalized = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined)
      for (const item of Array.isArray(value) ? value : [value])
        normalized.append(key, item);
  }
  const empty = [204, 205, 304].includes(statusCode);
  if (empty) body.resume();
  return new Response(
    empty ? null : (Readable.toWeb(body) as ReadableStream<Uint8Array>),
    { status: statusCode, headers: normalized },
  );
}

export class Scheduler {
  readings = new Map<Remote, Reading>();
  history = new Map<string, Outcome>();
  // Count actual requests here, including connection setup. Gateway active
  // also includes idle keep-alive tunnels and is sampled less frequently.
  readonly downloads: Record<Route, number>;
  readonly remotes: string[];
  private readonly pool?: Map<string, Origin>;
  private traffic = new Map<Route, { second: number; bytes: number }[]>();
  account(role: Route, n: number, now = performance.now()) {
    const buckets = this.traffic.get(role) ?? [];
    const second = Math.floor(now / 1000);
    let last = buckets.at(-1);
    if (!last || last.second !== second) {
      last = { second, bytes: 0 };
      buckets.push(last);
      if (buckets.length > 15) buckets.shift();
      this.traffic.set(role, buckets);
    }
    last.bytes += n;
  }
  rates(now = performance.now()) {
    const earliest = Math.floor(now / 1000) - 14;
    const rate = (role: Route) =>
      Math.round(
        ((this.traffic.get(role) ?? []).reduce(
          (sum, x) => sum + (x.second >= earliest ? x.bytes : 0),
          0,
        ) *
          0.008) /
          15,
      ) / 1000;
    return Object.fromEntries(
      Object.keys(this.downloads).map((k) => [k, rate(k)]),
    );
  }
  reserve(role: Route) {
    if (!Object.hasOwn(this.downloads, role))
      throw Error("Unknown media route");
    this.downloads[role]++;
    let held = true;
    return () => {
      if (held) this.downloads[role]--;
      held = false;
    };
  }
  private probes = new Map<Remote, "suspect" | "offline" | "probing">();
  miss(role: Remote) {
    this.probes.set(role, this.probes.has(role) ? "offline" : "suspect");
  }
  state(role: Remote) {
    return this.probes.get(role) ?? this.readings.get(role)?.path ?? "unknown";
  }
  readonly quota: number;
  readonly double: boolean;
  readonly shMbps: number;
  readonly comparePaths: boolean;
  constructor(
    gb = 650,
    bidirectional = true,
    shMbps = 6,
    comparePaths = process.env.MEDIA_COMPARE_PATHS === "1",
    origins?: Origin[],
  ) {
    this.pool = origins && new Map(origins.map((item) => [item.name, item]));
    this.remotes = this.pool ? Array.from(this.pool.keys()) : ["hk", "sh"];
    this.downloads = Object.fromEntries(
      ["sv", ...this.remotes].map((k) => [k, 0]),
    );
    this.comparePaths = !this.pool && comparePaths;
    if (!Number.isFinite(shMbps) || shMbps <= 0)
      throw Error("Invalid Shanghai link speed");
    if (!Number.isFinite(gb) || gb <= 0) throw Error("Invalid HK quota");
    this.quota = gb * 1e9;
    this.double = bidirectional;
    this.shMbps = shMbps;
  }
  update(role: Remote, h: Health, now = Date.now(), probeMs?: number) {
    if (
      h.role !== role ||
      ![h.active, h.limit, h.mbps, h.cap, h.to_sv, h.from_sv].every(
        (x) => Number.isFinite(x) && x >= 0,
      ) ||
      !["direct", "relay", "idle", "unknown", "offline"].includes(h.path) ||
      (h.unlimited === true ? h.limit !== 0 || h.cap !== 0 : !h.limit || !h.cap)
    )
      throw Error("Invalid origin health");
    if (h.path === "offline") this.probes.set(role, "offline");
    else if (this.probes.get(role) === "offline")
      this.probes.set(role, "probing");
    else this.probes.delete(role);
    const prev = this.readings.get(role);
    const rtt =
      probeMs === undefined
        ? undefined
        : prev?.rtt && now - prev.at < 40000
          ? prev.rtt * 0.7 + probeMs * 0.3
          : probeMs;
    this.readings.set(role, {
      rtt,
      ...h,
      at: now,
      relaySince:
        h.path === "relay" ? this.readings.get(role)?.relaySince || now : 0,
    });
  }
  usage(role = "hk") {
    const h = this.readings.get(role);
    if (!h) return 0;
    const node = this.pool?.get(role);
    const quota = this.pool
      ? (node?.monthly_traffic_gb ?? 0) * 1e9
      : role === "hk"
        ? this.quota
        : 0;
    const both = this.pool ? node?.bidirectional !== false : this.double;
    return quota ? (h.to_sv + (both ? h.to_sv + 2 * h.from_sv : 0)) / quota : 0;
  }
  status() {
    return Object.fromEntries(
      this.remotes.map((name) => [
        name,
        {
          path: this.state(name),
          usage: this.usage(name),
          downloads: this.downloads[name],
        },
      ]),
    );
  }
  routes(
    host: string,
    warm = false,
    now = Date.now(),
    tried?: ReadonlySet<Route>,
  ): Route[] {
    const remote = /^v(?:26|5)-/.test(host);
    const plan: Route[] = remote
      ? [...this.remotes, "sv"]
      : ["sv", ...this.remotes];
    // In the comparison group only, give more weight to a second
    // consistent reading when both gateways have fresh, direct paths.
    const compare =
      this.comparePaths &&
      remote &&
      !warm &&
      !this.downloads.sh &&
      !tried?.size &&
      (["hk", "sh"] as const).every((role) => {
        const h = this.readings.get(role);
        const s = this.history.get(role + ":" + host);
        return (
          this.state(role) === "direct" &&
          h &&
          now - h.at <= 40000 &&
          (role !== "sh" || h.mbps < this.shMbps / 2) &&
          s &&
          s.until > now &&
          s.samples >= 2 &&
          !s.failures
        );
      });
    const score = (role: Route) => {
      const node = this.pool?.get(role);
      // Custom gateways share a preference tier. Configuration order only
      // breaks ties. Keep the original hk/sh policy for legacy deployments.
      let n = this.pool
        ? (role === "sv") === remote
          ? 100
          : 0
        : plan.indexOf(role) * 100;
      const concurrent = this.downloads[role];
      // Soft cost only. A busy route remains usable if alternatives fail.
      n += Math.min(
        165,
        concurrent *
          (node
            ? node.bandwidth_mbps
              ? Math.min(120, Math.max(18, 420 / node.bandwidth_mbps))
              : 26
            : role === "sh"
              ? Math.min(120, 420 / this.shMbps)
              : role === "hk"
                ? 26
                : 18),
      );
      if (tried?.has(role)) n += 210;
      if (role !== "sv") {
        const h = this.readings.get(role);
        const state = this.state(role);
        if (state === "offline" || (h && now - h.at > 40000)) return Infinity;
        if (state === "suspect" || state === "probing") n += 350;
        if (h?.path === "relay")
          n += h.relaySince && now - h.relaySince > 30000 ? 350 : 150;
        // A probe measures the path to the gateway. Video timings below
        // also include TLS, the CDN and redirects. Never use a slot count.
        if (h?.rtt) n += Math.max(0, Math.min(140, (h.rtt - 450) / 7));
        if (node) {
          if (node.bandwidth_mbps)
            n += Math.min(150, (85 * (h?.mbps ?? 0)) / node.bandwidth_mbps);
          if (h?.active && h.mbps > 0)
            n += Math.min(80, (35 * h.active) / h.mbps);
        }
        if (!node && role === "hk" && h && h.active && h.mbps > 0)
          n += Math.min(80, (35 * h.active) / h.mbps);
        if (!node && role === "sh") {
          const utilization = (h?.mbps ?? 0) / this.shMbps;
          n += Math.min(
            90,
            Math.max(
              utilization * 85,
              h?.active && h.mbps ? (35 * h.active) / h.mbps : 0,
            ),
          );
          // Do not penalize the only healthy domestic route twice when
          // the preferred origin is down or has just timed out.
          const hk = this.history.get("hk:" + host);
          // Changing CDN hosts resets per-host history. If both other exits
          // already failed on this download, don't hide an unused direct path
          // behind the speculative prewarm penalty on its last attempt.
          const unusedDirect =
            tried?.has("hk") &&
            tried.has("sv") &&
            !tried.has("sh") &&
            state === "direct" &&
            !concurrent &&
            utilization < 0.5;
          if (
            warm &&
            !unusedDirect &&
            this.state("hk") !== "offline" &&
            !(hk && hk.until > now && hk.failures)
          )
            n += 175;
        }
      }
      const s = this.history.get(role + ":" + host);
      if (s && s.until > now) {
        n += s.loss * 200 + Math.min(3, s.failures) * 220;
        if (!s.failures) {
          // Once several samples agree, a faster backup can outrank
          // the initial preference even if both paths are healthy.
          const confidence = Math.min(
            1,
            s.samples / (compare && role !== "sv" ? 2 : 3),
          );
          n += Math.max(-95, Math.min(180, (s.ms - 1300) / 8)) * confidence;
          if (s.ms > 2200) n += 110;
        }
        if (s.throughput) n += Math.min(220, 160 / s.throughput);
      }
      return n;
    };
    return plan
      .filter((r) => Number.isFinite(score(r)))
      .sort((a, b) => score(a) - score(b));
  }
  firstByteBudget(
    role: Route,
    host: string,
    backup: boolean,
    now = Date.now(),
  ) {
    if (!backup) return 3500;
    const s = this.history.get(role + ":" + host);
    if (!this.pool && role === "hk") {
      const link = this.readings.get("hk");
      // Only tighten a healthy direct path with a viable fallback. Let
      // proven slower paths finish instead of repeatedly cutting them off.
      if (!link || (this.state("hk") === "direct" && (link.rtt ?? 0) < 650)) {
        if (!s || s.until <= now) return 1950;
        if (s.failures) return 1750;
        return Math.round(
          Math.min(
            3200,
            Math.max(s.samples >= 3 ? 1600 : 1950, s.ms * 1.45 + 350),
          ),
        );
      }
    }
    if (!s || s.until <= now || s.failures || s.samples < 3)
      return role === "sv" ? 3000 : 2600;
    return Math.round(Math.min(3200, Math.max(2100, s.ms * 1.6 + 400)));
  }
  note(role: Route, host: string, ms: number, ok: boolean, now = Date.now()) {
    const key = role + ":" + host,
      old = this.history.get(key);
    const fresh = old && old.until > now;
    this.history.delete(key);
    if (this.history.size >= 256)
      this.history.delete(this.history.keys().next().value!);
    this.history.set(key, {
      ms: fresh && ok && !old.failures ? old.ms * 0.6 + ms * 0.4 : ms,
      samples: ok ? (fresh ? old.samples : 0) + 1 : 0,
      failures: ok ? 0 : (fresh ? old.failures : 0) + 1,
      until: now + (ok ? 300000 : 90000),
      loss: (fresh ? old.loss * 0.65 : 0) + (ok ? 0 : 0.35),
      throughput: fresh ? old.throughput : undefined,
    });
  }
  throughput(role: Route, host: string, mbps: number) {
    const item = this.history.get(role + ":" + host);
    if (item && mbps > 0 && Number.isFinite(mbps))
      item.throughput = item.throughput
        ? item.throughput * 0.6 + mbps * 0.4
        : mbps;
  }
}

export function originAgent(uri: string) {
  return new ProxyAgent({
    uri,
    // One request per socket at a time. Reuse an authenticated tunnel
    // briefly within the same origin, below the gateway idle timeout.
    pipelining: 1,
    keepAliveTimeout: 10000,
    keepAliveMaxTimeout: 15000,
    proxyTls: { timeout: 2200 },
    requestTls: { timeout: 3000 },
  });
}

class Fleet extends Scheduler {
  agents: Record<Remote, ProxyAgent>;
  urls: Record<Remote, string>;
  constructor(origins?: Origin[]) {
    super(
      Number(process.env.MEDIA_HK_GB ?? 650),
      process.env.MEDIA_HK_BIDIRECTIONAL !== "0",
      Number(process.env.MEDIA_SH_MBPS ?? 6),
      undefined,
      origins,
    );
    const hk = process.env.MEDIA_HK_IP,
      sh = process.env.MEDIA_SH_IP;
    if (
      process.env.https_proxy ||
      (origins ? !!(hk || sh) : !hk || !sh || hk === sh)
    )
      throw Error("Conflicting media nodes/proxy");
    const list = origins ?? [
      { name: "hk", address: hk! },
      { name: "sh", address: sh! },
    ];
    this.urls = Object.fromEntries(
      list.map((x) => [x.name, address(x.address)]),
    );
    this.agents = Object.fromEntries(
      this.remotes.map((name) => [name, originAgent(this.urls[name])]),
    );
    const poll = () => {
      for (const role of this.remotes) void this.poll(role);
    };
    poll();
    setInterval(poll, 12000).unref();
  }
  async poll(role: Remote) {
    const previous = this.state(role);
    const oldMode = this.readings.get(role)?.unlimited;
    const start = performance.now();
    try {
      const r = await fetch(this.urls[role] + "/health", {
        redirect: "error",
        signal: AbortSignal.timeout(2200),
      });
      if (!r.ok) throw Error();
      this.update(
        role,
        (await r.json()) as Health,
        Date.now(),
        performance.now() - start,
      );
    } catch {
      this.miss(role);
    }
    const current = this.state(role);
    const h = this.readings.get(role);
    const level = [95, 85, 70].find((x) => this.usage(role) * 100 >= x) ?? 0;
    if (
      current !== previous ||
      oldMode !== h?.unlimited ||
      level !== (this.level.get(role) ?? 0)
    ) {
      console.info(
        JSON.stringify({
          event: "origin_health",
          role,
          path: current,
          probeMs: Math.round(performance.now() - start),
          unlimited: h?.unlimited === true,
          mbps: h?.mbps,
          usageWarning: level,
        }),
      );
      this.level.set(role, level);
    }
  }
  level = new Map<string, number>();
}
export const fleet = process.env.MEDIA_ORIGINS
  ? new Fleet(parseOrigins(process.env.MEDIA_ORIGINS))
  : process.env.MEDIA_HK_IP || process.env.MEDIA_SH_IP
    ? new Fleet()
    : undefined;

// Each fresh connection attempt can change paths only on network failure.
// Never retry an HTTP denial, certificate error or invalid address via another node.
function transient(e: unknown) {
  const cause = (e as any)?.cause ?? e;
  const code = String(cause?.code ?? "");
  if (code === "UND_ERR_ABORTED")
    return /Proxy response \((502|503|504)\)/.test(cause.message);
  return /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT)$/.test(
    code,
  );
}

async function firstChunk(response: Response, signal: AbortSignal) {
  if (response.status !== 200 || !response.body) return response;
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel(signal.reason).catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  const first = await reader
    .read()
    .finally(() => signal.removeEventListener("abort", cancel));
  signal.throwIfAborted();
  if (first.done) throw new Fault(502, "MEDIA_SHORT", "媒体传输不完整");
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(first.value);
    },
    async pull(controller) {
      const chunk = await reader.read();
      if (chunk.done) controller.close();
      else controller.enqueue(chunk.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(stream, {
    headers: response.headers,
    status: response.status,
  });
}

// An optional, small extension for a validated second hop. The sum of
// all connection attempts and backoff remains bounded by the journey.
const redirectGrace = Math.min(400, number("MEDIA_REDIRECT_GRACE_MS", 0, 0));
export class Journey {
  private serial = 0;
  remainingMs() {
    return Math.max(0, this.deadline - performance.now());
  }
  private pinned?: Route;
  private release?: () => void;
  finish() {
    this.release?.();
    this.release = undefined;
  }
  private deadline: number;
  private readonly total: number;
  private started = 0;
  private bytes = 0;
  private readonly scheduler: Scheduler;
  private readonly send: Send;
  private readonly warm: boolean;
  private readonly trace: Trace;
  private readonly perTry?: number;
  private readonly graceMs: number;
  constructor(
    scheduler: Scheduler,
    send: Send,
    warm: boolean,
    trace: Trace,
    total = 8200,
    perTry?: number,
    graceMs = redirectGrace,
  ) {
    this.scheduler = scheduler;
    this.send = send;
    this.warm = warm;
    this.trace = trace;
    this.total = total;
    this.deadline = performance.now() + total;
    this.perTry = perTry;
    this.graceMs = Math.min(400, Math.max(0, graceMs));
  }
  // A redirect chain or HTTP retry stays pinned. A broken body can release
  // the exit for a guarded Range resume, never for a parallel download.
  interrupted(host: string) {
    if (!this.pinned) return;
    this.scheduler.note(
      this.pinned,
      host,
      performance.now() - this.started,
      false,
    );
    this.trace({
      stage: "route-stall",
      route: this.pinned,
      host: hash(host).slice(0, 12),
    });
    this.finish();
    this.pinned = undefined;
    this.deadline = performance.now() + this.total;
  }
  payload(host: string, n: number) {
    if (!this.pinned) return;
    this.scheduler.account(this.pinned, n);
    this.bytes += n;
    const ms = performance.now() - this.started;
    if (ms >= 1000 && this.bytes >= 65536) {
      this.scheduler.throughput(this.pinned, host, (this.bytes * 0.008) / ms);
      this.bytes = 0;
      this.started = performance.now();
    }
  }
  async run(
    host: string,
    parent: AbortSignal,
    work: (
      send: (url: string, init: RequestInit) => Promise<Response>,
      attempt: { route: Route; attempt: number },
    ) => Promise<Response>,
    budget: RetryBudget,
    hasBackup = false,
    reserveForRefresh = false,
  ) {
    // A 503 can pin the route before any media arrives. Reuse its single
    // reservation, not the old (already cleared) timer.
    const fixed = this.pinned;
    const routes = fixed
      ? [fixed]
      : this.scheduler.routes(host, this.warm, Date.now(), budget.tried);
    for (const [index, route] of routes.entries()) {
      parent.throwIfAborted();
      const start = performance.now(),
        remaining = this.deadline - start;
      if (remaining <= 0)
        throw new Fault(504, "MEDIA_CONNECT_TIMEOUT", "媒体连接超时");
      if (index) {
        if (budget.used >= (hasBackup ? 1 : 2)) break;
        budget.used++;
      }
      const ctrl = new AbortController();
      const signal = AbortSignal.any([parent, ctrl.signal]);
      const attemptId = { route, attempt: ++this.serial };
      const canSwitch =
        !fixed && budget.used < 2 && (index + 1 < routes.length || hasBackup);
      let budgetMs = Math.min(
        remaining,
        this.perTry ?? this.scheduler.firstByteBudget(route, host, canSwitch),
      );
      const expire = () =>
        ctrl.abort(new Fault(504, "MEDIA_CONNECT_TIMEOUT", "媒体连接超时"));
      let timeout = setTimeout(expire, budgetMs);
      let redirect = false,
        extended = false;
      let terminal = false,
        receivedHeaders = false;
      // Aborting a TLS handshake can complete late. Bound the caller's
      // wait as well, and prevent abandoned redirects from starting a hop.
      const release = this.release ?? this.scheduler.reserve(route);
      const cutoff = Promise.withResolvers<never>();
      const stop = () => cutoff.reject(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
      try {
        const attempt = work(async (url, init) => {
          signal.throwIfAborted();
          // follow() has just accepted the redirect URL. Allow progress
          // on the first HK attempt only; never borrow the fallback's slot.
          if (
            redirect &&
            !extended &&
            this.graceMs &&
            route === "hk" &&
            canSwitch &&
            budget.used === 0 &&
            !this.warm &&
            this.scheduler.state("hk") === "direct"
          ) {
            const elapsed = performance.now() - start;
            const extra = Math.min(this.graceMs, remaining - budgetMs - 3500);
            if (extra > 0 && elapsed < budgetMs && budgetMs - elapsed < 800) {
              clearTimeout(timeout);
              budgetMs += extra;
              extended = true;
              timeout = setTimeout(expire, budgetMs - elapsed);
            }
          }
          const r = await this.send(route, url, {
            ...init,
            signal: init.signal
              ? AbortSignal.any([signal, init.signal])
              : signal,
          });
          if (signal.aborted) {
            void r.body?.cancel().catch(() => {});
            throw signal.reason;
          }
          receivedHeaders = true;
          redirect = [301, 302, 303, 307, 308].includes(r.status);
          terminal =
            (r.status !== 200 && !redirect) || r.headers.has("retry-after");
          return r;
        }, attemptId).then((r) => firstChunk(r, signal));
        const ready = await Promise.race([attempt, cutoff.promise]);
        signal.throwIfAborted();
        this.pinned = route;
        this.release = release;
        this.started = performance.now();
        this.bytes = 0;
        const ms = Math.round(performance.now() - start);
        if (ready.status === 200) this.scheduler.note(route, host, ms, true);
        this.trace({
          stage: "route",
          ...attemptId,
          extended,
          host: hash(host).slice(0, 12),
          ms,
          budgetMs: Math.round(budgetMs),
          status: ready.status,
        });
        return ready;
      } catch (e) {
        if (
          parent.aborted ||
          terminal ||
          (!ctrl.signal.aborted && !transient(e))
        )
          throw e;
        const ms = Math.round(performance.now() - start);
        (budget.tried ??= new Set()).add(route);
        this.scheduler.note(route, host, ms, false);
        this.trace({
          stage: "route",
          ...attemptId,
          extended,
          host: hash(host).slice(0, 12),
          ms,
          budgetMs: Math.round(budgetMs),
          code: ctrl.signal.aborted ? "TIMEOUT" : "NETWORK",
        });
        if (fixed) {
          ctrl.abort();
          throw new Fault(504, "MEDIA_CONNECT_TIMEOUT", "媒体连接超时");
        }
        // A hard connection failure before headers can try a distinct
        // backup immediately. Keep the final attempt for a fresh descriptor
        // (or next-episode compensation) if that connection also fails.
        const cause = (e as any)?.cause?.code ?? (e as any)?.code;
        const reserve =
          reserveForRefresh &&
          !receivedHeaders &&
          !ctrl.signal.aborted &&
          (cause === "ECONNRESET" || cause === "ECONNREFUSED");
        ctrl.abort();
        if (reserve) {
          this.trace({
            stage: "route-reserve",
            reason: hasBackup ? "backup" : "refresh",
            remaining: 2 - budget.used,
          });
          break;
        }
      } finally {
        if (this.release !== release) release();
        signal.removeEventListener("abort", stop);
        clearTimeout(timeout);
      }
    }
    throw new Fault(
      503,
      "MEDIA_ENDPOINTS_FAILED",
      "媒体回源线路暂时不可用",
      2000,
    );
  }
}
