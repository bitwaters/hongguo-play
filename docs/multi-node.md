# 一台或多台回源机

单机可正常播放时无需配置。回源机仅转发允许的媒体连接。目录、播放信息、缓存和访问控制仍在主站。若目录本身失败，先解决主站网络。不得用额外出口绕过上游的权限或内容限制。

## 首次安装

1. 主站和网关加入同一受控的 Tailscale 网络。只允许主站访问各网关的 TCP 18443，不向公网开放。回源机使用 Linux AMD64、systemd、Git、Docker、Python 3、Bash 和 flock。管理机需要 Python 3 及对两端已验证的 SSH 登录。香港、上海旧部署直接使用[原模式](media-nodes.md)，无需迁移。
2. 在每台新网关的独立目录执行以下命令。主站及管理机也要检出同一提交的 main。替换示例 SSH 别名和 Tailscale IP。

```bash
git clone --branch main --single-branch https://github.com/bitwaters/hongguo-play.git /opt/hongguo-origin
cd /opt/hongguo-origin
git rev-parse HEAD
tailscale ip -4
```

3. 在管理机的仓库根目录逐台安装。下例只需要第一条命令即可组成双节点。每台网关使用独立主机。使用非默认仓库目录时，给对应命令指定 `HG_ORIGIN_DIR=/opt/my-origin`。系统服务账户需要能读取脚本，避免家目录和带空格的路径。

```bash
python3 ops/origin/rollout.py east root@edge1 root@main
# 有第二台时再执行
python3 ops/origin/rollout.py west root@edge2 root@main
```

4. 在主站 `.env` 设置单行 JSON。只填已实际部署的网关。名称必须与 rollout 参数一致，以小写字母开头，可含小写字母、数字和连字符，最多 31 个字符。保留 sv 等内部指标名，名称和地址不得重复。

```dotenv
MEDIA_ORIGINS='[{"name":"east","address":"100.64.0.2","bandwidth_mbps":100,"monthly_traffic_gb":650}]'
```

添加节点时替换这一行，示例包含两台。更多网关按相同格式扩展。

```dotenv
MEDIA_ORIGINS='[{"name":"east","address":"100.64.0.2"},{"name":"west","address":"100.64.0.3","bandwidth_mbps":6,"bidirectional":false}]'
```

5. 执行 `./hongguo up local origins`，公网模式改用 `./hongguo up public origins`。使用原生 Compose 时追加 `-f compose.origins.yaml`。如宿主机 Docker 自动注入外部 HTTPS 代理，先解除应用的媒体代理配置，避免双重转发。变更列表后重建应用容器。恢复单机时指定原入口与 direct。

## 行为与验证

- 自定义网关同等起步，同分按配置次序排序。保留主站直取，基于实际连接、首块、失败与负载排序。带宽为正数 Mbps 参考值。月流量为十进制 GB，默认按双向估算，可用 `bidirectional=false` 改为只计发往主站的字节。未设月流量则不做预算提醒。两者均不强制限速或停用。
- 每个新请求仍遵守原重试预算，新增网关不会让一次播放逐台重试。节点数增加也不会叠加主站对外带宽。
- 在主站执行 `curl -fsS -H 'X-Hongguo-Monitor: 1' http://127.0.0.1:3100/health`。`origins` 显示角色、路径、使用比例及下载数，`recent` 按角色提供近期性能。检查路径和实际播放，再决定是否启用。
- 可在主站 Git 工作树运行 `sh ops/origin/monitor.sh local-3100`，按回环端口调整数字。该服务通过主站采样，独立网关探测与香港流量预测仍保留在旧双回源模式。切换监测模式前先停止旧的 hongguo-paths 实例，不要让两个实例同时写同一状态文件。
- 旧版专用模式继续使用 `./hongguo up public legacy` 或原有 Compose 命令。自定义、旧版双回源、外部媒体代理三套配置不能叠加。
