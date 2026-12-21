// Run inside the app container. Never print response bodies, addresses, headers or IDs.
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { readFile, access, constants, statfs } from "node:fs/promises";
import { randomUUID } from "node:crypto";
const args = process.argv.slice(2);
if (args.some((a) => a !== "--play")) {
  console.error("用法 ./hongguo doctor [--play]");
  process.exit(2);
}
const local = "http://127.0.0.1:3100";
const env = process.env;
const base =
  env.SITE_URL ||
  (env.CLOUDFLARE_HOST && "https://" + env.CLOUDFLARE_HOST) ||
  local;
const origin = new URL(base).origin;
let cookie = "";
function requireOK(ok) {
  if (!ok) throw Error();
}
async function check(title, hint, fn) {
  try {
    const value = await fn();
    console.log("通过", title, typeof value === "string" ? value : "");
    return value ?? true;
  } catch (e) {
    process.exitCode = 1;
    const code = e.cause?.code || e.code || e.status;
    console.error(
      "失败",
      title,
      code && /^[A-Z0-9_]{1,40}$/.test(String(code)) ? code : "",
      hint,
    );
    return false;
  }
}
async function api(path, method = "GET", body, range) {
  const url = new URL(path, origin);
  requireOK(url.origin === origin);
  const response = await fetch(url, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(20000),
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(range ? { Range: range } : {}),
      ...(method === "GET" ? {} : { Origin: origin }),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok || (range && response.status !== 206)) {
    await response.body?.cancel();
    throw Object.assign(Error(), { status: response.status });
  }
  if (!cookie) cookie = response.headers.get("set-cookie")?.split(";")[0] || "";
  return response;
}
await check("服务和静态资源", "检查镜像、数据卷和容器日志", async () => {
  const res = await fetch(local + "/health", {
    signal: AbortSignal.timeout(5000),
  });
  requireOK(res.ok && (await res.json()).ready);
});
await check("缓存与磁盘", "检查 /data 权限和 MIN_FREE_MIB", async () => {
  const root = env.DATA_DIR || "/data";
  for (const name of ["identity", "media"])
    await access(root + "/" + name, constants.R_OK | constants.W_OK);
  const disk = await statfs(root);
  const mib = Math.floor((disk.bavail * disk.bsize) / 1048576);
  requireOK(mib > Number(env.MIN_FREE_MIB ?? 256));
  return "可用 " + mib + " MiB";
});
const { upstream } = JSON.parse(
  await readFile(
    new URL("../packages/source/config.json", import.meta.url),
    "utf8",
  ),
);
const host = upstream.api_host;
await check("目录 DNS", "检查容器 DNS 和出网环境", async () => {
  await lookup(host);
});
await check(
  "目录 HTTPS",
  "检查证书链、系统时间和出口，HTTP 可达不保证目录可用",
  () =>
    new Promise((resolve, reject) => {
      const req = request(
        { hostname: host, method: "HEAD", signal: AbortSignal.timeout(9000) },
        (r) => {
          r.resume();
          resolve("HTTP " + r.statusCode);
        },
      );
      req.on("error", reject);
      req.end();
    }),
);
if (env.GATEWAY_FILE) {
  console.log("跳过受邀入口，请在浏览器中使用独立账号验证");
  if (args.includes("--play")) process.exitCode = 1;
} else {
  const via = origin !== local;
  if (!via && env.PUBLIC_IP)
    console.log("检查容器内应用，公网映射需从外网另行验证");
  const session = await check(
    via ? "域名 HTTPS 与同源会话" : "本机会话",
    "检查 DNS、证书、Host、代理来源和 Cookie",
    async () => {
      const res = await api("/api/v1/instance");
      requireOK((await res.json()).instance && cookie);
      if (via)
        requireOK(
          cookie.startsWith("__Host-hg_view=") &&
            /;\s*Secure/i.test(res.headers.get("set-cookie")),
        );
      requireOK(
        (await api("/api/v1/prewarm/" + randomUUID(), "DELETE")).status === 204,
      );
    },
  );
  if (session && args.includes("--play")) {
    const show = await check(
      "目录查询",
      "检查目录接口与上游可用性",
      async () => {
        const items = (
          await (await api("/api/v1/catalog?limit=6&cursor=0")).json()
        ).items;
        requireOK(items?.[0]?.id);
        return items[0];
      },
    );
    const episode =
      show &&
      (await check("分集", "没有可用分集或目录异常", async () => {
        const data = await (
          await api(
            "/api/v1/series/" + encodeURIComponent(show.id) + "/episodes",
          )
        ).json();
        const ep = data.items.find((e) => e.available);
        requireOK(ep?.id);
        return ep;
      }));
    const playback =
      episode &&
      (await check(
        "取源与播放会话",
        "核对取源、授权、配额和错误码",
        async () => {
          const res = await api("/api/v1/playbacks", "POST", {
            seriesId: show.id,
            episodeId: episode.id,
            quality: 0,
            ability: { h264: true, hevc: false, soft: true, samples: [] },
          });
          const p = await res.json();
          requireOK(p.sessionId && p.path);
          return p;
        },
      ));
    if (playback) {
      try {
        await check(
          "媒体 Range 206",
          "核对媒体出口、代理分段和缓存空间",
          async () => {
            const r = await api(
              playback.path,
              "GET",
              undefined,
              "bytes=0-1023",
            );
            if (
              !/^bytes 0-1023\/[0-9]+$/.test(
                r.headers.get("content-range") || "",
              )
            ) {
              await r.body?.cancel();
              throw Error();
            }
            requireOK((await r.arrayBuffer()).byteLength === 1024);
            return playback.cacheHit
              ? "缓存命中，未验证新下载"
              : "新请求首段可读";
          },
        );
      } finally {
        await check("关闭诊断会话", "检查服务状态和租约回收", async () => {
          await api(
            "/api/v1/playbacks/" + encodeURIComponent(playback.sessionId),
            "DELETE",
          );
        });
      }
    }
  } else if (!args.includes("--play"))
    console.log("未取源。用 --play 检查真实目录与播放首段，可能产生整集流量。");
}
