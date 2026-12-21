# 版本、备份和回退

首次运行 `./hongguo up` 会保存成功部署的入口、回源模式、镜像方式及版本。`.hongguo-current` 和 `.hongguo-previous` 不提交 Git。不要直接编辑这些文件。`.env` 单独管理，旧的正整数并发配置仍有效。

## 更新

```bash
git status --short
git pull --ff-only origin main
./hongguo up
./hongguo status
./hongguo doctor
```

上例适用于以脚本部署的干净 main 工作树，拉取前先核对变更和业务空闲状态。只拉代码不会替换运行容器。源码镜像按版本与提交号区分。预构建镜像默认对应检出版本，若使用 HG_TAG 请固定到已验证的版本。首次采用脚本时显式指定入口、回源和镜像方式。使用过独立项目名的部署，始终保持相同 COMPOSE_PROJECT_NAME 和工作目录。

直接用 Compose 部署的用户沿用原有参数、文件顺序和卷名。升级与回退都要明确 VERSION。仅在 shell 临时 export 的版本在重新登录后失效，建议保存部署参数到受保护的本机环境文件。修改 Caddyfile 后显式重建 public 容器。

## 备份

- 记录当前 Git 提交、容器实际镜像 ID、项目名、挂载卷以及文件列表。用 `docker inspect 容器名 --format '{{json .Mounts}}'` 查看真实挂载。
- 妥善备份本机环境文件、部署记录、证书卷、网关流量卷及受邀配置。`media` 卷含设备状态和媒体缓存。排空会话后可执行 `./hongguo stop`，再用 Docker 卷快照或可信备份工具保存。保持所有者与权限。恢复到空卷并在独立项目验证后切换。
- 收藏和进度存在浏览器 IndexedDB，需另行保留浏览器资料。不要用 `docker compose down -v` 升级。

## 回退

在上一版镜像仍在且配置兼容时，执行 `./hongguo rollback`。它复用旧版本标签和模式，不还原代码、证书或 .env。使用过可变标签或有配置变更时，先恢复备份并核对镜像 ID。直接使用 Compose 时指定旧版本和原文件列表，执行 `up -d --no-build --force-recreate --wait`。核对服务和播放后再开放流量。

更换入口模式时，先停止现有服务、备份并移走 .hongguo-current 和 .hongguo-previous，确认旧入口不会随主机重启恢复，再显式指定新模式。旧容器应在核对项目名后通过原文件列表执行 down，保留数据卷。
