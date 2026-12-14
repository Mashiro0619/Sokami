# @sokami/host-platform

`ctx.platform` 封装 Host 与桌面主进程或无界面 Node 入口之间的私有连接。它负责凭据加解密、启动插件编译器、转发内置浏览器操作、汇总后台活动和协调启动与退出。窗口操作由桌面 [native](../../desktop/native/README.md) 插件提供。

## 服务

[Host 入口](../../../apps/host/README.md) 固定装配本插件。其他插件通过 [PlatformService](src/service.ts) 调用，不能直接取得端口。

- `paths()` 返回启动时确定的根目录、业务数据、凭据、日志、插件目录，以及可选的捆绑扩展目录和 Web 根目录。各使用方按需建目录。
- `appVersion`、`disablePlugins`、`safeModeReason` 和 `supportsBrowser` 描述本次启动的实际环境。
- `registerActivityProvider()` 注册当前插件的活动来源，随插件卸载撤销。来源调用 `notifyActivityChanged()` 触发汇总，`getActivity()` 返回快照。单个来源抛错时记录警告，计数可能不完整。
- `scheduler` 提供跨服务的轻量前台优先调度器（[scheduler.ts](src/scheduler.ts)）：交互 RPC 通过 `beginForeground()` 声明活跃状态，搜索回填、记忆同步/蒸馏与孤立资源回收经 `runBackground()`（全局并发上限 2、同通道串行）与 `yieldForForeground()`（25 ms 突发宽限、250 ms 公平上限）让路并在卸载时取消。
- `onBootStable()` 订阅扩展启动尝试结束。已结束时立即调用。每个启动周期只发送一次通知。

## 协议

[消息类型和错误码](src/protocol.ts) 同时供两端使用。连接不握手，方法不登记到 GUI 的 `Methods`。桌面和无界面入口分别实现平台一端。

| 方向 | 消息 | 行为与失败 |
|---|---|---|
| Host → 平台 | 请求 `platform/credential/encrypt` | `encrypt()` 接受 1 至 65,536 字符，返回 Base64 密文。加密不可用时返回 `platform.encryption_unavailable` |
| Host → 平台 | 请求 `platform/credential/decrypt` | `decrypt()` 接受 1 至 1,048,576 字符。返回明文和是否需要重新加密的 `reencrypt`。解不开时返回 `platform.decrypt_failed` |
| Host → 平台 | 请求 `platform/plugin/compile` | `compilePlugin()` 串行启动一次性编译进程。排队与执行合计限时 60 秒，Host 请求限时 65 秒。返回双端内存产物、哈希和警告或失败原因。只有[插件管理器](../plugin-manager/README.md)能发布修订 |
| Host → 平台 | 请求 `platform/browser/call` | `browserCall()` 可取消，默认 35 秒，范围 1 至 90 秒。无界面入口返回 `platform.browser_unavailable` |
| 平台 → Host | 通知 `platform/browser/event` | `onBrowserEvent()` 订阅浏览器事件。插件卸载时释放监听，回调异常单独记录 |
| Host → 平台 | 请求 `platform/windows/selfIdentity` | `getSelfWindowIdentity()` 查询进程和窗口标识，最多等 3 秒并合并 Host PID。平台不支持或查询失败时只返回本进程 PID，窗口列表为空 |
| Host → 平台 | 通知 `host/startFailed` | 携带用户补丁校验或插件装配失败信息 |
| Host → 平台 | 通知 `host/bootStable` | 本次扩展启动尝试已结束。每个扩展的实际状态仍由插件管理器报告 |
| 平台 → Host | 请求 `host/activity` | 查询运行轮次、后台任务、终端、插件安装数与活动条目 |
| Host → 平台 | 通知 `host/activityChanged` | 汇总内容改变后发送最新快照 |
| 平台 → Host | 请求 `host/shutdown` | 等待卸载。成功返回空对象，失败返回 `host.shutdown_failed` |

凭据请求限时 10 秒。连接失效或收到未识别的平台错误时，凭据调用以 `platform.unavailable` 失败。请求失败日志只记方法和错误码，不记明文、密文。平台不保管密文文件，保存和密钥轮换由 [credentials](../credentials/README.md) 负责。加密不可用时拒绝保存。

### 启动失败的报告

入口在装配失败时兑现 `link.startFailure`，本插件发出一次 `host/startFailed`。概括和插件失败消息在发送前经 [redact](../../../packages/contracts/README.md#redact) 脱敏。桌面主进程记录原因，按退出流程结束该 Host 并显示失败视图。无界面入口拒绝启动请求。

### 退出

收到 `host/shutdown` 后多次调用共用一个收尾结果。入口让 [rpc](../rpc/README.md) 停止接受新请求，再按挂载逆序卸载其他插件。平台连接留到发出回执，期间加解密仍可用。某个插件卸载失败时，等其他清理完成再报告失败。

Host 内部不对收尾设总时限。桌面和无界面入口分别执行[进程监管](../../../apps/desktop/README.md#host-进程)和[关闭等待](../../../apps/host/README.md#无界面启动与退出)。被强制结束的轮次在下次启动时[补记](../../../docs/subsystems/sessions.md#启动时补记)。

## 数据

本插件不持久化业务数据。连接意外结束后记录错误，新的平台请求会失败。桌面主进程退出时系统会结束其 Host 子进程。

## 配置

没有用户补丁配置。[PlatformLink](src/index.ts) 由入口提供，包含路径、版本、安全模式、浏览器可用性、传输、启动失败信号和退出函数。

## 模型可见内容

无。

## 测试

[平台插件](src/) 用内存传输校验凭据往返、错误映射、请求超时、连接关闭、启动失败通知和重复收尾。[编译进程测试](../../../apps/host/src/plugin-compiler.test.ts) 覆盖队列、异常退出、结果缺失、取消和超时。

## 限制与后续

Android 本机后端用原生 Kotlin 实现，不使用该连接。Android 远程端通过客户端协议访问 Host。桌面密钥轮换的恢复路径还需在实际系统更换密钥后验证。
