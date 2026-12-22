# dsh-muse-connect 交接文档

供其他 AI 审阅当前 0.2.0 候选实现、桌面版实测结果和剩余风险。

## 1. 项目目标

`dsh-muse-connect` 把已登录的个人版 Muse 注册为 DeepSeek Harness 的 `muse` provider。

DSH 继续负责上下文、工具参数校验、审批、执行和结果回传。Python bridge 负责本机 Muse 网页会话、账号池、设备节点和回合状态。

当前重点问题是 Muse 偶发出现“回复正在调用工具，但没有真正发出设备工具请求”。本轮已在真实桌面版 DSH 中复现并修复默认路径。

## 2. 当前代码状态

- 仓库：https://github.com/sizhe03/dsh-muse-connect
- 工作分支：`fix/windows-streaming-review`
- 远程分支：`origin/fix/windows-streaming-review`
- 当前版本：`0.2.0`
- 最新提交：`3ce7fa1 Make structured Muse tool transport the default`
- `main` 仍是 Alpha.21，尚未发布 npm、GitHub Release 或市场索引 Alpha.22
- Windows 专用
- Node 要求：`^24.22.3 || >=26.13.1`
- DSH 要求：`>=0.3.0-rc.1 <0.4.0-0`

最近相关提交：

```text
3ce7fa1 Make structured Muse tool transport the default
f88cbe1 Harden Muse node delivery and add opt-in structured DSH tool calls
cd9d51a Connect DSH image attachments, isolate concurrent turns and recover interrupted bridge upgrades
b634c1e Prepare 0.2.0 with staged bridge checks, guarded cutover and verified rollback
```

## 3. 工具调用实现

### 3.1 structured transport，当前默认

配置没有显式指定时，`src/config.js` 现在默认返回：

```text
toolTransport = structured
```

每个带工具的模型步骤都会生成唯一计划 ID。Muse 必须在完整回复中返回一个 JSON 计划：

```json
["call", "step-id", "tool_name", {"argument": "value"}]
```

或者返回最终答案：

```json
["answer", "step-id", "最终回答"]
```

插件会校验：

- JSON 必须完整解析
- 步骤 ID 必须匹配当前回合
- 只能调用 DSH 提供的工具
- 必填字段必须存在
- 字段类型和枚举值必须符合 schema
- 不允许额外字段
- 只允许本轮唯一最终回执
- 需要工具结果时，必须把 DSH 返回的结果带回下一步
- 检测到相同工具和相同参数重复计划时拒绝重放

DSH 继续生成工具卡片、走审批、执行工具并把结果交给下一轮 Muse。

structured 模式不注册 Muse 设备节点，不依赖 `node.invoke.request`，也不产生设备网关回执。它等待 Muse 完整回复，因此速度可能慢于真正的增量流。

### 3.2 native transport，保留为显式兼容选项

可以通过环境变量或 `provider.json` 显式启用：

```powershell
$env:MUSE_CONNECT_TOOL_TRANSPORT = 'native'
```

native 仍使用 `commands_v2`、设备注册、心跳和 `node.invoke.request`。代码中保留了启动前注册检查、心跳恢复、请求编号匹配、回执确认和失败闭锁。

真实桌面测试发现，native 路径仍可能出现 Muse 只输出“已注入上下文”却没有发出工具请求。因此它不再是默认路径。

## 4. 真实桌面版复测

### 环境

- Windows
- DSH Desktop 0.3.0-rc.4
- 实际桌面 profile：`C:\Users\10552\.dsh\profiles\desktop`
- 实际桌面 workspace：`music-dsh`
- 当前桌面插件目录：`C:\Users\10552\.dsh\local-plugins\dsh-muse-connect-0.2.0`
- 本机 bridge：`http://127.0.0.1:39139`
- bridge CDP：`39140`
- 账号数量：1
- 账号文件继续使用 Windows DPAPI 加密

### 已完成的真实操作

1. 替换桌面 profile 原来的 `dsh-muse-connect 0.1.0-beta.2`
2. 修正桌面 profile 的 `package.json` 和 `pnpm-lock.yaml` link 目标
3. 启动实际桌面 DSH
4. 在桌面模型选择器选择 `Muse（个人版） · Auto`
5. 使用 `read → edit → read` 操作工作区文件
6. 通过图片附件测试 Muse 图片理解
7. 通过纯文本消息测试无工具回答
8. 先用 native 复现工具不调用
9. 将默认配置切到 structured
10. 重启桌面后再次执行真实 `read`

### 关键结果

修复前 native 测试：

- 请求要求只读 `muse-desktop-native-check-20261222.txt`
- DSH UI 显示“已注入上下文”
- 没有产生 `read` 工具卡片
- 文件没有被工具读取
- 点击停止后本轮结束

修复后默认 structured 测试：

- 新桌面会话发送同一类只读请求
- DSH UI 先显示“已读取文件，正在思考下一步”
- 最终显示 `NATIVE-DESKTOP-5D91`
- 总耗时约 2 分 38 秒
- 临时文件按字节校验后删除

之前的 structured 桌面连续工具测试也已通过：

- `read → edit → read`
- 文件从 `status=pending` 变为 `status=verified`
- 第二次 read 返回修改后的内容
- 图片输入返回橙色虎斑猫、草地和庭院描述
- 纯文本请求原样返回指定字符串

## 5. 自动化测试

在候选分支执行：

```powershell
cd E:\codex-dshchajian\candidate-alpha22
npm test
node test/pack-check.mjs
git diff --check
```

当前结果：

- `npm test`：110 passed，0 failed
- `node test/pack-check.mjs`：通过
- `git diff --check`：通过
- structured transport 默认值、计划解析、重复防护、完整回合、取消、失败闭锁均有测试
- bridge upgrade 预检、独立 staging、账号迁移、失败回滚均有测试

## 6. Alpha.22 升级实现

新增命令：

```powershell
node .\run.mjs bridge check-upgrade
node .\run.mjs bridge upgrade --python python
```

升级步骤：

1. 检查是否有活动回合
2. 检查旧桥健康状态
3. 检查账号文件格式和 DPAPI 保护状态
4. 把新桥安装到独立 `upgrade-staging` 目录
5. 用临时端口启动新桥
6. 迁移并验证账号文件
7. 确认新桥能读回账号
8. 停止旧桥
9. 切回原端口
10. 写回 provider 配置和安装清单
11. 失败时停止残留新桥并尝试恢复旧桥
12. 保留旧桥目录，不自动删除

真实隔离目录已完成 Alpha.21 → Alpha.22 升级：

- 旧账号 1 个
- DPAPI 账号无需重新登录
- 临时端口健康检查通过
- 切回原端口后健康检查通过
- `hosts=0`
- 旧目录保留
- `install.json` 和 provider 指向 Alpha.22

真实故意破坏现场的回滚没有在日常环境执行。失败回滚已经用自动化模拟覆盖。

## 7. 当前桌面本机状态

- 桌面 DSH 已按普通方式重新启动
- 默认 bridge 保持运行
- bridge 端口 39139 正在监听
- bridge CDP 端口 39140 正在监听
- 桌面 profile 已加载 `dsh-muse-connect 0.2.0`
- 用户默认 `C:\Users\10552\.dsh-muse-connect\provider.json` 已设置 `toolTransport: structured`
- 旧插件备份保留在：
  `C:\Users\10552\.dsh\local-plugins\dsh-muse-connect-0.1.0-beta.2.backup-20261222`
- 旧 provider 备份保留在：
  `C:\Users\10552\.dsh-muse-connect\provider.json.backup-20261222-desktop`

不应把 provider 文件、账号文件、bridge `.env` 或浏览器 profile 提交到仓库，也不应把其中的密钥、Cookie 或 Bearer 内容发给其他 AI。

## 8. 已知限制和审阅重点

### 必须重点审阅

1. `src/structured.js`
   - JSON 计划解析是否足够严格
   - 是否可能被模型输出诱导执行额外字段
   - `preventReplay` 是否能覆盖多步工具回合

2. `src/adapter.js`
   - structured 工具结果是否总能回到同一会话
   - 工具执行中取消是否释放当前回合
   - 完整回复失败时是否会误报成功

3. `src/config.js`
   - 默认 structured 是否符合产品目标
   - 环境变量是否仍能显式覆盖
   - 旧 provider.json 中显式 `native` 是否保持兼容

4. `src/upgrade.js`、`src/bridge.js`
   - staging 失败时旧桥是否仍能恢复
   - 账号迁移是否只复制加密文件
   - provider 写回失败时是否保留旧配置

5. `src/turn.js`
   - SSE 分片、UTF-8、取消、回执和终止状态
   - native 设备调用超时是否始终失败闭锁

### 已知产品限制

- structured 模式等待 Muse 完整回复，工具回合可能较慢
- structured 模式不注册设备节点
- structured 模式不负责 Muse 图片和视频展示记录的媒体回传
- 媒体生成工作流继续由 `dsh-muse-media` 负责
- 当前实际模型目录只返回 `auto/auto`
- 当前桌面真实验收使用了 1 个账号
- 上游个人版 Muse 网页设备协议是非官方协议，可能限流、变更或失效
- 额度面板可能无法每次返回，检测成功不等同于精确知道本次消耗
- 用户明确要求本机测试审批无条件返回 `allowed-once`。这是本机 DSH 测试设置，不是插件新增逻辑，审阅生产行为时应恢复官方审批模块

## 9. 建议其他 AI 的审阅流程

```powershell
git clone https://github.com/sizhe03/dsh-muse-connect.git
cd dsh-muse-connect
git fetch origin fix/windows-streaming-review
git switch --detach origin/fix/windows-streaming-review
npm test
node test/pack-check.mjs
```

优先检查：

1. `3ce7fa1` 是否应该保留 structured 默认值
2. structured 是否需要进一步增加 Muse 输出格式容错，但不能放宽工具校验
3. structured 是否需要补齐媒体展示记录回传，或明确保持由 media 插件负责
4. native 是否继续作为兼容选项，还是移除入口
5. 是否需要再做多账号并发的真实桌面验收
6. 发布前是否需要在隔离目录故意触发一次真实升级失败并保存回滚证据

## 10. 证据文件

本机综合证据：

`E:\codex-dshchajian\features-020\installed-dsh\evidence\你的DSH实测.md`

其中包含 Web、桌面、账号、桥重启和工具回合的历史记录。不要把其中可能含有本机路径的文件直接公开到 npm 包中。

## 11. 审阅后的已落实修复

审阅文档中的结论已逐项判断。以下意见已确认成立并已落地：

- structured 默认值继续保留。
- structured 请求向 bundled bridge 传 `grace_timeout: 0`，正常单步完成后立即释放账号，不再无意义持有 10 秒 GRACE。
- `planInstructions` 增加字段短描述、数组 `items` 类型、枚举和有限深度的嵌套对象说明。`parsePlan` 的严格白名单、类型、必填项和额外字段校验没有放宽。
- `parsePlan` 只接受完整单层 Markdown JSON 围栏。混合自然语言、双围栏和围栏内非法参数仍拒绝。
- structured 历史中的工具结果上限现在使用 `maxToolResultChars`，仍受总 `maxHistoryChars` 预算约束，也不回传原始工具参数。
- native 终结状态会清理死会话，避免后续新消息永久得到“同一会话已有请求正在执行”。
- native 任意一步出现独立的 `node_invoke_timeout` 都失败闭锁，不再只检查第一次工具调用。
- bridge 升级回滚时，新桥停止失败不会盲目重启旧桥。
- Windows 停桥轮询改为进程内休眠，避免高频创建 `cmd.exe` 和 `ping.exe`。
- `run.mjs status` 现在显示生效的 `toolTransport`。
- README、CHANGELOG 和 package description 已同步默认 structured 语义。

媒体展示记录没有混入 structured 工具计划，继续由 `dsh-muse-media` 负责。审批无条件 `allowed-once` 仍只作为本机用户明确要求的测试设置，未被插件代码实现。

修复后的验证结果：

- Node 测试：111 passed，0 failed
- `node test/pack-check.mjs`：通过，314132 bytes，44 files
- Python bridge regression：42 tests，全部通过
- Python bridge timeout integration：通过
- `git diff --check`：通过
- 修复后的 JS 已同步到桌面实际插件目录
- 修复后的 Python bridge 已同步到实际运行 bridge 并重启，健康检查 HTTP 200，账号 1 个，DPAPI 账号可读

本轮没有声称 native 的偶发上游不调用问题已经消失。产品默认路径已经绕开该不稳定链路，native 仍作为显式兼容选项保留。

## 12. 二轮复审 R2 更新

二轮复审基线为 `d870997`。已落实：

- 修复 fenced `answer` 中包含转义 Markdown 代码块时被错误拒绝的问题。只接受完整单层外层围栏，混合正文、双围栏、错误 ID 和非法参数仍拒绝。
- 保留过期状态清理的 `!reading.has(key)` 守卫，避免图片读取期间清理活动状态。
- 新增 fenced answer 回归测试，Node 测试仍为 111 passed / 0 failed。
- `node test/pack-check.mjs` 通过，314135 bytes，44 files。
- `git diff --check` 通过。

二轮复审要求的桌面 fenced-answer 复测没有作为有效证据记录。一次自动化 UI 尝试未成功创建新会话，误把测试提示送入了已有的“多位歌手歌曲下载与换源”会话，随后已立即停止桌面进程、停止并重启 bridge。该错误不应被当作产品测试结果，也没有继续向桌面发送消息。

桌面插件目录已同步 R2-1 和 R2-2 的 JS 文件。当前 bridge 已恢复健康，账号 1 个，DPAPI 账号可读。审批模块没有恢复官方版本，因为本机无条件 `allowed-once` 是用户明确要求的测试设置，不能擅自改变。

## 13. 二轮复审最终补测

- 新增 bridge `grace=0` 回归用例，确认正常完成后立即进入 closed 并释放账号租约。
- Node 测试：111 passed / 0 failed。
- Python bridge regression：43 tests，全部通过。
- Python bridge timeout integration：通过。
- pack-check：通过，314135 bytes，44 files。
- `git diff --check`：通过。
- 最新代码提交：`4192fd6 Add zero-grace bridge regression coverage`。

桌面 Computer Use 当前只做了读取确认，绑定到实际 DSH 窗口。没有继续向旧会话输入测试内容。之前那次误发已停止，不计入桌面验收证据。
