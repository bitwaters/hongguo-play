import { isIPv4 } from "node:net";

export type Origin = {
  name: string;
  address: string;
  bandwidth_mbps?: number;
  monthly_traffic_gb?: number;
  bidirectional?: boolean;
};

export function tailAddress(ip: string) {
  return (
    typeof ip === "string" &&
    isIPv4(ip) &&
    ip.startsWith("100.") &&
    +ip.split(".")[1] >= 64 &&
    +ip.split(".")[1] <= 127
  );
}

// Keep the direct route, metric keys and JS object members out of the
// namespace. Gateway configuration is operator supplied, never client input.
export function parseOrigins(raw: string): Origin[] {
  let rows: unknown;
  try {
    rows = JSON.parse(raw);
  } catch {
    throw Error("MEDIA_ORIGINS 需要 JSON 数组");
  }
  if (!Array.isArray(rows) || !rows.length)
    throw Error("MEDIA_ORIGINS 至少需要一个回源节点");
  const seen = new Set<string>();
  const reserved = new Set(
    "sv local site source cold cached new disk resident inflight click constructor".split(
      " ",
    ),
  );
  const allowed = new Set([
    "name",
    "address",
    "bandwidth_mbps",
    "monthly_traffic_gb",
    "bidirectional",
  ]);
  return rows.map((row, i) => {
    const invalid = () =>
      new Error(
        "MEDIA_ORIGINS 第 " +
          (i + 1) +
          " 项无效，请核对名称、Tailscale 地址、带宽或重复项",
      );
    if (
      !row ||
      typeof row !== "object" ||
      Object.keys(row).some((k) => !allowed.has(k))
    )
      throw invalid();
    const { name, address, bandwidth_mbps, monthly_traffic_gb, bidirectional } =
      row;
    if (
      typeof name !== "string" ||
      !/^[a-z][a-z0-9-]{0,30}$/.test(name) ||
      reserved.has(name) ||
      !tailAddress(address) ||
      seen.has(name) ||
      seen.has(address)
    )
      throw invalid();
    for (const value of [bandwidth_mbps, monthly_traffic_gb])
      if (
        value !== undefined &&
        (!Number.isFinite(value) || value <= 0 || value > 1e7)
      )
        throw invalid();
    if (bidirectional !== undefined && typeof bidirectional !== "boolean")
      throw invalid();
    seen.add(name);
    seen.add(address);
    return row;
  });
}
