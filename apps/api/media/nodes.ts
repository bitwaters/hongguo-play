import { isIPv4 } from "node:net";
import { Readable } from "node:stream";
import { ProxyAgent } from "undici";
import { Fault, hash } from "../common.ts";

export type Route = "sv" | "hk" | "sh";
type Remote = Exclude<Route, "sv">;
type Trace = (fields: Record<string, unknown>) => void;
type Health = {
  role: Remote;
  path: string;
  active: number;
  limit: number;
  mbps: number;
  cap: number;
  to_sv: number;
  from_sv: number;
  month: string;
};
type Reading = Health & { at: number; relaySince: number };
type Outcome = {
  ms: number;
  failures: number;
  until: number;
  ok: number;
  attempts: number;
};
export type Send = (
  route: Route,
  url: string,
  init: RequestInit,
) => Promise<Response>;

function address(ip: string) {
  if (
    !isIPv4(ip) ||
    ip.split(".")[0] !== "100" ||
    +ip.split(".")[1] < 64 ||
    +ip.split(".")[1] > 127
  )
    throw Error("Invalid Tailscale IPv4");
  return "http://" + ip + ":18443";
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
  readonly quota: number;
  readonly double: boolean;
  constructor(gb = 650, bidirectional = true) {
    if (!Number.isFinite(gb) || gb <= 0) throw Error("Invalid HK quota");
    this.quota = gb * 1e9;
    this.double = bidirectional;
  }
  update(role: Remote, h: Health, now = Date.now()) {
    if (
      h.role !== role ||
      ![h.active, h.limit, h.mbps, h.cap, h.to_sv, h.from_sv].every(
        (x) => Number.isFinite(x) && x >= 0,
      ) ||
      !h.limit ||
      !h.cap
    )
      throw Error("Invalid origin health");
    this.readings.set(role, {
      ...h,
      at: now,
      relaySince:
        h.path === "relay" ? this.readings.get(role)?.relaySince || now : 0,
    });
  }
  usage() {
    const bytes = this.readings.get("hk")?.to_sv ?? 0;
    return (bytes * (this.double ? 2 : 1)) / this.quota;
  }
  routes(host: string, warm = false, now = Date.now()): Route[] {
    const remote = /^v(?:26|5)-/.test(host);
    const plan: Route[] = remote ? ["hk", "sh", "sv"] : ["sv", "hk", "sh"];
    const score = (role: Route) => {
      let n = plan.indexOf(role) * 100;
      if (role !== "sv") {
        const h = this.readings.get(role);
        if (warm && (role === "sh" || this.usage() >= 0.85)) return Infinity;
        if (role === "hk" && this.usage() >= 0.95) n += 500;
        if (h) {
          if (now - h.at > 40000 || h.path === "offline" || h.active >= h.limit)
            return Infinity;
          if (h.relaySince && now - h.relaySince > 30000) return Infinity;
          if (h.path === "relay" || h.mbps >= h.cap * 0.9) n += 250;
        }
      }
      const s = this.history.get(role + ":" + host);
      if (s && s.until > now) {
        if (s.failures) n += 350 * s.failures;
        else if (s.ms > 2200) n += 150;
      }
      return n;
    };
    return plan
      .filter((r) => Number.isFinite(score(r)))
      .sort((a, b) => score(a) - score(b));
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
      failures: ok ? 0 : (fresh ? old.failures : 0) + 1,
      until: now + (ok ? 300000 : 90000),
      attempts: (old?.attempts ?? 0) + 1,
      ok: (old?.ok ?? 0) + Number(ok),
    });
  }
}

class Fleet extends Scheduler {
  agents: Record<Remote, ProxyAgent>;
  urls: Record<Remote, string>;
  constructor(hk: string, sh: string) {
    super(
      Number(process.env.MEDIA_HK_GB ?? 650),
      process.env.MEDIA_HK_BIDIRECTIONAL !== "0",
    );
    if (hk === sh || process.env.https_proxy)
      throw Error("Conflicting media nodes/proxy");
    this.urls = { hk: address(hk), sh: address(sh) };
    const agent = (uri: string) =>
      new ProxyAgent({
        uri,
        pipelining: 0,
        connections: 5,
        proxyTls: { timeout: 1500 },
        requestTls: { timeout: 3000 },
      });
    this.agents = { hk: agent(this.urls.hk), sh: agent(this.urls.sh) };
    const poll = () => {
      for (const role of ["hk", "sh"] as const) void this.poll(role);
    };
    poll();
    setInterval(poll, 12000).unref();
  }
  async poll(role: Remote) {
    const previous = this.readings.get(role);
    try {
      const r = await fetch(this.urls[role] + "/health", {
        redirect: "error",
        signal: AbortSignal.timeout(2200),
      });
      if (!r.ok) throw Error();
      this.update(role, (await r.json()) as Health);
    } catch {
      this.readings.set(role, {
        role,
        active: 0,
        limit: 1,
        mbps: 0,
        cap: 1,
        to_sv: previous?.to_sv ?? 0,
        from_sv: 0,
        month: previous?.month ?? "",
        at: Date.now(),
        path: "offline",
        relaySince: 0,
      });
    }
    const current = this.readings.get(role)!;
    const level = [95, 85, 70].find((x) => this.usage() * 100 >= x) ?? 0;
    if (
      current.path !== previous?.path ||
      (role === "hk" && level !== this.level)
    ) {
      console.info(
        JSON.stringify({
          event: "origin_health",
          role,
          path: current.path,
          limit: current.limit,
          mbps: current.mbps,
          usageWarning: level,
        }),
      );
      if (role === "hk") this.level = level;
    }
  }
  level = 0;
}
export const fleet =
  process.env.MEDIA_HK_IP || process.env.MEDIA_SH_IP
    ? new Fleet(process.env.MEDIA_HK_IP ?? "", process.env.MEDIA_SH_IP ?? "")
    : undefined;

// Only a network failure before the first payload can choose another path.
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

async function firstChunk(response: Response) {
  if (response.status !== 200 || !response.body) return response;
  const reader = response.body.getReader();
  const first = await reader.read();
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

export class Journey {
  private pinned?: Route;
  private readonly deadline: number;
  private readonly scheduler: Scheduler;
  private readonly send: Send;
  private readonly warm: boolean;
  private readonly trace: Trace;
  private readonly perTry: number;
  constructor(
    scheduler: Scheduler,
    send: Send,
    warm: boolean,
    trace: Trace,
    total = 9000,
    perTry = 3800,
  ) {
    this.scheduler = scheduler;
    this.send = send;
    this.warm = warm;
    this.trace = trace;
    this.deadline = performance.now() + total;
    this.perTry = perTry;
  }
  // A whole redirect chain uses one exit. HTTP retries and validated resumes
  // stay on the same exit even if live health scores have changed.
  async run(
    host: string,
    parent: AbortSignal,
    work: (
      send: (url: string, init: RequestInit) => Promise<Response>,
    ) => Promise<Response>,
    budget: { used: number },
    hasBackup = false,
  ) {
    if (this.pinned) {
      const route = this.pinned;
      return work((url, init) => this.send(route, url, init));
    }
    const routes = this.scheduler.routes(host, this.warm);
    for (const [index, route] of routes.entries()) {
      parent.throwIfAborted();
      const start = performance.now(),
        remaining = this.deadline - start;
      if (remaining <= 0) break;
      if (index) {
        if (budget.used >= (hasBackup ? 1 : 2)) break;
        budget.used++;
      }
      const ctrl = new AbortController();
      const timeout = setTimeout(
        () =>
          ctrl.abort(new Fault(504, "MEDIA_CONNECT_TIMEOUT", "媒体连接超时")),
        Math.min(this.perTry, remaining),
      );
      let terminal = false;
      try {
        const response = await work(async (url, init) => {
          const r = await this.send(route, url, {
            ...init,
            signal: AbortSignal.any([ctrl.signal, init.signal ?? parent]),
          });
          terminal =
            (r.status !== 200 &&
              ![301, 302, 303, 307, 308].includes(r.status)) ||
            r.headers.has("retry-after");
          return r;
        });
        const ready = await firstChunk(response);
        this.pinned = route;
        const ms = Math.round(performance.now() - start);
        if (ready.status === 200) this.scheduler.note(route, host, ms, true);
        this.trace({
          stage: "route",
          route,
          host: hash(host).slice(0, 12),
          ms,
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
        this.scheduler.note(route, host, ms, false);
        this.trace({
          stage: "route",
          route,
          host: hash(host).slice(0, 12),
          ms,
          code: ctrl.signal.aborted ? "TIMEOUT" : "NETWORK",
        });
        ctrl.abort();
      } finally {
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
