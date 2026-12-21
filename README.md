# 红果短剧桌面网页版

面向桌面浏览器的短剧播放器。后端负责目录、播放会话、媒体读取和缓存。浏览器优先原生播放，缺少可用的 HEVC 原生解码能力时使用 hevc.js。服务端无需安装 FFmpeg。观看进度、收藏和搜索历史保存在当前浏览器的 IndexedDB。

**V2.5 支持主站直取及香港、上海双回源。** 默认不限播放、缓存填充和回源并发，按近期失败、首块时间、实际下载数及吞吐选路。请参阅[简化验收](docs/release-v2.md)和[回源部署、监测及告警](docs/media-nodes.md)。参见[开源项目对照、上游诊断与可选媒体出口](docs/upstream.md)。默认模式仅监听服务器回环地址，不提供用户认证。不要把该端口直接暴露到公网。

## V2.5 首帧与稳定性更新

- 详情、首页、历史和播放器在当前页面内共享最多 16 部剧、30 秒内的目录。打开详情或发现选集缺失、不可用时重新请求。建立播放会话仍由服务端核对可用性与媒体版本。
- 仅在选择软解后并行准备 Worker 和 WASM，每个页面复用已编译模块，每个 Worker 持有独立实例。需要回退时可用 `HG_SERIAL_DECODER=1 npm run build` 或 Docker 构建参数 `--build-arg HG_SERIAL_DECODER=1` 重新构建。
- 临时缓存读取失败返回可重试的 503 并保留文件。上游不可用时合并同时发生的旁路索引扫描，分批让出事件循环。命中具体文件仍需验证。上游无等待提示的 503 重试沿用原出口与首块期限。
- [回源监测](docs/media-nodes.md)分别记录点击至出画、播放器首帧、同集共享下载和缓存命中。两个调度实验开关默认关闭。

## 既有稳定性保护

- 正在下行的回源连接不会因上行空闲而中断。异常目录跳转只让本次请求失败。播放器创建会话时等待 8 秒后显示手动重试，15 秒后取消该请求，沿用两次额外尝试的预算。
- 三节点下若主备主机不同，初次请求在响应头前遇到连接重置或连接被拒，优先尝试备选地址。备选也在响应头前出现同类错误时，最后一次机会留给按策略重新取源或下一集预热补偿。普通超时继续按线路调度。详见[回源与发布](docs/media-nodes.md)。
- 媒体文件改用异步分块校验，同版本并发打开只校验一次。无法满足的新预留直接返回 507 并释放上游连接。过期、格式损坏和摘要不匹配的缓存会清理，临时读取异常保留文件，更新时间失败记录告警。
- 升级回源网关时，从云端运行 [rollout.py](ops/origin/rollout.py) 协调部署，主站连续两次检查通过才确认升级。保留原来的 Tailscale 地址、流量卷和主站缓存卷。

## 从 GitHub 部署

需要 Git、Docker Engine、Docker Compose v2.24.4 或更新版本和可用的 BuildKit。首次构建需要从镜像仓库和 npm 获取依赖。单机部署无需在宿主机安装 Node.js。建议在专用目录和独立 Docker 主机上操作。

~~~bash
git clone --branch main --single-branch https://github.com/bitwaters/hongguo-play.git
cd hongguo-play
git rev-parse HEAD
export VERSION="2.5.0-$(git rev-parse --short=7 HEAD)"
umask 077
test -e .env || cp .env.example .env
docker compose config --quiet
docker compose build app
docker compose up -d --no-build --wait --wait-timeout 120
docker compose ps
curl -fsS http://127.0.0.1:3100/health
~~~

预期服务状态为 `healthy`，健康接口返回 `{"ready":true}`。健康检查验证应用和静态资源。读取真实目录和播放还依赖部署环境的网络与片源可用性。

在服务器本机访问 [首页](http://127.0.0.1:3100/)。从另一台电脑测试时，可通过已有 SSH 账号建立本地转发。将下方 `user@server` 替换为实际登录目标，并保持连接。

~~~bash
ssh -N -L 13100:127.0.0.1:3100 user@server
~~~

在电脑上打开 [转发后的首页](http://127.0.0.1:13100/)。浏览器按站点来源区分历史记录，变更协议、主机或端口后会进入不同的存储空间。

自动画质按集选档。播放中出现持续低缓冲且带宽不足，或连续出现掉帧且窗口漏帧率超过 5% 时，播放器会先尝试预热同一集的低画质轨道。首段可读后才切换，准备超时或失败时保留原视频。预热复用现有名额，省流量模式下跳过。带宽改善时，下一集的预热和起播会重新选档。每集最多发起一次下一集预热，结合播放进度、缓冲、倍速及吞吐，提前约 6–22 秒准备。遇到短暂连接故障，服务端可在共享重试预算内补试一次。暂停、缓冲或拖动取消预热后，切集时按需加载。也可以随时手动切换。

## 可选公网 IP 入口

此分支的 [公网部署配置](compose.public.yaml) 允许任何人免口令浏览和播放。启用前确认内容授权、流量预算和目标地址。它与受邀网关互斥。基础配置仍只监听回环地址。

在已检出本分支的部署目录使用以下命令。将示例地址替换为直接分配给服务器的公网 IPv4，确认该地址的 TCP 3100 可用。若使用现有 Compose 项目，沿用同一项目名和数据卷。

~~~bash
export PUBLIC_IP=192.0.2.10
export VERSION="2.5.0-$(git rev-parse --short=7 HEAD)"
docker compose -f compose.yaml -f compose.public.yaml config --quiet
docker compose -f compose.yaml -f compose.public.yaml up -d --build --wait
curl -fsSI "http://${PUBLIC_IP}:3100/"
~~~

`http://公网IP:3100/` 直接提供页面。HTTP 不加密，网络中间节点可能查看或篡改内容。只用于公开内容，不要输入敏感信息。浏览器缺少 VideoFrame 时，支持离屏画布的浏览器可用同一 HEVC 解码器输出位图。健康接口仅用于本机检查。代理覆盖客户端地址头，服务端按来源 IP 分别限制请求频率。同一出口的用户共享频率额度。

如需直接为公网 IP 签发 HTTPS 证书，确认外部可以连通 TCP 443 后，给上面的两条 Compose 命令追加第三份配置文件（放在子命令前）`-f compose.public-tls.yaml`。Caddy 通过 TCP 443 向 Let's Encrypt 申请并自动续签短期 IP 证书。保留 `certificates` 卷，保持 443 可达，首次签发后用 `curl -fsSI "https://${PUBLIC_IP}/"` 和浏览器验证证书及播放。两种协议的会话和浏览器存储相互隔离。

V2.5 公网配置默认使用 `PUBLIC_PLAY_LIMIT=0` 和 `DOWNLOAD_LIMIT=0`，播放和下载均不限名额。旧环境中的正整数仍然生效。更新时核对最终 Compose 配置。三节点部署另见[回源和监测说明](docs/media-nodes.md)。仅修改 Caddyfile 时要重建 `public` 容器以重新载入配置。

公网模式下 `FAILED_SESSION_MS` 默认为 90000 毫秒，给等待 60 秒后重试的浏览器留出网络延迟余量。失败时立即释放播放名额和媒体引用，仅保留失败会话记录供原访客重试。正常关闭和过期会话仍保留 60 秒。

当同一轨道的主备地址都在响应前拒绝或重置连接时，服务返回 `503 MEDIA_ENDPOINTS_FAILED` 和 2 秒的重试间隔。如备用主机近期已连续两次拒绝或重置连接，主地址本次连接也失败时，播放器会按剩余额度重新取源。连接失败记录在 90 秒后过期，连接成功即重置。播放器仍与下载任务共享两次重试额度。自动模式重新获取播放信息后优先使用当前版本中不高于原画质的完整缓存，再考虑其他主机上的较低画质。手选画质不参与自动降档。上游返回的限流、拒绝和等待要求仍然生效。

默认片源提供有效文件指纹和大小时，同一集同一轨道的可用缓存可以跨临时地址更新复用。文件换版、大小或规格变化会生成新版本。缺少有效指纹或大小时，仍按完整地址区分版本。新版本首次部署后，原先只按临时地址生成的文件会随正常缓存清理逐渐淘汰。

首次渐进加载时，如果仅有一位观众正在等待读取、首帧尚未上报、媒体不支持续传且进度不足 10%，应用会检查连续两段各至少 6 秒的传输速度。两段的估算耗时均超过下载时限和剧集时长中较大值的两倍时，返回 `MEDIA_SLOW_START`，由播放器按原有预算重试。已上报出画、共享下载和重试中的传输跳过该检查。

同一轨道有两个有效地址时，应用只在上游提供的完整地址中选择。收到首块数据后，将成功记在原候选域名上，耗时包含经过校验的跳转。每个进程最多记录 128 个主机，成功记录保留 5 分钟，响应前连接重置或拒绝的记录保留 90 秒。双方健康且各有至少两次有效读数时，近期加权首块耗时快 250 毫秒以上的备用地址优先。无记录时沿用主地址。单出口连接重置或拒绝后换到另一主机，首次等待为 250 毫秒。三节点采用上面的共享预算策略。拒绝访问、限流、证书错误和收到跳转后发生的故障均不触发换址。

可选的 Single 恢复只用于默认取源方式。需要先在部署网络验证 Single 返回地址的可达性，详见[取源对照与恢复条件](docs/upstream.md#取源对照与恢复条件)。播放器构建时将原生播放、软解控制和解码线程分别打包，原生出画时无需加载 HEVC 软件解码器。

### 通过 Cloudflare 和本机 Nginx 访问 HTTPS 域名

已有 Cloudflare 代理的站点可以在上述公网配置中设置 `CLOUDFLARE_HOST`，填写完整域名，例如 `watch.example.com`。在执行 Compose 命令前导出该变量或在部署环境文件中设置。保持 `PUBLIC_IP` 和两份 Compose 配置，原 IP 入口仍可用。Cloudflare 提供域名证书，无需加载 IP 证书配置。

本机 Nginx 将站点转发到 `http://127.0.0.1:3100`，保留 Host、Origin、Range、CF-Visitor 和 CF-Connecting-IP，并用 `proxy_set_header X-Real-IP $remote_addr` 覆盖来源地址。此处的 `$remote_addr` 应为 Cloudflare 节点地址。应用用 [Cloudflare 公布的网段](https://www.cloudflare.com/ips/) 核验节点，再依据 CF-Visitor 判断浏览器协议，按访客 IP 限流。网段变更时同步更新 `apps/api/cloudflare.ts`。

域名 HTTP 请求跳转至 HTTPS。浏览器会话使用 Secure、HttpOnly Cookie，写请求须匹配同一个 HTTPS 来源。反代和 CDN 应保留响应中的 Set-Cookie，避免缓存页面、播放 API 和媒体流。若 Cloudflare 通过 HTTP 回源，只有访客至 Cloudflare 这一段使用 TLS。源站具备有效证书后可选择 Full (strict) 加密回源。

如果 Nginx 全局配置启用了 `proxy_cache`，请在此站点的 `server` 块中引入 [分段播放配置](ops/nginx/hongguoplay-range.conf)。宝塔可将仓库内这份配置安装到该站点已引入的 `extension/域名/` 目录。确认代理的 `location` 内没有重新启用缓存。通过 `nginx -t` 后平滑重载。播放器请求分段时应收到 HTTP 206 和匹配的 Content-Range。若收到 HTTP 200 的整个视频，请检查代理缓存和 CDN 规则。

## 配置与数据

从 [环境变量模板](.env.example) 创建本机 `.env`。环境中导出的同名变量优先于该文件。以下为此版本模板的取值。

| 变量 | 值 | 用途 |
| --- | --- | --- |
| `VERSION` | `2.5.0` | 镜像标签，不含 Git 标签前缀 v。未设置时 Compose 回落到 2.5.0 |
| `PORT` | 3100 | 仅映射到 127.0.0.1。修改后相应调整访问地址与 SSH 转发 |
| `PLAYBACK_SOURCE` | kid | 播放信息适配器。旧版兼容选项为 rc11 |
| `PLAYBACK_RECOVERY` | refresh | 主备连接故障后按原通道重新取源。可选 single 仅在 kid 的符合条件的重试中使用单集接口。单集接口返回空数据后暂停新调用 5 分钟，后续恢复使用原接口 |
| `CACHE_MIB`、`CACHE_HOURS` | 4096、72 | 服务端缓存上限与保留时间 |
| `MIN_FREE_MIB` | 256 | 磁盘预留量。空间不足时先检查卷和 Docker 存储 |
| `PLAY_LIMIT`、`DOWNLOAD_LIMIT` | 0、0 | 默认不限播放和下载并发，正整数可启用旧上限 |
| `API_RPM`、`MEDIA_RPM`、`STATE_RPM` | 180、1200、180 | 每分钟业务、媒体和状态请求预算 |
| `LOG_LEVEL` | info | 可选 warn 或 silent。排查问题时先核对容器状态和告警 |

容器以 node 用户、只读根文件系统运行。命名卷 `media` 挂载到 `/data`，包含设备状态与媒体缓存。生产凭据、TLS 私钥、设备状态、访问记录和媒体文件不得提交至 Git。将证书与用户目录放在代码目录之外，限制宿主机上的读取权限。请勿向公开 issue 粘贴原始日志、访问地址或请求头。

## 更新、回退与停止

三台服务器统一跟踪 GitHub 的 `main` 分支，云端调试通过后再合并和发布。升级前记下当前提交、镜像 ID、配置和卷名。保留原镜像，避免不同源码复用同一标签。更新时核对云端已验证的完整提交号，并通过部署环境传入对应的镜像版本。下方以重新核验此版本为例。

~~~bash
set -e
test "$(git branch --show-current)" = main
test -z "$(git status --porcelain)"
git pull --ff-only origin main
test "$(git rev-parse HEAD)" = "${EXPECTED_COMMIT:?请先设置已验证的完整提交号}"
export VERSION="2.5.0-$(git rev-parse --short=7 HEAD)"
docker compose config --quiet
docker compose build app
docker compose up -d --no-build --wait --wait-timeout 120
docker compose ps
~~~

升级时核对目标提交和镜像版本。使用同一 Compose 工程名和持久卷。回退时恢复旧部署参数，显式指定旧 `VERSION`，核对旧镜像 ID，再执行 `docker compose up -d --no-build --force-recreate --wait`。单独拉取代码不会更新运行中的容器。

- 查看近期日志可执行 `docker compose logs --since 10m app`。
- 临时停止可执行 `docker compose stop`，保留容器和持久卷。
- 不要使用 `docker compose down -v` 进行升级或回退，该命令会移除本项目的命名卷。

## 可选 HTTPS 网关

仅在目标环境已核定多人容量、网络访问范围与授权方式后启用 [网关配置](compose.gateway.yaml)。启用时应用不再单独映射宿主端口。网关需要可校验的证书、独立用户口令和内部访问密钥。默认网关地址为 `127.0.0.1:3443`。

1. 使用 Node.js 24 执行 [访问管理工具](ops/access.mjs)。为新部署设置私有的绝对路径 `ACCESS_DIR`，在终端中导出该变量，并在 Compose 的本机配置中使用同一个路径。首次执行 `node ops/access.mjs init`，已有目录不要重复初始化。
2. 将匹配域名的证书链和私钥分别放入 `$ACCESS_DIR/tls/cert.pem` 与 `$ACCESS_DIR/tls/key.pem`。保持凭据根目录仅所有者可进入，确保容器内 node 用户有权读取挂载文件。
3. 在受保护终端执行 `node ops/access.mjs grant 用户代号`。工具只显示一次随机口令。使用 `rotate` 更换口令，使用 `revoke` 撤销单个用户。避免把输出写入日志。
4. 仅在启用正整数播放上限时设置 `VERIFIED_LIMIT` 和 `PLAY_LIMIT`，需要满足 `2 ≤ PLAY_LIMIT ≤ VERIFIED_LIMIT`。确认 `HTTPS_BIND` 和 `HTTPS_PORT`，保持回环地址直至准备好安全入口。
5. 先构建相同版本的应用镜像。网关部署、检查、停止和回退均需同时指定两份 Compose 文件。

~~~bash
docker compose -f compose.yaml -f compose.gateway.yaml config --quiet
docker compose -f compose.yaml -f compose.gateway.yaml up -d --no-build --wait
docker compose -f compose.yaml -f compose.gateway.yaml ps
~~~

## 源码与许可

本仓库提供部署所需源码。开发机可以使用 Node.js 24.22.3 运行 `npm ci`、`npm run check`、`npm test`、`npm run build`。此分支附带回归测试，不含原内部测试集、样本媒体、运行数据或离线镜像。

请仅在获授权的环境中使用，遵守内容、服务和访问权限限制。仓库不授予第三方内容的分发权。各模块沿用各自许可，分发组合程序或镜像前需核对适用条款并提供所需的相应源码。

- [原参考项目](https://github.com/sunnysky123/hongguo-web) 的相关代码采用 [MIT](packages/source/LICENSE)。
- [kid 模块来源与改动说明](packages/source/kid/NOTICE.md)、[GPL-3.0-only](packages/source/kid/LICENSE) 和 [组件原声明](packages/source/kid/sign/NOTICE.md)。
- 浏览器播放器包含 [hevc.js MIT 声明](packages/player/vendor/hevcjs.LICENSE) 和 [MP4Box.js BSD 3 条款](packages/player/vendor/MP4Box.LICENSE)。

## 隔离并发测试

[ops/capacity.mjs](ops/capacity.mjs) 在一次性进程内启动回环 HTTP 服务，仅使用标准输入的本地 MP4，不读取实际站点的内容、用户或缓存。按 1、5、10、30、50、100 路分别测试同集、异集和带搜索、预热的混合访问，每组分首次读取和缓存读取。模拟源延迟为 50 毫秒。指标包括首个 256 KiB 分段完成时间、排队时间、峰值内存和下载量。该测试不含浏览器解码、真实片源和互联网耗时，不能用来直接调高生产并发。

在项目根目录，选择与受测源码一致的应用镜像和一份 256 KiB 至 1 MiB 的合成 MP4，设置环境变量 `IMAGE` 和 `SAMPLE` 后执行。放宽的请求频率仅用于无外网隔离容器，防止同一个回环 IP 的请求提前达到限额。

~~~bash
docker run --rm -i --read-only --network none --cap-drop ALL \
  --security-opt no-new-privileges --memory 512m --cpus 0.65 --pids-limit 80 \
  --tmpfs /tmp:rw,nosuid,nodev,size=192m,mode=1777 \
  -e API_RPM=10000 -e STATE_RPM=10000 -e MEDIA_RPM=10000 -e PLAY_LIMIT=0 -e DOWNLOAD_LIMIT=0 \
  --mount "type=bind,src=$PWD/ops/capacity.mjs,dst=/app/ops/capacity.mjs,readonly" \
  "$IMAGE" node ops/capacity.mjs < "$SAMPLE"
~~~

默认检查第 6 路正常接入和所有访客继续读取。需要复测旧上限时，在隔离容器中另设 `CAPACITY_LEGACY=1` 及正整数下载上限。

### 隔离 HTTPS 配额测试

[HTTPS 测试](ops/https-check/check.sh) 需要本机 Docker、Bash、OpenSSL 和上文的应用镜像及合成 MP4。设置好 `IMAGE`、`SAMPLE` 后在仓库根目录运行。

~~~bash
IMAGE="$IMAGE" bash ops/https-check/check.sh < "$SAMPLE"
~~~

脚本会在缺少指定版本时拉取固定摘要的 Nginx 镜像。两个临时容器仅共享断网的回环网络，不发布端口，不挂载生产数据。测试客户端和模拟边缘分别校验 HTTPS 证书及主机名。Nginx 引用项目的分段配置，测试专用站点只使用模拟地址和临时证书，不能作为真实站点配置。

此脚本显式启用旧上限，用于验证回退。检查内容包括五路在播、三个下载名额、排队退出、预热让位、超限等待、释放重入、磁盘预留、缓存上限和 Range 响应。各类请求在独立的分钟窗口里按默认配额计数，超过上限须返回 429，待下一窗口再确认恢复。运行约两分钟。通过只能证明本机隔离链路的行为，公网回源证书和 Cloudflare 模式需要单独核实。

三节点模式的安装、限速、健康检查和回退见[三节点回源部署](docs/media-nodes.md)。
