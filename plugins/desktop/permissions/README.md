# @sokami/desktop-permissions

桌面 GUI 插件：承接 `@sokami/host-permissions` 的五档权限切换、高风险模式二次确认弹窗、底部停靠审批与结构化澄清问答条（`@shadcn/react` `Questionnaire`）、对话内 Plan 审阅卡，以及权限与 Guardian 设置页。

## 注册的插槽

| 插槽 | 标识 / 键 | 用途 |
|---|---|---|
| `composer.controls` | `id: "permission-mode"` | 5 档模式选择器；首次切入 `auto_review` / `full_access` 弹出带复选框的风险确认框；子智能体会话实时同步祖先权限上限 `ceiling`，顶部提示上限并禁用超出档位，服务端拒切时按 `permission.exceeds_ancestor_ceiling` 明确提示原因 |
| `composer.notice` | `id: "permission-prompt"` | 底部停靠审批条（高危徽章、Guardian 摘要、允许一次/本会话/总是允许安全前缀/拒绝+原因，IME 组字保护）与澄清问答条 |
| `conversation.item` | `key: "planProposal"` | 对话时间线内嵌的 Plan 审阅卡（Markdown 折叠预览、修改意见、保留/清空上下文执行） |
| `settings.page` | `key: "permissions"` | 默认权限模式、Guardian 审查模型与超时、完全权限极高危确认开关、持久化规则增删管理 |
