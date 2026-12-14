// Desktop GUI entry of the official bundled external plugin `acp` (`@sokami/ext-acp`).
// Built exclusively on `@sokami/ui-desktop` official shadcn primitives (`base-rhea`), zero hardcoded strings,
// zero `dark:` classes, zero native DOM `title=`, and three-layer `@sokami/store` subscriptions.

import type {
  SokamiDesktopContext,
  SokamiExecutorActivityItem,
  SokamiExecutorMessageItem,
  SokamiSessionSummary,
  SokamiTarget,
  SokamiTranslateFn,
  SokamiUseSourceFn,
} from "@sokami/plugin-sdk/desktop";
import { createStore, type Store } from "@sokami/store";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@sokami/ui-desktop/components/card";
import { CodeBlock, CodeBlockContent } from "@sokami/ui-desktop/components/code-block";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@sokami/ui-desktop/components/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@sokami/ui-desktop/components/dropdown-menu";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import { Input } from "@sokami/ui-desktop/components/input";
import { Label } from "@sokami/ui-desktop/components/label";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  ArrowRightLeft,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Download,
  FileDiff,
  HelpCircle,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldQuestion,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { type ComponentType, useEffect, useId, useMemo, useState } from "react";
import { z } from "zod";
import {
  DEFAULT_HANDOFF_TOKEN_BUDGET,
  MAX_HANDOFF_TOKEN_BUDGET,
  MIN_HANDOFF_TOKEN_BUDGET,
  parsePortableHandoffSummary,
} from "./handoff.ts";
import type {
  AcpAgentRecord,
  AcpCatalogPreset,
  AcpCheckResult,
  AcpDetectEntry,
  AcpDiffItem,
  AcpFailureState,
  AcpInstallFailure,
  AcpInstallProgress,
  AcpInstallStep,
  AcpPermissionTier,
  AcpProfileKind,
} from "./types.ts";

const EXECUTOR_KIND = "ext.acp";
const SETTING_DEFAULT_TIER = "ext.acp.defaultPermissionTier";
const SETTING_HANDOFF_BUDGET = "ext.acp.handoffTokenBudget";

type TranslateFn = SokamiTranslateFn;
type UseSourceFn<T> = SokamiUseSourceFn<T>;
type TargetLike = SokamiTarget;
type SessionSummaryLike = SokamiSessionSummary;
type ExecutorMessageItemLike = SokamiExecutorMessageItem;
type ExecutorActivityItemLike = SokamiExecutorActivityItem;
type DesktopContextLike = SokamiDesktopContext;

interface InstallLogLine {
  readonly id: number;
  readonly step: AcpInstallStep;
}

interface InstallTaskView {
  readonly installId: string;
  readonly profile: "codex" | "claude";
  readonly stage: AcpInstallProgress["stage"];
  readonly logs: readonly InstallLogLine[];
  readonly error?: AcpInstallFailure;
  readonly adapterPath?: string;
}

interface AcpClientState {
  readonly connectEpoch: number;
  readonly agents: readonly AcpAgentRecord[];
  readonly detect: readonly AcpDetectEntry[];
  readonly catalog: readonly AcpCatalogPreset[];
  readonly loading: boolean;
  /** Keyed by `${sessionId}:${agentId}`. */
  readonly sessionTiers: Readonly<Record<string, AcpPermissionTier>>;
  readonly draftExecutors: Readonly<Record<string, string | null>>;
  readonly draftTiers: Readonly<Record<string, AcpPermissionTier>>;
  readonly failures: Readonly<Record<string, AcpFailureState>>;
  readonly installs: Readonly<Record<string, InstallTaskView>>;
}

const ZH_CN: Record<string, string> = {
  "ext.acp.settings.title": "外部 Agent（ACP）",
  "ext.acp.settings.keywords": "acp 外部 agent codex claude 适配器 交接 handoff 协议",
  "ext.acp.settings.subtitle":
    "通过标准 Agent Client Protocol (v1/v2) 接入本机 Codex、Claude Agent 或任意自定义外部编码 Agent；沿用本机 CLI 登录态，不做应用内订阅登录。",
  "ext.acp.settings.refresh": "重新检测",
  "ext.acp.settings.addAgent": "添加 Agent",
  "ext.acp.settings.defaultsGroup": "默认行为",
  "ext.acp.settings.defaultTier": "默认权限档位",
  "ext.acp.settings.defaultTierDesc": "新建 ACP Agent 或首次进入外部会话时采用的审批策略。",
  "ext.acp.settings.handoffBudget": "便携上下文交接预算（token）",
  "ext.acp.settings.handoffBudgetDesc":
    "首次切换到外部 Agent 或崩溃恢复时，按完整消息优先级（末条用户 → 末条助手 → 首条用户 → 其余新到旧）内联的历史预算，绝不截断当前消息。",
  "ext.acp.settings.saveBudget": "保存",
  "ext.acp.settings.budgetSaved": "已保存交接预算。",
  "ext.acp.settings.budgetInvalid": "预算需在 {min} 至 {max} 之间。",
  "ext.acp.settings.detectGroup": "官方预设与本机检测（只读）",
  "ext.acp.settings.catalogGroup": "社区 ACP Agent 预设目录（{count}）",
  "ext.acp.settings.catalogHint": "点击快速添加社区兼容 ACP 的编码 Agent 模板（命令可随时编辑）。",
  "ext.acp.settings.catalogShow": "展开社区目录",
  "ext.acp.settings.catalogHide": "收起社区目录",
  "ext.acp.settings.cliDetected": "检测到 CLI {path}",
  "ext.acp.settings.cliMissing": "未检测到 CLI（{cmd}）",
  "ext.acp.settings.adapterReady": "检测到适配器入口 {path}。使用前可检查协议连接。",
  "ext.acp.settings.adapterMissing": "未检测到可用的适配器入口（{pkg}）",
  "ext.acp.settings.installAdapter": "安装适配器",
  "ext.acp.settings.installing": "正在安装 {packageName}…",
  "ext.acp.settings.checking": "正在核对命令入口 {bin}…",
  "ext.acp.settings.managerMissing": "未找到可用的 pnpm 或 npm。请安装 Node.js 并检查 PATH。",
  "ext.acp.settings.launchFailed": "启动安装进程失败。{detail}",
  "ext.acp.settings.timeout": "安装超过 {minutes} 分钟，已停止。",
  "ext.acp.settings.exit": "安装进程已退出，退出码为 {code}。",
  "ext.acp.settings.signal": "安装进程收到 {signal} 信号并终止。",
  "ext.acp.settings.exitUnknown": "安装进程已退出，退出码未知。",
  "ext.acp.settings.entryMissing": "未找到有效的 {bin} 可执行入口。请检查安装日志并重试。",
  "ext.acp.settings.inProgress": "该适配器正在安装。",
  "ext.acp.settings.notRunning": "安装任务已结束。",
  "ext.acp.settings.description.codex": "通过官方 ACP 适配器连接本机 Codex CLI，沿用已有登录态或配置的环境变量。",
  "ext.acp.settings.description.claude": "通过官方 ACP 适配器连接本机 Claude Agent，沿用已有登录态或配置的环境变量。",
  "ext.acp.settings.cancelInstall": "取消安装",
  "ext.acp.settings.quickAdd": "一键添加",
  "ext.acp.settings.quickAdded": "已添加外部 Agent「{name}」。",
  "ext.acp.settings.installDone": "{name} 适配器安装完成。",
  "ext.acp.settings.installFailed": "{name} 适配器安装失败：{error}",
  "ext.acp.settings.installCancelled": "已取消安装。",
  "ext.acp.settings.agentsGroup": "已配置的 ACP Agent",
  "ext.acp.settings.emptyTitle": "还没有配置外部 Agent",
  "ext.acp.settings.emptyDesc": "可以从上方官方预设安装适配器并一键添加，或点击右上角添加自定义 ACP stdio 命令。",
  "ext.acp.settings.test": "测试握手",
  "ext.acp.settings.testing": "握手中…",
  "ext.acp.settings.testOk": "握手成功：ACP {dialect}（{name}，{ms} ms）",
  "ext.acp.settings.testFail": "握手失败：{error}",
  "ext.acp.settings.testFailBadge": "失败",
  "ext.acp.settings.unknownError": "未知错误",
  "ext.acp.settings.missingTarget": "请填写可执行命令或选择一个 Agent。",
  "ext.acp.settings.unloading": "ACP 插件正在卸载。",
  "ext.acp.settings.agentBusy": "请先停止正在执行的轮次，再删除「{name}」。",
  "ext.acp.settings.edit": "编辑",
  "ext.acp.settings.editAgent": "编辑 {name}",
  "ext.acp.settings.delete": "删除",
  "ext.acp.settings.deleteAgent": "删除 {name}",
  "ext.acp.settings.deleteTitle": "删除外部 Agent「{name}」？",
  "ext.acp.settings.deleteDesc": "将关闭该 Agent 关联的后台进程与线程映射，已保存的会话历史记录不会被删除。",
  "ext.acp.settings.cancel": "取消",
  "ext.acp.settings.confirmDelete": "确认删除",
  "ext.acp.settings.deleted": "已删除「{name}」。",
  "ext.acp.settings.saved": "已保存「{name}」。",
  "ext.acp.settings.actionFailed": "操作失败：{error}",
  "ext.acp.settings.profile.codex": "Codex",
  "ext.acp.settings.profile.claude": "Claude Agent",
  "ext.acp.settings.profile.custom": "自定义",
  "ext.acp.settings.enabledLabel": "启用 {name}",
  "ext.acp.dialog.createTitle": "添加 ACP Agent",
  "ext.acp.dialog.editTitle": "编辑 ACP Agent",
  "ext.acp.dialog.desc": "配置通过 stdio NDJSON 通信的外部 Agent 命令。Sokami 会自动清理宿主敏感环境变量。",
  "ext.acp.dialog.profile": "预设类型",
  "ext.acp.dialog.name": "显示名称",
  "ext.acp.dialog.namePlaceholder": "例如：Codex / Claude Agent / 本地代理",
  "ext.acp.dialog.command": "启动命令",
  "ext.acp.dialog.commandPlaceholder": "例如：codex-acp 或 node",
  "ext.acp.dialog.args": "命令行参数（每行一个）",
  "ext.acp.dialog.argsPlaceholder": "每行一个参数，例如：\n--stdio",
  "ext.acp.dialog.env": "显式环境变量（每行 KEY=VALUE，可选）",
  "ext.acp.dialog.envPlaceholder": "FOO=bar",
  "ext.acp.dialog.envInvalid": "环境变量第 {line} 行格式无效（需为合法变量名 KEY=VALUE）：{text}",
  "ext.acp.dialog.model": "默认模型覆盖（可选）",
  "ext.acp.dialog.mode": "默认模式覆盖（可选）",
  "ext.acp.dialog.tier": "默认权限档位",
  "ext.acp.dialog.save": "保存",
  "ext.acp.dialog.required": "请填写显示名称和启动命令。",
  "ext.acp.tier.label": "外部权限档位",
  "ext.acp.tier.ask": "逐次确认",
  "ext.acp.tier.ask.desc": "所有外部权限请求均在输入框上方由你确认",
  "ext.acp.tier.auto_workspace": "工作区自动",
  "ext.acp.tier.auto_workspace.desc": "工作区内非敏感读写自动放行；Shell 与外部路径仍需确认",
  "ext.acp.tier.auto_all": "全部自动",
  "ext.acp.tier.auto_all.desc": "自动允许该外部 Agent 发起的所有权限请求（高风险）",
  "ext.acp.picker.label": "执行者",
  "ext.acp.picker.native": "Sokami 原生",
  "ext.acp.picker.nativeDesc": "使用 Sokami 内置模型与工具循环",
  "ext.acp.picker.manage": "管理外部 Agent…",
  "ext.acp.picker.switchFailed": "切换执行者失败：{error}",
  "ext.acp.picker.switched": "已切换为「{name}」",
  "ext.acp.picker.agentUnavailable": "所选外部 Agent 已被停用或删除，请重新选择执行者后再发送。",
  "ext.acp.notice.failedTitle": "外部 Agent「{name}」执行失败：{message}",
  "ext.acp.notice.switchNative": "换回 Sokami 继续",
  "ext.acp.notice.openSettings": "打开 ACP 设置",
  "ext.acp.notice.dismiss": "忽略",
  "ext.acp.item.thinking": "思考过程",
  "ext.acp.item.thinkingStreaming": "正在思考…",
  "ext.acp.item.handoff": "便携交接",
  "ext.acp.item.handoff.full": "已便携交接 {included} 条历史消息",
  "ext.acp.item.handoff.fullDelta": "已补充便携交接 {included} 条期间历史消息",
  "ext.acp.item.handoff.partial": "已便携交接 {included} / {total} 条历史消息（省略 {omitted} 条以符合上下文预算）",
  "ext.acp.item.handoff.partialDelta":
    "已补充便携交接 {included} / {total} 条期间历史消息（省略 {omitted} 条以符合上下文预算）",
  "ext.acp.item.handoff.exceeded": "未能便携交接 {total} 条历史消息（均超出 {budget} token 预算）",
  "ext.acp.item.handoff.exceededDelta": "未能补充便携交接 {total} 条期间历史消息（均超出 {budget} token 预算）",
  "ext.acp.item.usage": "输入 {input} · 输出 {output} token",
  "ext.acp.item.usageCached": "输入 {input}（缓存 {cached}）· 输出 {output} token",
  "ext.acp.item.usageContext": "上下文 {used} / {size}",
  "ext.acp.item.usageCost": "费用 {amount} {currency}",
  "ext.acp.item.status.running": "执行中",
  "ext.acp.item.status.completed": "已完成",
  "ext.acp.item.status.error": "失败",
  "ext.acp.item.status.interrupted": "已中断",
  "ext.acp.item.status.unknown": "结果未知",
  "ext.acp.item.unknownHint": "宿主重启时该外部操作仍在运行，请先检查工作区实际状态。",
  "ext.acp.item.durationSeconds": "{seconds} 秒",
  "ext.acp.item.diffTitle": "变更：{path}",
};

const EN_US: Record<string, string> = {
  "ext.acp.settings.title": "External Agents (ACP)",
  "ext.acp.settings.keywords": "acp external agent codex claude adapter handoff protocol",
  "ext.acp.settings.subtitle":
    "Connect local Codex, Claude Agent, or custom external coding agents over Agent Client Protocol (v1/v2). Reuses your existing local CLI auth with no in-app subscription sign-in.",
  "ext.acp.settings.refresh": "Re-detect",
  "ext.acp.settings.addAgent": "Add Agent",
  "ext.acp.settings.defaultsGroup": "Defaults",
  "ext.acp.settings.defaultTier": "Default permission tier",
  "ext.acp.settings.defaultTierDesc": "Approval policy applied to new ACP agents or first-time external sessions.",
  "ext.acp.settings.handoffBudget": "Portable handoff token budget",
  "ext.acp.settings.handoffBudgetDesc":
    "Inline history budget on initial handoff or crash recovery (priority: latest user → latest assistant → first user → remaining newest first). Never truncates the current prompt.",
  "ext.acp.settings.saveBudget": "Save",
  "ext.acp.settings.budgetSaved": "Saved handoff budget.",
  "ext.acp.settings.budgetInvalid": "Budget must be between {min} and {max}.",
  "ext.acp.settings.detectGroup": "Official Presets & Local Detection (Read-only)",
  "ext.acp.settings.catalogGroup": "Community ACP Agent Catalog ({count})",
  "ext.acp.settings.catalogHint": "Quickly add presets for community ACP-compatible coding agents (editable anytime).",
  "ext.acp.settings.catalogShow": "Show Catalog",
  "ext.acp.settings.catalogHide": "Hide Catalog",
  "ext.acp.settings.cliDetected": "CLI found at {path}",
  "ext.acp.settings.cliMissing": "CLI not found ({cmd})",
  "ext.acp.settings.adapterReady": "Adapter entry found at {path}. Use Check to test the connection.",
  "ext.acp.settings.adapterMissing": "No usable adapter entry found ({pkg})",
  "ext.acp.settings.installAdapter": "Install Adapter",
  "ext.acp.settings.installing": "Installing {packageName}…",
  "ext.acp.settings.checking": "Checking the {bin} entry point…",
  "ext.acp.settings.managerMissing": "No usable pnpm or npm found. Install Node.js and check PATH.",
  "ext.acp.settings.launchFailed": "Could not start the installer. {detail}",
  "ext.acp.settings.timeout": "Installation stopped after {minutes} minutes.",
  "ext.acp.settings.exit": "Installer exited with code {code}.",
  "ext.acp.settings.signal": "Installer terminated by {signal}.",
  "ext.acp.settings.exitUnknown": "Installer exited with an unknown code.",
  "ext.acp.settings.entryMissing": "No valid {bin} executable found. Check the install log and retry.",
  "ext.acp.settings.inProgress": "This adapter is already being installed.",
  "ext.acp.settings.notRunning": "This install task has already ended.",
  "ext.acp.settings.description.codex":
    "Connect to the local Codex CLI with the official ACP adapter using your current login or configured environment variables.",
  "ext.acp.settings.description.claude":
    "Connect to the local Claude Agent with the official ACP adapter using your current login or configured environment variables.",
  "ext.acp.settings.cancelInstall": "Cancel Install",
  "ext.acp.settings.quickAdd": "Quick Add",
  "ext.acp.settings.quickAdded": "Added external agent “{name}”.",
  "ext.acp.settings.installDone": "Installed {name} adapter.",
  "ext.acp.settings.installFailed": "Failed to install {name} adapter: {error}",
  "ext.acp.settings.installCancelled": "Installation cancelled.",
  "ext.acp.settings.agentsGroup": "Configured ACP Agents",
  "ext.acp.settings.emptyTitle": "No External Agents Configured",
  "ext.acp.settings.emptyDesc":
    "Install an adapter from the presets above for one-click setup, or add a custom ACP stdio command.",
  "ext.acp.settings.test": "Test Handshake",
  "ext.acp.settings.testing": "Testing…",
  "ext.acp.settings.testOk": "Handshake OK: ACP {dialect} ({name}, {ms} ms)",
  "ext.acp.settings.testFail": "Handshake failed: {error}",
  "ext.acp.settings.testFailBadge": "Failed",
  "ext.acp.settings.unknownError": "Unknown error",
  "ext.acp.settings.missingTarget": "Enter a command or select an agent.",
  "ext.acp.settings.unloading": "The ACP plugin is unloading.",
  "ext.acp.settings.agentBusy": "Stop the active turn before deleting “{name}”.",
  "ext.acp.settings.edit": "Edit",
  "ext.acp.settings.editAgent": "Edit {name}",
  "ext.acp.settings.delete": "Delete",
  "ext.acp.settings.deleteAgent": "Delete {name}",
  "ext.acp.settings.deleteTitle": "Delete external agent “{name}”?",
  "ext.acp.settings.deleteDesc": "Stops its background process and thread mappings. Saved session history is kept.",
  "ext.acp.settings.cancel": "Cancel",
  "ext.acp.settings.confirmDelete": "Delete",
  "ext.acp.settings.deleted": "Deleted “{name}”.",
  "ext.acp.settings.saved": "Saved “{name}”.",
  "ext.acp.settings.actionFailed": "Action failed: {error}",
  "ext.acp.settings.profile.codex": "Codex",
  "ext.acp.settings.profile.claude": "Claude Agent",
  "ext.acp.settings.profile.custom": "Custom",
  "ext.acp.settings.enabledLabel": "Enable {name}",
  "ext.acp.dialog.createTitle": "Add ACP Agent",
  "ext.acp.dialog.editTitle": "Edit ACP Agent",
  "ext.acp.dialog.desc":
    "Configure an external agent speaking NDJSON over stdio. Sensitive Host environment variables are stripped automatically.",
  "ext.acp.dialog.profile": "Preset",
  "ext.acp.dialog.name": "Display name",
  "ext.acp.dialog.namePlaceholder": "e.g. Codex / Claude Agent / Local Agent",
  "ext.acp.dialog.command": "Command",
  "ext.acp.dialog.commandPlaceholder": "e.g. codex-acp or node",
  "ext.acp.dialog.args": "Arguments (one per line)",
  "ext.acp.dialog.argsPlaceholder": "One argument per line, e.g.:\n--stdio",
  "ext.acp.dialog.env": "Explicit environment variables (KEY=VALUE per line, optional)",
  "ext.acp.dialog.envPlaceholder": "FOO=bar",
  "ext.acp.dialog.envInvalid": "Invalid env var on line {line} (expected KEY=VALUE): {text}",
  "ext.acp.dialog.model": "Default model override (optional)",
  "ext.acp.dialog.mode": "Default mode override (optional)",
  "ext.acp.dialog.tier": "Default permission tier",
  "ext.acp.dialog.save": "Save",
  "ext.acp.dialog.required": "Display name and command are required.",
  "ext.acp.tier.label": "External permission tier",
  "ext.acp.tier.ask": "Ask every time",
  "ext.acp.tier.ask.desc": "Prompts you above the composer for every external permission request",
  "ext.acp.tier.auto_workspace": "Workspace Auto",
  "ext.acp.tier.auto_workspace.desc":
    "Allows non-sensitive workspace reads/writes; prompts for shell and external paths",
  "ext.acp.tier.auto_all": "Allow All",
  "ext.acp.tier.auto_all.desc": "Auto-approves every permission request from this external agent (high risk)",
  "ext.acp.picker.label": "Executor",
  "ext.acp.picker.native": "Sokami Native",
  "ext.acp.picker.nativeDesc": "Use Sokami's built-in models and tool loop",
  "ext.acp.picker.manage": "Manage External Agents…",
  "ext.acp.picker.switchFailed": "Failed to switch executor: {error}",
  "ext.acp.picker.switched": "Switched to “{name}”",
  "ext.acp.picker.agentUnavailable": "Selected external agent is disabled or deleted. Choose another executor first.",
  "ext.acp.notice.failedTitle": "External agent “{name}” failed: {message}",
  "ext.acp.notice.switchNative": "Switch Back to Sokami",
  "ext.acp.notice.openSettings": "Open ACP Settings",
  "ext.acp.notice.dismiss": "Dismiss",
  "ext.acp.item.thinking": "Reasoning",
  "ext.acp.item.thinkingStreaming": "Thinking…",
  "ext.acp.item.handoff": "Handoff",
  "ext.acp.item.handoff.full": "Handed off {included} prior message(s)",
  "ext.acp.item.handoff.fullDelta": "Handed off {included} intervening message(s)",
  "ext.acp.item.handoff.partial":
    "Handed off {included} / {total} prior messages ({omitted} omitted for context budget)",
  "ext.acp.item.handoff.partialDelta":
    "Handed off {included} / {total} intervening messages ({omitted} omitted for context budget)",
  "ext.acp.item.handoff.exceeded": "Could not hand off {total} prior message(s) (exceeded {budget}-token budget)",
  "ext.acp.item.handoff.exceededDelta":
    "Could not hand off {total} intervening message(s) (exceeded {budget}-token budget)",
  "ext.acp.item.usage": "In {input} · Out {output} tokens",
  "ext.acp.item.usageCached": "In {input} (cached {cached}) · Out {output} tokens",
  "ext.acp.item.usageContext": "Context {used} / {size}",
  "ext.acp.item.usageCost": "Cost {amount} {currency}",
  "ext.acp.item.status.running": "Running",
  "ext.acp.item.status.completed": "Completed",
  "ext.acp.item.status.error": "Failed",
  "ext.acp.item.status.interrupted": "Interrupted",
  "ext.acp.item.status.unknown": "Unknown",
  "ext.acp.item.unknownHint": "This external operation was still running during Host restart; verify workspace state.",
  "ext.acp.item.durationSeconds": "{seconds}s",
  "ext.acp.item.diffTitle": "Changes: {path}",
};

function scopeKeyOf(target: TargetLike): string {
  return target.kind === "new" ? `new:${target.projectId ?? ""}` : `ses:${target.sessionId ?? ""}`;
}

function tierKeyOf(sessionId: string, agentId: string): string {
  return `${sessionId}:${agentId}`;
}

function formatHandoffSummary(raw: string, t: TranslateFn): string {
  const parsed = parsePortableHandoffSummary(raw);
  if (parsed === null) return raw;
  if (parsed.kind === "exceeded") {
    return t(parsed.delta ? "ext.acp.item.handoff.exceededDelta" : "ext.acp.item.handoff.exceeded", {
      total: parsed.total,
      budget: parsed.budget,
    });
  }
  if (parsed.kind === "partial") {
    return t(parsed.delta ? "ext.acp.item.handoff.partialDelta" : "ext.acp.item.handoff.partial", {
      included: parsed.included,
      total: parsed.total,
      omitted: parsed.omitted,
    });
  }
  return t(parsed.delta ? "ext.acp.item.handoff.fullDelta" : "ext.acp.item.handoff.full", {
    included: parsed.included,
  });
}

function installStepText(step: AcpInstallStep, t: TranslateFn) {
  switch (step.kind) {
    case "starting":
      return t("ext.acp.settings.installing", { packageName: step.packageName });
    case "checking":
      return t("ext.acp.settings.checking", { bin: step.bin });
    case "output":
      return step.line;
  }
}
function installFailureText(error: AcpInstallFailure, t: TranslateFn) {
  switch (error.kind) {
    case "managerMissing":
      return t("ext.acp.settings.managerMissing");
    case "launch":
      return t("ext.acp.settings.launchFailed", { detail: error.detail });
    case "timeout":
      return t("ext.acp.settings.timeout", { minutes: error.minutes });
    case "entry":
      return t("ext.acp.settings.entryMissing", { bin: error.bin });
    case "exit":
      if (error.signal !== null) return t("ext.acp.settings.signal", { signal: error.signal });
      return error.code !== null ? t("ext.acp.settings.exit", { code: error.code }) : t("ext.acp.settings.exitUnknown");
  }
}

function checkFailureText(result: AcpCheckResult, t: TranslateFn) {
  if (result.reason === "missingTarget") return t("ext.acp.settings.missingTarget");
  if (result.reason === "unloading") return t("ext.acp.settings.unloading");
  return result.error ?? t("ext.acp.settings.unknownError");
}

function rpcCode(error: unknown) {
  const data = error && typeof error === "object" && "data" in error ? error.data : null;
  return data && typeof data === "object" && "code" in data ? data.code : null;
}

function installRequestFailed(error: unknown, t: TranslateFn) {
  const code = rpcCode(error);
  if (code === "acp.install_running") toast.error(t("ext.acp.settings.inProgress"));
  else if (code === "acp.install_not_found") toast.error(t("ext.acp.settings.notRunning"));
  else toast.error(t("ext.acp.settings.actionFailed", { error: errorMessageOf(error) }));
}

function errorMessageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (
    typeof err === "object" &&
    err !== null &&
    "message" in err &&
    typeof (err as { message: unknown }).message === "string"
  ) {
    return (err as { message: string }).message;
  }
  return String(err);
}

function parseLinesToArgs(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function parseEnvLines(
  raw: string,
): { ok: true; env: Record<string, string> } | { ok: false; line: number; text: string } {
  const out: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      return { ok: false, line: i + 1, text: trimmed.slice(0, 80) };
    }
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      return { ok: false, line: i + 1, text: trimmed.slice(0, 80) };
    }
    out[key] = val;
  }
  return { ok: true, env: out };
}

function formatEnvLines(env: Readonly<Record<string, string>>): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

function TierIcon({ tier, className }: { tier: AcpPermissionTier; className?: string }) {
  const cls = cn("size-3.5 shrink-0", className);
  if (tier === "auto_all") return <ShieldAlert className={cn(cls, "text-destructive")} aria-hidden="true" />;
  if (tier === "auto_workspace") return <Shield className={cn(cls, "text-foreground")} aria-hidden="true" />;
  return <ShieldQuestion className={cn(cls, "text-muted-foreground")} aria-hidden="true" />;
}

interface AgentFormDialogProps {
  open: boolean;
  initial: AcpAgentRecord | null;
  defaultTier: AcpPermissionTier;
  t: TranslateFn;
  onOpenChange(open: boolean): void;
  onSave(payload: {
    id?: string;
    revision?: string;
    profile: AcpProfileKind;
    name: string;
    command: string;
    args: string[];
    env: Record<string, string>;
    model: string | null;
    mode: string | null;
    defaultPermissionTier: AcpPermissionTier;
  }): Promise<void>;
}

function AgentFormDialog({ open, initial, defaultTier, t, onOpenChange, onSave }: AgentFormDialogProps) {
  const idPrefix = useId();
  const [profile, setProfile] = useState<AcpProfileKind>(initial?.profile ?? "custom");
  const [agentName, setAgentName] = useState(initial?.name ?? "");
  const [command, setCommand] = useState(initial?.command ?? "");
  const [argsText, setArgsText] = useState(initial?.args.join("\n") ?? "");
  const [envText, setEnvText] = useState(initial ? formatEnvLines(initial.env) : "");
  const [model, setModel] = useState(initial?.model ?? "");
  const [mode, setMode] = useState(initial?.mode ?? "");
  const [tier, setTier] = useState<AcpPermissionTier>(initial?.defaultPermissionTier ?? defaultTier);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const handleSubmit = async (): Promise<void> => {
    const trimmedName = agentName.trim();
    const trimmedCmd = command.trim();
    if (trimmedName === "" || trimmedCmd === "") {
      setFormError(t("ext.acp.dialog.required"));
      return;
    }
    const parsedEnv = parseEnvLines(envText);
    if (!parsedEnv.ok) {
      setFormError(t("ext.acp.dialog.envInvalid", { line: parsedEnv.line, text: parsedEnv.text }));
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      await onSave({
        ...(initial !== null ? { id: initial.id, revision: initial.revision } : {}),
        profile,
        name: trimmedName,
        command: trimmedCmd,
        args: parseLinesToArgs(argsText),
        env: parsedEnv.env,
        model: model.trim() === "" ? null : model.trim(),
        mode: mode.trim() === "" ? null : mode.trim(),
        defaultPermissionTier: tier,
      });
      onOpenChange(false);
    } catch (err) {
      setFormError(errorMessageOf(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (!busy ? onOpenChange(next) : undefined)}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {initial === null ? t("ext.acp.dialog.createTitle") : t("ext.acp.dialog.editTitle")}
          </DialogTitle>
          <DialogDescription>{t("ext.acp.dialog.desc")}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 py-1 text-xs">
          {initial === null ? (
            <div className="flex flex-col gap-1.5">
              <span id={`${idPrefix}-profile-label`} className="text-xs font-medium leading-none">
                {t("ext.acp.dialog.profile")}
              </span>
              <div role="radiogroup" aria-labelledby={`${idPrefix}-profile-label`} className="flex gap-1.5">
                {(["codex", "claude", "custom"] as const).map((p) => (
                  <Button
                    key={p}
                    type="button"
                    role="radio"
                    aria-checked={profile === p}
                    size="sm"
                    variant={profile === p ? "default" : "outline"}
                    onClick={() => {
                      setProfile(p);
                      if (p === "codex") {
                        if (agentName === "" || agentName === "Claude Agent") setAgentName("Codex");
                        if (command === "" || command === "claude-agent-acp") setCommand("codex-acp");
                      } else if (p === "claude") {
                        if (agentName === "" || agentName === "Codex") setAgentName("Claude Agent");
                        if (command === "" || command === "codex-acp") setCommand("claude-agent-acp");
                      }
                    }}
                  >
                    {t(`ext.acp.settings.profile.${p}`)}
                  </Button>
                ))}
              </div>
            </div>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${idPrefix}-name`}>{t("ext.acp.dialog.name")}</Label>
            <Input
              id={`${idPrefix}-name`}
              value={agentName}
              onChange={(e) => setAgentName(e.target.value)}
              placeholder={t("ext.acp.dialog.namePlaceholder")}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${idPrefix}-cmd`}>{t("ext.acp.dialog.command")}</Label>
            <Input
              id={`${idPrefix}-cmd`}
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder={t("ext.acp.dialog.commandPlaceholder")}
              className="font-mono"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${idPrefix}-args`}>{t("ext.acp.dialog.args")}</Label>
            <Textarea
              id={`${idPrefix}-args`}
              rows={2}
              value={argsText}
              onChange={(e) => setArgsText(e.target.value)}
              placeholder={t("ext.acp.dialog.argsPlaceholder")}
              className="min-h-14 font-mono text-xs"
            />
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${idPrefix}-model`}>{t("ext.acp.dialog.model")}</Label>
              <Input
                id={`${idPrefix}-model`}
                value={model}
                onChange={(e) => setModel(e.target.value)}
                className="font-mono"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${idPrefix}-mode`}>{t("ext.acp.dialog.mode")}</Label>
              <Input
                id={`${idPrefix}-mode`}
                value={mode}
                onChange={(e) => setMode(e.target.value)}
                className="font-mono"
              />
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${idPrefix}-env`}>{t("ext.acp.dialog.env")}</Label>
            <Textarea
              id={`${idPrefix}-env`}
              rows={2}
              value={envText}
              onChange={(e) => setEnvText(e.target.value)}
              placeholder={t("ext.acp.dialog.envPlaceholder")}
              className="min-h-14 font-mono text-xs"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <span id={`${idPrefix}-tier-label`} className="text-xs font-medium leading-none">
              {t("ext.acp.dialog.tier")}
            </span>
            <div role="radiogroup" aria-labelledby={`${idPrefix}-tier-label`} className="flex flex-wrap gap-1.5">
              {(["ask", "auto_workspace", "auto_all"] as const).map((option) => (
                <Button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={tier === option}
                  size="sm"
                  variant={tier === option ? "default" : "outline"}
                  onClick={() => setTier(option)}
                >
                  <TierIcon tier={option} />
                  <span>{t(`ext.acp.tier.${option}`)}</span>
                </Button>
              ))}
            </div>
          </div>

          {formError !== null ? (
            <Alert variant="destructive">
              <CircleAlert aria-hidden="true" />
              <AlertDescription className="text-xs">{formError}</AlertDescription>
            </Alert>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
            {t("ext.acp.settings.cancel")}
          </Button>
          <Button type="button" disabled={busy} onClick={() => void handleSubmit()}>
            {busy ? <Spinner className="size-3.5" /> : null}
            {t("ext.acp.dialog.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface SettingsPageProps {
  t: TranslateFn;
  useStore: UseSourceFn<AcpClientState>;
  useConnection: UseSourceFn<{ state: string }>;
  useDefaultTier: UseSourceFn<unknown>;
  useHandoffBudget: UseSourceFn<unknown>;
  onRefresh(): Promise<void>;
  onSetDefaultTier(tier: AcpPermissionTier): Promise<void>;
  onSetHandoffBudget(budget: number): Promise<void>;
  onCreateAgent(input: Record<string, unknown>): Promise<AcpAgentRecord>;
  onUpdateAgent(input: Record<string, unknown>): Promise<AcpAgentRecord>;
  onDeleteAgent(id: string): Promise<void>;
  onCheckAgent(id: string): Promise<AcpCheckResult>;
  onInstallAdapter(profile: "codex" | "claude"): Promise<void>;
  onCancelInstall(installId: string): Promise<void>;
}

function AcpSettingsPage(props: SettingsPageProps) {
  const { t } = props;
  const connected = props.useConnection((c) => c.state === "connected");
  const agents = props.useStore((s) => s.agents);
  const detect = props.useStore((s) => s.detect);
  const catalog = props.useStore((s) => s.catalog);
  const loading = props.useStore((s) => s.loading);
  const installs = props.useStore((s) => s.installs);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const rawDefaultTier = props.useDefaultTier();
  const defaultTier: AcpPermissionTier =
    rawDefaultTier === "auto_workspace" || rawDefaultTier === "auto_all" ? rawDefaultTier : "ask";
  const rawBudget = props.useHandoffBudget();
  const currentBudget =
    typeof rawBudget === "number" && Number.isFinite(rawBudget) ? Math.floor(rawBudget) : DEFAULT_HANDOFF_TOKEN_BUDGET;

  const [budgetDraft, setBudgetDraft] = useState<string | null>(null);
  const [dialogState, setDialogState] = useState<{ open: boolean; editing: AcpAgentRecord | null }>({
    open: false,
    editing: null,
  });
  const [deleting, setDeleting] = useState<AcpAgentRecord | null>(null);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [checkResults, setCheckResults] = useState<Record<string, AcpCheckResult>>({});
  const budgetInputId = useId();

  const displayedBudget = budgetDraft ?? String(currentBudget);

  const handleSaveBudget = async (): Promise<void> => {
    const parsed = Number.parseInt(displayedBudget.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < MIN_HANDOFF_TOKEN_BUDGET || parsed > MAX_HANDOFF_TOKEN_BUDGET) {
      toast.error(
        t("ext.acp.settings.budgetInvalid", {
          min: MIN_HANDOFF_TOKEN_BUDGET,
          max: MAX_HANDOFF_TOKEN_BUDGET,
        }),
      );
      return;
    }
    try {
      await props.onSetHandoffBudget(parsed);
      setBudgetDraft(null);
      toast.success(t("ext.acp.settings.budgetSaved"));
    } catch (err) {
      toast.error(t("ext.acp.settings.actionFailed", { error: errorMessageOf(err) }));
    }
  };

  const handleTest = async (agent: AcpAgentRecord): Promise<void> => {
    setCheckingId(agent.id);
    try {
      const res = await props.onCheckAgent(agent.id);
      setCheckResults((prev) => ({ ...prev, [agent.id]: res }));
      if (res.ok) {
        toast.success(
          t("ext.acp.settings.testOk", {
            dialect: res.dialect ?? "v1",
            name: res.agentName ?? agent.name,
            ms: res.durationMs,
          }),
        );
      } else {
        toast.error(t("ext.acp.settings.testFail", { error: checkFailureText(res, t) }));
      }
    } catch (err) {
      toast.error(t("ext.acp.settings.testFail", { error: errorMessageOf(err) }));
    } finally {
      setCheckingId(null);
    }
  };

  const handleQuickAdd = async (entry: AcpDetectEntry): Promise<void> => {
    const cmd = entry.effectiveCommand;
    if (cmd === null) return;
    try {
      const created = await props.onCreateAgent({
        profile: entry.profile,
        name: entry.displayName,
        command: cmd,
        args: [],
        env: {},
        defaultPermissionTier: defaultTier,
        enabled: true,
      });
      toast.success(t("ext.acp.settings.quickAdded", { name: created.name }));
    } catch (err) {
      toast.error(t("ext.acp.settings.actionFailed", { error: errorMessageOf(err) }));
    }
  };

  const handleQuickAddPreset = async (preset: AcpCatalogPreset): Promise<void> => {
    try {
      const profile: AcpProfileKind = preset.id === "codex" || preset.id === "claude" ? preset.id : "custom";
      const created = await props.onCreateAgent({
        profile,
        name: preset.displayName,
        command: preset.command,
        args: [...preset.args],
        env: {},
        defaultPermissionTier: defaultTier,
        enabled: true,
      });
      toast.success(t("ext.acp.settings.quickAdded", { name: created.name }));
    } catch (err) {
      toast.error(t("ext.acp.settings.actionFailed", { error: errorMessageOf(err) }));
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h1 className="text-base font-semibold text-foreground">{t("ext.acp.settings.title")}</h1>
          <p className="max-w-2xl text-xs leading-relaxed text-muted-foreground">{t("ext.acp.settings.subtitle")}</p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!connected || loading}
            onClick={() => void props.onRefresh()}
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} aria-hidden="true" />
            {t("ext.acp.settings.refresh")}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!connected}
            onClick={() => setDialogState({ open: true, editing: null })}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            {t("ext.acp.settings.addAgent")}
          </Button>
        </div>
      </div>

      <SettingGroup title={t("ext.acp.settings.detectGroup")}>
        {detect.map((entry) => {
          const task = installs[entry.profile];
          const isInstalling = task?.stage === "running";
          return (
            <SettingRow
              key={entry.profile}
              title={
                <span className="flex items-center gap-2">
                  <Bot className="size-4 text-muted-foreground" aria-hidden="true" />
                  <span className="font-medium text-foreground">{entry.displayName}</span>
                  <Badge variant={entry.effectiveCommand !== null ? "secondary" : "outline"} className="text-xs">
                    {entry.adapterCommand}
                  </Badge>
                </span>
              }
              description={
                <div className="flex flex-col gap-0.5 pt-0.5">
                  <span>{t(`ext.acp.settings.description.${entry.profile}`)}</span>
                  <span className="font-mono">
                    {entry.cliPath !== null
                      ? t("ext.acp.settings.cliDetected", { path: entry.cliPath })
                      : t("ext.acp.settings.cliMissing", { cmd: entry.cliCommand })}
                  </span>
                  <span className="font-mono">
                    {entry.effectiveCommand !== null
                      ? t("ext.acp.settings.adapterReady", { path: entry.effectiveCommand })
                      : t("ext.acp.settings.adapterMissing", { pkg: entry.adapterPackage })}
                  </span>
                </div>
              }
              below={
                task !== undefined && (task.logs.length > 0 || task.error !== undefined) ? (
                  <div className="flex flex-col gap-1.5 pt-1">
                    {task.error !== undefined ? (
                      <Alert variant="destructive">
                        <CircleAlert aria-hidden="true" />
                        <AlertDescription className="text-xs">{installFailureText(task.error, t)}</AlertDescription>
                      </Alert>
                    ) : null}
                    {task.logs.length > 0 ? (
                      <CodeBlock size="sm">
                        <CodeBlockContent wrap className="max-h-24 text-xs">
                          {task.logs.map((item) => installStepText(item.step, t)).join("\n")}
                        </CodeBlockContent>
                      </CodeBlock>
                    ) : null}
                  </div>
                ) : undefined
              }
            >
              <div className="flex flex-wrap items-center gap-1.5">
                {isInstalling && task !== undefined ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!connected}
                    onClick={() =>
                      void props.onCancelInstall(task.installId).catch((error) => installRequestFailed(error, t))
                    }
                  >
                    <Spinner className="size-3.5" />
                    {t("ext.acp.settings.cancelInstall")}
                  </Button>
                ) : entry.effectiveCommand === null ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!connected}
                    onClick={() =>
                      void props.onInstallAdapter(entry.profile).catch((error) => installRequestFailed(error, t))
                    }
                  >
                    <Download className="size-3.5" aria-hidden="true" />
                    {t("ext.acp.settings.installAdapter")}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant={entry.effectiveCommand !== null ? "default" : "secondary"}
                  disabled={!connected || isInstalling || entry.effectiveCommand === null}
                  onClick={() => void handleQuickAdd(entry)}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  {t("ext.acp.settings.quickAdd")}
                </Button>
              </div>
            </SettingRow>
          );
        })}
      </SettingGroup>

      {catalog.length > 0 ? (
        <SettingGroup title={t("ext.acp.settings.catalogGroup", { count: catalog.length })}>
          <div className="flex flex-col gap-2 px-3 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">{t("ext.acp.settings.catalogHint")}</p>
              <Button type="button" variant="outline" size="xs" onClick={() => setCatalogOpen((prev) => !prev)}>
                {catalogOpen ? t("ext.acp.settings.catalogHide") : t("ext.acp.settings.catalogShow")}
              </Button>
            </div>
            {catalogOpen ? (
              <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2">
                {catalog.map((preset) => (
                  <div
                    key={preset.id}
                    className="flex items-center justify-between gap-2 rounded-md border border-border/70 px-2.5 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium text-foreground">{preset.displayName}</div>
                      <div className="truncate font-mono text-xs text-muted-foreground">
                        {[preset.command, ...preset.args].join(" ")}
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      disabled={!connected}
                      onClick={() => void handleQuickAddPreset(preset)}
                    >
                      <Plus className="size-3" aria-hidden="true" />
                      {t("ext.acp.settings.quickAdd")}
                    </Button>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </SettingGroup>
      ) : null}

      <SettingGroup title={t("ext.acp.settings.agentsGroup")}>
        {agents.length === 0 ? (
          <div className="p-6">
            <Empty>
              <EmptyHeader>
                <EmptyTitle>{t("ext.acp.settings.emptyTitle")}</EmptyTitle>
                <EmptyDescription>{t("ext.acp.settings.emptyDesc")}</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!connected}
                  onClick={() => setDialogState({ open: true, editing: null })}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  {t("ext.acp.settings.addAgent")}
                </Button>
              </EmptyContent>
            </Empty>
          </div>
        ) : (
          agents.map((agent) => {
            const check = checkResults[agent.id];
            const isTesting = checkingId === agent.id;
            return (
              <SettingRow
                key={agent.id}
                title={
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{agent.name}</span>
                    <Badge variant="outline">{t(`ext.acp.settings.profile.${agent.profile}`)}</Badge>
                    <Badge variant="secondary" className="gap-1">
                      <TierIcon tier={agent.defaultPermissionTier} className="size-3" />
                      {t(`ext.acp.tier.${agent.defaultPermissionTier}`)}
                    </Badge>
                    {check !== undefined ? (
                      <Badge variant={check.ok ? "secondary" : "destructive"}>
                        {check.ok ? `ACP ${check.dialect ?? "v1"}` : t("ext.acp.settings.testFailBadge")}
                      </Badge>
                    ) : null}
                  </span>
                }
                description={<span className="font-mono break-all">{[agent.command, ...agent.args].join(" ")}</span>}
                below={
                  check !== undefined && !check.ok ? (
                    <p className="text-xs text-destructive">{checkFailureText(check, t)}</p>
                  ) : undefined
                }
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!connected || isTesting}
                    onClick={() => void handleTest(agent)}
                  >
                    {isTesting ? <Spinner className="size-3.5" /> : <PlugZap className="size-3.5" aria-hidden="true" />}
                    {isTesting ? t("ext.acp.settings.testing") : t("ext.acp.settings.test")}
                  </Button>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    disabled={!connected}
                    aria-label={t("ext.acp.settings.editAgent", { name: agent.name })}
                    onClick={() => setDialogState({ open: true, editing: agent })}
                  >
                    <Pencil className="size-3.5" aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    disabled={!connected}
                    aria-label={t("ext.acp.settings.deleteAgent", { name: agent.name })}
                    onClick={() => setDeleting(agent)}
                  >
                    <Trash2 className="size-3.5 text-destructive" aria-hidden="true" />
                  </Button>
                  <Switch
                    checked={agent.enabled}
                    disabled={!connected}
                    aria-label={t("ext.acp.settings.enabledLabel", { name: agent.name })}
                    onCheckedChange={(checked) => {
                      void props
                        .onUpdateAgent({ id: agent.id, revision: agent.revision, enabled: checked })
                        .catch((err: unknown) => {
                          toast.error(t("ext.acp.settings.actionFailed", { error: errorMessageOf(err) }));
                        });
                    }}
                  />
                </div>
              </SettingRow>
            );
          })
        )}
      </SettingGroup>

      <SettingGroup title={t("ext.acp.settings.defaultsGroup")}>
        <SettingRow title={t("ext.acp.settings.defaultTier")} description={t("ext.acp.settings.defaultTierDesc")}>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!connected}
                  aria-label={`${t("ext.acp.settings.defaultTier")}：${t(`ext.acp.tier.${defaultTier}`)}`}
                  className="gap-1.5"
                >
                  <TierIcon tier={defaultTier} />
                  <span>{t(`ext.acp.tier.${defaultTier}`)}</span>
                  <ChevronDown className="size-3 opacity-60" aria-hidden="true" />
                </Button>
              }
            />
            <DropdownMenuContent align="end" className="w-64">
              <DropdownMenuRadioGroup
                value={defaultTier}
                onValueChange={(value) => {
                  if (value === "ask" || value === "auto_workspace" || value === "auto_all") {
                    void props.onSetDefaultTier(value).catch((err: unknown) => {
                      toast.error(t("ext.acp.settings.actionFailed", { error: errorMessageOf(err) }));
                    });
                  }
                }}
              >
                {(["ask", "auto_workspace", "auto_all"] as const).map((option) => (
                  <DropdownMenuRadioItem key={option} value={option} closeOnClick className="items-start py-2">
                    <TierIcon tier={option} className="mt-0.5" />
                    <div className="flex flex-col gap-0.5">
                      <span className="text-xs font-medium">{t(`ext.acp.tier.${option}`)}</span>
                      <span className="text-xs text-muted-foreground">{t(`ext.acp.tier.${option}.desc`)}</span>
                    </div>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </SettingRow>

        <SettingRow
          title={<Label htmlFor={budgetInputId}>{t("ext.acp.settings.handoffBudget")}</Label>}
          description={t("ext.acp.settings.handoffBudgetDesc")}
        >
          <div className="flex items-center gap-1.5">
            <Input
              id={budgetInputId}
              type="number"
              min={MIN_HANDOFF_TOKEN_BUDGET}
              max={MAX_HANDOFF_TOKEN_BUDGET}
              step={1000}
              value={displayedBudget}
              disabled={!connected}
              onChange={(e) => setBudgetDraft(e.target.value)}
              className="h-8 w-28 font-mono text-xs"
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!connected || budgetDraft === null || displayedBudget === String(currentBudget)}
              onClick={() => void handleSaveBudget()}
            >
              {t("ext.acp.settings.saveBudget")}
            </Button>
          </div>
        </SettingRow>
      </SettingGroup>

      {dialogState.open ? (
        <AgentFormDialog
          key={dialogState.editing?.id ?? "new"}
          open={dialogState.open}
          initial={dialogState.editing}
          defaultTier={defaultTier}
          t={t}
          onOpenChange={(open) => setDialogState((prev) => ({ ...prev, open }))}
          onSave={async (payload) => {
            if (payload.id !== undefined && payload.revision !== undefined) {
              const saved = await props.onUpdateAgent(payload);
              toast.success(t("ext.acp.settings.saved", { name: saved.name }));
            } else {
              const created = await props.onCreateAgent(payload);
              toast.success(t("ext.acp.settings.saved", { name: created.name }));
            }
          }}
        />
      ) : null}

      <ConfirmDialog
        open={deleting !== null}
        title={deleting !== null ? t("ext.acp.settings.deleteTitle", { name: deleting.name }) : ""}
        description={t("ext.acp.settings.deleteDesc")}
        cancelLabel={t("ext.acp.settings.cancel")}
        confirmLabel={t("ext.acp.settings.confirmDelete")}
        confirmVariant="destructive"
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        onConfirm={async () => {
          if (deleting === null) return;
          const targetName = deleting.name;
          try {
            await props.onDeleteAgent(deleting.id);
            setDeleting(null);
            toast.success(t("ext.acp.settings.deleted", { name: targetName }));
          } catch (err) {
            if (rpcCode(err) === "acp.agent_busy") toast.error(t("ext.acp.settings.agentBusy", { name: targetName }));
            else toast.error(t("ext.acp.settings.actionFailed", { error: errorMessageOf(err) }));
            throw err;
          }
        }}
      />
    </div>
  );
}

interface ExecutorPickerProps {
  target: TargetLike;
  t: TranslateFn;
  useStore: UseSourceFn<AcpClientState>;
  useConnection: UseSourceFn<{ state: string }>;
  useSessions: UseSourceFn<readonly SessionSummaryLike[]>;
  onHydrateSessionState(sessionId: string, agentId: string): Promise<void>;
  onSelectExecutor(target: TargetLike, agent: AcpAgentRecord | null): Promise<void>;
  onSelectTier(target: TargetLike, agentId: string, tier: AcpPermissionTier): Promise<void>;
  onOpenSettings(): void;
}

function ExecutorPicker(props: ExecutorPickerProps) {
  const { target, t, onHydrateSessionState } = props;
  const connected = props.useConnection((c) => c.state === "connected");
  const connectEpoch = props.useStore((s) => s.connectEpoch);
  const agents = props.useStore((s) => s.agents);
  const enabledAgents = useMemo(() => agents.filter((a) => a.enabled), [agents]);
  const scopeKey = scopeKeyOf(target);
  const session = props.useSessions((list) =>
    target.kind === "session" ? list.find((s) => s.id === target.sessionId) : undefined,
  );
  const draftAgentId = props.useStore((s) => s.draftExecutors[scopeKey] ?? null);
  const activeAgentId =
    target.kind === "session" ? (session?.executor?.kind === EXECUTOR_KIND ? session.executor.id : null) : draftAgentId;
  const sessionTierKey =
    target.kind === "session" && target.sessionId !== undefined && activeAgentId !== null
      ? tierKeyOf(target.sessionId, activeAgentId)
      : undefined;
  const sessionTier = props.useStore((s) =>
    sessionTierKey !== undefined ? s.sessionTiers[sessionTierKey] : undefined,
  );
  const draftTier = props.useStore((s) => s.draftTiers[scopeKey]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!connected || target.kind !== "session" || target.sessionId === undefined || activeAgentId === null) return;
    if (sessionTier !== undefined) return;
    void onHydrateSessionState(target.sessionId, activeAgentId);
  }, [connected, connectEpoch, target.kind, target.sessionId, activeAgentId, sessionTier, onHydrateSessionState]);

  const activeAgent = activeAgentId !== null ? agents.find((a) => a.id === activeAgentId) : undefined;
  const activeLabel =
    activeAgent?.name ??
    (target.kind === "session" && session?.executor?.kind === EXECUTOR_KIND
      ? (session.executor.name ?? session.executor.id)
      : t("ext.acp.picker.native"));

  // Only show the executor switcher when at least one agent is configured OR the session already uses ACP.
  if (enabledAgents.length === 0 && activeAgentId === null) {
    return null;
  }

  const effectiveTier: AcpPermissionTier =
    (target.kind === "session" ? sessionTier : draftTier) ?? activeAgent?.defaultPermissionTier ?? "ask";

  return (
    <div className="flex items-center gap-1.5">
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!connected || busy}
              aria-label={`${t("ext.acp.picker.label")}: ${activeLabel}`}
              className="max-w-40 gap-1.5 rounded-full px-3 text-xs font-normal"
            >
              {activeAgentId !== null ? (
                <Bot className="size-3.5 shrink-0 text-link" aria-hidden="true" />
              ) : (
                <Sparkles className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              )}
              <span className="truncate">{activeLabel}</span>
              <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            </Button>
          }
        />
        <DropdownMenuContent align="start" side="top" className="w-64">
          <DropdownMenuRadioGroup
            value={activeAgentId ?? "__native__"}
            onValueChange={(value) => {
              let nextAgent: AcpAgentRecord | null;
              if (value === "__native__") {
                nextAgent = null;
              } else {
                const found = enabledAgents.find((a) => a.id === value);
                if (found === undefined) return;
                nextAgent = found;
              }
              if ((nextAgent?.id ?? null) === activeAgentId) return;
              setBusy(true);
              void props
                .onSelectExecutor(target, nextAgent)
                .then(() => {
                  toast.success(
                    t("ext.acp.picker.switched", {
                      name: nextAgent?.name ?? t("ext.acp.picker.native"),
                    }),
                  );
                })
                .catch((err: unknown) => {
                  toast.error(t("ext.acp.picker.switchFailed", { error: errorMessageOf(err) }));
                })
                .finally(() => setBusy(false));
            }}
          >
            <DropdownMenuRadioItem value="__native__" closeOnClick className="items-start py-2">
              <Sparkles className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <div className="flex flex-col gap-0.5">
                <span className="text-xs font-medium">{t("ext.acp.picker.native")}</span>
                <span className="text-xs text-muted-foreground">{t("ext.acp.picker.nativeDesc")}</span>
              </div>
            </DropdownMenuRadioItem>
            {enabledAgents.map((agent) => (
              <DropdownMenuRadioItem key={agent.id} value={agent.id} closeOnClick className="items-start py-2">
                <Bot className="mt-0.5 size-3.5 shrink-0 text-link" aria-hidden="true" />
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate text-xs font-medium">{agent.name}</span>
                  <span className="truncate font-mono text-xs text-muted-foreground">{agent.command}</span>
                </div>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={props.onOpenSettings}>{t("ext.acp.picker.manage")}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {activeAgentId !== null ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!connected || busy}
                aria-label={`${t("ext.acp.tier.label")}: ${t(`ext.acp.tier.${effectiveTier}`)}`}
                className="gap-1.5 rounded-full px-3 text-xs font-normal"
              >
                <TierIcon tier={effectiveTier} />
                <span>{t(`ext.acp.tier.${effectiveTier}`)}</span>
                <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
              </Button>
            }
          />
          <DropdownMenuContent align="start" side="top" className="w-64">
            <DropdownMenuRadioGroup
              value={effectiveTier}
              onValueChange={(value) => {
                if (value !== "ask" && value !== "auto_workspace" && value !== "auto_all") return;
                void props.onSelectTier(target, activeAgentId, value).catch((err: unknown) => {
                  toast.error(t("ext.acp.settings.actionFailed", { error: errorMessageOf(err) }));
                });
              }}
            >
              {(["ask", "auto_workspace", "auto_all"] as const).map((option) => (
                <DropdownMenuRadioItem key={option} value={option} closeOnClick className="items-start py-2">
                  <TierIcon tier={option} className="mt-0.5" />
                  <div className="flex flex-col gap-0.5">
                    <span className="text-xs font-medium">{t(`ext.acp.tier.${option}`)}</span>
                    <span className="text-xs text-muted-foreground">{t(`ext.acp.tier.${option}.desc`)}</span>
                  </div>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );
}

interface FailureNoticeProps {
  target: TargetLike;
  t: TranslateFn;
  useStore: UseSourceFn<AcpClientState>;
  useConnection: UseSourceFn<{ state: string }>;
  onSwitchNative(sessionId: string): Promise<void>;
  onDismiss(sessionId: string): Promise<void>;
  onOpenSettings(): void;
}

function FailureRecoveryBanner(props: FailureNoticeProps) {
  const { target, t } = props;
  const connected = props.useConnection((c) => c.state === "connected");
  const sessionId = target.kind === "session" ? target.sessionId : undefined;
  const failure = props.useStore((s) => (sessionId !== undefined ? (s.failures[sessionId] ?? null) : null));
  const [busy, setBusy] = useState(false);

  if (failure === null || sessionId === undefined) return null;

  return (
    <Alert variant="destructive" className="text-xs">
      <CircleAlert aria-hidden="true" />
      <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 flex-1 break-words">
          {t("ext.acp.notice.failedTitle", { name: failure.agentName, message: failure.message })}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!connected || busy}
            onClick={() => {
              setBusy(true);
              void props
                .onSwitchNative(sessionId)
                .catch((err: unknown) => {
                  toast.error(t("ext.acp.picker.switchFailed", { error: errorMessageOf(err) }));
                })
                .finally(() => setBusy(false));
            }}
          >
            <ArrowRightLeft className="size-3.5" aria-hidden="true" />
            {t("ext.acp.notice.switchNative")}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={props.onOpenSettings}>
            {t("ext.acp.notice.openSettings")}
          </Button>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            disabled={!connected || busy}
            aria-label={t("ext.acp.notice.dismiss")}
            onClick={() => {
              setBusy(true);
              void props
                .onDismiss(sessionId)
                .catch((err: unknown) => {
                  toast.error(t("ext.acp.settings.actionFailed", { error: errorMessageOf(err) }));
                })
                .finally(() => setBusy(false));
            }}
          >
            <X className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}

function DiffPreview({ diff, t }: { diff: AcpDiffItem; t: TranslateFn }) {
  const lines = useMemo(() => {
    const seen = new Map<string, number>();
    const nextKey = (prefix: string, text: string): string => {
      const sig = `${prefix}:${text}`;
      const count = (seen.get(sig) ?? 0) + 1;
      seen.set(sig, count);
      return `${sig}#${count}`;
    };
    if (diff.patch !== undefined) {
      return diff.patch.split(/\r?\n/).map((line) => ({
        key: nextKey("p", line),
        text: line,
        kind:
          line.startsWith("+") && !line.startsWith("+++")
            ? ("add" as const)
            : line.startsWith("-") && !line.startsWith("---")
              ? ("del" as const)
              : line.startsWith("@@")
                ? ("hunk" as const)
                : ("ctx" as const),
      }));
    }
    const out: Array<{ key: string; text: string; kind: "add" | "del" | "ctx" | "hunk" }> = [];
    if (diff.oldText !== undefined && diff.oldText !== "") {
      for (const line of diff.oldText.split(/\r?\n/)) {
        out.push({ key: nextKey("d", line), text: `- ${line}`, kind: "del" });
      }
    }
    if (diff.newText !== undefined && diff.newText !== "") {
      for (const line of diff.newText.split(/\r?\n/)) {
        out.push({ key: nextKey("a", line), text: `+ ${line}`, kind: "add" });
      }
    }
    return out;
  }, [diff]);

  return (
    <div className="flex flex-col gap-1 rounded-md border border-border/60 bg-muted/20 p-2">
      <div className="flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
        <FileDiff className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{t("ext.acp.item.diffTitle", { path: diff.path })}</span>
      </div>
      <div className="max-h-48 overflow-auto font-mono text-xs leading-relaxed">
        {lines.map((line) => (
          <div
            key={line.key}
            className={cn(
              "px-1.5 whitespace-pre-wrap break-all",
              line.kind === "add" && "ext-acp-diff-line-add",
              line.kind === "del" && "ext-acp-diff-line-del",
              line.kind === "hunk" && "ext-acp-diff-line-hunk",
            )}
          >
            {line.text || " "}
          </div>
        ))}
      </div>
    </div>
  );
}

function ExecutorMessageCard({
  item,
  streaming,
  t,
}: {
  item: ExecutorMessageItemLike;
  streaming: boolean;
  t: TranslateFn;
}) {
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const hasHandoff = item.handoffSummary !== undefined;
  const hasThinking = item.thinking !== undefined && item.thinking.trim() !== "";
  const hasText = item.text !== "" || (streaming && !hasThinking && !hasHandoff);
  const hasError = item.error !== undefined;
  const usage = item.usage;
  const hasTokenUsage = usage !== undefined && (usage.inputTokens !== undefined || usage.outputTokens !== undefined);
  const hasContextUsage = usage !== undefined && usage.contextUsed !== undefined && usage.contextSize !== undefined;
  const hasCostUsage = usage !== undefined && usage.costAmount !== undefined;
  const hasUsage = !streaming && (hasTokenUsage || hasContextUsage || hasCostUsage);

  if (!hasHandoff && !hasThinking && !hasText && !hasError && !hasUsage) {
    return null;
  }

  const usageSegments: string[] = [];
  if (hasTokenUsage && usage !== undefined) {
    usageSegments.push(
      usage.cachedTokens !== undefined && usage.cachedTokens > 0
        ? t("ext.acp.item.usageCached", {
            input: usage.inputTokens ?? 0,
            cached: usage.cachedTokens,
            output: usage.outputTokens ?? 0,
          })
        : t("ext.acp.item.usage", {
            input: usage.inputTokens ?? 0,
            output: usage.outputTokens ?? 0,
          }),
    );
  }
  if (hasContextUsage && usage !== undefined) {
    usageSegments.push(
      t("ext.acp.item.usageContext", {
        used: usage.contextUsed ?? 0,
        size: usage.contextSize ?? 0,
      }),
    );
  }
  if (hasCostUsage && usage !== undefined) {
    usageSegments.push(
      t("ext.acp.item.usageCost", {
        amount: (usage.costAmount ?? 0).toFixed(4),
        currency: usage.costCurrency ?? "USD",
      }),
    );
  }

  return (
    <div className="flex flex-col gap-2 text-sm">
      {item.handoffSummary !== undefined ? (
        <div className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground">
          <ArrowRightLeft className="size-3.5 shrink-0" aria-hidden="true" />
          <Badge variant="outline" className="text-xs">
            {t("ext.acp.item.handoff")}
          </Badge>
          <span>{formatHandoffSummary(item.handoffSummary, t)}</span>
        </div>
      ) : null}

      {hasThinking ? (
        <Collapsible open={thinkingOpen} onOpenChange={setThinkingOpen}>
          <CollapsibleTrigger
            render={
              <Button type="button" variant="ghost" size="xs" className="gap-1 px-1.5 text-xs text-muted-foreground" />
            }
          >
            {thinkingOpen ? (
              <ChevronDown className="size-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3.5" aria-hidden="true" />
            )}
            <span>
              {streaming && item.text === "" ? t("ext.acp.item.thinkingStreaming") : t("ext.acp.item.thinking")}
            </span>
          </CollapsibleTrigger>
          <CollapsibleContent className="mt-1 border-l-2 border-border pl-3 text-xs whitespace-pre-wrap break-words text-muted-foreground">
            {item.thinking}
          </CollapsibleContent>
        </Collapsible>
      ) : null}

      {item.text !== "" || (streaming && !hasThinking && item.handoffSummary === undefined) ? (
        <div className="leading-relaxed whitespace-pre-wrap break-words text-foreground">
          {item.text}
          {streaming ? <span className="ext-acp-stream-caret" aria-hidden="true" /> : null}
        </div>
      ) : null}

      {item.error !== undefined ? (
        <Alert variant="destructive">
          <CircleAlert aria-hidden="true" />
          <AlertDescription className="text-xs">{item.error}</AlertDescription>
        </Alert>
      ) : null}

      {hasUsage && usageSegments.length > 0 ? (
        <p className="text-xs text-muted-foreground">{usageSegments.join(" · ")}</p>
      ) : null}
    </div>
  );
}

function ExecutorActivityCard({ item, t }: { item: ExecutorActivityItemLike; t: TranslateFn }) {
  const hasBody =
    (item.detail !== undefined && item.detail.trim() !== "") ||
    (item.output !== undefined && item.output.trim() !== "") ||
    (item.diffs !== undefined && item.diffs.length > 0) ||
    item.status === "unknown";
  const [open, setOpen] = useState(false);

  const keyedDiffs = useMemo(() => {
    const counts = new Map<string, number>();
    return (item.diffs ?? []).map((diff) => {
      const seen = (counts.get(diff.path) ?? 0) + 1;
      counts.set(diff.path, seen);
      return { key: `${diff.path}#${seen}`, diff };
    });
  }, [item.diffs]);

  const statusIcon =
    item.status === "running" ? (
      <Spinner className="size-3.5 shrink-0" />
    ) : item.status === "completed" ? (
      <CheckCircle2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    ) : item.status === "error" ? (
      <CircleAlert className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
    ) : item.status === "unknown" ? (
      <HelpCircle className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
    ) : (
      <Terminal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    );

  return (
    <Card size="sm" className="gap-0 py-0">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CardHeader className="px-3 py-2">
          <CollapsibleTrigger
            disabled={!hasBody}
            render={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-auto w-full min-w-0 justify-start gap-2 px-0 py-0 text-left text-xs font-normal hover:bg-transparent disabled:opacity-100"
              />
            }
          >
            {statusIcon}
            <Badge variant="outline" className="shrink-0 font-mono text-xs">
              {item.kind}
            </Badge>
            <CardTitle className="min-w-0 flex-1 truncate text-xs font-medium">{item.title}</CardTitle>
            <CardDescription className="shrink-0 text-xs">
              {t(`ext.acp.item.status.${item.status}`)}
              {item.durationMs !== undefined && item.durationMs >= 100
                ? ` · ${t("ext.acp.item.durationSeconds", { seconds: (item.durationMs / 1000).toFixed(1) })}`
                : ""}
            </CardDescription>
            {hasBody ? (
              open ? (
                <ChevronDown className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />
              ) : (
                <ChevronRight className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />
              )
            ) : null}
          </CollapsibleTrigger>
        </CardHeader>
        {hasBody ? (
          <CollapsibleContent>
            <CardContent className="flex flex-col gap-2 border-t border-border/60 px-3 py-2.5 text-xs">
              {item.status === "unknown" ? <p className="text-warning">{t("ext.acp.item.unknownHint")}</p> : null}
              {item.detail !== undefined && item.detail.trim() !== "" ? (
                <p className="font-mono break-all text-muted-foreground">{item.detail}</p>
              ) : null}
              {item.output !== undefined && item.output.trim() !== "" ? (
                <CodeBlock size="sm">
                  <CodeBlockContent wrap className="max-h-48 text-xs">
                    {item.output}
                  </CodeBlockContent>
                </CodeBlock>
              ) : null}
              {keyedDiffs.length > 0 ? (
                <div className="flex flex-col gap-2">
                  {keyedDiffs.map(({ key, diff }) => (
                    <DiffPreview key={key} diff={diff} t={t} />
                  ))}
                </div>
              ) : null}
            </CardContent>
          </CollapsibleContent>
        ) : null}
      </Collapsible>
    </Card>
  );
}

export const name = "acp";
export const inject = ["host", "sessions", "settings", "slots", "commands", "i18n"] as const;
export const Config = z.strictObject({});

/** Cordis Desktop entry for `@sokami/ext-acp`. */
export function apply(ctx: DesktopContextLike): void {
  ctx.i18n.register("zh-CN", ZH_CN);
  ctx.i18n.register("en-US", EN_US);

  let nextLogId = 1;
  let refreshSeq = 0;
  const inflightSessionStates = new Set<string>();
  const store: Store<AcpClientState> = createStore<AcpClientState>({
    connectEpoch: 0,
    agents: [],
    detect: [],
    catalog: [],
    loading: false,
    sessionTiers: {},
    draftExecutors: {},
    draftTiers: {},
    failures: {},
    installs: {},
  });

  const refreshAll = async (): Promise<void> => {
    if (ctx.host.connection.getSnapshot().state !== "connected") return;
    const seq = ++refreshSeq;
    store.update((prev) => ({ ...prev, loading: true }));
    try {
      const [listRes, detectRes, catalogRes] = (await Promise.all([
        ctx.host.request("ext/acp/list", {}),
        ctx.host.request("ext/acp/detect", {}),
        ctx.host.request("ext/acp/catalog", {}).catch(() => ({ presets: [] })),
      ])) as [{ agents: AcpAgentRecord[] }, { entries: AcpDetectEntry[] }, { presets: AcpCatalogPreset[] }];
      if (seq !== refreshSeq) return;
      store.update((prev) => ({
        ...prev,
        agents: listRes.agents,
        detect: detectRes.entries,
        catalog: Array.isArray(catalogRes.presets) ? catalogRes.presets : prev.catalog,
        loading: false,
      }));
    } catch {
      if (seq !== refreshSeq) return;
      store.update((prev) => ({ ...prev, loading: false }));
    }
  };

  const hydrateSessionState = async (sessionId: string, agentId: string): Promise<void> => {
    if (ctx.host.connection.getSnapshot().state !== "connected") return;
    const key = tierKeyOf(sessionId, agentId);
    if (inflightSessionStates.has(key)) return;
    inflightSessionStates.add(key);
    const epoch = store.getSnapshot().connectEpoch;
    try {
      const state = (await ctx.host.request("ext/acp/getSessionState", { sessionId, agentId }).catch(() => null)) as {
        permissionTier?: AcpPermissionTier;
        lastFailure?: AcpFailureState | null;
      } | null;
      if (state === null || store.getSnapshot().connectEpoch !== epoch) return;
      store.update((prev) => {
        const nextTiers =
          state.permissionTier !== undefined
            ? { ...prev.sessionTiers, [key]: state.permissionTier }
            : prev.sessionTiers;
        let nextFailures = prev.failures;
        if (state.lastFailure !== undefined) {
          if (state.lastFailure === null) {
            if (sessionId in prev.failures) {
              const copy = { ...prev.failures };
              delete copy[sessionId];
              nextFailures = copy;
            }
          } else {
            nextFailures = { ...prev.failures, [sessionId]: state.lastFailure };
          }
        }
        return { ...prev, sessionTiers: nextTiers, failures: nextFailures };
      });
    } finally {
      inflightSessionStates.delete(key);
    }
  };

  ctx.effect(() =>
    ctx.host.onConnected(() => {
      inflightSessionStates.clear();
      store.update((prev) => ({
        ...prev,
        connectEpoch: prev.connectEpoch + 1,
        sessionTiers: {},
        failures: {},
        installs: {},
      }));
      void refreshAll();
    }),
  );

  ctx.effect(() =>
    ctx.host.onNotification("ext/acp/agentsChanged", (payload) => {
      const data = payload as { agents?: AcpAgentRecord[] };
      if (Array.isArray(data.agents)) {
        const nextAgents = data.agents;
        store.update((prev) => ({ ...prev, agents: nextAgents }));
      }
    }),
  );

  ctx.effect(() =>
    ctx.host.onNotification("ext/acp/sessionTierChanged", (payload) => {
      const data = payload as { sessionId?: string; agentId?: string; permissionTier?: AcpPermissionTier };
      if (typeof data.sessionId === "string" && typeof data.agentId === "string" && data.permissionTier !== undefined) {
        const key = tierKeyOf(data.sessionId, data.agentId);
        const tier = data.permissionTier;
        store.update((prev) => ({ ...prev, sessionTiers: { ...prev.sessionTiers, [key]: tier } }));
      }
    }),
  );

  ctx.effect(() =>
    ctx.host.onNotification("ext/acp/failure", (payload) => {
      const data = payload as { failure?: AcpFailureState };
      if (data.failure !== undefined) {
        const failure = data.failure;
        store.update((prev) => ({
          ...prev,
          failures: { ...prev.failures, [failure.sessionId]: failure },
        }));
      }
    }),
  );

  ctx.effect(() =>
    ctx.host.onNotification("ext/acp/failureCleared", (payload) => {
      const data = payload as { sessionId?: string };
      if (typeof data.sessionId === "string") {
        const sid = data.sessionId;
        store.update((prev) => {
          if (!(sid in prev.failures)) return prev;
          const next = { ...prev.failures };
          delete next[sid];
          return { ...prev, failures: next };
        });
      }
    }),
  );

  ctx.effect(() =>
    ctx.host.onNotification("ext/acp/installProgress", (payload) => {
      const p = payload as AcpInstallProgress;
      store.update((prev) => {
        const existing = prev.installs[p.profile];
        const prevLogs = existing?.installId === p.installId ? existing.logs : [];
        const logs = p.stage === "running" ? [...prevLogs.slice(-59), { id: nextLogId++, step: p.step }] : prevLogs;
        return {
          ...prev,
          installs: {
            ...prev.installs,
            [p.profile]: {
              installId: p.installId,
              profile: p.profile,
              stage: p.stage,
              logs,
              ...(p.stage === "failed" ? { error: p.error } : {}),
              ...(p.stage === "completed" ? { adapterPath: p.adapterPath } : {}),
            },
          },
        };
      });
      if (p.stage === "completed") {
        const label = ctx.i18n.t(`ext.acp.settings.profile.${p.profile}`);
        toast.success(ctx.i18n.t("ext.acp.settings.installDone", { name: label }));
        void refreshAll();
      } else if (p.stage === "failed") {
        const label = ctx.i18n.t(`ext.acp.settings.profile.${p.profile}`);
        toast.error(
          ctx.i18n.t("ext.acp.settings.installFailed", {
            name: label,
            error: installFailureText(p.error, ctx.i18n.t),
          }),
        );
      } else if (p.stage === "cancelled") {
        toast(ctx.i18n.t("ext.acp.settings.installCancelled"));
      }
    }),
  );

  // Hook into `composer.registerBeforeFirstTurn` so selecting an ACP agent on a New Session page applies atomically before `turn/start`.
  ctx.plugin({
    name: "acp-composer",
    inject: ["composer"],
    apply(inner) {
      const typed = inner as {
        composer: {
          registerBeforeFirstTurn(fn: (input: { target: TargetLike; sessionId: string }) => Promise<void>): () => void;
        };
        effect(fn: () => () => void): void;
      };
      const unregister = typed.composer.registerBeforeFirstTurn(async ({ target, sessionId }) => {
        const key = scopeKeyOf(target);
        const snap = store.getSnapshot();
        const agentId = snap.draftExecutors[key];
        if (agentId === undefined || agentId === null) return;
        const agent = snap.agents.find((a) => a.id === agentId && a.enabled);
        if (agent === undefined) {
          throw new Error(ctx.i18n.t("ext.acp.picker.agentUnavailable"));
        }
        const draftTier = snap.draftTiers[key];
        await ctx.host.request("session/setExecutor", {
          sessionId,
          executor: { kind: EXECUTOR_KIND, id: agent.id, name: agent.name },
        });
        if (draftTier !== undefined) {
          await ctx.host.request("ext/acp/setSessionPermissionTier", {
            sessionId,
            agentId: agent.id,
            permissionTier: draftTier,
          });
        }
        store.update((prev) => {
          const nextExec = { ...prev.draftExecutors };
          const nextTier = { ...prev.draftTiers };
          delete nextExec[key];
          delete nextTier[key];
          return { ...prev, draftExecutors: nextExec, draftTiers: nextTier };
        });
      });
      typed.effect(() => unregister);
    },
  });

  // 1. Settings page under dynamic「扩展」group (`key: "ext.acp"`).
  ctx.slots.register(
    {
      name: "settings.page",
      key: "ext.acp",
      order: 60,
      store,
      meta: {
        title: "ext.acp.settings.title",
        keywords: "ext.acp.settings.keywords",
        icon: "Bot",
      },
      inject: () => ({
        sources: {
          connection: ctx.host.connection,
          defaultTier: ctx.settings.source(SETTING_DEFAULT_TIER),
          handoffBudget: ctx.settings.source(SETTING_HANDOFF_BUDGET),
        },
        onRefresh: refreshAll,
        onSetDefaultTier: (tier: AcpPermissionTier) => ctx.settings.set(SETTING_DEFAULT_TIER, tier),
        onSetHandoffBudget: (budget: number) => ctx.settings.set(SETTING_HANDOFF_BUDGET, budget),
        onCreateAgent: async (input: Record<string, unknown>) => {
          const res = (await ctx.host.request("ext/acp/create", input)) as { agent: AcpAgentRecord };
          return res.agent;
        },
        onUpdateAgent: async (input: Record<string, unknown>) => {
          const res = (await ctx.host.request("ext/acp/update", input)) as { agent: AcpAgentRecord };
          return res.agent;
        },
        onDeleteAgent: async (id: string) => {
          await ctx.host.request("ext/acp/delete", { id });
        },
        onCheckAgent: (id: string) => ctx.host.request("ext/acp/check", { id }) as Promise<AcpCheckResult>,
        onInstallAdapter: async (profile: "codex" | "claude") => {
          await ctx.host.request("ext/acp/installAdapter", { profile });
        },
        onCancelInstall: async (installId: string) => {
          await ctx.host.request("ext/acp/cancelInstall", { installId });
        },
      }),
    },
    AcpSettingsPage as ComponentType<never>,
  );

  // 2. Composer controls: executor selector (`Sokami 原生` vs ACP agents) + 3-tier permission picker.
  ctx.slots.register(
    {
      name: "composer.controls",
      id: "acp-executor",
      order: 5,
      store,
      inject: () => ({
        sources: {
          connection: ctx.host.connection,
          sessions: ctx.sessions.listSource,
        },
        onHydrateSessionState: hydrateSessionState,
        onSelectExecutor: async (target: TargetLike, agent: AcpAgentRecord | null) => {
          if (target.kind === "new") {
            const key = scopeKeyOf(target);
            store.update((prev) => ({
              ...prev,
              draftExecutors: { ...prev.draftExecutors, [key]: agent?.id ?? null },
            }));
            return;
          }
          if (target.sessionId === undefined) return;
          await ctx.host.request("session/setExecutor", {
            sessionId: target.sessionId,
            executor: agent === null ? null : { kind: EXECUTOR_KIND, id: agent.id, name: agent.name },
          });
          if (agent !== null) {
            await hydrateSessionState(target.sessionId, agent.id);
          }
        },
        onSelectTier: async (target: TargetLike, agentId: string, tier: AcpPermissionTier) => {
          if (target.kind === "new") {
            const key = scopeKeyOf(target);
            store.update((prev) => ({
              ...prev,
              draftTiers: { ...prev.draftTiers, [key]: tier },
            }));
            return;
          }
          if (target.sessionId === undefined) return;
          await ctx.host.request("ext/acp/setSessionPermissionTier", {
            sessionId: target.sessionId,
            agentId,
            permissionTier: tier,
          });
        },
        onOpenSettings: () => {
          void ctx.commands.run("settings.open", { page: "ext.acp" });
        },
      }),
    },
    ExecutorPicker as ComponentType<never>,
  );

  // 3. Post-failure recovery banner above composer (`composer.notice`).
  ctx.slots.register(
    {
      name: "composer.notice",
      id: "acp-failure-notice",
      order: 20,
      store,
      inject: () => ({
        sources: {
          connection: ctx.host.connection,
        },
        onSwitchNative: async (sessionId: string) => {
          await ctx.host.request("session/setExecutor", { sessionId, executor: null });
          await ctx.host.request("ext/acp/clearFailure", { sessionId });
        },
        onDismiss: async (sessionId: string) => {
          await ctx.host.request("ext/acp/clearFailure", { sessionId });
        },
        onOpenSettings: () => {
          void ctx.commands.run("settings.open", { page: "ext.acp" });
        },
      }),
    },
    FailureRecoveryBanner as ComponentType<never>,
  );

  // 4. Conversation stream renderers for `executorMessage` and `executorActivity`.
  ctx.slots.register(
    {
      name: "conversation.item",
      key: "executorMessage",
      order: 10,
    },
    ExecutorMessageCard as ComponentType<never>,
  );
  ctx.slots.register(
    {
      name: "conversation.item",
      key: "executorActivity",
      order: 10,
    },
    ExecutorActivityCard as ComponentType<never>,
  );
}
