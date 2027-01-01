# 批量网页登录与生图额度查询

## 核对的上游版本

| 项目 | 核对版本 | 登录实现 | 生图额度实现 |
| --- | --- | --- | --- |
| [jm866866/magpie-gpt-pool](https://github.com/jm866866/magpie-gpt-pool) | `4d34366262154565bdb9232902035c19463f9b50` | [auth_worker.py](https://github.com/jm866866/magpie-gpt-pool/blob/4d34366262154565bdb9232902035c19463f9b50/python/auth_worker.py#L101) | [check_image_quota](https://github.com/jm866866/magpie-gpt-pool/blob/4d34366262154565bdb9232902035c19463f9b50/python/image_worker.py#L1166) |
| [puaicg/magpie-gptpool](https://github.com/puaicg/magpie-gptpool/tree/patch/chat-image-bridge) | `c19f199f9244e677d8a01dc7c23727a4eccbccb7`，`patch/chat-image-bridge` 分支 | [auth_worker.py](https://github.com/puaicg/magpie-gptpool/blob/c19f199f9244e677d8a01dc7c23727a4eccbccb7/python/auth_worker.py#L100) | [check_image_quota](https://github.com/puaicg/magpie-gptpool/blob/c19f199f9244e677d8a01dc7c23727a4eccbccb7/python/image_worker.py#L1164)、`extract_image_quota` |
| [yang0/magpie-gptfree](https://github.com/yang0/magpie-gptfree) | `0294592d77f4178bb07d17dcefc92769b64c93f9` | [auth_worker.py](https://github.com/yang0/magpie-gptfree/blob/0294592d77f4178bb07d17dcefc92769b64c93f9/python/auth_worker.py#L100) | [quota-sweep.mjs](https://github.com/yang0/magpie-gptfree/blob/0294592d77f4178bb07d17dcefc92769b64c93f9/lib/quota-sweep.mjs) 调用额度探测，最终使用 [check_image_quota](https://github.com/yang0/magpie-gptfree/blob/0294592d77f4178bb07d17dcefc92769b64c93f9/python/image_worker.py#L1135) |

三者均不是通过 Codex OAuth 的使用量接口获取生图余额。它们先取得官方网页登录访问令牌，然后调用 `POST https://chatgpt.com/backend-api/conversation/init`，读取 `limits_progress` 中 `feature_name === "image_gen"` 的 `remaining` 和 `reset_after`。此请求不生成图片、不发送提示词、不消耗一次生图请求。

批量导入本身不等于已登录。三个上游均有独立的 Python 登录工作器，使用 `curl_cffi` 会话；仅保存密码、两步验证密钥或仅修改错误文案，无法填补缺少网页登录访问令牌的链路。

## 本项目的实现

1. 在额度面板明确点击 **批量登录并查额度**，才允许使用已保存的密码和两步验证。普通自动维护不会批量尝试密码。
2. 优先复用仍有效的访问令牌；令牌查询失败且明确为登录失效或访问拒绝时，每个账号最多重新登录一次。限流、官方验证或网络错误不重试密码。
3. 按上述上游的官方 platform 登录链路访问 `auth.openai.com/api/accounts/authorize`，使用 PKCE、随机 state 和设备标识，提交 `/api/accounts/password/verify`；仅在官方明确要求 TOTP 时提交 `/api/accounts/mfa/verify`，再通过 `/api/accounts/oauth/token` 换取令牌。这不同于本项目已有的 Codex OAuth 授权，不要求用户逐账号执行 Codex 授权。
4. 严格检查回调域名、路径、state 和官方返回的账号邮箱；网页登录令牌先通过现有加密账号库原子保存，再发起生图额度查询。Codex 的访问令牌、刷新令牌和授权状态不被覆盖。账号在查询期间被删除或修改时拒绝旧结果写回。
5. 查询使用上述 `conversation/init` 和同一生图限额字段。普通“仅查已有会话”也通过相同的 `curl_cffi` 工作器查询已有访问令牌，不再误走旧的 Node HTTP 查询通道；该操作明确禁止密码登录和 OAuth 续期。仅有会话 Cookie 的账号保留现有会话交换通道。未知、冲突、无权限或未返回生图字段一律保持未知，不填零。官方明确返回零才显示零。
6. 批量查询最多两个账号并行，Python 输出有大小上限，密码和令牌只经标准输入传递，不进入进程参数、日志、页面响应或审计。支持取消；重复点击共享活动任务；失败遵守冷却及有上限的 `Retry-After`。
7. 地区不支持或代理配置无效属于公共环境阻碍，停止继续登录剩余账号，而不是让全部账号反复撞同一个错误。已在执行的另一个请求可以完成；未查询的账号保持未知。

## 运行环境

- 需要 Python 3.10+。首次明确执行批量登录或查询已有访问令牌时，在账号库目录下的 `web-quota-python` 隔离环境安装固定版本 `curl_cffi==0.13.0`；仅有密码或仅有会话 Cookie 的普通查询不准备该环境。不生成应用安装包、不修改全局 Python 依赖，也不启动常驻 Python 服务。
- 可用 `MAGPIE_GPTFREE_PYTHON` 指定已准备好的解释器；该环境必须具有相同版本的 `curl_cffi`，否则明确报错，不擅自修改自定义环境。
- 网络优先使用 `MAGPIE_GPTFREE_PROXY`，其次使用 Python 标准库识别的环境变量代理或 Windows 系统代理。只读取已配置的代理，不探测本机端口，不自动寻找其他出口。HTTPS 证书校验始终开启，重定向不会把密码或令牌转发到其他域名。
- 手动导入官方网页会话仍作为可选方式，不再是批量账号的必经步骤。

## 不应隐藏的限制

上述网页端接口不是承诺稳定的公开 API。上游采用这些接口，不代表所有地区、网络、账号类型或登录流程都能成功。此实现不移植任何验证码、反机器人挑战或访问限制的绕过逻辑，不关闭 TLS 校验。

与上游的明确差异：这三个版本的 `auth_worker.py` 都会尝试调用 `build_sentinel_token` 来处理官方登录验证。本项目未移植这一部分，不能把“采用相同登录和查询接口”表述为完整复刻上游全部验证行为。官方要求该验证时，实现会返回 `verification-required` 并停止。

1.13.2 修复了此前的误判：正常密码页也可能包含 `challenge-platform` 后台脚本，不能仅因 HTML 出现脚本地址就认定官方要求交互验证。现在提取页面可见文本，忽略脚本、样式、模板和注释；真实验证文案、明确的 `Cf-Mitigated: challenge` 响应头与官方错误响应仍阻断登录。该修复不执行、不解析求解这些安全脚本，也不生成验证凭证。

遇到验证码、邮件验证、非 TOTP 验证、官方地区限制、企业单点登录或官方接口变更时，显示具体原因并停止相应登录；需要用户在官方页面完成要求，或由官方支持解决服务可用性问题。不能靠填零、虚构额度或循环尝试密码宣称修复成功。

## 验证方法

- `npm test`：现有业务回归与新增的 Node 批量登录测试。
- `npm run test:web-quota`：无真实账号、无网络的 Python 协议测试及 Node 集成测试。覆盖密码、TOTP、state、域名、身份不一致、冷却、部分失败、未知额度和令牌写入时序。
- `npm run check`：现有静态检查；Python 测试也会直接加载新增脚本。
- 浏览器回归沿用项目既有的 `TEST_DASHBOARD` 配置，验证面板、进度、取消及隔离页面权限。

模拟接口返回已知额度的测试，只证明协议和数据处理正确，不能作为真实账号已查询成功的证据。实际验收必须另行记录可用网络下官方接口真实返回的额度；凭据和原始响应不应提交到仓库。

密码登录单账号验收：此前返回 `blocked / verification-required` 的正常密码页被后台脚本误判，不能将该旧结果当成账号确实要求官方验证的证据。修复后，一个原先仅有密码和 TOTP 的真实账号通过生产登录链路取得并加密保存网页登录令牌，官方额度接口返回剩余 **25 次**。未执行生图请求，未要求 Codex OAuth；这项单账号结果不代表所有账号均能通过官方登录。

1.13.2 随后针对同一真实账号库运行了生产批量登录及普通查询链路，结果如下（仅保留脱敏汇总）：

| 验收项 | 实测结果 |
| --- | --- |
| 账号总数 | 100；原先 1 个账号可查、99 个账号无可用会话 |
| 单账号验证后的批量登录 | 尝试其余 98 个密码登录，47 个成功；每个账号至多一次，最多两个并发 |
| 登录未完成的账号 | 51：29 个 `verification-required`、21 个 `interaction-required`、1 个 `login-failed` |
| 后续普通查询 | 100 个处理完毕，49 个已有会话执行查询，51 个缺会话跳过；密码尝试 0 次、刷新令牌尝试 0 次 |
| 普通查询返回数值额度 | **45 个**；相比修复前增加 **44 个**，即原先 99 个问题账号中的 44 个 |
| 普通查询额度未知 | 4 个；会话有效，但官方响应没有可用的数值生图额度，未填入虚构的 0 或默认额度 |
| 数据完整性 | 批量登录未改变任何原有凭据字段、未删除账号；普通查询前后全部凭据一致 |
| 本地回归 | Python 16 项通过；Node 177 项中 170 通过、7 项按环境跳过；另行启用页面测试 6 项全部通过 |

**剩余 55 个账号尚未达到“返回真实数值额度”的验收目标。** `interaction-required` 表示当前登录流程无法取得预期回调，不等同于已经证实必须验证码；`login-failed` 也不能直接判定密码错误。未绕过冷却、重复尝试密码或引入挑战求解。当前可以确认的改进是正常密码页误判已修复，以及上述 44 个新增账号的真实查询成功；不能把该结果描述为全部 99 个账号已修复。

已有令牌验收：修正普通查询按钮的通道后，使用本机账号库的 100 条记录执行实际 `checkQuota()` 批量流程，汇总为 `processed=100, checked=1, skipped=99, awaitingAuthorization=99, quotaKnown=1, failed=0`。唯一已有访问令牌的账号由官方接口返回剩余 **5 次**；其余 99 条缺少登录会话，遵守冷却并跳过。全程密码尝试、令牌续期均为零，逐条核对前后凭据未改变，没有记录邮箱、密码或原始响应。此结果只证明一个已有令牌账号的真实查询成功，不能宣称 100 个账号均已登录或均可查询，也不能把其他账号的未知额度显示成零。
