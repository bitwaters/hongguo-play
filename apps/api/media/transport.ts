import { lookup } from "node:dns";
import type { LookupFunction } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import ipaddr from "ipaddr.js";
import { fleet, Journey, tunnelRequest, type RetryBudget } from "./nodes.ts";
import { Agent, EnvHttpProxyAgent } from "undici";
import { Fault, hash } from "../common.ts";

const { VOD_DOMAINS }: { VOD_DOMAINS: string[] } = createRequire(
  import.meta.url,
)("../../../packages/source/service/app-source.js");
const redirects = new Set([301, 302, 303, 307, 308]);
const overlap = 4096;
const deny = () => new Fault(424, "MEDIA_TARGET", "媒体地址未通过校验");

export function mediaTarget(input: string, base?: URL): URL {
  if (!input || input.length > 16384 || /[\\\s\x00-\x1f\x7f]/.test(input))
    throw deny();
  let u: URL;
  try {
    u = new URL(input, base);
  } catch {
    throw deny();
  }
  if (
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    u.port ||
    !/^[a-z\d.-]+$/.test(u.hostname) ||
    u.hostname.includes("..")
  )
    throw deny();
  const direct = VOD_DOMAINS.some(
    (d) => u.hostname === d || u.hostname.endsWith("." + d),
  );
  // The scheduler uses rotating single-label hosts, never accept these as
  // initial sources. Do not carry query parameters across a host change.
  const scheduled =
    base && /^[a-z0-9-]{1,63}\.(bdcgslb|vegslb)\.com$/.test(u.hostname);
  if (!direct && !scheduled) throw deny();
  u.hash = "";
  return u;
}

export function publicAddress(ip: string) {
  return ipaddr.isValid(ip) && ipaddr.process(ip).range() === "unicast";
}

// Validate the exact records passed to the socket. With CONNECT the configured
// outbound proxy performs remote DNS and must enforce its own network policy.
const publicLookup: LookupFunction = (name, opts, cb) => {
  lookup(name, { ...opts, all: true }, (err, rows) => {
    if (err) return cb(err, "", 0);
    if (!rows.length || rows.some((a) => !publicAddress(a.address)))
      return cb(
        Object.assign(Error("non-public media address"), {
          code: "ERR_MEDIA_ADDRESS",
        }),
        "",
        0,
      );
    if (opts.all) cb(null, rows);
    else cb(null, rows[0].address, rows[0].family);
  });
};
let agent: EnvHttpProxyAgent | Agent | undefined;
type Request = (url: string, options: RequestInit) => Promise<Response>;
const request: Request = (url, options) => {
  agent ??= fleet
    ? new Agent({
        connect: { lookup: publicLookup, timeout: 2500 },
      })
    : new EnvHttpProxyAgent({
        connect: { lookup: publicLookup, timeout: 10000 },
        // Reuse idle connections between episodes if the origin allows it.
        keepAliveTimeout: 150000,
        keepAliveMaxTimeout: 150000,
      });
  const init = { ...options, dispatcher: agent };
  return fetch(url, init);
};

type Trace = (fields: Record<string, unknown>) => void;
// Short-lived hints about TCP reachability, never URLs or credentials.
// Only rank the two endpoints already supplied for this same representation.
export class EndpointHistory {
  private recent = new Map<
    string,
    { score: number; until: number; samples: number; firstByteMs: number }
  >();
  private current(host: string) {
    const row = this.recent.get(host);
    return row && row.until > Date.now() ? row : undefined;
  }
  note(host: string, connected: boolean, ms?: number) {
    const prior = this.current(host);
    this.recent.delete(host);
    if (this.recent.size >= 128)
      this.recent.delete(this.recent.keys().next().value!);
    const measured = connected && ms !== undefined && Number.isFinite(ms);
    this.recent.set(host, {
      score: connected ? 1 : (prior?.score ?? 0) < 0 ? -2 : -1,
      until: Date.now() + (connected ? 300000 : 90000),
      samples: measured ? (prior?.samples ?? 0) + 1 : 0,
      firstByteMs: !measured
        ? 0
        : prior?.samples
          ? 0.65 * prior.firstByteMs + 0.35 * ms
          : ms,
    });
  }
  score(host: string) {
    return this.current(host)?.score ?? 0;
  }
  preferBackup(primary: string, backup: string) {
    const a = this.current(primary),
      b = this.current(backup);
    if ((a?.score ?? 0) !== (b?.score ?? 0))
      return (b?.score ?? 0) > (a?.score ?? 0);
    // Preserve provider order for sparse measurements and small fluctuations.
    return !!(
      a &&
      b &&
      a.samples >= 2 &&
      b.samples >= 2 &&
      a.firstByteMs - b.firstByteMs > 250
    );
  }
}
const upstreamHistory = new EndpointHistory();
type Policy = {
  request?: Request;
  warm?: boolean;
  history?: EndpointHistory;
  backupUrl?: string;
  headersMs?: number;
  firstByteMs?: number;
  stallMs?: number;
  backoffMs?: number;
  budget?: RetryBudget;
  trace?: Trace;
  representation?: (canResume: boolean) => void;
  pause?: (status: number, ms: number) => void;
};

export function retryDelay(hint: string | null, now = Date.now()) {
  const value = hint?.trim() || "";
  const ms = /^\d+$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - now;
  return Number.isSafeInteger(ms + now) && ms >= 0 ? Math.max(ms, 1000) : 60000;
}
function problem(err: unknown, signal: AbortSignal, phase: string) {
  if (signal.aborted) {
    if (signal.reason?.name === "TimeoutError")
      return new Fault(504, "MEDIA_TOTAL_TIMEOUT", "媒体传输超时");
    return signal.reason;
  }
  if (err instanceof Fault) return err;
  const e = err as { code?: string; cause?: { code?: string } };
  const code = e?.cause?.code || e?.code || "";
  if (code === "ERR_MEDIA_ADDRESS") return deny();
  if (/^EAI_|^ENOTFOUND/.test(code))
    return new Fault(502, "MEDIA_DNS", "媒体域名解析失败");
  if (/CERT|TLS|SSL|SELF_SIGNED/.test(code))
    return new Fault(502, "MEDIA_TLS", "媒体安全连接失败");
  if (/TIMEOUT|ETIMEDOUT/.test(code))
    return new Fault(504, "MEDIA_CONNECT_TIMEOUT", "媒体连接超时");
  return new Fault(
    502,
    phase === "open" ? "MEDIA_CONNECT" : "MEDIA_READ",
    "媒体连接中断",
  );
}
function strongTag(response: Response) {
  const length = Number(response.headers.get("content-length"));
  const tag = response.headers.get("etag") || "";
  return Number.isSafeInteger(length) &&
    length > 0 &&
    /^"[^"\x00-\x20\x7f]{1,256}"$/.test(tag)
    ? tag
    : "";
}
function statusFault(code: number) {
  if (code === 401 || code === 403)
    return new Fault(424, "MEDIA_DENIED", "视频服务器拒绝访问本集");
  if (code === 404 || code === 410)
    return new Fault(410, "MEDIA_EXPIRED", "视频地址已失效");
  return new Fault(502, "MEDIA_HTTP", "视频服务器未返回可用内容");
}
const discard = async (r: Response) => {
  await r.body?.cancel().catch(() => {});
};

// One job, one shared retry budget. Transient failures never call Source.resolve.
export async function download(
  url: string,
  parent: AbortSignal,
  policy: Policy = {},
): Promise<Response> {
  let initial = mediaTarget(url);
  const history =
    policy.history ?? (policy.request ? undefined : upstreamHistory);
  let alternate = policy.backupUrl;
  const supplied = initial;
  let second: URL | undefined;
  if (alternate) {
    try {
      second = mediaTarget(alternate);
    } catch {
      // Leave the original first choice intact. Recheck on actual fallback.
    }
    if (second && history?.preferBackup(initial.hostname, second.hostname)) {
      alternate = initial.href;
      initial = second;
    }
  }
  const separateHosts = !!second && second.hostname !== supplied.hostname;
  let firstConnection: "primary" | "backup" | undefined = "primary";
  const stop = new AbortController();
  const signal = AbortSignal.any([parent, stop.signal]);
  const defaultSend = policy.request ?? request,
    trace = policy.trace ?? (() => {});
  const budget = policy.budget ?? { used: 0 };
  const nodes = fleet;
  const journey =
    nodes && !policy.request
      ? new Journey(
          nodes,
          (route, url, init) => {
            if (route === "sv") return request(url, init);
            return tunnelRequest(nodes.agents[route], url, init);
          },
          !!policy.warm,
          trace,
        )
      : undefined;
  trace({
    stage: "selection",
    primaryHost: hash(supplied.hostname).slice(0, 12),
    backupHost: second && hash(second.hostname).slice(0, 12),
    choice: supplied === initial ? "primary" : "backup",
  });
  let started = performance.now();
  let delivered = 0,
    tail = Buffer.alloc(0);
  let validator = "",
    length = 0;
  async function retry(reason: string, differentHost = false) {
    if (budget.used >= 2) return false;
    signal.throwIfAborted();
    const retries = budget.used + 1;
    // Only a pre-response reset/refusal can switch to a new host. There is
    // no Retry-After to honor on a connection that received no response.
    const waitMs = (policy.backoffMs ?? (differentHost ? 250 : 1000)) * retries;
    if (journey && waitMs >= journey.remainingMs()) return false;
    budget.used = retries;
    trace({
      stage: "retry",
      attempt: retries,
      reason,
      offset: delivered,
      waitMs,
    });
    await delay(waitMs, undefined, { signal });
    return true;
  }
  async function chain(offset: number | null): Promise<Response> {
    if (!journey) return follow(offset, defaultSend);
    try {
      return await journey.run(
        initial.hostname,
        signal,
        (send, attempt) => follow(offset, send, attempt),
        budget,
        !!alternate && alternate !== initial.href,
        separateHosts &&
          offset === null &&
          ((firstConnection === "primary" && budget.used === 0) ||
            (firstConnection === "backup" && budget.used === 1)),
      );
    } catch (e) {
      if (
        e instanceof Fault &&
        e.code === "MEDIA_ENDPOINTS_FAILED" &&
        offset === null
      ) {
        history?.note(initial.hostname, false);
        if (alternate && alternate !== initial.href && budget.used < 2) {
          const next = mediaTarget(alternate);
          alternate = undefined;
          budget.used++;
          initial = next;
          firstConnection = "backup";
          return chain(null);
        }
      }
      throw problem(e, signal, "open");
    }
  }
  async function follow(
    offset: number | null,
    send: Request,
    attempt?: { route: string; attempt: number },
  ): Promise<Response> {
    let u = initial;
    if (offset === null) started = performance.now();
    const visited = new Set<string>();
    for (let hop = 0; hop <= 3; hop++) {
      signal.throwIfAborted();
      if (visited.has(u.href))
        throw new Fault(424, "MEDIA_REDIRECT_LOOP", "媒体地址循环跳转");
      visited.add(u.href);
      const headers: Record<string, string> = {
        "User-Agent": "Mozilla/5.0",
        "Accept-Encoding": "identity",
      };
      if (offset !== null) {
        headers.Range = "bytes=" + offset + "-";
        headers["If-Range"] = validator;
      }
      const deadline = new AbortController();
      const timeout = new Fault(504, "MEDIA_HEADERS_TIMEOUT", "媒体响应头超时");
      const timer = setTimeout(
        () => deadline.abort(timeout),
        policy.headersMs ?? 20000,
      );
      const start = performance.now();
      const fields = {
        stage: "headers",
        ...attempt,
        hop,
        host: hash(u.hostname).slice(0, 12),
        offset,
      };
      let r: Response;
      // Cleared before dispatch so redirects, resumes and HTTP retries never
      // switch endpoints or invalidate the source after receiving a response.
      const endpoint = firstConnection;
      firstConnection = undefined;
      try {
        r = await send(u.href, {
          method: "GET",
          headers,
          redirect: "manual",
          credentials: "omit",
          signal: AbortSignal.any([signal, deadline.signal]),
        });
      } catch (e) {
        const f = problem(deadline.signal.reason ?? e, signal, "open");
        const err = e as { cause?: { code?: string }; code?: string } | null;
        const cause = err?.cause?.code ?? err?.code;
        trace({
          ...fields,
          ms: Math.round(performance.now() - start),
          code: f instanceof Fault ? f.code : "CANCELLED",
          connection:
            cause === "ECONNRESET" || cause === "ECONNREFUSED"
              ? cause
              : undefined,
        });
        if (journey) throw e;
        if (
          endpoint &&
          !signal.aborted &&
          !deadline.signal.aborted &&
          f instanceof Fault &&
          f.code === "MEDIA_CONNECT" &&
          (cause === "ECONNRESET" || cause === "ECONNREFUSED")
        ) {
          history?.note(u.hostname, false);
          if (endpoint === "backup") {
            // Temporary unavailability is distinct from a bad gateway.
            // Send a concrete delay so the edge can preserve the API error.
            throw new Fault(
              503,
              "MEDIA_ENDPOINTS_FAILED",
              "主备媒体连接均失败",
              2000,
            );
          }
          if (alternate) {
            const backup = mediaTarget(alternate);
            // A fresh failure plus two recent transport failures on the other
            // host: let the player spend its next retry refreshing the source.
            // Never skip an untried host or treat HTTP responses as outages.
            if (
              budget.used < 2 &&
              backup.hostname !== u.hostname &&
              history?.score(backup.hostname) === -2
            )
              throw new Fault(
                503,
                "MEDIA_BACKUP_COOLDOWN",
                "备用媒体连接近期连续失败",
                (budget.used + 1) * 1000,
              );
            if (
              backup.href !== initial.href &&
              (await retry("MEDIA_BACKUP", backup.hostname !== u.hostname))
            ) {
              initial = backup;
              firstConnection = "backup";
              return chain(null);
            }
          }
          throw new Fault(503, "MEDIA_CONNECT", "媒体连接暂时中断", 2000);
        }
        throw f;
      } finally {
        clearTimeout(timer);
      }
      trace({
        ...fields,
        status: r.status,
        resumable: r.status === 200 ? !!strongTag(r) : undefined,
        ms: Math.round(performance.now() - start),
      });
      const hint = r.headers.get("retry-after");
      if (
        r.status === 429 ||
        (hint && (r.status === 503 || redirects.has(r.status)))
      ) {
        await discard(r);
        const ms = retryDelay(hint),
          status = r.status === 429 ? 429 : 503;
        policy.pause?.(status, ms);
        throw new Fault(status, "MEDIA_WAIT", "视频服务器暂不可用", ms);
      }
      if (!redirects.has(r.status)) return r;
      const location = r.headers.get("location");
      await discard(r);
      if (!location || hop === 3)
        throw new Fault(424, "MEDIA_REDIRECT", "媒体跳转缺少地址或超过上限");
      u = mediaTarget(location, u);
    }
    throw deny();
  }
  async function open(offset: number | null) {
    for (;;) {
      const r = await chain(offset);
      if (r.status === 503) {
        await discard(r);
        if (await retry("HTTP_503")) continue;
        throw statusFault(503);
      }
      if (r.status !== 200 && r.status !== 206) {
        await discard(r);
        throw statusFault(r.status);
      }
      const encoding = r.headers.get("content-encoding") || "identity";
      if (
        !r.body ||
        r.headers.get("content-length") === "0" ||
        encoding.toLowerCase() !== "identity"
      ) {
        await discard(r);
        throw new Fault(502, "MEDIA_BODY", "媒体响应正文异常");
      }
      if (offset === null) {
        if (r.status !== 200) {
          await discard(r);
          throw statusFault(r.status);
        }
      } else {
        const range = r.headers.get("content-range");
        if (
          r.status !== 206 ||
          r.headers.get("etag") !== validator ||
          range !== "bytes " + offset + "-" + (length - 1) + "/" + length ||
          Number(r.headers.get("content-length")) !== length - offset
        ) {
          await discard(r);
          throw new Fault(
            424,
            "MEDIA_RESUME_MISMATCH",
            "媒体版本或范围发生变化",
          );
        }
      }
      return r;
    }
  }
  const finish = () => {
    journey?.finish();
    signal.removeEventListener("abort", finish);
  };
  signal.addEventListener("abort", finish, { once: true });
  const response = await open(null).catch((error) => {
    finish();
    throw error;
  });
  validator = strongTag(response);
  const size = Number(response.headers.get("content-length"));
  if (Number.isSafeInteger(size) && size > 0) length = size;
  policy.representation?.(!!validator);
  let reader = response.body!.getReader();
  let check = Buffer.alloc(0);
  async function next() {
    const first = delivered === 0;
    const ms = first
      ? (policy.firstByteMs ?? 15000)
      : (policy.stallMs ?? 15000);
    const fault = new Fault(
      504,
      first ? "MEDIA_FIRST_TIMEOUT" : "MEDIA_STALL",
      first ? "媒体首字节超时" : "媒体读取停滞",
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(fault), ms);
    });
    try {
      return await Promise.race([reader.read(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
  // Verify a small overlap before exposing resumed bytes to the MP4 parser.
  // Weak validators, changed representations and full-body range fallbacks
  // must never be spliced into a file that has already been published.
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          signal.throwIfAborted();
          let result: ReadableStreamReadResult<Uint8Array>;
          try {
            result = await next();
            signal.throwIfAborted();
            if (
              result.done &&
              ((length && delivered !== length) || check.length)
            )
              throw new Fault(502, "MEDIA_SHORT", "媒体传输不完整");
          } catch (e) {
            const f = problem(e, signal, "read");
            if (!signal.aborted) journey?.interrupted(initial.hostname);
            void reader.cancel().catch(() => {});
            if (
              signal.aborted ||
              !validator ||
              delivered >= length ||
              !(await retry(f.code))
            )
              throw f;
            check = tail;
            const resumed = await open(delivered - tail.length);
            reader = resumed.body!.getReader();
            continue;
          }
          if (result.done) {
            finish();
            controller.close();
            return;
          }
          let chunk = result.value;
          if (check.length) {
            const n = Math.min(chunk.byteLength, check.length);
            if (!check.subarray(0, n).equals(chunk.subarray(0, n)))
              throw new Fault(
                424,
                "MEDIA_RESUME_MISMATCH",
                "媒体接续内容不一致",
              );
            check = check.subarray(n);
            chunk = chunk.subarray(n);
          }
          if (!chunk.length) continue;
          if (length && delivered + chunk.length > length)
            throw new Fault(424, "MEDIA_LENGTH", "媒体长度不一致");
          // Credit the supplied URL only after an actual payload, including
          // any validated redirects. Never promote the temporary final host.
          if (!delivered && !signal.aborted) {
            const ms = Math.round(performance.now() - started);
            history?.note(initial.hostname, true, ms);
            trace({
              stage: "first-byte",
              host: hash(initial.hostname).slice(0, 12),
              ms,
            });
          }
          if (validator)
            tail =
              chunk.length >= overlap
                ? Buffer.from(chunk.subarray(-overlap))
                : Buffer.concat([tail, chunk]).subarray(-overlap);
          journey?.payload(initial.hostname, chunk.length);
          delivered += chunk.length;
          controller.enqueue(chunk);
          return;
        }
      } catch (e) {
        const fault = problem(e, signal, "read");
        stop.abort();
        void reader.cancel().catch(() => {});
        controller.error(fault);
      }
    },
    cancel() {
      stop.abort();
      return reader.cancel().catch(() => {});
    },
  });
  return new Response(stream, { headers: response.headers, status: 200 });
}
