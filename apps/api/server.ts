import { homeFeed } from "./catalog/discovery.ts";
import Fastify, { type FastifyRequest } from "fastify";
import serve from "@fastify/static";
import {
  randomUUID,
  randomBytes,
  timingSafeEqual,
  createHash,
} from "node:crypto";
import { Readable } from "node:stream";
import { isIPv4 } from "node:net";
import path from "node:path";
import fs from "node:fs";
import { proxySite } from "./proxy.ts";
import { cloudflareVisitor } from "./cloudflare.ts";
import { production, type Source, type Input } from "./catalog/index.ts";
import { Store, range, type Open } from "./media/store.ts";
import { Experience } from "./media/experience.ts";
import { Diagnostics, startupTimes } from "./media/diagnostics.ts";
import { fleet } from "./media/nodes.ts";
import { Sessions } from "./media/sessions.ts";
import {
  bad,
  denied,
  Fault,
  issue,
  limited,
  number,
  unavailable,
} from "./common.ts";
const prefix = "/api/v1";
const get = (r: FastifyRequest) => (r.params as { id: string }).id;
const payload = (r: FastifyRequest) => {
  if (!r.body || typeof r.body !== "object" || Array.isArray(r.body))
    throw bad();
  return r.body as Record<string, any>;
};
type Options = {
  root?: string;
  webRoot?: string;
  source?: Source;
  open?: Open;
  secret?: string;
  publicIp?: string;
  publicPort?: number;
  siteUrl?: string;
  trustedProxies?: string;
  cloudflareHost?: string;
  limit?: number;
  log?: boolean;
};
export function server(o: Options = {}) {
  if (o.publicIp && (o.secret || !isIPv4(o.publicIp)))
    throw Error("公网模式需要独立的 IPv4 地址，不能与受邀网关共用");
  const site = o.siteUrl ? proxySite(o.siteUrl, o.trustedProxies) : undefined;
  if (site && (o.secret || o.publicIp || o.cloudflareHost))
    throw Error("SITE_URL 独立使用，不能同时启用其他入口");
  if (o.trustedProxies && !site) throw Error("TRUSTED_PROXIES 需配合 SITE_URL");
  const publicPort = o.publicPort ?? 3100;
  if (
    !Number.isInteger(publicPort) ||
    publicPort < 1 ||
    publicPort > 65535 ||
    publicPort === 443
  )
    throw Error("PUBLIC_PORT 应为有效的 HTTP 端口，443 留给 HTTPS");
  const domain = o.cloudflareHost?.trim().toLowerCase();
  if (
    domain &&
    (!o.publicIp ||
      domain.length > 253 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain))
  )
    throw Error("CLOUDFLARE_HOST 需要公网模式和不含协议、端口或路径的域名");
  const root = path.resolve(o.root || process.env.DATA_DIR || ".data");
  fs.mkdirSync(path.join(root, "identity"), { recursive: true, mode: 0o700 });
  const app = Fastify({
    logger: false,
    bodyLimit: 16384,
    genReqId: () => randomUUID(),
  });
  const source = o.source || production(undefined, undefined, root),
    store = new Store(root, o.open);
  const sessions = new Sessions(source, store);
  if (o.limit !== undefined) sessions.limit = o.limit || Infinity;
  // Share the API and media limits per visitor, independently of session IDs.
  const viewers = new WeakMap<
    FastifyRequest,
    { owner: string; rateKey: string }
  >();
  const owner = (req: FastifyRequest) => viewers.get(req)!.owner;
  const access = new Map<string, { identity: string; end: number }>();
  const buckets = new Map<string, { count: number; end: number }>();
  const apiBudget = number("API_RPM", 180);
  const budgets = {
    media: number("MEDIA_RPM", 1200),
    api: apiBudget,
    // Scrolling through posters must not exhaust the playback creation budget.
    covers: apiBudget,
    state: number("STATE_RPM", 180),
  };
  const base = path.resolve(o.webRoot || "apps/web/dist");
  const manifest = path.join(base, ".assets.json");
  const level = process.env.LOG_LEVEL || "info";
  if (!["warn", "info", "silent"].includes(level))
    throw Error("无效配置 LOG_LEVEL");
  function diskFree() {
    try {
      const disk = fs.statfsSync(store.root);
      return disk.bavail * disk.bsize;
    } catch {
      return null;
    }
  }
  const experience = new Experience();
  const intents = new WeakMap<object, string>();
  const diagnostics = new Diagnostics(fleet?.remotes);
  const log = (v: Record<string, unknown>) => {
    diagnostics.observe(v);
    if (
      o.log &&
      level !== "silent" &&
      (level === "info" ||
        v.code ||
        v.result === "failed" ||
        v.event === "unhealthy" ||
        v.event === "space-warning")
    )
      console.log(JSON.stringify({ ...v, at: new Date().toISOString() }));
  };
  store.onEvent = log;
  const firstFrames = new WeakSet();
  const firstRanges = new WeakSet();
  let errors = 0,
    limitedCount = 0,
    cpu = process.cpuUsage(),
    sampleTime = performance.now();
  let ready = true;
  const refresh = () => {
    try {
      fs.accessSync(store.root, fs.constants.R_OK | fs.constants.W_OK);
      fs.accessSync(
        path.join(root, "identity"),
        fs.constants.R_OK | fs.constants.W_OK,
      );
      const essentials = [
        "index.html",
        "hevc/player.mjs",
        "hevc/worker.mjs",
        "hevc/vendor/hevc-decode.wasm",
      ];
      for (const file of essentials) fs.accessSync(path.join(base, file));
      if (process.env.NODE_ENV === "production" || fs.existsSync(manifest)) {
        const assets = JSON.parse(fs.readFileSync(manifest, "utf8"));
        if (!essentials.every((k) => assets[k]))
          throw Error("Missing application asset");
        for (const [name, expected] of Object.entries(assets)) {
          if (
            !/^[A-Za-z0-9._/-]+$/.test(name) ||
            name.includes("..") ||
            name.startsWith("/") ||
            createHash("sha256")
              .update(fs.readFileSync(path.join(base, name)))
              .digest("hex") !== expected
          )
            throw Error("Inconsistent assets");
        }
      }
      ready = true;
    } catch {
      if (ready) log({ event: "unhealthy" });
      ready = false;
    }
  };
  refresh();
  function throttle(who: string, kind: keyof typeof budgets) {
    const k = who + ":" + kind,
      now = Date.now();
    let b = buckets.get(k);
    if (!b || now >= b.end) {
      b = { count: 0, end: now + 60000 };
      buckets.set(k, b);
    }
    if (++b.count > budgets[kind]) throw limited(b.end - now);
  }
  const interval = setInterval(() => {
    sessions.sweep();
    for (const [k, v] of buckets) if (v.end < Date.now()) buckets.delete(k);
    for (const [k, v] of access) if (v.end < Date.now()) access.delete(k);
  }, 1000).unref();
  const catalog = source.directory;
  const probe = async () => {
    if (!catalog) return;
    await catalog.monitor.probe();
    log({ event: "directory-probe", ...catalog.monitor.status });
  };
  const probing = catalog && process.env.DIRECTORY_PROBE !== "0";
  const initial = probing ? setTimeout(probe, 15000).unref() : undefined;
  const probes = probing ? setInterval(probe, 600000).unref() : undefined;
  const stats = setInterval(() => {
    refresh();
    try {
      store.shedBackground();
      store.makeRoom(0);
    } catch {
      log({ event: "space-warning" });
    }
    const now = performance.now(),
      usage = process.cpuUsage(cpu);
    let disk;
    try {
      disk = fs.statfsSync(store.root);
    } catch {}
    log({
      event: "metrics",
      recent: diagnostics.snapshot(),
      experience: experience.snapshot(),
      ready,
      cpu: Math.round((usage.user + usage.system) / (10 * (now - sampleTime))),
      memory: process.memoryUsage().rss,
      diskFree: disk ? Number(disk.bavail) * Number(disk.bsize) : null,
      errors,
      limited: limitedCount,
      active: sessions.count,
      downloads: store.load.length,
      queue: store.queue.length,
      ...store.counters,
    });
    cpu = process.cpuUsage();
    sampleTime = now;
  }, 60000).unref();
  store.onFailure = (j) => sessions.failed(j);
  app.addHook("preClose", async () => {
    ready = false;
    for (const w of sessions.warming.values()) sessions.drop(w.id);
    const end = Date.now() + 22000;
    while (store.load.some((j) => j.handles) && Date.now() < end)
      await new Promise((resolve) => setTimeout(resolve, 100));
    for (const s of sessions.active.values()) sessions.release(s);
  });
  app.addHook("onClose", async () => {
    clearTimeout(initial);
    clearInterval(probes);
    clearInterval(stats);
    clearInterval(interval);
    for (const s of sessions.active.values()) sessions.release(s);
    for (const j of store.load) j.abort.abort();
  });
  app.setErrorHandler((e: any, r, reply) => {
    errors++;
    const x =
      e instanceof Fault
        ? e
        : e.statusCode >= 400 && e.statusCode < 500
          ? bad()
          : issue(e);
    if (x.status === 429) limitedCount++;
    if (x.delay) reply.header("retry-after", Math.ceil(x.delay / 1000));
    log({
      request: r.id,
      route: r.routeOptions.url,
      code: x.code,
      status: x.status,
    });
    reply.code(x.status).send({
      errorCode: x.code,
      reason: x.message,
      requestId: r.id,
      retryable: x.status >= 500 || x.status === 429,
      retryAfterMs: x.delay,
    });
  });
  app.addHook("onRequest", async (r, reply) => {
    const address = r.url.split("?")[0];
    reply
      .header("Cache-Control", "private, no-store")
      .header("Referrer-Policy", "no-referrer")
      .header("X-Content-Type-Options", "nosniff")
      .header("X-Frame-Options", "DENY")
      .header(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'",
      )
      .header("X-Request-ID", r.id);
    let identity = "local",
      visitor: string | undefined;
    const host = r.headers.host?.toLowerCase();
    const viaCloudflare = !!domain && r.hostname.toLowerCase() === domain;
    if (address === "/health") {
      if (
        site &&
        (r.hostname !== "127.0.0.1" ||
          r.headers["x-forwarded-proto"] ||
          r.headers["x-real-ip"] ||
          r.headers["x-forwarded-for"])
      )
        throw unavailable();
      if (viaCloudflare || (o.publicIp && r.hostname === o.publicIp))
        throw unavailable();
      // The host probe arrives through Docker's loopback port mapping.
      // Public reverse proxies do not expose /health.
      if (
        r.hostname === "127.0.0.1" &&
        !o.secret &&
        !r.headers["x-real-ip"] &&
        !r.headers["x-forwarded-for"]
      )
        return;
      if (["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(r.ip)) return;
    }
    const publicTLS =
      !!site || viaCloudflare || (!!o.publicIp && host === o.publicIp);
    if (site) {
      visitor = site.visitor(r.ip, host, r.headers);
      identity = "proxy";
      reply.header("X-Robots-Tag", "noindex, nofollow");
    } else if (viaCloudflare) {
      const edge = cloudflareVisitor(r.headers);
      if (
        host !== domain &&
        host !== domain + (edge.scheme === "https" ? ":443" : ":80")
      )
        throw denied();
      if (!r.url.startsWith("/")) throw bad();
      if (edge.scheme === "http")
        return reply.redirect("https://" + domain + r.url, 308);
      identity = "cloudflare";
      visitor = edge.visitor;
      reply.header("X-Robots-Tag", "noindex, nofollow");
    } else if (
      o.publicIp &&
      (host === o.publicIp || host === o.publicIp + ":" + publicPort)
    ) {
      visitor = String(r.headers["x-real-ip"]);
      if (!isIPv4(visitor)) throw denied();
      identity = publicTLS ? "https" : "http";
    }
    if (o.secret) {
      const token = Buffer.from(String(r.headers["x-gateway"] || ""));
      const ref = Buffer.from(o.secret);
      if (token.length !== ref.length || !timingSafeEqual(token, ref))
        throw new Fault(401, "AUTH", "请通过受邀入口访问");
      identity = String(r.headers["x-viewer"] || "");
      if (!/^[\w.-]{1,64}$/.test(identity)) throw denied();
      if (address === "/internal/revoke" && r.method === "POST") {
        for (const [id, v] of access)
          if (v.identity === identity) access.delete(id);
        sessions.revoke(identity);
        return reply.code(204).send();
      }
    }
    if (!["GET", "HEAD"].includes(r.method)) {
      const expected = site
        ? site.origin
        : identity === "http" && publicPort === 80
          ? "http://" + o.publicIp
          : viaCloudflare
            ? "https://" + domain
            : (o.secret || publicTLS ? "https://" : "http://") + r.headers.host;
      if (
        r.headers.origin !== expected ||
        r.headers["sec-fetch-site"] === "cross-site"
      )
        throw denied();
    }
    const cookie = publicTLS
      ? /(?:^|; *)__Host-hg_view=([a-f0-9]{48})(?:;|$)/
      : /(?:^|; *)hg_view=([a-f0-9]{48})(?:;|$)/;
    let sid = cookie.exec(r.headers.cookie || "")?.[1] || "";
    const current = access.get(sid);
    if (
      !current ||
      current.end <= Date.now() ||
      current.identity !== identity
    ) {
      if (
        address.startsWith("/stream/") ||
        address.startsWith(prefix + "/playbacks/") ||
        !["GET", "HEAD"].includes(r.method)
      )
        throw new Fault(401, "AUTH", "请刷新页面恢复访问");
      if (access.size > 10000) throw limited();
      sid = randomBytes(24).toString("hex");
      access.set(sid, { identity, end: Date.now() + 86400000 });
      reply.header(
        "Set-Cookie",
        (publicTLS ? "__Host-hg_view=" : "hg_view=") +
          sid +
          "; HttpOnly; Path=/; SameSite=Strict" +
          (o.secret || publicTLS ? "; Secure" : ""),
      );
    } else current.end = Date.now() + 86400000;
    const rateKey = visitor ?? identity;
    viewers.set(r, { owner: identity + ":" + sid, rateKey });
    if (r.routeOptions.url?.startsWith(prefix)) {
      const state =
        r.routeOptions.url.startsWith(prefix + "/playbacks/") &&
        (r.method === "GET" || r.routeOptions.url.endsWith("/measurement"));
      const covers = r.routeOptions.url === prefix + "/images/:id";
      throttle(
        rateKey,
        covers ? "covers" : state || r.method === "DELETE" ? "state" : "api",
      );
    }
  });
  app.get("/health", async (r, reply) => {
    refresh();
    const local =
      r.hostname === "127.0.0.1" &&
      !o.secret &&
      !r.headers["x-real-ip"] &&
      !r.headers["x-forwarded-for"];
    const stats =
      local && r.headers["x-hongguo-monitor"] === "1"
        ? {
            directory: catalog && {
              ...catalog.stats,
              probe: catalog.monitor.status,
            },
            recent: diagnostics.snapshot(),
            experience: experience.snapshot(),
            active: sessions.count,
            downloads: store.load.length,
            routeDownloads: fleet?.downloads,
            routeMbps: fleet?.rates(),
            memory: process.memoryUsage.rss(),
            queue: store.queue.length,
            cache: {
              hits: store.counters.hit,
              merged: store.counters.merged,
              started: store.counters.started,
            },
            diskFree: diskFree(),
            warm: {
              ...sessions.warmStats,
              retried: store.counters.warmRetries,
            },
            pressure: store.pressure,
            origins: fleet?.status(),
            hkBudget: process.env.MEDIA_ORIGINS ? undefined : fleet?.quota,
            bidirectional: fleet?.double,
          }
        : {};
    return reply.code(ready ? 200 : 503).send({ ready, ...stats });
  });
  app.get(prefix + "/instance", async () => ({ instance: sessions.instance }));
  const home = homeFeed(async (q) => {
    const { items } = await source.list(q);
    source.keepCovers?.(items);
    return items;
  });
  app.get(prefix + "/home", async () => home());
  app.get(prefix + "/series/:id/seasons", async (r) => ({
    items: (await source.seasons?.(get(r))) ?? [],
  }));
  app.get(prefix + "/catalog", async (r) => {
    const q = r.query as Input;
    if (Object.values(q).some((v) => typeof v !== "string")) throw bad();
    return source.list(q);
  });
  app.get(prefix + "/images/:id", async (r, reply) => {
    const { type, data } = await source.image(get(r));
    // Only public, URL-keyed cover images may be reused in this browser.
    // Never cache cookies, errors, private galleries or playback responses.
    if ((o.publicIp || site) && !reply.hasHeader("set-cookie"))
      reply.header("Cache-Control", "private, max-age=300");
    return reply.type(type).send(data);
  });
  app.get(
    prefix + "/series/:id",
    async (r) => (await source.detail(get(r))).meta,
  );
  app.get(prefix + "/series/:id/episodes", async (r) => ({
    items: (await source.detail(get(r))).episodes,
    next: null,
  }));
  app.post(prefix + "/playbacks", async (r, reply) => {
    if (!ready) throw new Fault(503, "NOT_READY", "服务暂不可用");
    const who = owner(r);
    const start = performance.now();
    const body = payload(r);
    const key = experience.open(who, body.intent);
    const p = await sessions
      .start(
        who,
        body,
        r.id,
        () => !reply.raw.destroyed && access.has(who.split(":")[1]),
      )
      .catch((e) => {
        log({
          event: "open-failed",
          request: r.id,
          intentTag: key?.slice(0, 16),
          code: issue(e).code,
          ms: Math.round(performance.now() - start),
        });
        throw e;
      });
    const current = sessions.active.get(p.sessionId);
    if (key && current) intents.set(current, key);
    log({
      request: r.id,
      event: "open",
      intentTag: key?.slice(0, 16),
      jobRequest: current?.job.request,
      disposition: current?.disposition,
      ...current?.times,
      cacheHit: p.cacheHit,
      ms: Math.round(performance.now() - start),
    });
    return p;
  });
  app.post(prefix + "/experience", async (r, reply) => {
    experience.report(owner(r), payload(r));
    return reply.code(204).send();
  });
  app.post(prefix + "/playbacks/:id/measurement", async (r, reply) => {
    const s = sessions.lookup(owner(r), get(r), true),
      m = payload(r);
    if (
      !["native", "hevc.js"].includes(m.path) ||
      !Number.isSafeInteger(m.ms) ||
      m.ms < 0 ||
      m.ms > 600000
    )
      throw bad();
    if (!firstFrames.has(s)) {
      firstFrames.add(s);
      const intentKey = intents.get(s);
      const firstPresentation = experience.frame(
        intentKey,
        m.recovered === true,
      );
      s.job.presented = true;
      log({
        event: "first-frame",
        request: s.request,
        intentTag: intentKey?.slice(0, 16),
        jobRequest: s.job.request,
        replacement: firstPresentation === false,
        ...startupTimes(m),
        transition: ["auto", "manual"].includes(m.transition)
          ? m.transition
          : undefined,
        handoff: [
          "ready",
          "bytes",
          "server",
          "device",
          "unready",
          "expired",
          "rejected",
          "error",
          "resume",
        ].includes(m.handoff)
          ? m.handoff
          : undefined,
        resolution: Math.min(s.job.media.track.width, s.job.media.track.height),
        path: m.path,
        ms: m.ms,
        delivery: s.job.delivery,
        bytesOnReport: s.job.received,
        cacheHit: s.disposition === "resident" || s.disposition === "disk",
        disposition: s.disposition,
      });
    }
    return reply.code(204).send();
  });
  app.get(prefix + "/playbacks/:id", async (r) =>
    sessions.view(sessions.lookup(owner(r), get(r))),
  );
  app.post(prefix + "/playbacks/:id/heartbeat", async (r) => {
    const s = sessions.lookup(owner(r), get(r), true);
    s.expires = Date.now() + sessions.lease;
    s.rev++;
    return sessions.view(s);
  });
  app.delete(prefix + "/playbacks/:id", async (r, reply) => {
    sessions.release(sessions.lookup(owner(r), get(r)));
    return reply.code(204).send();
  });
  app.post(prefix + "/prewarm", async (r) => {
    if (!ready) throw new Fault(503, "NOT_READY", "服务暂不可用");
    return sessions.prewarm(owner(r), payload(r));
  });
  app.post(prefix + "/prewarm/:id/authorize", async (r) => {
    if (!ready) throw new Fault(503, "NOT_READY", "服务暂不可用");
    return sessions.authorize(owner(r), get(r), payload(r));
  });
  app.delete(prefix + "/prewarm/:id", async (r, reply) => {
    sessions.drop(get(r), owner(r));
    return reply.code(204).send();
  });
  app.get("/stream/:id", async (r, reply) => {
    const started = performance.now();
    const who = owner(r),
      preview = sessions.warming.has(get(r)),
      s = preview
        ? sessions.preview(who, get(r))
        : sessions.lookup(who, get(r), true),
      seq = ++s.seq;
    const cancel = new AbortController(),
      signal = AbortSignal.any([cancel.signal, s.stop.signal]);
    reply.raw.once("close", () => cancel.abort());
    const stop = () => {
      if (reply.raw.headersSent || s.state !== "failed") reply.raw.destroy();
    };
    s.stop.signal.addEventListener("abort", stop, { once: true });
    reply.raw.once("close", () =>
      s.stop.signal.removeEventListener("abort", stop),
    );
    try {
      throttle(viewers.get(r)!.rateKey, "media");
      const closed = Promise.withResolvers<never>();
      const abortRead = () => closed.reject(cancel.signal.reason);
      cancel.signal.addEventListener("abort", abortRead, { once: true });
      const reader = await Promise.race([
        s.job.ready.promise,
        closed.promise,
      ]).finally(() => cancel.signal.removeEventListener("abort", abortRead));
      signal.throwIfAborted();
      const size = reader.size;
      const etag = '"' + s.job.key + '"';
      reply.header("Accept-Ranges", "bytes").header("ETag", etag);
      let span;
      try {
        span = range(
          r.headers["if-range"] && r.headers["if-range"] !== etag
            ? undefined
            : r.headers.range,
          size,
        );
      } catch (e) {
        reply.header("Content-Range", "bytes */" + size);
        throw e;
      }
      const { start, end, status } = span;
      if (preview) {
        // Only aligned start pages and the final index pages may be read.
        const page = 256 * 1024;
        if (
          status !== 206 ||
          start % page ||
          end - start + 1 > page ||
          (start >= 4 * page &&
            start < Math.max(0, Math.ceil(size / page) - 2) * page)
        )
          throw new Fault(416, "RANGE", "候播分段超出范围");
        if (r.method === "GET")
          sessions.warmStats.previewBytes += end - start + 1;
      }
      s.waiting++;
      try {
        await store.waitReadable(s.job, reader, start, signal);
      } finally {
        s.waiting--;
      }
      if (!preview && r.method === "GET" && !firstRanges.has(s)) {
        firstRanges.add(s);
        log({
          event: "first-readable",
          request: s.request,
          jobRequest: s.job.request,
          ms: Math.round(performance.now() - started),
          status,
        });
      }
      if (status === 206)
        reply.header(
          "Content-Range",
          "bytes " + start + "-" + end + "/" + size,
        );
      reply
        .code(status)
        .header("Content-Length", end - start + 1)
        .type("video/mp4");
      if (r.method === "HEAD") return reply.send();
      const data = Readable.from(store.read(s.job, reader, start, end, signal));
      data.on("error", (e) => {
        if (!preview && !signal.aborted)
          sessions.fail(s, e, r.id, "stream", null, seq);
      });
      reply.raw.once("finish", () => {
        if (!preview && seq >= s.latest && !signal.aborted) {
          s.latest = seq;
          if (s.failure) {
            s.failure = null;
            s.rev++;
          }
        }
      });
      return reply.send(data);
    } catch (e) {
      if (cancel.signal.aborted) return;
      if (!preview && !signal.aborted)
        sessions.fail(s, e, r.id, "stream", undefined, seq);
      throw e;
    }
  });
  app.addHook("onSend", async (r, reply, body) => {
    // Never cache a new visitor cookie, errors, HTML or unversioned media.
    if (
      !o.secret &&
      reply.statusCode === 200 &&
      !reply.hasHeader("set-cookie") &&
      (r.method === "GET" || r.method === "HEAD") &&
      /^\/(?:hevc\/[0-9a-f]{20}\/(?:(?:worker|player|native)\.mjs|vendor\/hevc-decode\.wasm)|assets\/[\w-]+-[\w-]{8,}\.(?:js|css))$/.test(
        r.url,
      )
    )
      reply.header("Cache-Control", "private, max-age=31536000, immutable");
    return body;
  });
  app.get("/", async (r, reply) => reply.sendFile("index.html"));
  app.register(serve, {
    root: base,
    wildcard: true,
    cacheControl: false,
    index: false,
  });
  app.setNotFoundHandler((r, reply) => {
    if (
      r.method === "GET" &&
      /^\/(?:|search|browse|rank|history|favorites|(?:series|watch)\/[\w-]+(?:\/[\w-]+)?)$/.test(
        r.url.split("?")[0],
      )
    )
      return reply.sendFile("index.html");
    throw unavailable();
  });
  return { app, sessions, store };
}
