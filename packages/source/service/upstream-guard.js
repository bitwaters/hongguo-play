'use strict';
/**
 * 上游取流熔断与日志节流。
 *
 * 每条通道独立统计，整次取源全部为空才计一次全局失败。单凭空响应无法判断
 * 是否来自网络中间层、平台策略或会话失效。收到明确等待指示时
 * 单独限流，不借用空响应的缓存降级逻辑。
 *
 * 状态是进程级的（Node 单线程，无需加锁）。计时只用时间戳，不挂定时器，
 * 避免进程被长期运行的 timer 拖住无法退出。
 */
const Log = require('../util/log');

/** 连续多少次取源全部为空后进入熔断。 */
const FAIL_THRESHOLD = 3;

/** 首次熔断的冷却时长（毫秒）。 */
const BASE_COOLDOWN_MS = 30 * 1000;

/** 退避上限：反复熔断时冷却时间翻倍，但不超过 5 分钟。 */
const MAX_COOLDOWN_MS = 5 * 60 * 1000;

/** 同类告警的最小间隔（毫秒），间隔内的失败只计数不输出。 */
const WARN_INTERVAL_MS = 60 * 1000;

/** 同一设备身份的最短换新间隔（毫秒），避免失败时反复打注册接口。 */
const ROTATE_INTERVAL_MS = 60 * 1000;

// 共用一个进程级播放身份。并发同集由目录层合并，短暂保留失败以覆盖
// 刚结束的预热和紧接着的播放。其他集不受这个去重窗口影响。
const REPEAT_MS = 5000;
const failedUntil = new Map();
let preferred = 'video_tab';
let probe = preferred;
function freshStats() {
  return { ok: 0, empty: 0, errors: 0 };
}
const routes = { video_tab: freshStats(), single: freshStats(), legacy: freshStats() };

function other(route) {
  return route === 'video_tab' ? 'single' : 'video_tab';
}

function plan() {
  return consecutive ? [probe] : [preferred, other(preferred), 'legacy'];
}

function record(route, outcome) {
  routes[route][outcome]++;
}

function repeatDelay(vid) {
  return Math.max(0, (failedUntil.get(String(vid)) || 0) - Date.now());
}

/** 当前连续全空的操作数，成功后清零。 */
let consecutive = 0;

/** 熔断截止时间戳；0 表示未熔断。 */
let openUntil = 0;
let limitedUntil = 0;

// Honor both delta-seconds and HTTP dates. Never shorten a server-directed pause.
function defer(value) {
  const now = Date.now();
  const raw = String(value || '').trim();
  const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now;
  const delay = Number.isSafeInteger(now + ms) && ms > 0 ? ms : 60000;
  limitedUntil = Math.max(limitedUntil, now + delay, openUntil);
  return limitedUntil - now;
}

/** 下一次熔断的冷却时长，成功后退回 BASE_COOLDOWN_MS。 */
let cooldownMs = BASE_COOLDOWN_MS;

/** 本次熔断实际使用的冷却时长（毫秒），仅用于恢复日志。 */
let openMs = 0;

/** 本进程累计熔断次数，仅用于日志里的「第 N 次」。 */
let trips = 0;

/** 半开状态下是否已有探测请求在路上（冷却结束只放一个）。 */
let probing = false;

/** 上次告警时间戳；0 表示本进程还没告警过。 */
let warnAt = 0;

/** 自上次告警以来被压掉的条数。 */
let suppressed = 0;

/** 上一次被换掉的设备身份与时间，用于限制换新频率。 */
let lastRotateId = '';
let lastRotateAt = 0;

/**
 * 申请一次上游请求许可。
 * @returns {boolean} true 允许；false 表示熔断中，调用方应直接快速失败
 */
function acquire() {
  const t = Date.now();
  if (t < openUntil || t < limitedUntil) return false;
  // 冷却已过：进入半开，只放行一个探测，避免恢复瞬间被并发请求打满
  if (openUntil !== 0) {
    if (probing) return false;
    probing = true;
  }
  return true;
}

/**
 * 释放探测位（不影响熔断状态）。
 *
 * 为什么必须有它：半开探测可能以「既不是成功、也不是空响应」结束 ——
 * HTTP 403/429、超时、设备注册失败都会直接抛错，调用方既不会 reportOk
 * 也不会 reportEmpty。若不复位 probing，此后 acquire() 永远返回 false，
 * 整个进程再也取不到流，只能重启。调用方（app-source）在所有失败分支
 * 都调用本函数；成功与空响应路径分别由 reportOk / reportEmpty 复位。
 */
function releaseProbe() {
  probing = false;
}

/** 上报一次成功：退出熔断、清零计数，恢复时打一条 INFO。 */
function reportOk(route, vid) {
  if (route === 'video_tab' || route === 'single') preferred = route;
  probe = preferred;
  failedUntil.delete(String(vid));
  if (openUntil !== 0) {
    Log.info('上游取流已恢复（连续 ' + consecutive + ' 次取源全空后，'
      + '熔断 ' + Math.round(openMs / 1000) + ' 秒）');
  }
  consecutive = 0;
  openUntil = 0;
  cooldownMs = BASE_COOLDOWN_MS;
  openMs = 0;
  probing = false;
  suppressed = 0;
  warnAt = 0;
}

/**
 * 一次操作所有获准的通道均为空。单探测失败后切换下次探测方向。
 * 达到阈值即熔断；若本次是半开探测失败，则按退避翻倍下一次的冷却时长。
 */
function reportEmpty(vid) {
  const t = Date.now();
  for (const [key, until] of failedUntil) {
    if (until <= t) failedUntil.delete(key);
  }
  failedUntil.set(String(vid), t + REPEAT_MS);
  probe = consecutive ? other(probe) : preferred;
  consecutive += 1;
  probing = false;
  if (consecutive < FAIL_THRESHOLD) return;
  if (t < openUntil) return;          // 已在冷却中，不重复延时
  openMs = cooldownMs;
  openUntil = t + openMs;
  cooldownMs = Math.min(cooldownMs * 2, MAX_COOLDOWN_MS);
  trips += 1;
  // 状态变化单独报一条：逐条失败已被 warn() 节流，不说明白用户会以为只是某集坏了
  Log.warn('上游取流连续 ' + consecutive + ' 次取源全空，暂停取流 '
    + Math.round(openMs / 1000) + ' 秒（第 ' + trips + ' 次熔断）；'
    + '期间请求直接失败，不再占用上游');
}

/**
 * 输出一条可节流的告警。
 * 首条、或距上次告警超过 WARN_INTERVAL_MS 时真正输出，并附上这期间被
 * 压掉的条数；其余情况只计数。
 * @param {string} msg 告警正文
 * @returns {boolean} 是否真的输出了
 */
function warn(msg) {
  const t = Date.now();
  if (warnAt === 0 || t - warnAt >= WARN_INTERVAL_MS) {
    const tail = suppressed > 0
      ? '（过去 ' + Math.round(WARN_INTERVAL_MS / 1000) + ' 秒内另有 '
        + suppressed + ' 次同类失败未逐条输出）'
      : '';
    Log.warn(msg + tail);
    warnAt = t;
    suppressed = 0;
    return true;
  }
  suppressed += 1;
  return false;
}

/**
 * 是否该为这次取源全空换一个新的设备身份。
 * 同一身份 ROTATE_INTERVAL_MS 内只换一次：换身份对当前这轮限流无效（实测），
 * 而每次失败都重新注册会连着打注册接口，反而更像异常客户端。
 * @param {string} deviceId 刚被拒绝的设备身份
 */
function shouldRotateDevice(deviceId) {
  const id = deviceId === undefined || deviceId === null ? '' : String(deviceId);
  const t = Date.now();
  if (id === lastRotateId && t - lastRotateAt < ROTATE_INTERVAL_MS) return false;
  lastRotateId = id;
  lastRotateAt = t;
  return true;
}

/** 熔断中的提示文案（带剩余秒数），给调用方抛错用。 */
function blockedMessage() {
  const left = Math.max(0, Math.ceil((openUntil - Date.now()) / 1000));
  return '上游播放接口连续 ' + consecutive + ' 次取源全空，已暂停请求 ' + left
    + ' 秒后再试';
}

/** 当前状态快照，供诊断与自检使用。 */
function state() {
  return {
    preferred,
    probe,
    routes: {
      video_tab: { ...routes.video_tab }, single: { ...routes.single }, legacy: { ...routes.legacy },
    },
    consecutive,
    openUntil,
    limitMs: Math.max(0, limitedUntil - Date.now()),
    cooldownMs,
    probing,
    suppressed,
    trips,
    open: openUntil !== 0 && Date.now() < openUntil,
  };
}

/** 清空全部状态，仅测试使用。 */
function reset() {
  preferred = probe = 'video_tab';
  failedUntil.clear();
  for (const route of Object.keys(routes)) routes[route] = freshStats();
  limitedUntil = 0;
  consecutive = 0;
  openUntil = 0;
  cooldownMs = BASE_COOLDOWN_MS;
  openMs = 0;
  trips = 0;
  probing = false;
  warnAt = 0;
  suppressed = 0;
  lastRotateId = '';
  lastRotateAt = 0;
}

module.exports = {
  plan, record, repeatDelay, acquire, defer, releaseProbe, reportOk, reportEmpty, warn, shouldRotateDevice, blockedMessage,
  state, reset,
};
