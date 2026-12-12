# `@sokami/desktop-palette`

桌面端全局命令面板（`Ctrl+K`）与自定义快捷键设置页插件。

## 职责

- 注册命令 `palette.open`（默认 `Ctrl+K`，`allowInModal: true`，可再次按下关闭或与 `Ctrl+Shift+F` 互斥切换）与 `palette.close`，在 `shell.overlay` 挂载基于 `@sokami/ui-desktop/components/command`（`cmdk`）的统一命令面板（`finalFocus={false}` 且关闭后延后执行命令防抢焦），聚合命令、当前会话操作（重命名/归档/导出）、全量会话（空查询默认展示最近 12 条，输入后搜索全部未归档根会话）、模型与思考档位切换、权限模式切换、设置子页直达、项目与兜底全文搜索入口，严格忽略 IME 组字期间的 Enter。
- 在 `settings.page` 注册 `shortcuts` 设置页（`order: 32`，`icon: "Keyboard"`），支持按分类浏览与检索全部命令、按键录制（含小键盘键位，失焦或点击外部自动取消录制）、保留键拦截、实时冲突检测、持久化冲突徽章与一键替换/恢复默认。

模型与思考档位使用和输入区相同的 [`ctx.models.pick`](../models/README.md)。再次选择当前项不会提交变更，切换思考档位保留当前有效协议。

权限模式来自 [`ctx.permissionModes`](../permissions/README.md)，只列出当前会话允许的选择。与输入区共用风险确认，读取失败时可在输入区重试。

命令面板由 shadcn Command 提供弹窗与输入控件，TanStack Virtual 只挂载视口附近和键盘当前选中的候选。查询词、别名和排名在完整候选集合上匹配。箭头、Page Up、Page Down、Home、End 按全量排名移动并跳过分组标题。切换查询时重新定位首项，输入法组字时不执行候选。

会话候选显示并检索所属项目和工作树分支，来源与标题仍相同时附上会话 ID 末六位。模型候选显示服务商名称，也可通过服务商检索。
