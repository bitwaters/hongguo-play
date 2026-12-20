// Offline only. Do not copy original messages, headers, IDs or URLs into reports.
import { createInterface } from "node:readline";

const counts = () => Object.create(null);
const increment = (obj, key) => (obj[key] = (obj[key] ?? 0) + 1);
const report = {
  opens: counts(),
  playbackErrors: counts(),
  mediaHeaders: counts(),
  hostGroups: counts(),
  v11Choice: counts(),
  downloads: counts(),
  firstFrames: counts(),
  invalidLines: 0,
};
const cache = (e) =>
  e.cacheHit === true ? "hit" : e.cacheHit === false ? "miss" : "unknown";
const errors = new Set([
  "SOURCE_EMPTY",
  "SOURCE_COOLDOWN",
  "SOURCE_DENIED",
  "SOURCE_LIMIT",
  "SOURCE_MODEL",
  "SOURCE_HTTP",
  "SOURCE_NETWORK",
  "RATE_LIMITED",
  "NO_SLOT",
  "UNSUPPORTED",
  "NO_SPACE",
  "MEDIA_CONNECT",
  "MEDIA_ENDPOINTS_FAILED",
  "MEDIA_BACKUP_COOLDOWN",
  "MEDIA_DNS",
  "MEDIA_TLS",
  "MEDIA_CONNECT_TIMEOUT",
  "MEDIA_HEADERS_TIMEOUT",
  "MEDIA_SLOW_START",
  "MEDIA_READ",
  "MEDIA_EXPIRED",
  "MEDIA_CHANGED",
  "MEDIA_WAIT",
  "MEDIA_DENIED",
  "MEDIA_HTTP",
  "CANCELLED",
]);
const reason = (code) => (errors.has(code) ? code : "other");
function header(e) {
  if (Number.isInteger(e.status) && e.status >= 100 && e.status <= 599)
    return "http" + e.status;
  if (["ECONNREFUSED", "ECONNRESET"].includes(e.connection))
    return e.connection;
  return reason(e.code);
}

for await (const line of createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
})) {
  if (!line.trim()) continue;
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    report.invalidLines++;
    continue;
  }
  if (!e || typeof e !== "object" || Array.isArray(e)) {
    report.invalidLines++;
    continue;
  }
  if (e.event === "open") increment(report.opens, cache(e));
  else if (e.event === "first-frame") increment(report.firstFrames, cache(e));
  else if (!e.event && e.route === "/api/v1/playbacks" && e.code)
    increment(report.playbackErrors, reason(e.code));
  else if (e.event === "source") {
    const result = ["complete", "cancelled"].includes(e.result)
      ? e.result
      : "failed:" + reason(e.errorCode);
    increment(report.downloads, result);
  } else if (e.event === "media_request" && e.stage === "headers") {
    if (["primary", "promoted", "deferred", "absent"].includes(e.v11))
      increment(report.v11Choice, e.v11);
    const category = header(e);
    increment(report.mediaHeaders, category);
    // Only the existing truncated host digest can be included. Cap cardinality.
    const key =
      typeof e.host === "string" &&
      /^[a-f0-9]{12}$/.test(e.host) &&
      (report.hostGroups[e.host] || Object.keys(report.hostGroups).length < 128)
        ? e.host
        : "other";
    increment((report.hostGroups[key] ??= counts()), category);
  }
}
console.log(JSON.stringify(report, null, 2));
