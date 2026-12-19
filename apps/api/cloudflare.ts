import { BlockList, isIP } from "node:net";
import type { IncomingHttpHeaders } from "node:http";
import { denied } from "./common.ts";

// Cloudflare's published origin-facing networks, not visitor addresses.
// https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6
const edges = new BlockList();
for (const cidr of [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
]) {
  const [ip, prefix] = cidr.split("/");
  edges.addSubnet(ip, Number(prefix), isIP(ip) === 6 ? "ipv6" : "ipv4");
}

// The local Nginx overwrites X-Real-IP with its socket peer and
// X-Forwarded-Proto with the origin scheme. CF-Visitor carries the edge scheme.
export function cloudflareVisitor(headers: IncomingHttpHeaders) {
  const peer = String(headers["x-real-ip"] || "");
  const visitor = String(headers["cf-connecting-ip"] || "");
  if (
    !isIP(peer) ||
    !edges.check(peer, isIP(peer) === 6 ? "ipv6" : "ipv4") ||
    !isIP(visitor)
  )
    throw denied();
  let scheme: unknown;
  try {
    scheme = JSON.parse(String(headers["cf-visitor"])).scheme;
  } catch {
    throw denied();
  }
  if (scheme !== "http" && scheme !== "https") throw denied();
  return { scheme, visitor };
}
