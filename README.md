<p align="center">
  <img src="apps/web/public/favicon.svg" width="68" height="68" alt="">
</p>

<h1 align="center">红果短剧网页版</h1>

<p align="center">用一台主机搭建自己的短剧站，在浏览器里找剧、选季、连播和续看。</p>

<p align="center">
  <a href="https://github.com/bitwaters/hongguo-play/tags"><img alt="最新版本" src="https://img.shields.io/github/v/tag/bitwaters/hongguo-play?label=version&amp;color=ee1f34"></a>
  <a href="docs/docker.md"><img alt="Docker 支持 AMD64 和 ARM64" src="https://img.shields.io/badge/Docker-amd64%20%7C%20arm64-2496ed?logo=docker&amp;logoColor=white"></a>
  <a href="https://github.com/bitwaters/hongguo-play/actions/workflows/container.yml"><img alt="主分支构建状态" src="https://github.com/bitwaters/hongguo-play/actions/workflows/container.yml/badge.svg?branch=main"></a>
  <a href="https://github.com/bitwaters/hongguo-play/stargazers"><img alt="GitHub Stars" src="https://img.shields.io/github/stars/bitwaters/hongguo-play?style=flat&amp;logo=github&amp;label=Stars"></a>
</p>

<p align="center">
  <strong><a href="https://hg.henxie.com/">在线体验</a></strong> ·
  <a href="#快速部署">快速部署</a> ·
  <a href="#项目截图">截图</a> ·
  <a href="#部署文档">文档</a> ·
  <a href="docs/troubleshooting.md">常见问题</a>
</p>

![红果短剧首页，包含轮播推荐、剧目简介与今日推荐](docs/screenshots/home.webp)

## 核心功能

| 功&nbsp;能 | 使用体验 |
| --- | --- |
| 找剧 | 按真人剧、漫剧、AI 短剧浏览，按题材和更新状态筛选，或输入剧名搜索。 |
| 推荐 | 点击「换一批」刷新今日推荐，或按剧种查看热播榜、新剧榜和收藏榜。 |
| 选季 | 在多季合集的详情页选季、选集。播放中也能浏览其他季，点选分集才切换视频。 |
| 连播 | 按设备和网络情况预加载下一集。本季完结且相邻两季关联可信时，可在片尾倒计时后自动跨季。 |
| 播放 | 支持画质切换、倍速和全屏。优先使用浏览器原生解码，缺少 HEVC 支持时按需加载 hevc.js。 |
| 续看 | 从观看历史接着上次的进度播放。进度、收藏和搜索记录都保存在当前浏览器。 |
| 回源 | 服务器缓存已获取的视频供重复播放。单机可直连上游，也可添加多个回源节点，故障时自动切换。 |

## 快速部署

准备一台能访问上游的主机，安装 Git、Docker Engine 和 Docker Compose（v2.24.4 及以上）。单机运行无需域名、Tailscale 或额外回源机，也无需在宿主机安装 Node.js 和 FFmpeg。

```bash
git clone https://github.com/bitwaters/hongguo-play.git
cd hongguo-play
./hongguo up
```

以上命令使用 Bash。首次启动默认从源码构建镜像，需启用 BuildKit 并能下载 Node 基础镜像和 npm 依赖。要跳过本地构建，可将最后一行换成 `./hongguo up local direct image`，直接拉取 [GHCR 预构建镜像](docs/docker.md#验证预构建镜像)。

默认只允许本机访问，服务没有登录保护。远程访问可使用 SSH 隧道，或按[部署文档](#部署文档)配置访问入口。

- **本机** 打开 [http://127.0.0.1:3100](http://127.0.0.1:3100)。
- **远程 VPS** 在自己的电脑执行 `ssh -N -L 13100:127.0.0.1:3100 user@server`，替换登录名和服务器地址，再打开 [http://127.0.0.1:13100](http://127.0.0.1:13100)。
- **检查** 运行 `./hongguo doctor` 检查系统、磁盘、网络及会话。要验证真实目录、取源和首段，运行 `./hongguo doctor --play`。此选项可能缓存一整集并消耗流量。

没有 Bash 时，可在仓库根目录执行 `docker compose up -d --build --wait`。后续管理和升级请沿用首次部署时的方式。

## 项目截图

以下截图来自[在线演示站](https://hg.henxie.com/)，点击图片可查看大图。

| 分类筛选 | 漫剧热播榜 |
| :---: | :---: |
| [![分类页的剧种、题材、更新状态与排序筛选](docs/screenshots/category.webp)](docs/screenshots/category.webp) | [![按热度排列的漫剧和榜单切换入口](docs/screenshots/ranking.webp)](docs/screenshots/ranking.webp) |

### 选季与选集

每季独立保存进度。选季栏保留原季号，尚未收录分集的季度不会显示。[了解合集识别和跨季连播](docs/discovery.md#如何选季)

[![剧集详情页展示四季合集、各季集数和第四季分集列表](docs/screenshots/detail.webp)](docs/screenshots/detail.webp)

### 播放器

[![网页播放器的清晰度菜单、连播开关与侧栏选集](docs/screenshots/player.webp)](docs/screenshots/player.webp)

<details>
<summary>展开查看移动端选季界面（390 像素宽的浏览器视口）</summary>

<p align="center">
  <a href="docs/screenshots/mobile.webp"><img src="docs/screenshots/mobile.webp" width="390" alt="窄屏下展开全部十季，当前选中第十季"></a>
</p>

</details>

## 部署文档

| 场景 | 入口与文档 |
|---|---|
| 个人电脑、NAS、单台 VPS | [单机与硬件建议](docs/installation.md) · [Docker 与镜像](docs/docker.md) |
| 已有域名、宝塔、1Panel、Nginx 或 Caddy | [配置通用 HTTPS 反代](docs/reverse-proxy.md) |
| 公网 IPv4 或 NAT 端口映射 | [开放 IP 入口](docs/public.md) |
| 已有 Cloudflare 代理及公网 IP | [Cloudflare 专用模式](docs/cloudflare.md) |
| 受邀用户访问 | [口令网关](docs/configuration.md#可选-https-网关) |
| 主站加一台或多台回源 | [自定义节点](docs/multi-node.md) · [旧版香港、上海部署](docs/media-nodes.md) |

默认不设置固定播放、下载和回源名额，保留请求限频和磁盘保护。公网模式允许匿名播放，开放前请确认内容授权、流量预算和访问范围。健康检查通过只能确认应用已就绪，上游可用性取决于部署网络。

[常见问题](docs/troubleshooting.md) · [备份与升级](docs/upgrade.md) · [配置](docs/configuration.md) · [推荐与选季](docs/discovery.md) · [播放器](docs/playback.md) · [开发](docs/development.md) · [验收](docs/release-v2.md) · [许可与声明](NOTICE.md)
