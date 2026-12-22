# Changelog

## 0.2.2

- Windows 桥密钥的 DPAPI 操作只使用标准位置的 PowerShell 7 和系统自带的 Windows PowerShell。取消按名称和自定义环境变量查找程序。校验退出码和输出格式，所有候选失败时终止操作。桥停止命令也使用系统绝对路径。
- 原生设备模式区分首次工具请求超时与后续调用超时。已有工具记录时提醒检查实际结果，避免重复操作。
- 离线验收覆盖默认结构化模式和原生模式。新增回归测试，检查中途断开后的会话复用、旧账号加密迁移和新桥停止失败后的恢复记录。
- 0.2.0 和 0.2.1 的 Python 桥与本版相同，可保留原桥并更新插件。

## 0.2.1

- Prefer PowerShell 7 for Windows DPAPI operations and fall back to Windows PowerShell when unavailable. Retry alternate executables after startup or output failures so account protection does not depend on one intermittently stalled host process.

## 0.2.0

- 默认使用结构化工具调用方式。Muse 每步返回一个计划或答案，DSH 负责审批与执行。原生设备调用保留为显式兼容选项，超时且未收到请求时会明确报错。两种方式不自动互相重试。
- 在发送前确认设备已注册且心跳正常。连接切换时重新绑定，浏览器保留尚未确认读取的事件。设置页显示每轮工具请求、网关确认、拒绝或报错的次数。
- 修复冷启动时账号预热争用、页面被提前回收及浏览器请求超时未生效的问题。清理页面时保留无关弹窗。

- 接通 DSH 当前消息的图片附件，限制类型和大小。根据消息来源区分用户请求和 DSH 自动追加的上下文。
- 设置页按账号展示最近回合及两次检测之间的周用量变化。只显示上游明确返回的词元或扣费数据。
- 隔离并发账号的超时和活动状态。流式接收兼容累积正文、跨分片换行和未带空行的末帧。
- 新增 `bridge recover`。升级意外中断后按配置和清单恢复，拒绝接管活动升级或未经确认的进程。

- 设置页分别显示插件、已安装桥和 muse2api 版本。新增 `bridge check-upgrade` 只读预检和 `bridge upgrade` 独立目录升级。Alpha.22 候选中的改动已并入此版本。
- 在临时端口验证新桥，跳过浏览器预热和自动保活。切换前复查活动回合、账号和配置。切换失败时尝试恢复安装清单及原先运行的旧桥，保留旧目录。
- 明确 Windows 安装要求，统一 Chrome 与 Edge 的路径查找，登录时优先使用已配置的浏览器。
- 简化主对话的流式事件处理，增加分片 UTF-8、合并事件与工具确认测试。

## 0.2.0-alpha.21 — 2026-12-20

- 使用 Windows 当前用户 DPAPI 加密账号文件并迁移旧数组。禁止移除忙碌账号。限制日志中的敏感字段、安装包内容以及托管桥更新入口，锁定 Python 依赖和哈希。
- 修复恢复回合交出工具后停止失效的问题。已输出正文后不再自动恢复，超时计时器维持事件循环，取消等待时间可配置。
- DSH 托管桥默认关闭浏览器跨域访问。初始化不再把密钥写入桥的 .env，启动时由插件传入。旧安装需要重新部署，账号数据仍需妥善保管。
- 限制日志读取量，在启动时轮换大日志，精简 npm 安装包。优先使用小号，不建议使用大号。

## 发布提示

- dsh-muse-media 继续负责显式的 muse_connect_image / muse_connect_video 媒体任务。
- dsh-muse-connect Alpha.21 是 Muse 对话模型 provider。选中模型后，普通对话和 DSH 工具回合都可能消耗 Muse 账号额度。
- 发布时优先使用小号或专门测试账号，大号不建议使用。两者应安装在独立 profile，避免同名包覆盖。

## 0.2.0-alpha.20 — 2026-12-20

- Confirm terminal Muse session status after the text stream ends. Keep the device online while the remote thread is still running.
- Retrieve assistant image and video presentations from the current tool-enabled turn. Check size and signature, publish without overwriting, and append the actual local paths to the final answer. Upgrading requires the bundled Python bridge.

## 0.2.0-alpha.19 — 2026-12-20

- Provide the default DSH image pricing and target hooks so switching an existing text conversation to Muse can pass the context budget check. Input remains text-only.

## 0.2.0-alpha.18 — 2026-12-20

- Recover once after an idle timeout only when a node warning occurred, remote cancellation is confirmed, and no tool call was accepted. Keep hard and receipt timeouts terminal, and never replay tool effects.
- Keep the Python integration test from leaving `__pycache__` artifacts in the vendored bridge snapshot.

## 0.2.0-alpha.17 — 2026-12-20

- Forward primary conversation text as it arrives. Close text blocks before tool calls, append only compatible history suffixes, and release abandoned iterators.

## 0.2.0-alpha.16 — 2026-12-20

- Stop before sending a tool-enabled prompt if initial registration fails. Prioritize queued results and report periodic registration and heartbeat failures separately. Probe once early on stream loss and report recovery only after both calls succeed.

## 0.2.0-alpha.15 — 2026-12-20

- Explain how to restart the local bridge after a lost connection. Flag unconfirmed remote cancellation and possible tool effects. Keep the original cause for diagnostics and never replay the failed turn.

## 0.2.0-alpha.14 — 2026-12-20

- Correlate positive gateway receipts per invocation. Reject unconfirmed delivery without replay.
- Retain bounded tool history and progress after the last user message. Mark truncated tool and system text.

## 0.2.0-alpha.13 — 2026-12-20

- Separate queue, idle and hard limits. Pass both active budgets to the Python bridge.
- Cancel the owned turn on expiry or a held upstream timeout. Never replay an accepted prompt.

## 0.2.0-alpha.12 — 2026-12-20

- Bind DSH cancellation across tool execution. Drop only the matching turn, interrupt busy waits and cancel tool result uploads on stop.
- Add unique per-turn client identities and a bridge turn response header. Allow scoped cancellation before Muse assigns a session.
- Confirm cancellation only after host cleanup and account release. Skip the normal grace period for cancelled hosts.

## 0.2.0-alpha.11 — 2026-12-19

- Coalesce concurrent model discovery and validate catalogs before caching. Isolate bridge caches by account and surface worker failures.
- Wait up to 30 seconds for the account and a browser slot without holding either resource while waiting. Record the operation type and duration, and prevent overlapping settings polls.
- Report quota freshness separately from session validity. Correct the DPAPI indicator for plaintext records and environment overrides.
- Clear stale test results when the bridge goes offline and allow immediate interaction while its model list warms up.
- Distinguish confirmed and unconfirmed cancellation. Surface rejected tool receipts without replaying the operation.

## 0.2.0-alpha.10 — 2026-12-19

- Account list now exposes a sanitized quota summary parsed from the bridge account cache: plan, weekly used percent, weekly reset, extra quota used percent, extra remaining, extra expiry and checked time. Raw quota panel text, menu items and account metadata are never returned.
- Muse Connect account rows display plan/weekly usage/reset and extra quota usage/remaining when available (updated by the `检测` action).
- Added tests for quota parsing from the observed Chinese panel text, null quota handling, and ensuring raw text such as “Meta 账户”/“升级” does not reach the browser (18 tests total).

## 0.2.0-alpha.9 — 2026-12-19

- Muse Connect account rows now provide `检测` (bridge `POST /admin/accounts/{id}/test`) and `停用`/`启用` (bridge `PATCH /admin/accounts/{id}` with `{enabled}`), alongside the two-step remove action.
- Setup service validates `set-account-enabled` (`id` + boolean `enabled`) and `test-account` (`id`), requires a healthy bridge, and keeps only the latest test summary `{id, at, ok, message}` for the card.
- Card shows testing progress, reflects bridge-updated account health (`正常`/`异常`/`已停用`/`已导入`), uses a neutral dot for disabled accounts and displays the latest test result.
- Extended setup tests for enable/disable, test result handling and invalid payloads (18 tests total).

## 0.2.0-alpha.8 — 2026-12-19

- Muse Connect settings card now lists connected accounts with label, health, enabled state and use count; each removal requires an explicit second confirmation (`移除` → `确认移除` / `取消`).
- Added `remove-account` to the authenticated setup action allowlist with a validated account id and bridge-side `DELETE /admin/accounts/{id}`.
- Added a collapsible recent bridge log viewer (last 100 lines / 12 KB) with redaction of `m2a_` keys, Cookie/hatch_sess values, Authorization lines and Bearer tokens.
- Account list is sanitized to id, label, enabled, ok, useCount and lastUsed; cookie values, expiry maps and other bridge metadata never reach the browser.
- Added tests for safe account mapping, removal validation, log redaction and updated client controls (18 tests total).

## 0.2.0-alpha.7 — 2026-12-19

- Added a DSH Web settings card for the Muse model provider (`settings.section`, `settings.section.icon`, `plugins.bundle.config`): shows bridge health, connected account count, selected model/catalog, DPAPI key status and sign-in state.
- Added authenticated loopback-only setup route `/plugins/dsh-muse-connect/setup` with explicit action allowlist: refresh, start bridge, stop bridge and open isolated Chrome login. It rejects non-local requests, bad Origin, missing `x-muse-setup` header, oversized bodies and unknown fields.
- Settings card polls every 2.5 seconds, shows login progress, disables concurrent login windows and never returns API keys, cookies or account metadata.
- Added unit tests for safe status, start/stop/login state, route security and client registration; real DSH Web UI verification is recorded separately.

## 0.2.0-alpha.6 — 2026-12-19

- Raised the default gateway/tool wait to 300 seconds and made promotion-capable tools (`timeoutMs` + `run_in_background`) return a background job 10 seconds before the Muse gateway's ~120-second device-request deadline. This prevents long pwsh commands from losing their result as `stale_request`.
- Real-account 135-second pwsh test now returns a background job at 110 seconds, `invoke_ack` is `resolved:true`, Muse calls `job_output`, receives `OVER-TOOL-TIMEOUT-9D3B` with exit code 0 and reports it in the final answer.
- `account_busy` retries for unaccepted POSTs now continue for the active turn's budget (up to 40 attempts, retry_after_s <= 60) instead of giving up after two short grace windows. Real two-session concurrency passed after 23 busy waits on the queued session.
- Added tests for gateway timeout margin, promotion budget fitting, queued parallel invokes, and repeated account-busy retries (13 tests total).

## 0.2.0-alpha.5 — 2026-12-19

- Fixed pi-native device-node registration on persistent browser connections: after the initial `node.register` succeeds, the keep-alive timer starts immediately instead of `pump()` registering the same node a second time. This removes DSH Web `node re-register` warnings and restores tool invocation after a Web turn.
- Verified in real DSH Web GUI with a real Muse account: write approval card → 允许一次; edit approval card → 允许一次; final file exact content. Deny card → 拒绝; no file created and Muse quoted the rejection.
- Added static regression assertion for the registration timer fix and updated the vendored `pi_native.py` hash.

## 0.2.0-alpha.4 — 2026-12-19

- Bundled the pinned patched `muse2api` + `pi-native` bridge runtime under `vendor/bridge/muse2api` with MIT notices and recorded source commits/hashes.
- Added `run.mjs bridge install`: copies the bundled bridge into `$MUSE_CONNECT_HOME/bridge/muse2api`, creates a private Python venv, installs `requirements.txt`, writes an owner-only install manifest and configures the provider (DPAPI key + bridge `.env`) automatically; `--start` also launches the bridge and waits for health.
- Installer refuses a non-empty target and removes a failed fresh target; added vendored snapshot integrity, path mapping, refusal and cleanup tests.
- Real full installation from the bundled source passed: venv creation, pip dependency installation, automatic config, bridge health HTTP 200 and clean stop.

## 0.2.0-alpha.3 — 2026-12-19

- Provider bridge keys are now protected with Windows DPAPI (`apiKeyProtected`) instead of plaintext `apiKey`; legacy plaintext configs are read and migrated on the next `init`.
- Added managed local bridge commands: `run.mjs bridge start|stop|status|env`. `init --backend <dir> --python <python.exe>` writes the bridge `.env` from the protected key and starts the patched loopback uvicorn service with its own PID and log files.
- `bridge stop` verifies the PID command line before terminating the process tree; bridge status reports health and account count without exposing credentials.
- Added DPAPI/config compatibility, loopback bridge environment, `.env` merge and real managed start/status/stop lifecycle checks.

## 0.2.0-alpha.2 — 2026-12-19

- Retry only a pre-send `503 account_busy` response after the bridge's `retry_after_s` grace window; never resend an accepted Muse turn.
- Added adapter resilience tests for pre-send account-busy waiting and AbortSignal cancellation posting `/pi/v1/thread/cancel`.
- Real-account built-in tool regression passed for read/glob/grep, write/edit with DSH approval allow/deny, short pwsh, 35-second pwsh, same-turn multi-tool calls and real Muse cancellation.
- Documented remaining Alpha limits (human GUI approval, longer tools, concurrent sessions, credential storage, bridge packaging).

## 0.2.0-alpha.1 — 2026-12-19

- Initial personal Muse provider under the dsh-muse-connect name.
- Dynamic model catalog, DSH tool schema → Muse `commands_v2`, tool-call/result correlation, persistent Muse turn, cancellation, init/status CLI and isolated Chrome login importer.
- Offline real-DSH regression with two scripted tool calls and live real-account `dsh_probe` receipt verification.
