# Docker 部署与镜像

默认从源码构建。脚本需在 Git 检出的仓库使用，先保存工作区里的代码改动。`.env` 由 Compose 解析，脚本不会把它当作 shell 代码执行。

```text
./hongguo up [入口] [回源] [镜像方式]
入口       local | public | tls | gateway
回源       direct | origins | legacy | egress
镜像方式   build | image
```

- `local` 只发布回环端口，也用于通用 HTTPS 反代。`public` 开启匿名 IP 入口。`tls` 在 IP 入口上增加短期 IP 证书。`gateway` 启用受邀口令。
- `direct` 主站直取。`origins` 读取自定义节点。`legacy` 使用香港和上海配置。`egress` 使用已有的[外部媒体代理](upstream.md#可选的媒体出口)。四者互斥。
- `build` 基于当前提交在本机构建。`image` 仅拉取 GHCR 预构建镜像，适用于目标版本已发布且可拉取时。当前仓库版本对应 `v2.11.0`。可在命令前设置 `HG_TAG` 选用明确的镜像版本。

### 验证预构建镜像

```bash
docker buildx imagetools inspect ghcr.io/bitwaters/hongguo-play:v2.11.0
./hongguo up local direct image
```

如果提示 denied、manifest unknown 或没有目标架构，使用 `./hongguo up local direct build`。不要将未知同名镜像当成官方镜像。受邀网关拉取模式仍需先按[受邀访问说明](configuration.md)配置。

### 直接使用 Compose

```bash
docker compose up -d --build --wait
docker compose ps
docker compose logs --since 10m app
```

若使用镜像版，执行 `docker compose -f compose.yaml -f compose.image.yaml up -d --pull always --wait`。不要同时执行源码模式的构建命令。直接使用 Compose 时，每次更新、查看与停止需沿用相同项目名、文件列表和版本。

### 镜像维护者

工作流在 main 和拉取请求执行自动检查，通过后在 AMD64、ARM64 各自的运行器构建并启动容器。推送与 package.json 版本匹配的正式 Git 标签时发布两个架构，合并为版本标签和 latest。需开启 GitHub Actions、包写权限和对应运行器，首次发布后确认包可见性和匿名拉取。公开仓库不代表包自动公开。按[许可声明](../NOTICE.md)核对分发要求。
