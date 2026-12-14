# `@sokami/desktop-notifications`

桌面端 Windows 原生系统通知与可选柔和音效插件。

## 职责

- 监听 `approval/requested`、`clarification/requested`、`plan/proposed` 与 `turn/completed`。未订阅会话借助 `session/updated` 识别轮次终态。
- 每个窗口先用 [`notifications.claim`](../native/README.md) 上报可见性。前台窗口能看到目标会话且没有模态框时，所有窗口都静默。窄窗分屏中隐藏的会话标签、设置和搜索浮层下的会话仍需提醒。
- 后台窗口先上报时，主进程最多等前台窗口 250 ms，再选出一个仍存活的窗口。应用失焦时审批和失败提醒可触发一次任务栏闪烁。主进程最多等待 128 个事件，并记录最近 1,024 个已决定的事件。轮次以会话、轮次 ID 及终态去重，同会话新轮次可替换旧系统通知。
- 只有获得本次提醒的窗口播放提示音并发送系统通知。点击通知会关闭顶层模态框并打开目标会话。
- 主进程只接受仍然有效的通知点击。替换、淘汰、关闭、失败、点击或退出时释放对应监听。Windows 优先经 `win-toast.ts` 直接调用 WinRT `ToastNotificationManager`，按 `Tag`/`Group` 原生替换并在关闭、替换、淘汰、点击或退出时显式注销事件令牌并释放 COM 对象（未读上限 20 条，避免 Electron 内置通知的 Event/Semaphore 句柄持续累积），不可用时回退 Electron `Notification`。同步显示失败返回 `false`，异常仍交给调用者处理。系统接受显示请求并不能证明用户实际看到或听到提醒。
- 提供 3 类事件独立开关（默认开启）与可选 Web Audio 合成轻柔提示音开关（默认关闭；仅当 Web Audio 提示音实际启动播放成功时才向 OS 通知传 `silent: true` 避免双重叠音，试听失败弹出错误提示），挂载于 `settings.page`（`key: "notifications"`，`order: 34`，`icon: "Bell"`）。
