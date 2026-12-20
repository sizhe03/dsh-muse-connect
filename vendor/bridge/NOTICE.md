# 内置 Muse 桥源码归属与版本

本目录随 `dsh-muse-connect` 分发一个固定版本的本地桥源码快照，供 `bridge install` 复制到用户数据目录并在隔离 Python 虚拟环境中运行。源码不包含账号 Cookie、`.env`、浏览器 profile、`data/` 或测试运行时产物。

## muse2api

- 上游：https://github.com/czg86389-hub/muse2api
- 固定提交：`3db24a118e619b203bf1b18a8fbe27ef19170325`
- 许可证：MIT，原始文本见 `muse2api/LICENSE`。
- 本快照包含本机兼容补丁：
  - 本地修订在 DSH 托管模式下禁用跨域授权，禁止独立轮换桥密钥，缺少密钥时拒绝请求。独立启动时默认不授权跨域，可通过 MUSE2API_CORS_ORIGINS 指定来源。
  - Alpha.16 在 `pi_native.py` 中区分周期注册与心跳错误，优先处理已排队工具结果，首次注册超时在发出提示词前结束。
  - Alpha.12 在 `app.py` 中支持取消账号排队，在 `pi_native.py` 中加入回合响应头和按归属校验的取消分支，在 `pi_host.py` 中等待清理和租约释放并跳过取消后的保留期。
  - Alpha.11 在 `app.py` 中为账号租约记录操作类别和时长。检测及额度读取限时等待，等待时不占浏览器槽位。预热清理失败也会释放租约。
  - Alpha.11 在 `pi_native.py` 中按账号合并目录请求，仅缓存有效响应。工作线程在获取失败、超时或清理异常时显式报错。
  - `app.py` 末尾注册 `pi_native.register(app, globals())`。
  - `engine.py` 适配 `MuseTimeoutError`、`first_token_timeout`、`idle_timeout` 与 `activity_fn`，让设备调用事件为首字节等待续期。
  - `pi_native.py` 在首次 `node.register` 成功后立即记录心跳窗口，避免 `pump()` 在同一连接上立刻重复注册（DSH Web 长连接下会触发 `node re-register` 警告并导致工具节点不可用）。
- SHA-256：
  - `app.py`：`5F0EBB513BB6FD5C4EF26F75459C94072B8649595D626D34CEC45362339C0178`
  - `config.py`：`12E317881439923A6A010D2F0C06EF0CED18FAF7E2890A9030801F523942DF59`
  - `engine.py`：`B9B87A6138EB8B62FF748A88D496C6F42EB457FEECA063FA5A63455D16FF4C04`

## pi-muse pi-native 集成

- 上游：https://github.com/thoitiettxl-cyber/pi-muse
- 固定提交：`b56f7b26a483db26ffa2b5bec0db04cf29dd8e5e`
- 许可证：MIT，文本见 `PI-MUSE-LICENSE.txt`。
- 复制文件：上游 `backend/pi_native.py`、`backend/pi_host.py`，位于 `muse2api/` 下供桥加载。
- SHA-256：
  - `pi_native.py`：`E5B5D19D749DC078C2431A6ACC004B7E016FE12A8E7D0AABAB85962C00BF5AF9`
  - `pi_host.py`：`950A2C7D5605E8F15F5F66424B8E3E0132BD4CDA132524BCCC9B3011CCC69931`

  - 本地新增 pi_media.py，SHA-256 为 33230370010926EB6B1925D472FD52B0413BB144FF3C8B4ECDF6CA08DFFDF36B

## 边界

- 这是非官方个人版设备协议实现，可能随上游服务更新失效。
- Python 依赖由 `pip install -r requirements.txt` 从当前 pip 配置的索引安装，未做哈希锁定；安装过程需要网络或本地 wheel 缓存。
- `bridge install` 只复制本目录内的文件，不读取或打包开发机的真实账号数据。
