# `@sokami/desktop-notifications`

桌面端 Windows 原生系统通知与可选柔和音效插件。

## 职责

- 监听 Host 通知 `approval/requested`、`clarification/requested`、`plan/proposed`、`turn/completed`。
- 结合窗口焦点（`ctx.native.window.isFocused()`）与当前单栏/分屏可见会话状态做智能免打扰抑制：当用户正在注视对应会话时静默跳过，后台或未激活时触发 Windows 原生通知（支持点击直达会话）并在等待审批时闪烁任务栏（`flashFrame`）。
- 提供 3 类事件独立开关（默认开启）与可选 Web Audio 合成轻柔提示音开关（默认关闭；启用自定义提示音时向 OS 通知传 `silent: true` 避免双重叠音），挂载于 `settings.page`（`key: "notifications"`，`order: 34`，`icon: "Bell"`）。
