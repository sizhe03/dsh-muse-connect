# 内置 Muse 桥源码归属与版本

本目录随 `dsh-muse-connect` 分发一个固定版本的本地桥源码快照，供 `bridge install` 复制到用户数据目录并在隔离 Python 虚拟环境中运行。源码不包含账号 Cookie、`.env`、浏览器 profile、`data/` 或测试运行时产物。

## muse2api

- 上游：https://github.com/czg86389-hub/muse2api
- 固定提交：`3db24a118e619b203bf1b18a8fbe27ef19170325`
- 许可证：MIT，原始文本见 `muse2api/LICENSE`。
- 本快照包含本机兼容补丁：
  - 0.2.0 增加受限的内联图片输入、按线程隔离的回合计时、按账号记录的用量摘要及周额度变化。
  - 0.2.0 的临时升级进程只检查本地账号和接口，跳过浏览器预热与定期保活。
  - 本地修订在 DSH 托管模式下禁用跨域授权，禁止独立轮换桥密钥，缺少密钥时拒绝请求。独立启动时默认不授权跨域，可通过 MUSE2API_CORS_ORIGINS 指定来源。
  - Alpha.16 在 `pi_native.py` 中区分周期注册与心跳错误，优先处理已排队工具结果，首次注册超时在发出提示词前结束。
  - Alpha.12 在 `app.py` 中支持取消账号排队，在 `pi_native.py` 中加入回合响应头和按归属校验的取消分支，在 `pi_host.py` 中等待清理和租约释放并跳过取消后的保留期。
  - Alpha.11 在 `app.py` 中为账号租约记录操作类别和时长。检测及额度读取限时等待，等待时不占浏览器槽位。预热清理失败也会释放租约。
  - Alpha.11 在 `pi_native.py` 中按账号合并目录请求，仅缓存有效响应。工作线程在获取失败、超时或清理异常时显式报错。
  - `app.py` 末尾注册 `pi_native.register(app, globals())`。
  - `cdp.py`：`3FA961A556117A818E57EB6481D342FA9515861134262A8EE2152B434C653F01`
  - `engine.py` 适配 `MuseTimeoutError`、`first_token_timeout`、`idle_timeout` 与 `activity_fn`，让设备调用事件为首字节等待续期。
  - 0.2.0 的 `pi_native.py` 在发送任务前跨启动阶段确认设备心跳。健康连接只发心跳，失效后重新注册。浏览器保留待读取的事件直到下一轮确认，桥按请求编号去重并记录工具计数。
  - 0.2.0 调整托管桥冷启动、页面就绪检查和设备监听时机。CDP 请求共用锁和套接字等待预算。页面清理不再点击未知弹窗的按钮。
- SHA-256：
  - `app.py`：`C125752079EF4A09B8A864E5FE5FE364D918D1108C8A27CCA7E8B51AF7411C04`
  - `config.py`：`12E317881439923A6A010D2F0C06EF0CED18FAF7E2890A9030801F523942DF59`
  - `cdp.py`：`3FA961A556117A818E57EB6481D342FA9515861134262A8EE2152B434C653F01`
  - `engine.py`：`284F7C94A08910D660FBD42146228BC4D742F80E95263FC2AC6DFD378E5928B0`

## pi-muse pi-native 集成

- 上游：https://github.com/thoitiettxl-cyber/pi-muse
- 固定提交：`b56f7b26a483db26ffa2b5bec0db04cf29dd8e5e`
- 许可证：MIT，文本见 `PI-MUSE-LICENSE.txt`。
- 复制文件：上游 `backend/pi_native.py`、`backend/pi_host.py`，位于 `muse2api/` 下供桥加载。
- SHA-256：
  - `pi_native.py`：`6505738C150FFCFA668D46723A452127B81A30EBB1BE93529082FCFA46980AFC`
  - `pi_host.py`：`7482520428B8AD7055692EC239D105974CC274679252D165DFDF947B8A73FEBD`

  - 本地新增 pi_media.py，SHA-256 为 33230370010926EB6B1925D472FD52B0413BB144FF3C8B4ECDF6CA08DFFDF36B

## Alpha.21 本地安全修订

Windows 用户 DPAPI 保护整份账号文件。托管桥拒绝忙碌账号删除，禁用上游仓库推送及在线替换，并对诊断日志脱敏。更新时请同时更新哈希记录和安装器测试。

- store.py SHA-256 1FBE4FBFC6EEF928932FFEDF817C7C96441EBC8BE639BD1BCF1BDB8855764149

- diagnostics.py SHA-256 B99E3CEEE4A027CADA2D1DD5B9BA92BBB717A66BB9A15F845A6FA11616ED6EFE

- account_vault.py SHA-256 5C979E9A4EEE8255926CE3B410EF63F02D66FD75BE40CC4AA0D1EF62988E39A9

- requirements.txt SHA-256 D9C946A6577BD6635D9897B5E6ED467418519774FB4FFFDDD8515015E6559625

- requirements.in SHA-256 2B83BEAF20992F93598F51CA7D60BEBAB84BFD8BBE975B1AEF7F77D0470827FE

## 边界

- 这是非官方个人版设备协议实现，可能随上游服务更新失效。
- Python 依赖来自 requirements.in，执行 uv pip compile vendor/bridge/muse2api/requirements.in --python-version 3.11 --universal --only-binary :all: --no-header --generate-hashes 生成 requirements.txt。安装只接受已固定版本和哈希的 wheel。
- `bridge install` 只复制本目录内的文件，不读取或打包开发机的真实账号数据。
