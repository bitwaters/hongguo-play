# 使用、源码与第三方许可

本仓库各部分沿用原有许可。仓库公开可读，不代表未标明许可的独立代码自动按 MIT 授权。当前没有另设一份覆盖全部组件的许可证。

| 部分 | 来源及声明 |
|---|---|
| 取源基础模块 | [原参考项目](https://github.com/sunnysky123/hongguo-web) · [MIT](packages/source/LICENSE) |
| kid 模块 | [改动说明](packages/source/kid/NOTICE.md) · [GPL-3.0-only](packages/source/kid/LICENSE) · [组件声明](packages/source/kid/sign/NOTICE.md) |
| hevc.js | [MIT](packages/player/vendor/hevcjs.LICENSE) |
| MP4Box.js | [BSD 3 条款](packages/player/vendor/MP4Box.LICENSE) |

版本源码、Dockerfile、锁文件和构建脚本可在 [GitHub 标签](https://github.com/bitwaters/hongguo-play/tags) 查阅，镜像的 org.opencontainers.image.revision 记录发布提交。镜像中应用的声明位于 /app/NOTICE.md、/app/packages/source 和 /app/packages/player/vendor。第三方 npm 模块的许可随相应模块分发。

请在有权访问和使用相应内容的环境中部署。程序不包含剧集文件，不提供第三方内容授权。再分发、修改或组合发布前，请审阅各组件条款，保留所需声明并按适用许可提供相应源码。
