# `@sokami/desktop-notifications`

桌面端 Windows 原生系统通知与可选柔和音效插件。

## 职责

- 监听 Host 通知 `approval/requested`、`clarification/requested`、`plan/proposed`、`turn/completed`。
- 结合窗口焦点（`ctx.native.window.isFocused()`）、顶层模态框状态（`[data-sokami-modal]`）与当前单栏/分屏可见会话状态做智能免打扰抑制：仅当无模态框遮挡且用户正在注视对应会话时静默跳过；设置/搜索/命令面板打开期间仍照常提醒，点击系统通知时自动关闭顶层模态框并直达目标会话，等待审批时闪烁任务栏（`flashFrame`）。
- 提供 3 类事件独立开关（默认开启）与可选 Web Audio 合成轻柔提示音开关（默认关闭；仅当 Web Audio 提示音实际启动播放成功时才向 OS 通知传 `silent: true` 避免双重叠音，试听失败弹出错误提示），挂载于 `settings.page`（`key: "notifications"`，`order: 34`，`icon: "Bell"`）。
