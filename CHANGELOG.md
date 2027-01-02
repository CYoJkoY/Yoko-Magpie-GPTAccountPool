# Changelog

## 1.15.4 — 恢复浏览器清理错误报告

- 仅在浏览器操作原本成功时报告关闭失败；清理不会遮盖原有的手动验证提示或取消结果，也不会触发重复绘图。
- 补充浏览器清理错误回归测试；源码版本记录不代表发布标签或安装包已发布。
- 网页登录恢复保留嵌套的独立 Codex 授权限制与冷静期；保存后检查和供应商共用绘图模式选择，浏览器模式不再准备私有 HTTP 传输。
- 修正 320px 窄屏中供应商说明对话框的边框盒宽度，并允许长配置名称换行；增加溢出测试诊断，验证浅色与深色界面。
- 浏览器绘图在既有超时内等待输入框加载，避免正常页面渲染延迟被误判为不可用；等待期间继续检测验证页面和取消信号。

## 1.15.3 — 浏览器绘图恢复与响应边界修正

- 修复网页登录恢复后仍被旧网页授权维护状态拒绝的问题；只清除网页会话相关的过期维护状态，不影响独立授权维护记录。
- 将浏览器启动错误报告为可操作且不泄露诊断内容的绘图不可用错误；适配图片 base64 编码及 JSON 元数据的响应大小限制。
- 增加登录恢复、账号路由、浏览器错误及编码响应边界测试；不创建发布标签或发布包。

## 1.15.2 — 可选浏览器网页绘图与验证恢复

- 增加显式开启的可见浏览器绘图模式，恢复所选账号的完整网页会话，通过正常页面提交提示词和参考图，并下载生成结果；原 HTTP 模式仍为默认。
- 检查网页登录账号与所选账号一致；安全验证按账号暂停，由用户重新网页登录后解除。提交状态不确定、下载失败或取消时不自动重发。
- 补充浏览器安装、启动环境配置及人工恢复步骤；自动测试覆盖会话隔离、单次提交、参考图和取消。实际页面布局和真实账号绘图仍需单独验证。

## 1.15.1 — 图片账号路由与失败熔断

- 图片生成与编辑在原通道内公平轮转健康账号；单次最多尝试 3 个不同账号，仅对明确拒绝进行安全切换。
- 网页生成受理前的授权、验证、限流或能力不可用错误允许在上述上限内切换账号。
- 账号／通道独立熔断，连续失败指数退避，支持秒数与 HTTP 日期形式的 Retry-After；HTTP 200 正文／事件中的限流同样保留该等待时间；成功或凭据变更解除对应冷却。
- 网页生成受理后、未知服务器错误、网络中断及超时不自动重新生成，避免重复扣额；验证码仍需用户手动完成。
- 网页能力发现与生成共用并发预约，冷却到期只允许单账号独占探测；正文限流同样退避，验证码暂停不叠加授权冷却，不确定提交中的验证提示不触发重发。
- 补充重试上限、冷却恢复、凭据变更、通道隔离及生成受理边界回归测试；不更改账号库、不发布安装包或创建标签。

## 1.15.0 — 供应商接入完善与版本管理补齐

- 供应商原生登录菜单可选择 TXT/JSON 文件导入账号，默认不覆盖已有凭据；沿用管理页的加密账号库，不依赖管理页端口。
- 模型发现汇总多个账号已验证的能力；优先路由至已确认支持目标模型的账号，大账号池分批检查，不把局部结果当作完整权限清单。
- 加强凭据刷新后的身份与有效期检查，以及账号移除、暂停和凭据变化时的缓存失效；生成请求不因失败而自动重放。
- 收录此前合并但未单独升版的网页会话恢复、网页绘图与供应商状态改进。Codex 和网页会话保持隔离；官方验证仍须用户手动完成。
- 相对上一个正式 Release v1.12.1，累计包含图像额度维护修复、独立网页会话导入、显式批量网页登录、已有会话查询与大账号池性能优化；中间源码版本的逐项记录见下文。
- 管理页显示实际运行服务的版本，响应头提供相同版本；从 package.json 读取，不维护第二套版本常量。
- 增加版本、更新说明、标签匹配及代码变更升版检查，纳入持续集成。GitHub 合并、GitHub Release 和本机升级是不同步骤，详见 [更新与发布](docs/releases.md)。
- 标签触发完整回归与 Linux/Windows 双平台打包，校验两份包字节一致后发布安装包、SHA-256、来源提交与构建证明；不执行 npm 发布。

## 1.14.0 — 账号池吞吐与闲置优化

- 限制账号发现和执行开销，改善大账号池吞吐与空闲时的资源使用。
- 修复浏览器会话和上游图像传输；隔离网页会话与 Codex 授权状态，明确图像模型发现和生成流程。
- 补足供应商状态显示以及官方网页登录后的可恢复路径。

## 1.13.2 — 密码登录页识别

- 停止把正常密码页误判为验证挑战，保留显式网页登录和验证恢复路径。

## 1.13.1 — 已有会话查询

- 通过上游传输查询已有会话的图像额度。

## 1.13.0 — 网页登录与图像额度

- 支持显式批量网页登录及网页会话图像额度查询。

## 1.12.4 — 官方网页会话导入

- 可以导入官方网页会话，不要求 Codex OAuth 授权。

## 1.12.3 — 隔离的网页额度查询

- 网页额度查询不再依赖 Codex OAuth；保持 Codex 与网页凭据分离。

## 1.12.2 — 图像额度维护

- 修复图像额度查询并改进账号维护响应。

## 1.12.1 — 区分额度错误与授权

- 不把额度端点返回错误当成账号 OAuth 失效。

## 1.12.0 — 授权生命周期与维护进度

- 加强授权生命周期、维护状态和维护进度反馈。

## 1.11.1 — 授权对话框

- 改进官方授权对话框的交互与状态展示。

## 1.11.0 — 顺序官方授权

- 顺序执行官方授权，并校验所选账号的身份。

## 1.10.2 — 维护与授权状态一致

- 修复账号维护和额度查询相关的授权状态一致性。

## 1.10.1 — 密码账号状态

- 明确密码账号与可维护授权状态的区别。

## 1.10.0 — 图标与账号管理

- 修复 Magpie 插件图标并完善账号授权管理入口。

## 1.9.0 — 官方设备码授权

- 增加官方设备码授权流程。

## 1.8.1 — 原生供应商同步修复

- 修复账号池供应商同步与模型发现；本条依据对应源码提交整理，未建立正式 Release。

## 1.8.0 — 原生账号池供应商

- 集成 Magpie 原生账号池供应商；本条依据对应源码提交整理，未建立正式 Release。

## 1.7.0 — 后台维护

- 增加账号续期、额度检查和有条件的清理；本条依据对应源码提交整理，未建立正式 Release。

## 1.6.0 — 加密完整账号导入

- 支持完整账号的加密批量导入；本条依据对应源码提交整理，未建立正式 Release。

## 1.5.0 — 供应商名单导入

- 改善销售方账号列表识别和批量导入复核；本条依据对应源码提交整理，未建立正式 Release。

## 1.4.0 — 混合格式导入

- 识别混合地址列表、表格标题与 Markdown，提供逐行导入反馈；本条依据对应源码提交整理，未建立正式 Release。

## 1.3.0 — 导入预览与筛选

- 增加多格式批量预览、本地管理页保活和更快的筛选；本条依据对应源码提交整理，未建立正式 Release。

## 1.2.0 — 宿主更新衔接

- 协调宿主更新和端口变化时的管理页交接；本条依据对应源码提交整理，未建立正式 Release。

## 1.1.0 — 额度管理

- 改善额度管理与管理页刷新；本条依据对应源码提交整理，未建立正式 Release。

## 1.0.1 — 端口交接与管理页操作

- 重试端口交接并恢复 Magpie 1.0.1 中的管理页操作；本条依据对应源码提交整理，未建立正式 Release。

## 1.0.0 — 初始账号管理

- 初始账号池管理插件；同版本后续提交改善重复快照性能，并补齐透明 PNG/SVG 图标。本条依据源码历史整理，未建立正式 Release。

## 发布台账

“正式 Release”按 GitHub Release 和对应远程标签核实；源码版本不等于已发布版本。台账覆盖源码历史中的全部 27 个版本。“对应源码提交”指首次引入该版本的提交；本轮最终发布提交以 v1.15.0 标签为准。v1.15.0 发布前已有 8 个正式 Release，最新为 v1.12.1；不补造其他历史标签。

| 版本 | 对应源码提交 | GitHub Release | 发布日期（UTC） |
| --- | --- | --- | --- |
| 1.15.0 | [`e16f831`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/e16f831d10f7ecf065e460160bc25d4891021086) | [v1.15.0](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/releases/tag/v1.15.0)（源码提交 [`0fab73b`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/0fab73b20c3688113f1e1412cd02e5fa5859aece)） | 2027-01-02 |
| 1.14.0 | [`812b67f`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/812b67fe1e7a25252f5c8a2e32a127bf138e8bee) | 未发现标签或 Release | — |
| 1.13.2 | [`bd2ad6f`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/bd2ad6f17c9ca49d910681d5a313b7d88790fe11) | 未发现标签或 Release | — |
| 1.13.1 | [`03f86c5`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/03f86c546f4cbedc0cad730be32a07ea4d1cc543) | 未发现标签或 Release | — |
| 1.13.0 | [`938faf8`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/938faf8bd8a6be249678fa8f79933468336517a4) | 未发现标签或 Release | — |
| 1.12.4 | [`380220f`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/380220fe4aff1c0b374d4540ca14f30b23c9da65) | 未发现标签或 Release | — |
| 1.12.3 | [`5bbc930`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/5bbc93010b80b41c30c3ae763005a583dfbe835e) | 未发现标签或 Release | — |
| 1.12.2 | [`12fe689`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/12fe6891855af3add04f788efb1a501172e61d54) | 未发现标签或 Release | — |
| 1.12.1 | [`8004f45`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/8004f451d5b23385d6d6658c52dbba3556bf4fc2) | [`v1.12.1`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/releases/tag/v1.12.1) | 2027-01-01 09:35:56 |
| 1.12.0 | [`27df71f`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/27df71fe85703b4de8d84b110991079fa2ccf5c5) | [`v1.12.0`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/releases/tag/v1.12.0) | 2027-01-01 09:03:41 |
| 1.11.1 | [`89be0fc`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/89be0fcba98696a95c800a7aa245dafee45543fc) | [`v1.11.1`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/releases/tag/v1.11.1) | 2027-01-01 08:32:51 |
| 1.11.0 | [`302a978`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/302a978de232c1f818d42fac2e60d00bfab19ca8) | [`v1.11.0`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/releases/tag/v1.11.0) | 2027-01-01 08:16:30 |
| 1.10.2 | [`9cb6dd2`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/9cb6dd2dbcf47c063c130ae8867b67af381cda37) | [`v1.10.2`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/releases/tag/v1.10.2) | 2027-01-01 08:00:05 |
| 1.10.1 | [`0b4a463`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/0b4a463af055907d611d4a8c39ba10d89ddb085a) | [`v1.10.1`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/releases/tag/v1.10.1) | 2027-01-01 07:45:28 |
| 1.10.0 | [`e5772fa`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/e5772fa55ea0174c1dc48b7452a66cb3e4d5d4dc) | [`v1.10.0`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/releases/tag/v1.10.0) | 2027-01-01 07:06:26 |
| 1.9.0 | [`198921f`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/198921f7344bcfd0a3ccefacd84af975af6c5d8c) | [`v1.9.0`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/releases/tag/v1.9.0) | 2027-01-01 06:31:19 |
| 1.8.1 | [`1d2f3aa`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/1d2f3aaac5e805e94477fe00999b19d53f917c0a) | 未发现标签或 Release | — |
| 1.8.0 | [`1aaff54`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/1aaff54cb4343727a766bb4d82821e4eb3d7d78b) | 未发现标签或 Release | — |
| 1.7.0 | [`ec17ed1`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/ec17ed1cb70beaa64a62cf07825e2098364277e3) | 未发现标签或 Release | — |
| 1.6.0 | [`e5e5164`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/e5e5164b330d2434fc4415036fd99d5b0af310e1) | 未发现标签或 Release | — |
| 1.5.0 | [`3e8fadc`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/3e8fadc7b8d0db2362c231c5356dd6080e995639) | 未发现标签或 Release | — |
| 1.4.0 | [`450b338`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/450b33840bc439d616b9649d0d8abe90e245916a) | 未发现标签或 Release | — |
| 1.3.0 | [`8524d10`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/8524d108023297a9b02c438af5332039b4c15177) | 未发现标签或 Release | — |
| 1.2.0 | [`bb51697`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/bb516979f6c67b137b2723fbd52f752c4291e5dc) | 未发现标签或 Release | — |
| 1.1.0 | [`51e6e55`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/51e6e55378174768c66b39f3c1e92108e24f02a6) | 未发现标签或 Release | — |
| 1.0.1 | [`c269f44`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/c269f44d848de95cc8d722abd02b2b05b4b51fd1) | 未发现标签或 Release | — |
| 1.0.0 | [`cd745c0`](https://github.com/CYoJkoY/Yoko-Magpie-GPTAccountPool/commit/cd745c0c5f0088258ef1b2122bb443e0898efcce) | 未发现标签或 Release | — |

### 升级与验证边界

- 无需迁移账号库或重新导入；保留原来的插件选项、数据目录与加密密钥。不要通过删除数据或卸载插件来排查更新。
- 在 Magpie 中更新并重载插件后，重新打开管理页，确认标题下的运行版本与所安装版本一致。如果仍是旧版，按[升级排查步骤](docs/releases.md#升级与排查)检查安装来源、固定引用及旧进程。
- 自动化测试不等于真实账号授权或真实绘图验收；本版不宣称完成未执行的端到端真实账号验证。

1.14.0 及更早的历史说明保留在 [README](README.md#1140--bounded-account-pool-work-and-lower-idle-activity)。
