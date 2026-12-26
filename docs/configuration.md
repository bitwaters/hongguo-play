# 配置、数据与受邀访问

## 配置与数据

从 [环境变量模板](../.env.example) 创建本机 `.env`。环境中导出的同名变量优先于该文件。以下为此版本模板的取值。

| 变量 | 值 | 用途 |
| --- | --- | --- |
| `VERSION` | `2.11.0` | 镜像标签，不含 Git 标签前缀 v。未设置时 Compose 回落到 2.11.0 |
| `PORT` | 3100 | 仅映射到 127.0.0.1。修改后相应调整访问地址与 SSH 转发 |
| `PLAYBACK_SOURCE` | kid | 播放信息适配器。旧版兼容选项为 rc11 |
| `PLAYBACK_RECOVERY` | refresh | 主备连接故障后按原通道重新取源。可选 single 仅在 kid 的符合条件的重试中使用单集接口。单集接口返回空数据后暂停新调用 5 分钟，后续恢复使用原接口 |
| `DIRECTORY_CACHE` | 1 | 分集目录磁盘缓存，设为 0 仅使用内存 |
| `DIRECTORY_PROBE` | 1 | 每 10 分钟检查一次真实目录，设为 0 停用主动检查 |
| `CACHE_MIB`、`CACHE_HOURS` | 4096、72 | 服务端缓存上限与保留时间 |
| `MIN_FREE_MIB` | 256 | 磁盘预留量。空间不足时先检查卷和 Docker 存储 |
| `PLAY_LIMIT`、`DOWNLOAD_LIMIT` | 0、0 | 默认不限播放和下载并发，正整数可启用旧上限 |
| `NEXT_READAHEAD`、`NEXT_DECODE` | 1、1 | 相邻下一集的浏览器预读和候播解码。先将后者改为 0 可只预读，前者为 0 时仅保留主站预热。重建应用容器生效，回源节点无须调整 |
| `API_RPM`、`MEDIA_RPM`、`STATE_RPM` | 180、1200、180 | 每分钟业务、媒体和状态请求预算。封面与业务分别按 API_RPM 独立计数 |
| `LOG_LEVEL` | info | 可选 warn 或 silent。排查问题时先核对容器状态和告警 |

容器以 node 用户、只读根文件系统运行。命名卷 `media` 挂载到 `/data`，包含设备状态、分集目录与媒体缓存。生产凭据、TLS 私钥、设备状态、访问记录和媒体文件不得提交至 Git。将证书与用户目录放在代码目录之外，限制宿主机上的读取权限。请勿向公开 issue 粘贴原始日志、访问地址或请求头。

## 可选 HTTPS 网关

仅在目标环境已核定多人容量、网络访问范围与授权方式后启用 [网关配置](../compose.gateway.yaml)。启用时应用不再单独映射宿主端口。网关需要可校验的证书、独立用户口令和内部访问密钥。默认网关地址为 `127.0.0.1:3443`。

1. 使用 Node.js 24 执行 [访问管理工具](../ops/access.mjs)。为新部署设置私有的绝对路径 `ACCESS_DIR`，在终端中导出该变量，并在 Compose 的本机配置中使用同一个路径。首次执行 `node ops/access.mjs init`，已有目录不要重复初始化。
2. 将匹配域名的证书链和私钥分别放入 `$ACCESS_DIR/tls/cert.pem` 与 `$ACCESS_DIR/tls/key.pem`。保持凭据根目录仅所有者可进入，确保容器内 node 用户有权读取挂载文件。
3. 在受保护终端执行 `node ops/access.mjs grant 用户代号`。工具只显示一次随机口令。使用 `rotate` 更换口令，使用 `revoke` 撤销单个用户。避免把输出写入日志。
4. 仅在启用正整数播放上限时设置 `VERIFIED_LIMIT` 和 `PLAY_LIMIT`，需要满足 `2 ≤ PLAY_LIMIT ≤ VERIFIED_LIMIT`。确认 `HTTPS_BIND` 和 `HTTPS_PORT`，保持回环地址直至准备好安全入口。
5. 先构建相同版本的应用镜像。网关部署、检查、停止和回退均需同时指定两份 Compose 文件。

~~~bash
docker compose -f compose.yaml -f compose.gateway.yaml config --quiet
docker compose -f compose.yaml -f compose.gateway.yaml up -d --no-build --wait
docker compose -f compose.yaml -f compose.gateway.yaml ps
~~~

## 可选模式

- [SITE_URL 与 TRUSTED_PROXIES](reverse-proxy.md) 用于普通域名和可信反向代理。
- [PUBLIC_IP、PUBLIC_PORT 和 PUBLIC_BIND](public.md) 独立设置访问地址、HTTP 端口和绑定网卡。PUBLIC_PLAY_LIMIT 默认为 0。使用 Cloudflare 时另设 [CLOUDFLARE_HOST](cloudflare.md)。
- [MEDIA_ORIGINS](multi-node.md) 用于自定义节点。MEDIA_HK_IP、MEDIA_SH_IP、MEDIA_HK_GB 和 MEDIA_SH_MBPS 单独用于[原有香港、上海模式](media-nodes.md)。主站直取无需配置它们。
