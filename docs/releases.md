# 更新与发布

## 版本与安装来源

`package.json` 是版本号的唯一来源。管理页标题下的运行版本来自当前本地服务，而不是远程仓库的最新版本；可以用它确认是否仍连着旧服务。最新版本的变更集中记录在 [CHANGELOG](../CHANGELOG.md)。

- **Magpie Git 仓库安装**：Magpie 将已安装提交与所选分支/标签当前提交比较；未固定 `#ref` 时跟随默认分支，GitHub 检查按宿主缓存节流。仓库更新无须存在 GitHub Release；版本显示和提交更新检测是两种不同信息。
- **固定提交**：更新固定提交的插件仍会安装所选固定提交，不会自动改为跟随分支。要接收后续提交，需在 Magpie 安装来源中显式更换为分支或标签；GitHub Release 不会自行解除固定引用。
- **Magpie 版本包或社区包**：按 Magpie 对应的软件包版本与 Automatic updates 开关管理。不要把 Git 分支策略、GitHub Release 和 npm 注册表发布混为一谈。
- **本地目录安装**：宿主使用目录内容；编辑或同步源代码后，在 Magpie 中关闭并重新启用插件以重载。

仓库的正式发布流程使用同版本 Git tag、CI 编译的 `.tgz`、`SHA256SUMS` 和来源提交记录。本流程不执行 npm publish。此前 **1.9.0—1.12.1** 有正式标签和 GitHub Release；**1.0.0—1.8.1** 及 **1.12.2—1.14.0** 只有源码版本，未建立标签或 Release。**v1.15.0 已于 2027-01-02 发布**，标签指向提交 `0fab73b20c3688113f1e1412cd02e5fa5859aece`；附带源码包、SHA-256 清单、来源提交和 provenance，经托管流水线校验。具体历史提交、日期和状态见 [版本台账](../CHANGELOG.md#发布台账)。保留历史标签原状；不能把后来合并的代码错误标成旧版本的正式发布。

## 可复现构建与自动发布

- **合并前**：CI 固定 Node.js 22.22.0，在 Ubuntu 与 Windows 运行源代码测试、在 Ubuntu 运行发布元数据与浏览器测试，并分别生成安装包；每份构建都附 SHA-256、版本及来源 Git SHA。CI 下载两份构建重新校验，拒绝同名却内容不同的包。Windows 关闭换行自动转换，确保相同提交的安装包字节一致。
- **准备新版本**：只在版本说明、`package.json` 版本和对应源码都位于目标提交后，创建 `vX.Y.Z` 标签。使用前先运行 `npm run release:preflight`，并设置 `RELEASE_TAG=vX.Y.Z`；脚本核对标签与包/说明一致并拒绝已存在的远程版本标签。不要移动已发布标签。
- **标签流水线**：推送 `v*` 标签后重新执行同一组 CI 检查。发布工作必须等源代码、浏览器和双平台打包验证全部通过，再重新下载、校验安装包、校验值、来源 SHA 和包内说明；`actions/attest-build-provenance` 为包生成 GitHub 构建证明，最后通过 GitHub CLI 创建 Release 并上传 `.tgz`、校验值、来源提交及 `release-provenance.json`。新版本用对应 `CHANGELOG` 条目作为发布说明。
- **保护规则**：不在旧提交创建新版本标签，不覆盖已有标签或 Release；Release 已存在则失败退出。版本标签、包内 package version 和 CHANGELOG 首条版本必须完全一致。
- **npm**：此流程不使用 npm publish。需要注册表发布时须另外明确授权并设置单独流程。

### 本地发布前检查

```powershell
$env:RELEASE_TAG = 'v1.15.0'
npm run release:preflight
npm run release:build -- --output-dir .tmp-release-preflight
npm run release:verify -- --artifacts-dir .tmp-release-preflight --source-commit (git rev-parse HEAD)
Remove-Item -Recurse -Force .tmp-release-preflight
Remove-Item Env:RELEASE_TAG
```

本地输出目录必须是全新或空目录。发布标签的 CI 本身生成正式包，不上传这份本地构建。

## 升级与排查

1. 在 Magpie 的插件「已安装」页面确认安装来源、分支/标签或固定提交，再执行其更新操作。页面显示的是已安装源码提交，管理页标题显示实际运行 package 版本。
2. 等正在进行的生成结束，更新并重新加载插件；必要时关闭再启用插件。重新打开管理页，检查运行版本和插件列表中的安装提交。
3. 如果列表已更新但页面仍旧，先保存未提交的编辑内容，再重新打开页面。端口变更后必须从 Magpie 重新进入，不能只刷新旧地址。未完成的写入和生成不会自动重放。
4. 如版本仍旧、端口冲突或从 1.1 及更早版本升级，完全退出 Magpie（包括托盘）后重开，并关闭自己启动的独立管理服务。不要结束无关程序。
5. 保留相同的插件选项与数据目录；不要删除账号库、加密密钥、浏览器会话或先卸载再安装。插件源代码更新与账号授权状态是两回事，更新不会自动补齐授权。

## 维护者检查

历史台账及其回归检查以 1.15.0 首次源码提交 `e16f831d10f7ecf065e460160bc25d4891021086` 为固定证据边界，覆盖此前全部 27 个版本。新版本在 CHANGELOG 顶部追加说明；不要在同一提交中引用其自身未知的最终 squash SHA，正式源码由标签与来源资产记录。

- 自 1.15.0 起实施升版检查：功能使用次版本，兼容修复使用补丁版本，不兼容变化使用主版本。运行代码、界面、Python 传输或 package.json 运行元数据的变更，必须相对 PR 基线增加版本并更新 CHANGELOG 首条；历史未升版变更在本轮明确归档，不代表历史上已执行此规则。
- PR 持续集成比较基线版本；单纯文档、测试、工作流及两份发布工具与其指定的 `release:*` 配置变更不强制升版。其他文件、依赖、入口、安装脚本、打包范围与宿主配置等运行元数据变化仍需升版。并行 PR 后合并的一项必须使用新的版本，不能复用已发布版本。
- `npm run check:release`、`npm run test:release`、`npm run check` 和 `npm test` 均应通过；界面改动运行现有浏览器测试。
- GitHub 合并提交不自动代表用户已升级。受保护版本只通过同一版本的新 Git 标签发布；标签流水线自动构建并按 CHANGELOG 生成 Release，不人工补做旧版本。
