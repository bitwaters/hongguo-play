# 开发与隔离测试

## 源码与许可

本仓库提供部署所需源码。开发机可以使用 Node.js 24.22.3 运行 `npm ci`、`npm run check`、`npm test`、`npm run build`。此分支附带回归测试，不含原内部测试集、样本媒体、运行数据或离线镜像。

请仅在获授权的环境中使用，遵守内容、服务和访问权限限制。仓库不授予第三方内容的分发权。各模块沿用各自许可，分发组合程序或镜像前需核对适用条款并提供所需的相应源码。

- [原参考项目](https://github.com/sunnysky123/hongguo-web) 的相关代码采用 [MIT](../packages/source/LICENSE)。
- [kid 模块来源与改动说明](../packages/source/kid/NOTICE.md)、[GPL-3.0-only](../packages/source/kid/LICENSE) 和 [组件原声明](../packages/source/kid/sign/NOTICE.md)。
- 浏览器播放器包含 [hevc.js MIT 声明](../packages/player/vendor/hevcjs.LICENSE) 和 [MP4Box.js BSD 3 条款](../packages/player/vendor/MP4Box.LICENSE)。

## 隔离并发测试

[ops/capacity.mjs](../ops/capacity.mjs) 在一次性进程内启动回环 HTTP 服务，仅使用标准输入的本地 MP4，不读取实际站点的内容、用户或缓存。按 1、5、10、30、50、100 路分别测试同集、异集和带搜索、预热的混合访问，每组分首次读取和缓存读取。模拟源延迟为 50 毫秒。指标包括首个 256 KiB 分段完成时间、排队时间、峰值内存和下载量。该测试不含浏览器解码、真实片源和互联网耗时，不能用来直接调高生产并发。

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

[HTTPS 测试](../ops/https-check/check.sh) 需要本机 Docker、Bash、OpenSSL 和上文的应用镜像及合成 MP4。设置好 `IMAGE`、`SAMPLE` 后在仓库根目录运行。

~~~bash
IMAGE="$IMAGE" bash ops/https-check/check.sh < "$SAMPLE"
~~~

脚本会在缺少指定版本时拉取固定摘要的 Nginx 镜像。两个临时容器仅共享断网的回环网络，不发布端口，不挂载生产数据。测试客户端和模拟边缘分别校验 HTTPS 证书及主机名。Nginx 引用项目的分段配置，测试专用站点只使用模拟地址和临时证书，不能作为真实站点配置。

此脚本显式启用旧上限，用于验证回退。检查内容包括五路在播、三个下载名额、排队退出、预热让位、超限等待、释放重入、磁盘预留、缓存上限和 Range 响应。各类请求在独立的分钟窗口里按默认配额计数，超过上限须返回 429，待下一窗口再确认恢复。运行约两分钟。通过只能证明本机隔离链路的行为，公网回源证书和 Cloudflare 模式需要单独核实。

## 浏览器回归

在已有生产构建的仓库根目录运行 `npm run test:ui`。准备环境时需要 Python 3、Playwright、支持 H.264 的 Chromium 或 Chrome，以及包含 libx264 的 FFmpeg。首次使用可以在虚拟环境内执行 `python3 -m pip install playwright==1.62.0`。浏览器在非标准路径时用 `CHROME_BIN` 指定可执行文件。前端修改后先运行 `npm run build`。

测试只监听回环地址，使用临时目录、固定的两季目录和 FFmpeg 生成的短片。测试覆盖多页筛选、窄屏榜单、首次观看、收藏撤销、全屏连播、跨季定位、慢加载、错误跳转和观看历史。运行时不请求上游目录或视频。失败时检查断言对应的页面操作和本机浏览器编解码能力。

### 相邻切集对照

先按页面测试说明构建。FFmpeg 需要支持 drawtext、libx264、libx265 和 AAC。选用至少 4 个逻辑处理器且内存充足的 Chromium 测试机，关闭省流量模式。下面在本机临时目录生成带帧号和 750 Hz 连续音调的样片，分别验证文件头索引和文件尾索引。每组从头连续播放并切换 5 次。

```bash
for codec in h264 hevc
do
  HANDOFF_TEST=1 TEST_CODEC=$codec NEXT_READAHEAD=0 npm run test:ui
  HANDOFF_TEST=1 TEST_CODEC=$codec NEXT_DECODE=0 npm run test:ui
  HANDOFF_TEST=1 TEST_CODEC=$codec npm run test:ui
done
HANDOFF_TEST=1 TEST_CODEC=hevc HANDOFF_FAULTS=1 npm run test:ui
```

`picture` 记录 ended 到浏览器观察到新画面的毫秒数。`sound` 记录切点附近 Web Audio 采样中最长的低于阈值的区间，忽略 2 毫秒以下波动。测试将两块媒体元素分声道采集以检测重叠，只在测试页面运行，不采集麦克风或扬声器。显示输出受浏览器调度影响。观察已就绪时画面 100 毫秒、静音 50 毫秒的目标，并检查播放路径、范围复用、全屏、控制条、提示和黑帧。故障用例另测暂停、拖动、画质变更、快速跳集、授权慢或失效、确认延迟、退出释放。
