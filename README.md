# 红果短剧桌面网页版

一台能访问上游的主机就能运行。可按真人剧、漫剧和 AI 短剧浏览或搜索。首页提供轮播和每日推荐，支持选季、选集、连播、收藏和续播。浏览器优先使用原生解码，缺少 HEVC 支持时按需加载 hevc.js。观看进度、搜索记录和收藏保存在当前浏览器，媒体缓存保存在服务器。

## 浏览与追剧

首页的「换一批」可以切换当天推荐。排行榜可按剧种查看热播、新剧和收藏排序。部分系列在详情页提供选季，播放时也能先浏览其他季的分集，选定后再切换。详见[推荐、榜单与跨季连播](docs/discovery.md)。

## 用 Docker 快速启动

准备 Git、Docker Engine、Docker Compose v2.24.4 以上和 BuildKit。源码构建需要能下载 Node 基础镜像和 npm 依赖。单机无需域名、Tailscale、额外回源机、宿主机 Node.js 或 FFmpeg。

```bash
git clone https://github.com/bitwaters/hongguo-play.git
cd hongguo-play
./hongguo up
```

Linux 和 macOS 使用 Bash。其他平台可在仓库根目录执行 `docker compose up -d --build --wait`。首次启动会构建镜像。使用脚本部署时，后续也用脚本管理同一项目。

- **本机** 打开 [http://127.0.0.1:3100](http://127.0.0.1:3100)。
- **远程 VPS** 在自己的电脑执行 `ssh -N -L 13100:127.0.0.1:3100 user@server`，替换登录名和服务器地址，再打开 [http://127.0.0.1:13100](http://127.0.0.1:13100)。默认仅本机可访问，没有登录保护。
- **检查** 运行 `./hongguo doctor` 检查系统、磁盘、网络及会话。要验证真实目录、取源和首段，运行 `./hongguo doctor --play`。此选项可能缓存一整集并消耗流量。

## 按需选择部署方式

| 场景 | 入口与文档 |
|---|---|
| 个人电脑、NAS、单台 VPS | [单机与硬件建议](docs/installation.md) · [Docker 与镜像](docs/docker.md) |
| 已有域名、宝塔、1Panel、Nginx 或 Caddy | [配置通用 HTTPS 反代](docs/reverse-proxy.md) |
| 公网 IPv4 或 NAT 端口映射 | [开放 IP 入口](docs/public.md) |
| 已有 Cloudflare 代理及公网 IP | [Cloudflare 专用模式](docs/cloudflare.md) |
| 受邀用户访问 | [口令网关](docs/configuration.md#可选-https-网关) |
| 主站加一台或多台回源 | [自定义节点](docs/multi-node.md) · [旧版香港、上海部署](docs/media-nodes.md) |

默认不设置固定播放、下载和回源名额，保留请求限频和磁盘保护。公网模式允许匿名播放，开放前请确认内容授权、流量预算和访问范围。健康检查通过只能确认应用已就绪，上游可用性取决于部署网络。

[排障](docs/troubleshooting.md) · [备份与升级](docs/upgrade.md) · [配置](docs/configuration.md) · [播放器](docs/playback.md) · [开发](docs/development.md) · [验收](docs/release-v2.md) · [许可与声明](NOTICE.md)
