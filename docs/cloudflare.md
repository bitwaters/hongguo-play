# Cloudflare 与本机 Nginx

本节与[公网入口](public.md)配合。把 PUBLIC_IP、CLOUDFLARE_HOST 写入 .env 后执行 `./hongguo up public`，不要再设置 SITE_URL。建议源站使用有效证书、Cloudflare 选择完全（严格），确认回源 HTTPS 443 可达。若没有独立公网 IP 入口需求，参见[通用反代](reverse-proxy.md)。

已有 Cloudflare 代理的站点可以在上述公网配置中设置 `CLOUDFLARE_HOST`，填写完整域名，例如 `watch.example.com`。在执行 Compose 命令前导出该变量或在部署环境文件中设置。保持 `PUBLIC_IP` 和两份 Compose 配置，原 IP 入口仍可用。Cloudflare 提供域名证书，无需加载 IP 证书配置。

本机 Nginx 将站点转发到 `http://127.0.0.1:3100`，保留 Host、Origin、Range、CF-Visitor 和 CF-Connecting-IP，并用 `proxy_set_header X-Real-IP $remote_addr` 覆盖来源地址。此处的 `$remote_addr` 应为 Cloudflare 节点地址。应用用 [Cloudflare 公布的网段](https://www.cloudflare.com/ips/) 核验节点，再依据 CF-Visitor 判断浏览器协议，按访客 IP 限流。网段变更时同步更新 `apps/api/cloudflare.ts`。

域名 HTTP 请求跳转至 HTTPS。浏览器会话使用 Secure、HttpOnly Cookie，写请求须匹配同一个 HTTPS 来源。反代和 CDN 应保留响应中的 Set-Cookie，避免缓存页面、播放 API 和媒体流。若 Cloudflare 通过 HTTP 回源，只有访客至 Cloudflare 这一段使用 TLS。源站具备有效证书后可选择 Full (strict) 加密回源。

如果 Nginx 全局配置启用了 `proxy_cache`，请在此站点的 `server` 块中引入 [分段播放配置](../ops/nginx/hongguoplay-range.conf)。宝塔可将仓库内这份配置安装到该站点已引入的 `extension/域名/` 目录。确认代理的 `location` 内没有重新启用缓存。通过 `nginx -t` 后平滑重载。播放器请求分段时应收到 HTTP 206 和匹配的 Content-Range。若收到 HTTP 200 的整个视频，请检查代理缓存和 CDN 规则。
