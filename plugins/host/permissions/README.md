# @sokami/host-permissions

`session/start` 在创建事务内调用权限服务的初始化函数。模式必须属于当前来源的允许集合，远程请求完全访问会使首发回滚。后续创建通知不会覆盖已确定的模式。

Host 插件：提供五档统一权限体系（`plan` / `ask` / `workspace_auto` / `auto_review` / `full_access`）、基于 `web-tree-sitter`（PowerShell + Bash WASM）的 fail-closed 语法级命令解析与危险识别、持久化前/后缀与路径规则引擎、Guardian 自动审查器，以及内置元工具 `ask_user` / `propose_plan`。

## 服务与依赖

- **提供服务**：`ctx.permissions`（`PermissionService`，含内置工具守卫及供外部 `TurnExecutor` 复用的 `askExternal(req)` 交互式审批通道——复用同一条排队、可取消等待与审计日志路径，不写入内置 `permissions_rule` 表）。
- **必须注入**：`storage`、`tools`、`rpc`、`settings`。
- **可选接入**（子插件监听）：`models`（Guardian 审查）、`sessions`（注册权限模式读取器与 `permission-mode` 初始上下文源——会话初始处于 `plan` 模式时在首个上下文窗口注入只读规划约束、`permission.mode_changed` / `approval.*` / `clarification.*` 审计事件落盘、模式切换增量 `context.message`、Plan 提案落盘与清空上下文切换）、`resources`（Plan Markdown 落盘及会话自有资源读取豁免）。
- **扩展点**：向 `ctx.tools.addGuard(...)` 注册统一安全守卫（内置显式元工具白名单 `META_EXEMPT_TOOLS = {"ask_user", "propose_plan", "todo_write"}` 在 5 档模式下均自动放行且不暴露通用 `kind: "meta"` 豁免，Plan 模式另附提示词引导使用 `propose_plan` 提交最终计划；自动审查期间经 `execCtx.onPhase("guardian_reviewing" | "awaiting_approval" | null)` 实时回传阶段，并把 Guardian 研判结果、所用模型名 `modelName` 及含重试累计的 Token 用量 `usage` 写入 `ToolGuardDecision.details.guardian` 随 `tool.result` 落盘，供会话辅助用量统计与工具审查卡片消费）；注册 `ask_user`、`propose_plan` 两个元工具；监听 `sessions/created(sessionId, meta?)` 锁定新会话初始模式（分叉会话不超过 `sourceSessionId` 权限上限，远端新建/分叉夹紧 `full_access` 至 `workspace_auto`）、`sessions/deleted` 清理挂起提示与会话级放行集、`projects/removed` 清理对应项目级权限规则。

## 协议（`./protocol`）

### RPC 方法

内置审批的 `canAllowSession` 和 `canAlwaysAllow` 分别表示会话授权和永久授权。强制单次确认、最高风险操作与外部执行器均不能授予 Sokami 会话权限。Host 拒绝不可用的授权并保留待确认状态。远端无法创建永久规则，也不能选择外部执行器的永久授权项。

| 方法 | 说明 |
|---|---|
| `permission/getMode` | 和 `permission/setMode` 都返回 `PermissionCapabilities`。指定会话时 `mode` 为当前生效模式，省略时为新草稿默认模式。`allowedModes` 由连接来源和祖先上限 `ceiling` 共同决定。远程可读到已生效的完全访问，但无法选择它，新会话默认完全访问时远程改用工作区自动。收到 `permission/modeChanged` 后按连接重查 |
| `permission/setMode` | 切换会话或默认模式；切换会话模式同步落盘并追加 `context.message`；子智能体越权切换抛 `permission.exceeds_ancestor_ceiling`，父会话切换同步向全部后代子智能体广播更新后的生效模式与 `ceiling` |
| `permission/listRules` | 列出全局及指定项目规则 |
| `permission/addRule` | 新增持久化允许/拒绝规则（拦截 `BANNED_PREFIX_SUGGESTIONS` 宽泛前缀） |
| `permission/removeRule` | 删除指定规则 |
| `approval/listPending` | 查询挂起的审批、澄清问答与 Plan 审阅 |
| `approval/respond` | 响应工具审批（内置：`allow_once` / `allow_session` / `allow_always` / `deny`；外部 `TurnExecutor` 审批通过可选 `choiceId` 回传自定义选项） |
| `clarification/respond` | 按待答问题 ID 校验答案。每题恰好一条，选项须属于该题且不重复，单选最多一项。可附自定义文本的题目允许同时填写补充说明。跳过的题目不能携带答案，必须回答的题目仅能通过“全部跳过”放弃。关联错误返回 `permission.invalid_clarification`，请求保持待答 |
| `plan/respond` | 批准时提交已展示的执行模式 `nextMode`。建议值取 `PermissionCapabilities.planMode`，优先当前或进入计划前的模式，受连接来源和祖先上限约束。值为 `null` 时只能退回修改。权限变化导致原选择不可用时，拒绝执行并保留待审计划 |

### 通知

- `permission/modeChanged`
- `approval/requested` / `approval/resolved`
- `clarification/requested` / `clarification/resolved`。`ask_user` 在发起前检查问题 ID 唯一且可用、同题选项值唯一。禁止自定义回答时必须提供选项。结果按提问顺序交付。
- `plan/proposed` / `plan/resolved`

### 设置键

- `permissions.defaultMode`（默认 `"workspace_auto"`）
- `permissions.guardianModel`（默认 `null`，沿用当前会话模型）
- `permissions.guardianReasoning`（默认 `"off"`，开启后自动提升输出 Token 上限至 2048）
- `permissions.guardianTimeoutMs`（默认 `90000`）；Guardian 审查请求携带独立稳定缓存键 `cacheKey: "guardian:<sessionId>"` 以复用审查系统提示词与增量上下文缓存。
- `permissions.fullAccessDangerConfirm`（默认 `true`）

## 表结构

- `permissions_rule`：全局与项目级规则（`id`, `scope`, `project_id`, `tool_name`, `pattern_json`, `decision`, `note`, `created_at`, `updated_at`）。
- `permissions_session_mode`：会话级当前权限模式（`session_id`, `mode`, `updated_at`）。
