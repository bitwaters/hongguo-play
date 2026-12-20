# 三节点回源部署

主站负责播放、目录、缓存和取源，香港与上海只转发获准访问的媒体 TLS 连接。新功能默认关闭。原有单网关覆盖文件与本方案互斥。每台服务端只从 GitHub 拉取已测试的同一提交，部署参数通过进程环境传递。

## 两个回源节点

需要 Linux amd64、Tailscale、systemd、Python 3、Docker 及 Git。Tailscale 管理策略应仅允许主站访问两台回源机的 TCP 18443。无需在安全组开放公网端口。检查主机的 Tailscale 地址稳定，主站容器能访问两台主机的 Tailscale 地址。

将仓库从 GitHub 拉取到 /opt/hongguo-origin。核对提交后，以管理员身份执行以下命令。香港使用 hk，上海使用 sh。SV_IP 为主站的 Tailscale IPv4。

~~~sh
sh ops/origin/deploy.sh "$ROLE" "$SV_IP"
docker logs --tail=20 hongguo-origin
~~~

部署脚本核对 Python 官方基础镜像的配置摘要。无法访问镜像仓库时可通过可信连接导入相同的基础镜像。应用镜像始终由节点从 GitHub 工作树本地构建。容器以非特权用户运行，只监听 tailscale0 的指定 IPv4，限制源地址和媒体域名，逐条检查 DNS 返回的 IPv4 并连接已验证地址。网关无法查看 TLS 内的视频内容、请求路径或查询参数。主站负责校验上游证书。两端均不配置出口节点。

主机上单独的非特权 hongguo-link@ 服务每 12 秒查询到主站的路径类型，只将时间与路径类型提供给容器。网关的 /health 只对主站开放，返回在线负载、连接数、月度字节数和速度。V2.1 两端都去掉了令牌桶和固定隧道数，健康响应中 unlimited=true、limit=0、cap=0。保留超时、失败数、连接中断数及吞吐统计。检查直连请使用 tailscale ping，路径未知时检查主机服务及 peer.json 的时间。

## 主站

沿用现有版本、项目名、卷和参数，额外传入 MEDIA_HK_IP 和 MEDIA_SH_IP 两个 Tailscale IPv4。在原 Compose 文件参数末尾附加 -f compose.nodes.yaml。先用独立项目、空缓存卷和回环端口验证，再切换生产 app。验证期间禁止改动原有网关、TLS 和缓存卷。撤销时恢复旧镜像版本、去掉此覆盖文件，重建 app 并验证健康和公开域名。

## V2.1 调度与恢复

- 设置 PUBLIC_PLAY_LIMIT=0、PLAY_LIMIT=0、DOWNLOAD_LIMIT=0，检查最终 app 环境。正整数仅用于恢复旧容量策略。直连和代理使用 Undici 默认不限连接数的池。同版本同轨道共用下载，已缓存分集不重新下载。保留请求防滥用、磁盘预留、缓存淘汰。内存紧张时停止新预加载，清理无人使用的后台任务。
- V26 和 V5 初始优先香港，其他线路优先直取。近期失败、首块时间、吞吐及读取中断按域名和路径分别计分。上海预加载优先级低于前台。健康检查每 12 秒一次，单次失败降权，连续两次失败暂停使用。恢复时首次成功只降低惩罚，第二次成功恢复正常。持续中继保留为靠后选项。
- 单次首块尝试最多 3.8 秒，初始选路共用 9 秒及两次额外尝试。收到 HTTP 拒绝、限流、Retry-After 或证书异常时不切换出口。流中断可在剩余预算内重选路径，仅在强 ETag、206 范围、长度和重叠字节一致时续接。无可靠校验时重新获取并恢复进度。前端在已确认同版本、原会话可用时优先重开同一路径一次，保留播放位置和画质。
- 月度统计保存在网关卷内，按 UTC 计。MEDIA_HK_GB 默认 650，MEDIA_HK_BIDIRECTIONAL 默认 1，暂按回主站字节数两倍估算，单向计费可设为 0。70%、85%、95% 仅在 origin_health 日志提醒，账单以服务商为准。主站 media_request 的 route 和 route-stall 事件只记录线路哈希与性能数据。

## 低权限监测

从 GitHub 工作树根目录运行。两台回源机分别检查正式域名，主站检查回环应用及两个网关。参数只接受域名或两台回源的 Tailscale IPv4，顺序为香港、上海。服务以动态用户运行，要求仓库路径可遍历且脚本可读。依赖 systemd、Python 3、curl 和 Linux /proc。

~~~sh
# 香港、上海
sh ops/origin/monitor.sh "$CLOUDFLARE_HOST"
journalctl -u "hongguo-site@$CLOUDFLARE_HOST.service" --since "-5 min"
# 主站
sh ops/origin/monitor.sh "${MEDIA_HK_IP}_${MEDIA_SH_IP}"
journalctl -u "hongguo-paths@${MEDIA_HK_IP}_${MEDIA_SH_IP}.service" --since "-5 min"
~~~

每 5 秒记录宿主 TCP 重传、握手失败、连接重置和网卡丢弃增量。站点每 30 秒校验证书并发送 HEAD，主站每 10 秒并行探测三个健康接口。平时每分钟记录一条基线，探测异常、网卡丢弃、转中继或网关失败增量会输出故障前后各 120 秒的样本。连接和 TLS 耗时为各阶段增量，首字节时间从请求开始计算。重传是整机计数，不能单独证明某条播放链路故障。测试隧道日志需由测试客户端另存。

## 发布顺序

保留旧镜像和数据卷。三台机器核实同一提交后，隔离网关可设置 ORIGIN_PORT=18444，使用独立统计目录。主站用单独项目、卷及回环端口，传入 MEDIA_ORIGIN_PORT=18444。只允许主站通过 Tailscale 测试，结束后移除隔离容器。生产使用默认端口 18443。先更新兼容两种健康响应的主站，再逐台更新无活动隧道的网关。若回退，先恢复两台旧网关镜像，再恢复旧主站镜像和正整数配置。保留相同的统计与媒体卷。
