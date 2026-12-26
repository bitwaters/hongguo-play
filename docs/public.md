# 可选 IPv4 公网入口

此分支的 [公网部署配置](../compose.public.yaml) 允许任何人免口令浏览和播放。启用前确认内容授权、流量预算和目标地址。它与受邀网关互斥。基础配置仍只监听回环地址。

在已检出本分支的部署目录使用以下命令。将示例地址替换为直接分配给服务器的公网 IPv4，确认该地址的 TCP 3100 可用。若使用现有 Compose 项目，沿用同一项目名和数据卷。

~~~bash
export PUBLIC_IP=192.0.2.10
export VERSION="2.11.0-$(git rev-parse --short=7 HEAD)"
docker compose -f compose.yaml -f compose.public.yaml config --quiet
docker compose -f compose.yaml -f compose.public.yaml up -d --build --wait
curl -fsSI "http://${PUBLIC_IP}:3100/"
~~~

`http://公网IP:3100/` 直接提供页面。HTTP 不加密，网络中间节点可能查看或篡改内容。只用于公开内容，不要输入敏感信息。浏览器缺少 VideoFrame 时，支持离屏画布的浏览器可用同一 HEVC 解码器输出位图。健康接口仅用于本机检查。代理覆盖客户端地址头，服务端按来源 IP 分别限制请求频率。同一出口的用户共享频率额度。

如需直接为公网 IP 签发 HTTPS 证书，确认外部可以连通 TCP 443 后，给上面的两条 Compose 命令追加第三份配置文件（放在子命令前）`-f compose.public-tls.yaml`。Caddy 通过 TCP 443 向 Let's Encrypt 申请并自动续签短期 IP 证书。保留 `certificates` 卷，保持 443 可达，首次签发后用 `curl -fsSI "https://${PUBLIC_IP}/"` 和浏览器验证证书及播放。两种协议的会话和浏览器存储相互隔离。

公网配置默认使用 `PUBLIC_PLAY_LIMIT=0` 和 `DOWNLOAD_LIMIT=0`，播放和下载均不限名额。旧环境中的正整数仍然生效。更新时核对最终 Compose 配置。三节点部署另见[回源和监测说明](media-nodes.md)。仅修改 Caddyfile 时要重建 `public` 容器以重新载入配置。

公网模式下 `FAILED_SESSION_MS` 默认为 90000 毫秒，给等待 60 秒后重试的浏览器留出网络延迟余量。失败时立即释放播放名额和媒体引用，仅保留失败会话记录供原访客重试。正常关闭和过期会话仍保留 60 秒。

## 自定义端口与 NAT

新部署可在 .env 设置如下参数，然后运行 `./hongguo up public`。将示例地址换成实际地址。

```dotenv
PUBLIC_IP=192.0.2.10
PUBLIC_BIND=10.0.0.5
PUBLIC_PORT=8080
PORT=3100
```

PUBLIC_IP 是浏览器访问的外部 IPv4。PUBLIC_BIND 为本机实际网卡 IPv4，默认等于 PUBLIC_IP。PUBLIC_PORT 是 Caddy 对外的 HTTP 端口，默认 3100，443 留给 IP HTTPS。PORT 仅控制应用的回环映射。设备 NAT 和安全组需要允许外部 8080 到网卡 8080 的映射。两端端口不同或只有域名时，优先使用[域名反代](reverse-proxy.md)。

Caddy 容器不需要读取生产密钥文件。若仓库使用严格 umask 检出，确认公开静态模板可读，必要时只对原始模板执行 `chmod 644 ops/Caddyfile ops/public.tls`。变更 Caddyfile 后，直接使用 Compose 的部署需用原文件列表执行 `up -d --force-recreate --no-deps public`。配置加载后从外网验证实际访问地址。公网入口不公开 /health。
