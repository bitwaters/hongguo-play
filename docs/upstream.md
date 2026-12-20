# 上游异常处理与开源项目对照

先判断故障在目录、取源、媒体连接、接收数据还是浏览器解码。用户看到的 502 或 503 本身不足以判断原因。一次点击可能打开多个会话，触发多个主备连接。

## 查到的具体做法

| 公开源码 | 实际做法 | 在这里怎样使用 |
|---|---|---|
| [kid941005/hongguo-web](https://github.com/kid941005/hongguo-web/blob/76b8ad490e10f403fb8ab2ec6fa9d97508bfa2e2/server/episode-cache.mjs#L315-L326) · [并发合并](https://github.com/kid941005/hongguo-web/blob/76b8ad490e10f403fb8ab2ec6fa9d97508bfa2e2/server/episode-cache.mjs#L398-L425) · [播放通道](https://github.com/kid941005/hongguo-web/blob/76b8ad490e10f403fb8ab2ec6fa9d97508bfa2e2/server/provider.mjs#L946-L1018) | 校验预热文件，合并同一资源的在途任务。部分分集有另一种公开播放通道。 | 本项目已有同版本缓存与任务合并。只有独立授权、同集可核实时，另一通道才有价值。不能据此前几集的可用性推断后续分集可播。 |
| [sunnysky123/hongguo-web](https://github.com/sunnysky123/hongguo-web/blob/35dd1efdeca15aeb898e392d275bb17528844ee4/server/src/service/app-source.js#L840-L850) · [退避](https://github.com/sunnysky123/hongguo-web/blob/35dd1efdeca15aeb898e392d275bb17528844ee4/server/src/service/app-source.js#L700-L706) | 解析主地址、备用地址和可选备用列表，识别 Retry-After。 | 抽查原始播放模型的字段，再决定是否有第三条线路。不要假设后端总提供额外地址。 |
| [lfkdsk/hongguo-webos](https://github.com/lfkdsk/hongguo-webos/blob/027490a41919494d9b9b7ff56efc521cfac95076/service/server.js#L262-L285) · [媒体读取](https://github.com/lfkdsk/hongguo-webos/blob/027490a41919494d9b9b7ff56efc521cfac95076/service/server.js#L305-L324) | 已落盘或准备中的分集复用，未缓存时顺序尝试返回的地址。 | 避免重复工作，保留版本、有效期、访问权限和完整性校验。已有缓存无法覆盖新集。 |
| [frostming/dsh-hongguo](https://github.com/frostming/dsh-hongguo/blob/9c4823d496cef2d49928919a6511fb1a65317e4b/index.js#L293-L307) · [独立备用源](https://github.com/frostming/dsh-hongguo/blob/9c4823d496cef2d49928919a6511fb1a65317e4b/index.js#L707-L739) | 主源有限次数退避，明确的 4xx 停止。另一个独立源有自己的镜像选择。 | 换同一轨道的临时 URL、换独立内容源、换网络出口是三件事。当前不接入未知镜像或其他站点。 |
| [skydeadpeng/hongguo-android-cast](https://github.com/skydeadpeng/hongguo-android-cast/blob/bb5120703da0f2d5d6a970cc1012e7f9e02de846/android/app/src/main/java/io/github/jackotom/hongguo/android/RegisteredPlaybackModel.java#L839-L857) | 在取播放模型的网络层处理双栈地址选择，考虑仅有 IPv4 的设备。 | 若取源成功而媒体报错，先核实媒体侧的网络表现。该代码无法证明本站是 IPv6 问题。 |

[sunnysky123 的空响应报告](https://github.com/sunnysky123/hongguo-web/issues/44)和 [openhongguo 的播放模型报告](https://github.com/beilunyang/openhongguo/issues/2)描述的是能搜到剧却取不到播放信息。与成功解析轨道后还未收到媒体响应头就断开的情况分开处理。以上只比较实现和公开反馈，未安装第三方程序，未引用其运行凭据，也不能推断其生产成功率。

## 十分钟日志检查

在已拉取此分支的部署目录中执行。使用当前应用镜像运行独立只读容器，无需在服务器安装 Node。指定测试时间窗口时可用 Docker 的 `--since` 和 `--until`。使用 `LOG_LEVEL=info` 才能得到完整的成功事件。

~~~bash
app=$(docker compose -f compose.yaml -f compose.public.yaml ps -q app)
image=$(docker inspect -f '{{.Image}}' "$app")
docker logs --since 10m "$app" 2>&1 | docker run --rm -i --pull=never \
  --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --mount "type=bind,src=$PWD/ops/upstream-summary.mjs,dst=/app/ops/upstream-summary.mjs,readonly" \
  "$image" node ops/upstream-summary.mjs
~~~

如使用自定义 Compose 项目名或环境文件，查询容器时沿用部署参数。也可使用 `node ops/upstream-summary.mjs` 从标准输入读取应用 JSON 行。只输出分类计数和现有的脱敏主机分组，不能把原始日志上传到公开 issue。空窗口或日志等级不合适时，没有数据不能视为通过。

| 观察到的字段 | 建议检查 |
|---|---|
| playbackErrors 有 SOURCE_EMPTY、SOURCE_NETWORK、SOURCE_MODEL | 先查取源服务与返回格式。没有可用轨道时不进行媒体连接调优。 |
| 出现拒绝、限流、等待提示 | 停止对应请求，遵守访问权限及上游等待时间。 |
| opens 有 miss，mediaHeaders 多为 ECONNREFUSED 或 ECONNRESET | 对照相同集号、画质在另一条获准链路的首块读取。主机分组能关联主机名，不能证明两次落到同一 IP。 |
| mediaHeaders 有 200 但 downloads 反复失败 | 查首块、持续速度、文件版本和磁盘。HTTP 200 不等于完整下载。 |
| 媒体可读却无 firstFrames | 对照浏览器请求、网络、解码能力与播放限制。首帧上报缺失不等于一定没出画。 |

各项是独立事件计数。已完成任务、预热、退出与连接次数的分母不同。按用户体验判定请使用[发布验收 v2](release-v2.md)的浏览器记录。

## 可选的媒体出口

[独立配置](../compose.media-egress.yaml)仅在运维者已有合法可用、受控且允许当前内容传输的 CONNECT 网关时选用。默认的部署命令不包含它。该选项利用[现有媒体客户端](../apps/api/media/transport.ts)的 EnvHttpProxyAgent，在应用容器设置 `https_proxy`。不改变站点反代或播放配额。当前镜像未为 Node 全局启用环境代理，目录和取源使用原客户端。自定义镜像须另行确认进程全局代理和 NO_PROXY 设置。

1. 仅在隔离部署里先试。网关须校验目标主机和最终解析地址，禁止私网、回环、链路本地和云元数据目的地。远程 DNS 由网关处理。保留目标 TLS 校验，禁用流量解密。拒绝访问、地区或授权限制不能借此重试。
2. 通过受保护的部署环境变量 `MEDIA_HTTPS_PROXY` 提供网关地址。使用受信任的 HTTPS 网关，避免把凭据嵌入地址或写入 Git。Docker 管理员能读取容器环境变量。
3. 在原 Compose 文件参数末尾附加 `-f compose.media-egress.yaml`，先用 `config --quiet` 核对配置。未提供地址会停止。用同一镜像、独立项目、独立卷和不冲突的回环端口验证。不要直接在现有公网部署试用。
4. 比较同样本首块后，再用全新的冷样本执行 B，抽查连播与配额。通过后再决定是否在部署环境启用。撤销时去掉附加配置，沿用原镜像、项目、卷及参数重建应用。不要同时变更取源服务、配额或自动画质。

可先在断网容器中验证出口配置。以下本地测试仅检查不安全地址被阻止、媒体客户端按预期发送一次 CONNECT、请求目标不含路径和查询参数。模拟网关主动拒绝连接，不提供转发功能，不能证明某个生产网关可用。将 IMAGE 设为已有应用镜像。

~~~bash
docker run --rm --pull=never --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges -e https_proxy=http://127.0.0.1:18321 \
  --mount "type=bind,src=$PWD/ops/check-media-egress.mjs,dst=/app/ops/check-media-egress.mjs,readonly" \
  "$IMAGE" node ops/check-media-egress.mjs
~~~
