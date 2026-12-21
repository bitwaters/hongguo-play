import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { denied } from "./common.ts";

// Docker forwards a connection to the loopback publication from the bridge
// gateway. Do not extend that trust to the entire bridge or a private subnet.
function bridgeGateway() {
  if (process.env.CONTAINER !== "1") return [];
  try {
    const route = readFileSync("/proc/net/route", "utf8")
      .split("\n")
      .map((s) => s.split(/\s+/))
      .find((parts) => parts[1] === "00000000" && parts[7] === "00000000");
    if (route && /^[0-9A-F]{8}$/i.test(route[2]) && route[2] !== "00000000")
      return [Array.from(Buffer.from(route[2], "hex").reverse()).join(".")];
  } catch {
    /* An explicit proxy list works without procfs. */
  }
  return [];
}

export function proxySite(raw: string, trusted?: string) {
  const invalid = () =>
    new Error("SITE_URL 必须是完整的 HTTPS 站点地址，仅包含主机和可选端口");
  if (!/^https:\/\/[^\s/?#@\\]+\/?$/i.test(raw) || !URL.canParse(raw))
    throw invalid();
  const url = new URL(raw);
  if (url.origin !== raw.toLowerCase().replace(/\/$/, "").replace(/:443$/, ""))
    throw invalid();
  const peers = trusted?.trim()
    ? trusted.split(",").map((v) => v.trim())
    : ["127.0.0.1", "::1", ...bridgeGateway()];
  const networks = peers.map((v) => {
    try {
      const [addr, n] = ipaddr.parseCIDR(
        v.includes("/") ? v : v + (isIP(v) === 6 ? "/128" : "/32"),
      );
      if (!n || addr.range() === "unspecified") throw Error();
      return { addr, n };
    } catch {
      throw Error("TRUSTED_PROXIES 需要可信代理的 IP 或 CIDR，禁止全网通配");
    }
  });
  return {
    origin: url.origin,
    visitor(
      peer: string,
      host: string | undefined,
      headers: Record<string, string | string[] | undefined>,
    ) {
      const client = headers["x-real-ip"];
      if (
        !ipaddr.isValid(peer) ||
        (host !== url.host && (url.port || host !== url.host + ":443")) ||
        headers["x-forwarded-proto"] !== "https" ||
        typeof client !== "string" ||
        !isIP(client)
      )
        throw denied();
      const remote = ipaddr.process(peer);
      if (
        !networks.some(
          ({ addr, n }) =>
            addr.kind() === remote.kind() && remote.match(addr, n),
        )
      )
        throw denied();
      return ipaddr.process(client).toString();
    },
  };
}
