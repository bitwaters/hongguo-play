// SPDX-License-Identifier: GPL-3.0-only
// kid941005/hongguo-web 76b8ad490e10, server/official.mjs
// 2026-12-18: keep only Video Tab and tier parsing. The host owns the
// identity, network policy, cooldown, cache and opaque media descriptor.
"use strict";
const v5 = require("./sign/v5.cjs");
const CURRENT_APP_DEVICE = {
  aid: "8662",
  app_name: "novelread",
  version_code: "74732",
  version_name: "7.4.7.32",
  update_version_code: "74732",
  manifest_version_code: "74732",
  os: "android",
  ssmix: "a",
  channel: "update_64",
  device_platform: "android",
  device_type: "25053RT47C",
  device_brand: "Redmi",
  os_version: "16",
  os_api: "36",
  ac: "wifi",
  language: "zh",
  host_abi: "arm64-v8a",
};
const CURRENT_APP_TAB_HOSTS = [
  "api5-normal-sinfonlineb.fqnovel.com",
  "api5-normal-hl.fqnovel.com",
  "api5-normal-lf.fqnovel.com",
];
const CURRENT_APP_TAB_PATH = "/reading/bookapi/video_tab/multi_video_model/v1/";
const CURRENT_APP_TAB_UA =
  "com.phoenix.read/73932 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; " +
  "Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)";
const signPlaybackV5 = v5.signPlaybackV5;

function request(epId, identity) {
  const host = CURRENT_APP_TAB_HOSTS[0];
  const signed = signPlaybackV5({
    base: "https://" + host + CURRENT_APP_TAB_PATH,
    values: {
      ...CURRENT_APP_DEVICE,
      iid: String(identity.iid),
      cdid: String(identity.cdid || ""),
      device_id: String(identity.device_id),
      video_id: String(epId),
      video_id_type: "0",
      device_level: "1",
      need_all_video_definition: "1",
      need_mp4_align: "0",
      use_os_player: "0",
      video_platform: "1024",
      source: "0",
      from_video_id: "",
    },
    body: null,
    now: Date.now(),
  });
  return {
    url: signed.url,
    method: "get",
    headers: {
      ...signed.headers,
      "User-Agent": CURRENT_APP_TAB_UA,
      Accept: "application/json; charset=utf-8",
      "Accept-Language": "zh-CN,zh;q=0.9",
    },

    timeoutMs: 12000,
    followRedirect: false,
  };
}
function parseTabModel(text, epId) {
  const root = JSON.parse(text);
  if (!root || typeof root !== "object")
    throw new Error("video_tab 响应不是对象");
  const code = Number(
    root.code != null ? root.code : root.Code != null ? root.Code : 0,
  );
  if (code !== 0)
    throw Object.assign(new Error("Playback declined"), {
      code: "BUSINESS_REJECTED",
    });
  const data = root.data || {};
  const rows = data.video_model_data || data;
  const entry = rows && typeof rows === "object" ? rows[String(epId)] : null;
  if (!entry || typeof entry !== "object")
    throw new Error("video_tab 响应缺少本集条目");
  let model = entry.video_model;
  if (typeof model === "string") model = JSON.parse(model);
  if (!model || !Array.isArray(model.video_list) || !model.video_list.length)
    throw new Error("video_tab 没有 video_list");
  return model;
}
function codecOf(raw) {
  const s = String(raw || "").toLowerCase();
  if (/bytevc2|vvc|h266/.test(s)) return "vvc";
  if (/bytevc1|hevc|hev|hvc|h265/.test(s)) return "hevc";
  if (/avc|h264/.test(s)) return "h264";
  return "unknown";
}

function tiersOf(model) {
  const list = Array.isArray(model.video_list) ? model.video_list : [];
  const tiers = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const meta = item.video_meta || {};
    const url = String(item.main_url || item.backup_url || "").trim();
    if (!/^https?:\/\//i.test(url)) continue;
    const pixelHeight = Number(meta.vheight) || 0;
    const pixelWidth = Number(meta.vwidth) || 0;
    if (!pixelHeight) continue;
    const definition = String(meta.definition || "")
      .trim()
      .toLowerCase();
    // definition 是「1080p」这类档位名；vwidth/vheight 是竖屏像素（1080x1920）。
    // 菜单里按习惯用档位名（1080P/720P），像素尺寸单独保留。
    const matched = /^(\d{3,4})p$/.exec(definition);
    const nominal = matched ? Number(matched[1]) : pixelHeight;
    const key = nominal + "p";
    const spade =
      item.spade_a || (item.encrypt_info && item.encrypt_info.spade_a) || "";
    const codec = codecOf(meta.codec_type);
    tiers.push({
      key,
      label: nominal + "P",
      height: nominal,
      width: pixelWidth,
      pixelWidth,
      pixelHeight,
      codec,
      bitrate: Number(meta.bitrate) || 0,
      size: Number(meta.size) || 0,
      fileHash: meta.file_hash,
      url,
      backupUrl: typeof item.backup_url === "string" ? item.backup_url.trim() : "",
      descriptor: spade,
    });
  }
  // 去重（同一 definition 只留码率最高的一条），按高度降序。
  const best = new Map();
  for (const tier of tiers) {
    const prev = best.get(tier.key + tier.codec);
    if (!prev || tier.bitrate > prev.bitrate)
      best.set(tier.key + tier.codec, tier);
  }
  return Array.from(best.values()).sort((a, b) => b.height - a.height);
}

module.exports = { request, parseTabModel, tiersOf };
