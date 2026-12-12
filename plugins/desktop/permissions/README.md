# @sokami/desktop-permissions

新会话权限由 `registerFirstTurnMode` 提供给 [Composer](../composer/README.md)，`session/start` 接受后才消费对应的草稿覆盖。既有会话仍通过 `permission/setMode` 调整。

桌面 GUI 插件：承接 `@sokami/host-permissions` 的五档权限切换、高风险模式二次确认弹窗、底部停靠审批与结构化澄清问答条（`@shadcn/react` `Questionnaire`）、对话内 Plan 审阅卡，以及权限与自动审查设置页。

## 注册的插槽

输入区和命令面板共用 `ctx.permissionModes.pick`。默认设置、草稿、已建会话和计划批准在同一个 `shell.overlay` 确认首次启用的高风险模式。Host 按连接来源返回可选模式和计划建议执行模式，未读到时显示未知状态。权限、待审请求与规则分开加载、分开重试。

“权限与安全”中的“执行沙箱”从 [`sandbox/status`](../../host/sandbox/README.md#设置项与-rpc) 读取子进程写隔离配置、后端探测结果和代理开关。打开设置页、重连或模式与代理设置变化时刷新。读取失败可重试。后端可用只表示通过 Host 探测，实际启动结果和[其他入口的权限范围](../../../docs/subsystems/security.md#执行入口与隔离)需分别核对。

审批的「本会话允许」和永久授权入口分别由 Host 下发的 `canAllowSession` 与 `canAlwaysAllow` 决定。强制逐次询问时只允许本次批准或拒绝。极高风险审批在同一允许选项上连续确认两次才提交，外部执行器提供的选项也遵守此规则。切换选项、切换审批或断开连接会重置确认。拒绝可直接提交。

拒绝原因、澄清补充文本和计划反馈按 [RPC 输入上限](../../../packages/contracts/README.md#协议版本与类型登记) 限制长度并显示当前用量。

| 插槽 | 标识 / 键 | 用途 |
|---|---|---|
| `conversation.new.attention` | `id: "pending-review"` | 新会话显示待审批、澄清和计划的总数，点击打开待处理请求所属的会话。只导航，不直接决定。 |
| `composer.controls` | `id: "permission-mode"` | 5 档模式选择器；首次切入 `auto_review` / `full_access` 弹出带复选框的风险确认框；子智能体会话实时同步祖先权限上限 `ceiling`，顶部提示上限并禁用超出档位，服务端拒切时按 `permission.exceeds_ancestor_ceiling` 明确提示原因 |
| `composer.notice` | `id: "permission-prompt"` | 底部停靠审批条（严格对齐官方 shadcn AI Elements `Confirmation`：`Item variant="outline" size="sm"` 透明细描边 + `Button size="sm"` 完整胶囊 `拒绝` / `允许`，无 `bg-card`、无 `warning` 棕框与 `[shell]`/`[高风险操作]` 徽标堆叠；次要操作 `本会话允许` / `总是允许安全前缀` / `附带拒绝原因` 收进尾部低噪 `⋯` `DropdownMenu`，菜单关闭后自动聚焦拒绝原因框、`Esc` 焦回触发按钮、IME 组字保护；仅 `shell` 工具使用终端图标与 `运行 {command}？` 标题，干净单行目标 `≤160` 字符内联按词折行展示，含换行/`\r`/`\t`/控制符/BiDi 字符/异常空白、超长、极高危、多路径或外部 Agent 时才展开扁平无框 `CodeBlock`，仅 `critical` 风险启用 `destructive` 描边与徽标；`reason` 与 `dangerousReason` 经 `approval-text.ts` 按高优先级顺序双语本地化，未知或外部 Agent 原文原样保留）与澄清问答条 |
| `conversation.item` | `key: "planProposal"` | 对话时间线内嵌的 Plan 审阅卡（Markdown 折叠预览、修改意见、保留/清空上下文执行） |
| `settings.page` | `key: "permissions"` | 默认权限模式、自动审查模型与超时、完全权限极高危确认开关、持久化规则增删与 `DataTable`（TanStack Table v9）排序/全局搜索筛选管理 |
