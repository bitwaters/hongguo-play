# Video Tab 模块来源与许可

2026-12-18 从 [kid941005/hongguo-web](https://github.com/kid941005/hongguo-web/tree/76b8ad490e10f403fb8ab2ec6fa9d97508bfa2e2) v0.19.2 引入，适用 [GPL-3.0-only](LICENSE)。保留 [签名组件原声明](sign/NOTICE.md)。

- `tab.cjs` 节选自 `server/official.mjs`，仅保留 Video Tab 请求和轨道解析。由宿主负责匿名会话、网络、错误分类、缓存与媒体处理，按编码分别保留可选轨道。未引入其他通道、设备轮换、SDK 或转码服务。
- `sign/v5.cjs` 和 `sign/sm3.cjs` 为原文件。
- 本项目调整了 `tab.cjs` 的轨道解析，保留同一轨道随附的备用媒体地址，交由服务端校验和使用。

本目录的许可独立于上层 sunnysky123 代码的 MIT 声明。对外分发组合程序或镜像前须复核 GPL 相关义务，包括相应源码和许可的提供。
