import { server } from "./server.ts";
import fs from "node:fs";
import { number } from "./common.ts";
process.umask(0o077);
const secret = process.env.GATEWAY_FILE
  ? fs.readFileSync(process.env.GATEWAY_FILE, "utf8").trim()
  : undefined;
if (process.env.GATEWAY_FILE && (!secret || secret.length < 32))
  throw Error("网关密钥配置无效");
if (
  secret &&
  number("PLAY_LIMIT", 0, 0) !== 0 &&
  (number("PLAY_LIMIT", 0, 0) < 2 ||
    number("PLAY_LIMIT", 0, 0) > number("VERIFIED_LIMIT", 1))
)
  throw Error("多人容量未经核定");
const { app } = server({
  secret,
  publicIp: process.env.PUBLIC_IP,
  publicPort: number("PUBLIC_PORT", 3100),
  siteUrl: process.env.SITE_URL,
  trustedProxies: process.env.TRUSTED_PROXIES,
  cloudflareHost: process.env.CLOUDFLARE_HOST,
  log: true,
});
for (const evt of ["SIGTERM", "SIGINT"])
  process.once(evt, () => {
    void app.close();
  });
await app.listen({
  host: process.env.CONTAINER === "1" ? "0.0.0.0" : "127.0.0.1",
  port: number("PORT", 3100),
});
