<p align="center">
  <strong>Muse 对话模型 · DeepSeek Harness</strong>
</p>

<p align="center">
  把 Muse 接入 DSH 的模型选择器，让它参与对话、理解上下文，并通过 DSH 使用本地工具。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-provider-2f6fed" alt="DeepSeek Harness provider">
  <img src="https://img.shields.io/badge/version-0.2.2-blue" alt="version 0.2.2">
  <img src="https://img.shields.io/badge/platform-Windows-0078D4" alt="仅支持 Windows">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="MIT license">
</p>

<p align="center">
  <a href="#安装到-dsh隔离-profile">安装</a> ·
  <a href="#与-dsh-muse-media-的区别">产品区别</a> ·
  <a href="#一眼看懂">工作方式</a> ·
  <a href="#加入插件市场">插件市场</a> ·
  <a href="#风险与使用边界">风险说明</a>
</p>

> [!WARNING]
> **优先使用专门测试账号，不建议使用主账号。** 本插件依赖非官方个人版 Muse 网页设备协议。普通聊天、长回合、工具调用和媒体生成都可能消耗额度，服务端也可能限流、限制账号或改变协议。

**仅支持 Windows。** 内置桥使用当前 Windows 用户的 DPAPI 保护账号文件。需要 Chrome 或 Edge，以及 Python 3.11–3.15。Node.js 版本要求与 DSH 0.3.0-rc.4 一致（`^24.22.3 || >=26.13.1`）。

> [!NOTE]
> 本插件与同一作者的 [dsh-muse-media](https://github.com/sizhe03/dsh-muse-media) 面向不同场景。dsh-muse-media 是显式图片和视频工具，本插件是 Muse 对话模型 provider。两者应安装在独立 profile。

## 一眼看懂

| 你想做的事 | 应该使用 |
| --- | --- |
| 明确生成图片或视频，并拿到媒体文件 | dsh-muse-media |
| 让 Muse 参与当前 DSH 对话、阅读上下文、调用 DSH 工具 | dsh-muse-connect |

本插件把已登录的个人版 Muse 账号作为 DeepSeek Harness（DSH）的模型 provider。默认使用结构化兼容模式。Muse 每一步返回一个受校验的单步计划或答案，由 DSH 管理上下文、工具审批、工具执行和结果回传。显式选择 `native` 时才使用本机设备节点。

## 工作方式

1. 在 DSH 模型选择器中选择「Muse（个人版） · Auto」。
2. DSH 把当前对话和可用工具定义交给本机桥。默认 structured 模式把工具 schema 和当前步骤 ID 交给 Muse。
3. 本机桥通过隔离浏览器复用已登录的 Muse 网页会话。
4. Muse 返回完整的单步计划或答案，插件校验后交给 DSH 执行工具，并把结果回传到下一步。
5. structured 模式不注册设备节点，也不下载 Muse 媒体。明确的图片和视频生成任务继续使用 dsh-muse-media。

## 图片和视频示例

下面的样片来自一次真实 Muse 回合的历史记录。它们是桥从正式展示记录取回的原件，未在打包或安装时重新生成。

<p align="center">
  <img src="https://raw.githubusercontent.com/sizhe03/dsh-muse-connect/main/docs/examples/orange-cat.webp" width="720" alt="橙猫在草地上的图片示例">
</p>

<p align="center">
  橙猫图片 · WebP · 2048 × 1152
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/sizhe03/dsh-muse-connect/main/docs/examples/snow-mountain-sunset.webp" width="720" alt="雪山日落和湖泊的图片示例">
</p>

<p align="center">
  最新雪山图片 · WebP · 2048 × 1152
</p>

<p align="center">
  <a href="https://github.com/sizhe03/dsh-muse-connect/blob/main/docs/examples/orange-cat.mp4">▶ 播放橙猫视频示例</a>
</p>

视频原件为 1280 × 720、5 秒、H.264 + AAC。示例用于展示回传和校验链路，不代表每次对话都会生成图片或视频。

## 与 dsh-muse-media 的区别

| 项目 | dsh-muse-media | dsh-muse-connect 0.2.2 |
| --- | --- | --- |
| DSH 角色 | 提供 muse_connect_image 和 muse_connect_video 工具 | 注册 muse 模型 provider |
| 触发方式 | 明确提交图片或视频任务 | 选中 Muse 后，普通对话也会发送给 Muse |
| 主要输出 | 图片、视频和任务回执 | 模型文字和 DSH 工具回合 |
| 适合场景 | 可控的媒体生成工作流 | 需要 Muse 参与推理和工具协作的 DSH 对话 |
| 风险范围 | 主要集中在媒体生成任务 | 覆盖普通对话、长回合和工具调用 |

dsh-muse-media 的 README、安装包和账号配置不要被本插件覆盖。两个产品使用不同的安装目录和 profile。

## 加入插件市场

本仓库提供一个 DSH 自定义插件市场索引。打开 DSH 的「插件 → Discover → Add index source」，填入下面的 HTTPS 地址：

<p align="center">
  <code>https://raw.githubusercontent.com/sizhe03/dsh-muse-connect/main/market/index.json</code>
</p>

DSH 官方安装包目前不预置第三方索引。添加后，Discover 会显示本插件的版本卡片，安装前仍会展示 npm 来源和版本确认。只添加你信任的索引源。

## 风险与使用边界

**发布建议：优先使用小号或专门测试账号。大号不建议使用。** 本插件依赖非官方个人版 Muse 网页设备协议，服务方可能限流、限制账号或改变协议。普通聊天、自动工具调用和失败重试都可能消耗额度。连接中断时也可能无法确认远端任务是否已经停止。任何已经执行的文件写入或命令不会因为点击停止而撤销。

使用前请确认：

- 不要把敏感提示词、私有文件内容或生产环境凭据发送给 Muse。
- 不要用多账号轮换规避额度或频率限制。
- 看到超时、断桥或“已生成”的文字承诺时，先检查实际工具结果和输出目录，再决定是否重试。
- 请为 Muse Connect 使用独立 profile，保留日常环境中 dsh-muse-media 的安装和账号配置。

## 工具请求与回执

### 需要稳定调用本地工具时

如果 Muse 只回复“正在调用”或报 `node_invoke_timeout`，先核对 DSH 工具记录及已生成的文件。默认使用结构化兼容模式。请先关闭对应 profile 的旧 DSH 进程，保留本地桥。

```powershell
$env:MUSE_CONNECT_TOOL_TRANSPORT = 'structured'
dsh --profile muse-connect
```

也可在现有 `provider.json` 添加 `"toolTransport": "structured"` 并重启 DSH。环境变量优先，显式改为 `native` 可恢复原生设备模式。打开「设置 → Muse Connect」查看当前工具调用方式。

兼容模式下，每个步骤用独立编号。插件只处理本轮成功结束后返回的完整结构化回复，核对步骤编号、工具名、必填参数及基本类型。DSH 继续负责最终参数校验、权限审批和执行。请保留审批，逐次核对请求。步骤编号用于关联请求，不能阻止恶意提示诱导模型提出操作。

每次工具调用后会将 DSH 提供的历史和结果摘要发给 Muse，启动下一次模型请求。长结果受历史预算限制。启用工具时会等待完整回复，耗时和额度消耗可能增加。此模式不注册设备，不产生设备网关回执，也不下载 Muse 生成的媒体。工具执行情况请查看 DSH 工具卡片。两种模式不会自动切换或重发失败任务。

### 原生设备模式（兼容选项）

使用原生设备模式时，请先核对插件与桥的版本。每轮的设备名和编号带有相同的随机后缀。新页面注册后，桥在发送任务前会跨越启动阶段检查心跳，默认至少观察 16 秒。连接切换时会重新注册并确认心跳，超过注册预算则在发送前报错。正常运行时每隔约 4 秒发送心跳，工具结果优先提交。

在「设置 → Muse Connect → 最近回合」查看启用设备工具的回合。旧记录没有这些计数。

- **工具请求**只统计桥收到的本轮设备请求，按请求编号去重。计数为零时，聊天里的“正在调用”不能证明本机执行了操作。
- **网关确认**表示 Muse 确认收到了工具结果，拒绝和报错也可以有回执。**拒绝或报错**统计提交给网关的失败结果。
- 如果确认数少于请求数，先查看 DSH 的工具结果和实际文件，再决定是否重试。重新连接不会自动重复已受理的操作。

## 图片输入和用量记录

在 DSH 新会话中选择「Muse（个人版） · Auto」，通过输入框添加图片。发送前请确认你愿意把这些图片交给 Muse。插件只读取本次用户消息的 DSH 附件，不扫描本地文件，不抓取图片网址，也不重新上传历史图片。需要比较两张图时，请在同一条消息中附上两张。支持 PNG、JPEG、WebP 和 GIF，每轮最多 4 张，经过 DSH 处理后单张最多 8 MiB，合计最多 20 MiB。旧桥不支持图片接口时会提示升级。含图片的请求在被接收后不会自动重发。

打开「设置 → Muse Connect」，展开账号下的「最近回合」。每个账号最多保存 20 条记录，跟随账号文件加密。输入字符包含交给 Muse 的上下文，输出字节只计算流式正文，耗时从桥开始处理本轮模型请求起算。记录不含提示词、图片内容或工具参数。

只有网关在本轮唯一一条助手消息中返回明确的用量字段时，才显示对应的词元或额度。缺少扣费数据时显示「单次扣费未提供」。点击「检测」后，如果连续两次读取到同一周的重置时间和有效百分比，会显示两次检测间的变化。这个差值包括该账号在其他地方的使用。

## 升级到 0.2.2

本版只从 PowerShell 7 的标准安装位置或 Windows 系统目录调用 DPAPI，不再通过工作目录、PATH 或 `MUSE_CONNECT_POWERSHELL` 查找程序。若只安装了自定义路径的 PowerShell 7，插件会使用 Windows PowerShell。请保留现有加密配置。

原生模式下，如果前一次工具已执行而后续调用超时，先检查 DSH 工具记录和实际输出。已经发生的文件修改不会自动撤销。

先将独立 profile 中的插件更新到 0.2.2。使用原 Windows 用户和原来的 `MUSE_CONNECT_HOME`，进入该 profile 的 `node_modules/dsh-muse-connect` 目录。暂停新对话、登录和账号管理操作，等待所有回合结束。

```powershell
node .\run.mjs bridge check-upgrade
```

确认 `ready` 和 `safeToStop` 均为 `true`。如果已安装 0.2.0 或 0.2.1 的配套桥，Python 源码与依赖均未变化，通常只需更新插件并重启对应的 DSH 实例。此时设置页仍会显示桥的原安装版本。若使用更早的桥或需要同步安装版本，请执行以下命令。

```powershell
node .\run.mjs bridge upgrade --python python
node .\run.mjs bridge status
```

安装依赖和临时端口验证期间，原先运行的旧桥保持可用。临时桥只检查本地接口和账号，跳过浏览器预热与保活。切换前再次检查活动回合及账号变动。成功后请重启 DSH Web，确认设置页中的插件与已安装桥版本一致。muse2api 有独立版本号。

新桥使用 `upgrade-staging` 下的独立目录。**成功后该目录就是正在使用的安装，请勿清理。** 只迁移账号，保留旧目录和原媒体文件。旧桥的自定义 `.env` 设置需单独核对，尤其是 `MUSE_CONNECT_OUTPUT_DIR`。不要复制旧密钥。旧版明文账号数组会在写入新目录前加密，旧文件仍需自行妥善保管。

切换出错时升级器尝试恢复安装清单并重启原先运行的旧桥。检查 `bridge status` 中的版本、健康状态和账号数。如果断电或升级进程意外退出，先运行 `bridge check-upgrade`。看到 `recoveryRequired: true` 后，在同一目录运行 `node .\run.mjs bridge recover`。配置尚未切换时恢复原安装，已切换且清单匹配时保留新桥。若进程归属、活动回合或配置存在冲突，命令会保留记录，请勿手动删除锁文件或候选目录。若报告回滚失败，请保留两个目录和脱敏日志，避免重复安装。

## Alpha.21 账号保护与回合修复（历史版本）

### 账号与升级

- 新桥用 Windows 当前用户 DPAPI 加密整个 `data/accounts.json`，包括 Cookie 与代理信息。关闭插件密钥的 DPAPI 选项不会关闭账号文件加密。登录脚本打开隔离的无痕窗口。
- 新用户按下方安装步骤启动桥并登录小号。升级时请先停止旧桥，另选新的 `MUSE_CONNECT_HOME` 目录。建议在新桥重新登录。迁移已有账号时，请用同一 Windows 用户安装新桥，安装命令去掉 `--start`，首次启动前把旧桥的 `bridge/muse2api/data/accounts.json` 移入新桥相同位置，再执行 `node .\run.mjs bridge start`。请勿让两个桥同时使用同一账号文件或在旧桥里打开新格式。新桥读取旧数组后先验证加密结果，再原子替换，迁移失败保留原文件。旧安装不会由插件远程升级。
- 遇到损坏文件或 Windows 用户不匹配时，停止加载，保留原文件。可用原用户恢复加密备份，或改用新目录重新登录。不要复制旧的明文备份、浏览器数据或 `.env`。旧目录和历史备份不会被自动清理。
- 仅在账号空闲时移除，操作不注销网站会话，也不清除旧浏览器资料及其他备份。DPAPI 不防同一用户下的恶意进程，使用时会话仍在内存中。优先使用小号，不建议大号。
- Python 依赖由 `requirements.in` 生成，安装只接受 `requirements.txt` 中固定版本、匹配 SHA-256 的 wheel。安装器只复制列出的桥文件。托管桥关闭上游自更新和仓库推送。

### 实测范围

Windows 和 DSH 0.3.0-rc.4 隔离实测通过。真实编程示例收到 7 次工具确认，测试从两项失败逐步修复到全部通过。网页正文输出时点击「停止生成」后，桥确认取消，同一会话的下一条随机回执正确。独立的图片和视频回合分别保存了 2288 × 1088 WebP 和 5 秒 1280 × 720 MP4。回执、字节数和 SHA-256 均匹配，文件完整解码通过。单次结果不代表每次请求的耗时或成功率。

### 回合与日志

- 只有本轮没有输出正文且没有受理工具时，才允许在节点告警和确认取消之后恢复一次。恢复后的工具步骤继续响应停止信号。
- DSH 托管的新版桥不授权浏览器跨域访问，密钥轮换由插件管理。旧桥需要单独升级。请保留原数据目录，使用新目录安装并测试。
- 设置页只读日志末尾 64 KiB，最多显示最近 100 行、12000 个字符。启动时若日志达到 8 MiB，会轮换并保留一个旧文件。持续运行期间日志仍会增长。
- `provider.json` 可设置 `cancelTimeoutMs`，默认 50000 毫秒。过短的等待时间可能使远端停止状态无法确认。
- npm 安装包保留内置管理页。图片、视频示例和前端开发源文件仅供仓库展示及开发使用。

## Alpha.20 图片和视频回传

请同步升级随包的 Python 桥。文字流结束后，桥会核对远端任务状态。仍在执行时保持设备连接，原空闲和总时限继续有效。主对话启用工具时，桥从当前回合的助手展示记录读取媒体，保存到桥的 data/media 目录。可在桥的 .env 中用 MUSE_CONNECT_OUTPUT_DIR 指定固定的本机绝对目录。对话里的路径不能更改此设置。

支持 WebP、PNG、JPEG 和 MP4，每轮最多 12 个不同路径、合计 128 MiB。桥检查声明大小、文件头和本地文件摘要，再追加保存路径。遇到回传错误时先检查目录，避免重复生成。没有展示记录时，文字描述不能证明文件已经保存。此处说明 Alpha.20 的媒体输出。图片输入见上方 0.2.0 说明。

## Alpha.19 网页切换模型

在已有会话切换到 Muse 时，DSH 会在压缩上下文前查询图片计费。Alpha.19 提供了默认计费和尺寸查询接口，当时仅支持文本输入。新会话发送前，请确认输入框下方选中「Muse（个人版） · Auto」。

## Alpha.18 空闲超时后的有界恢复

如果设备节点曾报告注册或心跳异常，且 Muse 回合随后只触发了空闲超时，插件会等待远端取消得到终止确认，再用当前 DSH 上下文重建一次回合。每个回合最多恢复一次。没有确认取消、存在待提交工具结果、或本轮已经接受过工具调用时，插件直接报错，不会自动重放可能有副作用的操作。180 秒空闲时限和显式回合硬上限保持不变。

## Alpha.17 主对话流式输出

主对话收到正文增量即交给 DSH。遇到工具时先关闭本步文本块，再交给 DSH 执行。后续步骤不重复之前的文字。完整历史若与增量一致则不再输出，若只新增尾部则补齐尾部。如果两份正文互相冲突，保留已经输出的增量。桥只返回最终文本时仍可正常回答。中途显示的文字不表示工具已确认或任务已完成。辅助请求仍整段交付。

## Alpha.16 节点保活

含 Python 桥改动，请使用配套桥。需要工具的请求在首次设备注册超时时会在发送提示词前结束。周期保活优先让已排队的工具结果提交。调试日志区分 node.register 和 node.heartbeat 的失败，首次发现活动流中断后约一秒再次检查，持续失败则恢复四秒间隔。只有两项均成功才记录 node_recovered。保活及其恢复不延长模型空闲时限，也不会重新执行工具。

## Alpha.15 连接中断与恢复

如果连接建立、回复接收或工具结果提交期间与本地桥断开，聊天区会提示从「设置 → Muse Connect」检查桥。显示「未运行」时点击「启动桥」，恢复运行后可以在原会话发送新消息。桥进程意外退出时，远端任务可能仍在运行。请先核对已经执行的操作，插件不会自动重发中断的任务。

## Alpha.13–14 长回合与工具确认

- 等待桥接受请求、收到有效进展后的空闲等待、活动回合总时长分别计时。默认值依次为 5 分钟、3 分钟和 30 分钟。账号忙时仅重试尚未接受的请求。旧配置中明确写入的 requestTimeoutMs 仍是硬上限。
- 文本增量、有效活动、工具请求、提交及匹配的回执能续期。SSE 注释心跳和普通警告不续期。超时后尝试按归属取消，未确认时检查远端状态及本地操作再决定是否继续。
- HTTP 200 只代表桥接收了结果。每条工具结果须收到匹配的网关确认。拒绝、丢失、提交失败或等待超时均阻止本轮报告成功，不自动重做已经执行的操作。
- 普通对话重建时从 DSH 传入的消息恢复工具名称、编号、结果与出错状态，不恢复隐藏推理或原始调用参数。每条历史记录正文最多 8000 字符，优先保留最近记录。超长工具输出和系统提示会标记省略并保留首尾。无法恢复 DSH 未提供的历史。
- Python 桥沿用 Alpha.12 的协议与实现。由插件每轮下发总时限、首字及空闲时限。独立设置的 PI_NATIVE_HOLD_CAP 仍可能提前回收资源。

## Alpha.12 停止生成

- DSH 的停止信号在等待模型和交给 DSH 执行工具期间都有效。已取消的回合立即从适配器移除，后续输入会新建回合。
- 新桥可在 Muse 尚未分配会话编号时按客户端与回合标识停止。已发送的任务还需确认远端终态及本地账号释放。未确认时保留诊断记录，绝不自动重发。
- 请同时更新插件和内置桥。旧桥只能按 Muse 会话编号进行取消。真实使用时需注意已经完成的工具操作不会因停止生成而撤销。

## Alpha.11 使用说明

- 设置页、适配器和桥会合并并发的模型目录请求。桥按账号缓存有效目录，空响应、工作线程异常或超时不会写入成功缓存。
- 点击「检测」后，桥最多等 30 秒获取账号和浏览器槽位，实际会话检测及读取额度另计。账号忙时可在日志中查看占用类别。检测通过时卡片分别显示额度更新情况与读取时间。
- Windows 默认启用 DPAPI。明文记录及环境变量覆盖会显示为「明文或环境变量」。
- 内置桥也有改动。已有安装请保留原数据，使用新的 MUSE_CONNECT_HOME 执行 bridge install，并在同一环境启动 DSH。只替换插件文件不会更新已复制的 Python 桥。
- 离线测试可用 npm test 和 npm run test:offline。安装桥依赖后，用该虚拟环境的 Python 运行 python -I -B test/bridge-regression.py，测试使用临时目录和模拟浏览器。

## 当前能力

- 注册 `muse` LLM provider；模型目录从本地桥 `/pi/v1/models` 读取，当前账号返回 `auto/auto`（350000 上下文）。
- 把 DSH 当前提供的工具定义转换成 Muse `commands_v2`；数组、对象参数以 JSON 字符串传输，返回 DSH 前还原。
- 把 Muse `node.invoke.request` 映射为 DSH `tool-call`；`request_id` 直接作为 DSH `toolCallId`。
- 把 DSH 工具结果按原编号回传到 Muse 同一轮；支持同一轮连续多次工具调用。
- 取消时调用 `/pi/v1/thread/cancel`；不自动重试模型请求。桥在发送前返回 `503 account_busy` 时，按 `retry_after_s` 短暂等待后只重试尚未被接受的 POST。
- 辅助用途（`purpose`）请求不暴露设备工具，避免标题生成等调用触发工具。
- provider 侧桥密钥默认由 Windows DPAPI 保护，只有当前 Windows 用户可解封；`run.mjs` 提供本机桥的启动、停止和健康检查。
- `bridge install` 随包部署固定版本的内置 Muse 桥源码，自动创建隔离 Python 虚拟环境、安装依赖并完成 provider 配置。
- 修复 DSH Web 持久浏览器连接下 pi-native 立即重复注册设备节点的问题；真实 Web 图形界面审批允许/拒绝回归通过。
- 长命令在 DSH 工具预算到期前 10 秒转后台任务并返回 job id，避免 Muse 网关约 120 秒设备请求期限造成 `stale_request`；并发会话的 `account_busy` 在独立排队预算内持续重试。
- DSH Web 设置页新增 `Muse Connect` 账号卡片：显示桥健康、账号数量、模型目录、DPAPI 状态与登录进度，可刷新、启停桥、打开隔离 Chrome 登录窗口。
- 设置卡片支持账号列表（标签、状态、使用次数）、二次确认移除账号，以及可折叠的最近桥日志（Key/Cookie/Bearer 已脱敏）。
- 账号行支持 `检测` 与 `停用`/`启用`：调用桥真实健康检测与会话开关，卡片显示检测进度、结果和更新后的账号状态。
- 账号行显示健康检测后桥缓存的安全额度摘要：套餐、周额度已用百分比、周重置时间、额外额度已用/剩余与有效期；原始面板文本不进入浏览器。

## 安装并启动内置桥

需要一台已安装 Python 3.11–3.15（含 `venv` 与 `pip`）的 Windows 电脑；首次安装依赖需要网络或本机 pip 缓存。以下示例使用隔离目录和端口 18620：

```powershell
$env:MUSE_CONNECT_HOME = Join-Path $HOME '.dsh-muse-connect'
node .\run.mjs bridge install --python python `
  --url http://127.0.0.1:18620 --cdp-port 19220 --start
```

`bridge install` 依次执行：

1. 把随包的 `vendor/bridge/muse2api`（`muse2api` 提交 `3db24a11` + `pi-muse` 提交 `b56f7b26` 的 `pi_native.py` / `pi_host.py` + 首字节超时与节点注册心跳兼容补丁）复制到 `$MUSE_CONNECT_HOME/bridge/muse2api`。目标目录已存在且非空时拒绝覆盖；新目录安装失败会清理。
2. 用 `--python` 指定的基础 Python 在目标目录内创建 `venv`，并执行 `venv\Scripts\python.exe -m pip install --require-hashes --only-binary=:all: -r requirements.txt`。`--no-deps` 仅供调试。
3. 写入 `$MUSE_CONNECT_HOME/bridge/install.json` 安装清单（版本、时间、路径、上游提交；不含密钥）。
4. 自动执行 `init`：生成 DPAPI 保护的 `provider.json`、随机本地 Key 与桥 `.env`。
5. 带 `--start` 时立即启动桥并等待健康检查通过。

后续日常操作：

```powershell
node .\run.mjs bridge status   # 运行状态、HTTP 状态、账号数量
node .\run.mjs bridge stop     # 核对 PID 命令行后终止进程树
node .\run.mjs bridge start    # 再次启动
node .\run.mjs bridge env      # 除密钥外的桥环境
```

`bridge start` 在后台启动 `uvicorn app:app`，PID 写入 `$MUSE_CONNECT_HOME/bridge.pid`，日志追加到 `bridge.log`。Alpha.20 将桥密钥明文写入 `.env`。Alpha.21 托管桥在启动时通过进程环境接收密钥，重新执行 `init` 会清除旧的 `MUSE2API_KEY` 配置行。旧安装不会自动迁移。请限制数据目录的访问权限。Windows 默认配置的 `provider.json` 保存 DPAPI 加密记录。`--plain` 仅用于调试插件密钥，账号文件仍要求 Windows DPAPI。

已有自行准备的 patched 桥检出时，仍可手动运行 `init --backend <dir> --python <venv-python>` 接管，不复制内置源码。

## 登录账号

在另一个终端保持同一 `MUSE_CONNECT_HOME`：

```powershell
node .\scripts\login.mjs --timeout 300
```

脚本打开隔离 Chrome profile 到 muse.ai。用户手动登录后，脚本读取该隔离 profile 的 `muse.ai` Cookie，导入本地桥 `/admin/accounts`，随后关闭浏览器。只要求 `hatch_sess`；`hatch_vml` 由后端按需续期。Cookie 值不打印，也不落盘到插件目录。

检查：

```powershell
node .\run.mjs status
```

## 安装到 DSH（隔离 profile）

Windows 用户可用以下命令安装到独立的 `muse-connect` profile。DSH 会自动登记插件。发布前验证时可将包名和版本替换为本地 `.tgz` 文件的绝对路径。

```powershell
dsh plugin --profile muse-connect add dsh-muse-connect@0.2.2
```

安装后，请在该 profile 的 `node_modules/dsh-muse-connect` 目录按[内置桥说明](#安装并启动内置桥)安装并启动 Python 桥，再按[登录说明](#登录账号)用小号登录。在同一 profile 中选择「Muse（个人版） · Auto」。

如果标题生成等辅助调用也使用默认模型，可暂时禁用 `session-title-llm`。插件会按 `purpose` 走无工具辅助通道，标题生成体验尚未完整验证。

## 配置

优先级：环境变量 > `$MUSE_CONNECT_HOME/provider.json`。

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `baseUrl` / `MUSE_CONNECT_BRIDGE_URL` | `http://127.0.0.1:18620` | 只允许回环 HTTP 地址 |
| `apiKeyProtected` / `MUSE_CONNECT_BRIDGE_KEY` | 无 | 与 muse2api `MUSE2API_KEY` 一致；默认 Windows DPAPI 保护，环境变量可覆盖。旧版明文 `apiKey` 仍可读取，重新 `init` 后迁移 |
| `backendDir` / `--backend` | `bridge install` 设为 `$MUSE_CONNECT_HOME/bridge/muse2api` | 已包含 pi-native 集成与依赖的 muse2api 目录 |
| `pythonPath` / `--python` | `<backendDir>\venv\Scripts\python.exe` | 运行桥的 Python |
| `chromiumPath` / `--chromium` | 自动查找 Chrome 或 Edge | 可指定浏览器可执行文件的绝对路径。登录脚本可用 `--chrome` 或 `MUSE_CONNECT_CHROME` 单独指定 |
| `cdpPort` / `--cdp-port` | `19220` | 隔离桥使用的 Chrome DevTools 端口 |
| `provider` | `muse` | DSH provider 路由 |
| `displayName` | `Muse（个人版）` | 设置页显示名 |
| `nodeId` | `dsh-muse-connect` | 每轮附加随机后缀，和设备显示名对应 |
| `toolTransport` / `MUSE_CONNECT_TOOL_TRANSPORT` | `structured` | 可显式设为 `native` 使用原生设备模式，重启 DSH 生效 |
| `nodeDisplayName` | `DSH Muse Connect` | Muse 设备列表中显示名 |
| `receiptTimeoutMs` | `45000` | 每个工具结果等待网关确认的独立时限 |
| `cancelTimeoutMs` | `50000` | 立即发起取消，最多等待 50 秒确认。桥端默认最多等待 45 秒清理回合，收到回执即返回 |
| `maxToolResultChars` | `64000` | 单次工具结果的字符预算，超出时标注并保留首尾 |
| `queueTimeoutMs` | `300000` | 等待本地桥接受请求的总预算，含账号排队 |
| `idleTimeoutMs` | `180000` | 接受后无有效进展上限，心跳和警告不续期 |
| `requestTimeoutMs` | `1800000` | 接受后单轮安全上限，同步传给桥。旧配置显式设置的值仍生效 |
| `toolTimeoutMs` | `300000` | 注册给 Muse 的默认命令/网关等待；具备 `timeoutMs` + `run_in_background` 的工具会提前 10 秒转后台，给网关留出回传余量 |
| `MUSE_CONNECT_DEBUG=1` | 关 | 只输出事件类型、编号、字符数，不输出提示词或工具结果 |

## 测试

```powershell
npm test                 # Schema/提示词/预算、DPAPI 与配置、内置桥完整性、安装器、设置页服务与路由、目录缓存合并、账号租约与检测排队、取消归属与恢复
node test/offline-dsh.mjs --fixture  # 隔离小项目，两次修复，校验三次测试结果
node test/offline-dsh.mjs --long     # 同一流程，主动拉长至五分钟以上
python test/bridge-timeout-integration.py  # Python 桥与 Node 适配器，模拟云端
npm run test:offline     # 真实 DSH headless + 本地模拟桥，默认模式和原生模式各执行两次工具调用
```

`test/live-dsh.mjs` 是真实账号探针回归：需要桥已启动、账号已导入并设置 `MUSE_CONNECT_HOME`。2026-12-19 实测 `pass=true`：DSH 退出码 0，`dsh_probe` 只执行一次，`request_id == callId`，最终回答仅含执行生成的 receipt，耗时 138 秒。

内置桥一键安装实测（2026-12-19，全新隔离 home、无账号状态）：`bridge install --python python --start` 从内置源码复制 36 个文件，创建 venv 并成功安装 fastapi/uvicorn/pydantic/requests/websocket-client 等依赖；写入 Alpha.4 安装清单与 DPAPI 配置；桥以 PID 30308 启动，健康检查 HTTP 200；venv 内五个核心模块导入成功；`bridge stop` 返回 `stopped=true, stillAlive=false`，监听端口清零。详见 `006-J-桥一键安装证据`。

真实 DSH Web 图形审批回归（2026-12-19，隔离 Web profile + 真实账号）：在浏览器界面发送写入任务，真实审批卡片出现后点击 `允许一次`（write）与 `允许一次`（edit），最终文件精确为 `line1=EDITED-ALLOW-9C3E\nline2=second-line\n`；另一会话点击 `拒绝`，Muse 引用拒绝错误且未创建文件。回归中发现并修复 pi-native 重复 `node.register` 导致后续工具调用不可用的问题，详见 `006-L-Web图形审批真实回归.md`。

并发与超时回归（2026-12-19，Alpha.6，真实账号）：100 秒 pwsh 命令返回 `LONG-NEAR-120-6C4A`；135 秒命令在 110 秒时转后台 job，`invoke_ack resolved:true`，Muse 随后调用 `job_output` 取回 `OVER-TOOL-TIMEOUT-9D3B` 与退出码 0 并在最终回答中报告。两个并发 DSH 会话均完成，后到会话经历 23 次 `account_busy_wait` 后成功。详见 `006-M-并发与超时回归报告.md`。

真实内置工具回归（2026-12-19，隔离工作区）：

- `read` → `glob` → `grep` 同一 Muse 回合连续 3 次调用，全部完成，最终回答正确给出标记行、两个 txt 文件与命中日志。
- `write` → `read` → `edit` → `read`：DSH 对 write、edit 各发起一次审批；机器应答器分别记录 `allowed-once`，最终文件为 `line1=EDITED-ALLOW-9C3E\nline2=second-line\n`。另一次拒绝测试记录 `rejected`，工具返回错误且工作区零文件。
- `pwsh` 短命令输出 `PWSH-OK-5B1D`、退出码 0；35 秒长命令输出 `LONG-DONE-7E2A`、退出码 0，未触发设备调用超时。
- 真实取消：Muse 请求 `pwsh` 后关闭适配器，桥确认 `cancelled=true, status=interrupted, cancel_unconfirmed=false`。
- 真实运行中复现了线程 grace 期的 `503 account_busy`，新增发送前等待逻辑后下一次请求成功；自动测试覆盖该路径。

## 已知限制

- 实测模型目录返回 `auto/auto`。底层模型由 Muse 自动选择。账号套餐和周额度以最近一次检测为准。
- 主对话随正文增量流式输出，实际粒度取决于 Muse 网关事件。辅助请求在整轮完成后交付，命令行的 JSON 输出也可能合并显示。单次扣费依赖上游返回。插件不提供隐藏推理回放。
- 工具审批由 DSH 控制。使用可信的 DSH 安装，在隔离工作区确认允许和拒绝都生效后，再开放本地工具。
- 桥具备账号池和租约机制。真实验收覆盖了单账号下两个并发会话排队和同一回合多个工具顺序调用。已用两个模拟账号验证并发占用、第三轮排队及取消隔离。真实双账号和真实并行工具调用仍待验证。
- 个人版设备节点依赖第三方实现，建议始终使用隔离 profile。升级须手动执行，切换过程会短暂中断服务。

## 文件

- `index.js`：DSH 插件入口，注册 `muse` adapter 与本地设置页路由。
- `client.js`：DSH Web `Muse Connect` 设置卡片（状态轮询、启停桥、登录窗口）。
- `setup.js`：设置页后端状态、动作白名单与本地认证路由。
- `src/config.js`：配置、回环地址校验与 DPAPI 解封。
- `src/dpapi.js`：Windows DPAPI 加解密。
- `src/bridge.js`：桥环境、PID、启动、停止与健康检查。
- `src/installer.js`：内置桥源码复制、venv 创建、依赖安装与安装清单。
- `src/tool-schema.js`：DSH 工具 ↔ Muse `commands_v2` 参数映射。
- `src/prompt.js`：组装 DSH 上下文、工具目录与当前请求。
- `src/turn.js`：持久 Muse 回合、SSE、结果回传与取消。
- `src/adapter.js`：provider 合同、工具循环与会话状态。
- `run.mjs`：`init` / `status` / `bridge install|start|stop|status|env` 运维命令。
- `vendor/bridge/`：固定提交的 patched 桥源码、MIT 许可证与归属说明。
- `scripts/login.mjs`：隔离 Chrome 登录与 Cookie 导入。
- `test/`：单测、离线端到端与真实账号回归。
