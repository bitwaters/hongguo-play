import { createRequire } from "node:module";
import { Fault, hash } from "../common.ts";

const require = createRequire(import.meta.url);
const tab = require("../../../packages/source/kid/tab.cjs");
const device = require("../../../packages/source/service/playback-device.js");
const http = require("../../../packages/source/util/http.js");
const guard = require("../../../packages/source/service/upstream-guard.js");

type Tier = {
  codec: string;
  pixelWidth: number;
  pixelHeight: number;
  key: string;
  size: number;
  fileHash?: unknown;
  bitrate: number;
  url: string;
  backupUrl?: string;
  descriptor: string;
};
export function parseTracks(text: string, id: string) {
  const policy = require("../../../packages/source/service/app-source.js");
  const model = tab.parseTabModel(text, id);
  const tiers: Tier[] = tab.tiersOf(model);
  const rows = tiers.flatMap((t) => {
    if (
      !["h264", "hevc"].includes(t.codec) ||
      ![t.pixelWidth, t.pixelHeight].every(
        (n) => Number.isSafeInteger(n) && n > 0 && n <= 16384,
      )
    )
      return [];
    let url: string;
    try {
      url = policy.checkedUrl(policy.cleanUrl(t.url), policy.VOD_DOMAINS);
    } catch {
      return [];
    }
    let backupUrl: string | undefined;
    if (t.backupUrl) {
      try {
        const backup = policy.checkedUrl(
          policy.cleanUrl(t.backupUrl),
          policy.VOD_DOMAINS,
        );
        if (backup !== url) backupUrl = backup;
      } catch {
        // An invalid optional endpoint must not discard a usable track.
      }
    }
    // A playback URL is temporary. Only reuse a file across URL rotations
    // when the provider also identifies this exact representation.
    const size = Number.isSafeInteger(t.size) && t.size > 0 ? t.size : null;
    const fingerprint =
      size &&
      typeof t.fileHash === "string" &&
      /^(?:[a-f\d]{32}|[a-f\d]{64})$/i.test(t.fileHash) &&
      !/^0+$/.test(t.fileHash)
        ? t.fileHash.toLowerCase()
        : null;
    return [
      {
        codec: t.codec,
        width: t.pixelWidth,
        height: t.pixelHeight,
        definition: t.key,
        size,
        bitrate: Number.isFinite(t.bitrate) && t.bitrate > 0 ? t.bitrate : null,
        resource: fingerprint
          ? hash(
              [
                "kid",
                fingerprint,
                size,
                t.codec,
                t.pixelWidth,
                t.pixelHeight,
              ].join(":"),
            )
          : hash(url),
        url,
        backupUrl,
        encrypt: !!t.descriptor,
        spadeA: t.descriptor,
      },
    ];
  });
  if (!rows.length)
    throw new Fault(415, "UNSUPPORTED", "当前没有可信的可播放轨道");
  return rows;
}

// One playback identity per process. Neither a media redirect nor a denial
// creates a new device. Catalog and stream caches stay in their existing layers.
export async function kidTracks(id: string) {
  if (!/^[1-9]\d{9,29}$/.test(id))
    throw new Fault(400, "BAD_INPUT", "分集编号无效");
  const state = guard.state();
  if (state.limitMs)
    throw new Fault(
      429,
      "SOURCE_LIMIT",
      "片源请求过多，请稍后重试",
      state.limitMs,
    );
  const repeated = guard.repeatDelay(id);
  if (repeated || !guard.acquire())
    throw new Fault(
      503,
      "SOURCE_COOLDOWN",
      "片源暂不可用",
      Math.max(repeated, state.openUntil - Date.now(), 1000),
    );
  try {
    const identity = await device.getPlaybackDevice();
    const r = await http
      .send({
        ...tab.request(id, identity),
        playbackPool: true,
      })
      .catch((e: NodeJS.ErrnoException) => {
        if (
          ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN"].includes(
            e.code || "",
          )
        )
          throw new Fault(503, "SOURCE_NETWORK", "播放信息连接暂时中断", 2000);
        throw e;
      });
    if (r.status === 401 || r.status === 403)
      throw new Fault(403, "SOURCE_DENIED", "该集目前无法访问");
    if (r.status === 429 || (r.status === 503 && r.header("retry-after"))) {
      const delay = guard.defer(r.header("retry-after"));
      throw new Fault(r.status, "SOURCE_LIMIT", "片源请求暂缓", delay);
    }
    if (r.status !== 200)
      throw new Fault(502, "SOURCE_HTTP", "播放信息暂时不可用");
    const text = r.text().trim();
    if (!text) {
      guard.record("video_tab", "empty");
      guard.reportEmpty(id);
      throw new Fault(
        502,
        "SOURCE_EMPTY",
        "片源没有返回可用数据",
        Math.max(guard.repeatDelay(id), guard.state().openUntil - Date.now()),
      );
    }
    const rows = parseTracks(text, id);
    guard.record("video_tab", "ok");
    guard.reportOk("video_tab", id);
    return rows;
  } catch (e: any) {
    if (e.code !== "SOURCE_EMPTY") guard.record("video_tab", "errors");
    if (e instanceof Fault) throw e;
    if (e.code === "BUSINESS_REJECTED" || [401, 403].includes(e.status))
      throw new Fault(403, "SOURCE_DENIED", "该集目前无法访问");
    if (e.status === 429)
      throw new Fault(429, "SOURCE_LIMIT", "片源请求暂缓", guard.defer(null));
    throw new Fault(502, "SOURCE_MODEL", "播放信息读取失败");
  } finally {
    guard.releaseProbe();
  }
}
