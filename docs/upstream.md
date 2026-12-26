# 上游异常处理与开源项目对照

先判断故障在目录、取源、媒体连接、接收数据还是浏览器解码。用户看到的 502 或 503 本身不足以判断原因。一次点击可能打开多个会话，触发多个主备连接。

## 分集目录与告警

V2.11 从独立目录读取基本资料和分集 ID。详情、选集和播放请求共享一次进行中的读取。完结且编号完整的剧目缓存 6 小时，连载、状态未知或残缺的目录在 10 分钟后复查。缓存有效期从上游实际返回时计算。目录与媒体文件分别管理。目录文件保存在数据卷的 `directory-v1` 目录内，完整版本与残缺版本分别原子写入，最多使用 72 小时。磁盘不存原始响应和临时图片、媒体地址，服务重启后个别封面可能要等列表刷新才恢复。

短时故障可以展示带时间的历史目录，播放仍需取得可用轨道。明确拒绝或下架会清除该剧的历史目录。目录请求失败通常退避 60 秒，上游给出更长的 Retry-After 时按更长时间等待。检查 `DIRECTORY_EMPTY`、`DIRECTORY_JSON`、`DIRECTORY_TIMEOUT`、`DIRECTORY_PARTIAL`、`DIRECTORY_LIMIT` 与 `DIRECTORY_DENIED` 可分别定位空响应、格式错误、超时、残缺、限流与拒绝。

本机向 `/health` 发送 `X-Hongguo-Monitor: 1` 可查看 `directory` 的内存、磁盘、合并、过期、实时和失败次数。最近一次实时请求记录状态、字节数、耗时与可用集数。启动约 15 秒后开始探测，每 10 分钟轮换稳定样本与近期上架样本。探测不下载视频，不把缓存命中算作实时成功。连续两轮失败时 `directory.probe.alert` 变为真，已安装的路径监控会产生 `directory.unavailable` 告警。监控脚本更新后重启对应的 hongguo-paths 服务。进程存活检查独立运行，取源和首帧指标仍来自实际播放。

排查时可分别关闭 `DIRECTORY_CACHE` 和 `DIRECTORY_PROBE` 后重建应用容器。回退镜像保留原数据卷，旧版忽略新目录文件。旧详情接口仍有空响应风险，优先关闭有问题的可选功能并保留新目录读取。


## 查到的具体做法

| 公开源码 | 实际做法 | 在这里怎样使用 |
|---|---|---|
| [kid941005/hongguo-web](https://github.com/kid941005/hongguo-web/blob/76b8ad490e10f403fb8ab2ec6fa9d97508bfa2e2/server/episode-cache.mjs#L315-L326) · [并发合并](https://github.com/kid941005/hongguo-web/blob/76b8ad490e10f403fb8ab2ec6fa9d97508bfa2e2/server/episode-cache.mjs#L398-L425) · [播放通道](https://github.com/kid941005/hongguo-web/blob/76b8ad490e10f403fb8ab2ec6fa9d97508bfa2e2/server/provider.mjs#L946-L1018) | 校验预热文件，合并同一资源的在途任务。部分分集有另一种公开播放通道。 | 本项目已有同版本缓存与任务合并。只有独立授权、同集可核实时，另一通道才有价值。不能据此前几集的可用性推断后续分集可播。 |
| [sunnysky123/hongguo-web](https://github.com/sunnysky123/hongguo-web/blob/35dd1efdeca15aeb898e392d275bb17528844ee4/server/src/service/app-source.js#L840-L850) · [退避](https://github.com/sunnysky123/hongguo-web/blob/35dd1efdeca15aeb898e392d275bb17528844ee4/server/src/service/app-source.js#L700-L706) | 解析主地址、备用地址和可选备用列表，识别 Retry-After。 | 抽查原始播放模型的字段，再决定是否有第三条线路。不要假设后端总提供额外地址。 |
| [lfkdsk/hongguo-webos](https://github.com/lfkdsk/hongguo-webos/blob/027490a41919494d9b9b7ff56efc521cfac95076/service/server.js#L262-L285) · [媒体读取](https://github.com/lfkdsk/hongguo-webos/blob/027490a41919494d9b9b7ff56efc521cfac95076/service/server.js#L305-L324) | 已落盘或准备中的分集复用，未缓存时顺序尝试返回的地址。 | 避免重复工作，保留版本、有效期、访问权限和完整性校验。已有缓存无法覆盖新集。 |
| [frostming/dsh-hongguo](https://github.com/frostming/dsh-hongguo/blob/9c4823d496cef2d49928919a6511fb1a65317e4b/index.js#L293-L307) · [独立备用源](https://github.com/frostming/dsh-hongguo/blob/9c4823d496cef2d49928919a6511fb1a65317e4b/index.js#L707-L739) | 主源有限次数退避，明确的 4xx 停止。另一个独立源有自己的镜像选择。 | 换同一轨道的临时 URL、换独立内容源、换网络出口是三件事。当前不接入未知镜像或其他站点。 |
| [skydeadpeng/hongguo-android-cast](https://github.com/skydeadpeng/hongguo-android-cast/blob/bb5120703da0f2d5d6a970cc1012e7f9e02de846/android/app/src/main/java/io/github/jackotom/hongguo/android/RegisteredPlaybackModel.java#L839-L857) | 在取播放模型的网络层处理双栈地址选择，考虑仅有 IPv4 的设备。 | 若取源成功而媒体报错，先核实媒体侧的网络表现。该代码无法证明本站是 IPv6 问题。 |
| [beilunyang/openhongguo v0.4.1](https://github.com/beilunyang/openhongguo/tree/cac5dbc0e1150c0f93e309d8de68bb483f50f499) · [分层对照](#openhongguo) | SDK 提供播放模型，命令行客户端预取下一集的模型，临近过期时再取，处理媒体失败时最多再试一个同文件备用地址。 | 可用于识别地址到期及判断备用字段是否有用。没有证据表明更换 SDK 就能让当前出口连通媒体主机。 |

[sunnysky123 的空响应报告](https://github.com/sunnysky123/hongguo-web/issues/44)和 [openhongguo 的播放模型报告](https://github.com/beilunyang/openhongguo/issues/2)描述的是能搜到剧却取不到播放信息。与成功解析轨道后还未收到媒体响应头就断开的情况分开处理。以上只比较实现和公开反馈，未安装第三方程序，未引用其运行凭据，也不能推断其生产成功率。

## openhongguo

核对版本为 [v0.4.1 的源码](https://github.com/beilunyang/openhongguo/commit/cac5dbc0e1150c0f93e309d8de68bb483f50f499)。以下按取源、切集、媒体读取分别比较。此次只审阅代码和测试用例，未安装 SDK 或运行其客户端。

| 阶段 | 源码行为 | 对本项目的意义 |
|---|---|---|
| 获取播放模型 | [ResolvePlayback](https://github.com/beilunyang/openhongguo/blob/cac5dbc0e1150c0f93e309d8de68bb483f50f499/sdk/media.go#L63-L99) 对特定取源失败提供兼容接口，包括接口返回 404 或 405。[错误分类](https://github.com/beilunyang/openhongguo/blob/cac5dbc0e1150c0f93e309d8de68bb483f50f499/sdk/errors.go#L141-L159)和[退避策略](https://github.com/beilunyang/openhongguo/blob/cac5dbc0e1150c0f93e309d8de68bb483f50f499/sdk/client.go#L128-L165)决定是否原样重试。 | 适合单独评估取源错误。取到地址后连接媒体主机被拒绝，发生在另一个阶段。 |
| 选择主备地址 | [解析字段](https://github.com/beilunyang/openhongguo/blob/cac5dbc0e1150c0f93e309d8de68bb483f50f499/internal/protocol/parse.go#L909-L914)包括 `main_url`、`backup_url`、`backup_url_1`、`backup_url_2`。[选择逻辑](https://github.com/beilunyang/openhongguo/blob/cac5dbc0e1150c0f93e309d8de68bb483f50f499/internal/protocol/parse.go#L957-L968)仅保留第一个有效地址和第一个与它不同的备用地址。 | 四个候选字段最多产生一主一备。两个不同 URL 也可能指向同一主机。 |
| 切集与过期 | [命令行预取](https://github.com/beilunyang/openhongguo/blob/cac5dbc0e1150c0f93e309d8de68bb483f50f499/internal/cliapp/play.go#L191-L237)复用下一集的播放模型。模型提供有效的 [ExpiresAt](https://github.com/beilunyang/openhongguo/blob/cac5dbc0e1150c0f93e309d8de68bb483f50f499/sdk/model/media.go#L18-L19) 且距失效不足一分钟时，使用前重新取一次。解析器读取[分集外层](https://github.com/beilunyang/openhongguo/blob/cac5dbc0e1150c0f93e309d8de68bb483f50f499/internal/protocol/parse.go#L781-L792)和[模型内层](https://github.com/beilunyang/openhongguo/blob/cac5dbc0e1150c0f93e309d8de68bb483f50f499/internal/protocol/parse.go#L844-L850)的过期字段。 | 本项目的[取源结果缓存](../apps/api/catalog/index.ts)为 5 分钟。元数据到期只影响临时地址，不能直接用它判断本地媒体文件是否换版。 |
| 媒体读取 | [命令行 withBackup](https://github.com/beilunyang/openhongguo/blob/cac5dbc0e1150c0f93e309d8de68bb483f50f499/internal/cliapp/play.go#L306-L316)在适用错误下再试一次备用地址。取消和主动停止不触发换址。[模拟测试](https://github.com/beilunyang/openhongguo/blob/cac5dbc0e1150c0f93e309d8de68bb483f50f499/internal/cliapp/app_test.go#L998-L1013)分别覆盖失败和关闭播放器。 | 不能把 SDK 的接口重试次数直接算作媒体连接次数。保留现有重试预算、权限拒绝、限流和内容版本校验。 |

**与现有片源的核对。** 对上一轮未出画的 6 集，通过本项目当前取源接口重新读取元数据。共返回 30 条原始轨道，均有两个不同且符合地址规则的主备 URL，未见编号备用字段。6 集都有分集层的 `expire_time` 和模型层的 `url_expire`，按 Unix 秒解释时均约为取样后 6 小时。这个值是声明的有效期，未实测自然失效。不同接口、时间及分集的返回可能不同。

**结论。** 暂不替换取源 SDK。原故障窗口内已取得播放信息，主要错误是收到媒体响应头之前连接被重置或拒绝。新取样未提供额外媒体主机，也没有接近过期的迹象。优先对照受控网络上的实际媒体读取。若以后出现长暂停后地址失效，先核对模型过期字段和本地缓存时限，再决定是否提前刷新。

## 取源对照与恢复条件

云端在同一出口用三部剧的第 56 至 59 集做了配对测试。每个节点对每集只取一次播放信息，轮换先后顺序，同一轮使用同一播放身份。B、HL、LF 为项目列出的 Video Tab 接口主机，生产仍用 B。三组共 36 次均取得可用模型，自动画质和编码逐集一致。对应的主备候选中分别有 3、3、4 集包含 V11。请求构造器没有指定媒体域名的选项，未找到该业务接口支持指定 V11 的依据。取样不能证明上游调度权重，也不能排除时间因素。

分两轮试用现有单集接口，每轮在连续取样中出现空响应后按测试计划提前停止该组。合计 12 次有 9 次可用，均为 V3 域名。旧版接口试取一次为空。保留默认通道和原重试总额。不能用云端访问结果推断部署网络对 V3 的可达性。

默认 `PLAYBACK_RECOVERY=refresh`。仅在部署网络确认单集接口及其媒体地址可用后，才考虑通过部署参数选择 `single`。仅当原访客重试同一分集、尚有重试余额、上次失败为 `MEDIA_ENDPOINTS_FAILED` 或 `MEDIA_BACKUP_COOLDOWN` 时，才用单集接口代替本次刷新。首次播放、预热和仅携带重试次数的请求仍用原取源通道。单集接口沿用限流、熔断与设备身份，元数据缓存单独管理，同集并发重试合并。拒绝、限流和空响应均不会继续尝试其他接口。单集接口返回空数据后，本实例暂停发起新的单集取源请求 5 分钟。已有的有效单集模型和进行中的同集请求仍能复用。暂停期间后续恢复走原接口，遵循原有冷却、限流和总重试次数。到期后在下一次符合条件的恢复时再试，不发后台探测。恢复默认策略时使用 `refresh` 并重建应用容器。

离线汇总中的 `selections` 按下载任务记录主备首选次数，`candidates` 统计每次选择中实际提供的不同主机，`firstBytes` 统计各原始候选主机最终收到非空首块的次数。主机均用截短摘要分组。重定向每一跳另计入 `hostGroups`。以上指标各有不同分母，不能代替浏览器实播统计。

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
