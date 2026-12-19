import https from "node:https";
import http from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHash, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { validViewer } from "./access.mjs";
const derive = promisify(scrypt);
const allowed = [
  "accept",
  "accept-encoding",
  "content-type",
  "content-length",
  "cookie",
  "if-none-match",
  "if-range",
  "origin",
  "range",
  "sec-fetch-site",
  "host",
];
export function gateway({ dir, secret, host = "app", port = 3100 }) {
  if (!secret || secret.length < 32) throw Error("入口密钥无效");
  const read = (file) => readFileSync(dir + "/" + file, "utf8");
  const ongoing = new Map(),
    verified = new Map(),
    failures = new Map(),
    pending = new Set(),
    sending = new Set();
  let db = new Map(),
    last,
    working = 0;
  function revoke(user) {
    if (sending.has(user)) return;
    sending.add(user);
    const req = http.request(
      {
        host,
        port,
        method: "POST",
        path: "/internal/revoke",
        headers: { "x-viewer": user, "x-gateway": secret },
      },
      (res) => {
        res.resume();
        if (res.statusCode === 204) pending.delete(user);
      },
    );
    req.on("error", () => {}).once("close", () => sending.delete(user));
    req.setTimeout(2000, () => req.destroy());
    req.end();
  }
  function refresh() {
    let contents = "",
      updated = new Map();
    try {
      contents = read("users.json");
      if (contents === last) return;
      updated = new Map(Object.entries(JSON.parse(contents)));
      for (const [uid, v] of updated)
        if (
          !validViewer(uid) ||
          typeof v !== "string" ||
          !/^([a-f0-9]{32}):([a-f0-9]{64})$/.test(v)
        )
          throw Error();
    } catch {
      updated = new Map();
      contents = "";
    }
    last = contents;
    for (const [user, entry] of db)
      if (updated.get(user) !== entry) {
        verified.delete(user);
        pending.add(user);
        for (const r of ongoing.get(user) || []) r.destroy();
        revoke(user);
      }
    db = updated;
  }
  refresh();
  const timer = setInterval(() => {
    refresh();
    for (const u of pending) revoke(u);
    for (const [ip, f] of failures)
      if (f.until <= Date.now()) failures.delete(ip);
  }, 250).unref();
  const server = https.createServer(
    {
      key: read("key.pem"),
      cert: read("cert.pem"),
      minVersion: "TLSv1.2",
      headersTimeout: 10000,
      requestTimeout: 30000,
    },
    async (req, res) => {
      const reject = (status) => {
        if (status === 401)
          res.setHeader(
            "WWW-Authenticate",
            'Basic realm="Desktop", charset="UTF-8"',
          );
        if (status === 429) res.setHeader("Retry-After", "60");
        res.writeHead(status, { "Cache-Control": "no-store" }).end();
      };
      const pathname = req.url.split("?")[0];
      if (
        !/^\/(?:$|(?:api\/v1|assets|hevc|stream|series|watch)\/[a-zA-Z0-9_./-]+$|(?:search|browse|history|favorites|rank|favicon\.svg)$)/.test(
          pathname,
        ) ||
        pathname.includes("..")
      )
        return reject(404);
      if (!["GET", "HEAD", "POST", "DELETE"].includes(req.method))
        return reject(405);
      refresh();
      const auth = req.headers.authorization || "",
        ip = req.socket.remoteAddress;
      if (!auth.startsWith("Basic ")) return reject(401);
      const [user, password, more] = Buffer.from(auth.slice(6), "base64")
        .toString()
        .split(":");
      const record = db.get(user);
      const fingerprint = createHash("sha256").update(auth).digest("hex");
      if (!record || pending.has(user) || verified.get(user) !== fingerprint) {
        const bucket = failures.get(ip) || {
          count: 0,
          until: Date.now() + 60000,
        };
        if (bucket.count >= 20 || working >= 8) return reject(429);
        let ok = false;
        if (record && password && !more && !pending.has(user)) {
          const [salt, value] = record.split(":");
          working++;
          try {
            ok = timingSafeEqual(
              await derive(password, salt, 32),
              Buffer.from(value, "hex"),
            );
          } catch {
          } finally {
            working--;
          }
        }
        refresh();
        if (!ok || db.get(user) !== record || pending.has(user)) {
          bucket.count++;
          failures.set(ip, bucket);
          return reject(401);
        }
        verified.set(user, fingerprint);
      }
      if (res.destroyed) return;
      const headers = { "x-gateway": secret, "x-viewer": user };
      for (const key of allowed)
        if (req.headers[key] !== undefined) headers[key] = req.headers[key];
      const clients = ongoing.get(user) || new Set();
      ongoing.set(user, clients);
      clients.add(res);
      const upstream = http.request(
        { method: req.method, path: req.url, host, port, headers },
        (r) => {
          if (res.destroyed) {
            r.destroy();
            return;
          }
          const h = { ...r.headers };
          for (const k of [
            "connection",
            "keep-alive",
            "transfer-encoding",
            "upgrade",
            "proxy-authenticate",
          ])
            delete h[k];
          res.writeHead(r.statusCode, h);
          r.on("error", () => res.destroy()).pipe(res);
        },
      );
      upstream.on("error", () => {
        if (!res.destroyed) {
          if (res.headersSent) res.destroy();
          else reject(502);
        }
      });
      upstream.setTimeout(135000, () => upstream.destroy());
      res.once("close", () => {
        clients.delete(res);
        if (!clients.size) ongoing.delete(user);
        upstream.destroy();
      });
      req.on("error", () => upstream.destroy()).pipe(upstream);
    },
  );
  server.on("close", () => clearInterval(timer));
  return server;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = gateway({
    dir: "/run/tls",
    secret: readFileSync("/run/bridge/key", "utf8").trim(),
  });
  server.listen(3443, "0.0.0.0");
  process.once("SIGTERM", () => server.close());
}
