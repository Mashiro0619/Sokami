// Consolidated Agent self-authoring tools (`plugin_inspect` read + `plugin_manage` write/`forceAsk`)
// cutting ~75% schema token overhead while preserving strict manual confirmation & `nextStep` hints.

import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type { JsonObject } from "@sokami/contracts";
import type { ToolDefinition, ToolResult, ToolService } from "@sokami/host-tools";
import type { PluginInstallSource, PluginScaffoldTarget } from "./protocol.ts";
import type { PluginScaffoldTemplate } from "./scaffold.ts";
import type { PluginManagerService } from "./service.ts";

const FULL_TRUST_REASON =
  "External plugins run in-process with full trust (no sandbox isolation) and require manual confirmation.";

function jsonResult(payload: unknown, isError = false): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError,
    ...(isError ? { outcome: "error" as const } : { outcome: "completed" as const }),
  };
}

function errorResult(error: unknown, nextStep: string, extra?: Record<string, unknown>): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  const code =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "plugin.error";
  return jsonResult({ ok: false, code, error: message, ...extra, nextStep }, true);
}

function strArg(args: JsonObject, key: string): string | undefined {
  const val = args[key];
  return typeof val === "string" && val.trim() !== "" ? val.trim() : undefined;
}

function boolArg(args: JsonObject, key: string): boolean | undefined {
  const val = args[key];
  return typeof val === "boolean" ? val : undefined;
}

function strArrayArg(args: JsonObject, key: string): string[] | undefined {
  const val = args[key];
  if (!Array.isArray(val)) return undefined;
  return val.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((s) => s.trim());
}

function isSafeAbsolutePath(value: string): boolean {
  if (value === "" || value.includes("\0")) return false;
  if (value.startsWith("\\\\") || value.startsWith("//")) return false;
  if (process.platform === "win32") return /^[a-zA-Z]:[\\/]/.test(value);
  return isAbsolute(value);
}

function sanitizeNote(raw: string | undefined, maxLen = 200): string | undefined {
  if (raw === undefined) return undefined;
  const collapsed = raw.replace(/[\r\n\t]+/g, " ").trim();
  if (collapsed === "") return undefined;
  return collapsed.length <= maxLen ? collapsed : `${collapsed.slice(0, maxLen)}…`;
}

function parseSourceArg(args: JsonObject): PluginInstallSource {
  const kind = strArg(args, "kind");
  if (kind === "local" || kind === "link" || kind === "archive") {
    const path = strArg(args, "path");
    if (path === undefined) throw new Error(`missing required string field "path" for source kind "${kind}"`);
    if (!isSafeAbsolutePath(path)) {
      throw new Error(`"path" must be a local absolute path (UNC/relative paths are rejected): ${path}`);
    }
    return { kind, path };
  }
  if (kind === "git") {
    const url = strArg(args, "url");
    if (url === undefined) throw new Error('missing required string field "url" for source kind "git"');
    if (/^file:\/\/(?:\/\/|\\\\)/i.test(url)) {
      throw new Error("UNC file:// Git URLs are not allowed");
    }
    const ref = strArg(args, "ref");
    const subdir = strArg(args, "subdir");
    return {
      kind: "git",
      url,
      ...(ref !== undefined ? { ref } : {}),
      ...(subdir !== undefined ? { subdir } : {}),
    };
  }
  if (kind === "bundled") {
    const bundledId = strArg(args, "bundledId");
    if (bundledId === undefined) throw new Error('missing required string field "bundledId" for source kind "bundled"');
    return { kind: "bundled", bundledId };
  }
  throw new Error('source "kind" must be one of: local, link, archive, git, bundled');
}

/** Builds the 2 consolidated Agent plugin tools (`plugin_inspect` read + `plugin_manage` write). */
export function buildPluginAgentTools(manager: PluginManagerService): ToolDefinition[] {
  const pluginInspect: ToolDefinition = {
    name: "plugin_inspect",
    description:
      "Read-only plugin inspection: action='list' lists installed & bundled plugins; action='inspect' validates a candidate source (local/link/archive/git/bundled) without installing; action='precheck' compiles an installed plugin in memory without reloading.",
    category: "read",
    concurrency: "shared",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "inspect", "precheck"],
          description: "Operation: 'list' (default), 'inspect' (source metadata), or 'precheck' (compile dry-run).",
        },
        id: { type: "string", description: "Installed plugin id (required for action='precheck')." },
        kind: {
          type: "string",
          enum: ["local", "link", "archive", "git", "bundled"],
          description: "Source kind (required for action='inspect').",
        },
        path: { type: "string", description: "Absolute local path for local/link/archive inspect." },
        url: { type: "string", description: "Git URL for git inspect (no embedded credentials)." },
        ref: { type: "string", description: "Optional Git branch/tag/SHA." },
        subdir: { type: "string", description: "Optional Git subdirectory." },
        bundledId: { type: "string", description: "Official bundled plugin id (e.g. 'acp')." },
      },
      required: ["action"],
      additionalProperties: false,
    },
    describeTarget: (args) => {
      const action = strArg(args, "action") ?? "list";
      if (action === "list") {
        return { kind: "meta", summary: "列出已安装的外部插件与官方内置扩展" };
      }
      if (action === "precheck") {
        const id = strArg(args, "id") ?? "?";
        return { kind: "meta", summary: `预编译检查插件 ${id}（只读，不热重载）` };
      }
      const kind = strArg(args, "kind") ?? "unknown";
      const targetPath = strArg(args, "path");
      const targetUrl = strArg(args, "url");
      const bundledId = strArg(args, "bundledId");
      if (kind === "git") {
        return {
          kind: "meta",
          forceAsk: true,
          forceAskReason:
            "Inspecting a remote Git plugin source performs a shallow clone over the network; confirm the repository URL is trusted.",
          summary: `检查外部 Git 插件来源: ${targetUrl ?? "?"}`,
        };
      }
      if ((kind === "local" || kind === "link" || kind === "archive") && targetPath !== undefined) {
        return {
          kind: "read_file",
          paths: [targetPath],
          summary: `检查外部插件来源 (${kind}): ${targetPath}`,
        };
      }
      return { kind: "meta", summary: `检查外部插件来源 (${kind}): ${bundledId ?? targetPath ?? targetUrl ?? ""}` };
    },
    execute: async (args) => {
      const action = strArg(args, "action") ?? "list";
      if (action === "list") {
        const data = manager.list();
        return jsonResult({
          ok: true,
          ...data,
          nextStep: data.safeMode
            ? "当前处于安全模式，外部插件未加载。可排查失败插件后提示用户在“设置 → 插件”点击恢复插件并重启。"
            : data.pendingRestart
              ? `插件 ${data.pendingRestartIds.join(", ")} 需要重启应用才能完成生效。`
              : "可调用 plugin_manage(action: 'scaffold') 创建新插件，或调用 plugin_inspect(action: 'precheck', id: '...') 预检代码。",
        });
      }
      if (action === "precheck") {
        const id = strArg(args, "id");
        if (id === undefined) {
          return errorResult(
            new Error('missing required string field "id"'),
            "请先调用 plugin_inspect(action: 'list') 查看插件 id。",
          );
        }
        try {
          const pre = await manager.precheck(id);
          return jsonResult(
            {
              ok: pre.ok,
              precheck: pre,
              nextStep: pre.ok
                ? `Rolldown 预编译通过。TypeScript 类型、运行时 API 和实际挂载需要另行核对。可调用 plugin_manage(action: 'reload', id: '${id}', changeSummary: '...') 执行热重载。`
                : `编译检查失败，请根据错误定位修复源码后再次调用 plugin_inspect(action: 'precheck', id: '${id}') 验证。`,
            },
            !pre.ok,
          );
        } catch (error) {
          return errorResult(error, "请核对插件 id 与目录是否存在。");
        }
      }
      if (action === "inspect") {
        try {
          const source = parseSourceArg(args);
          const info = await manager.inspect(source);
          return jsonResult({
            ok: true,
            inspect: info,
            nextStep:
              info.hasBundledBinaries && source.kind === "archive"
                ? "该压缩包包含预编译二进制文件，安装会被拒绝。请改用源码仓库并通过 allowBuilds 显式审批构建脚本。"
                : info.compatible
                  ? "清单校验通过。如确认信任此插件，可向用户说明权限与来源后调用 plugin_manage(action: 'install', ...)。"
                  : `版本不兼容（${info.compatibilityReason ?? "未知原因"}）。仅在用户明确同意承担风险时传 acceptRisk: true。`,
          });
        } catch (error) {
          return errorResult(error, "请核对来源路径/URL 与 package.json 中的 sokami 清单字段后重试。");
        }
      }
      return errorResult(new Error(`unknown plugin_inspect action "${action}"`), "请使用 list / inspect / precheck。");
    },
  };

  const pluginManage: ToolDefinition = {
    name: "plugin_manage",
    description:
      "Mutating plugin lifecycle & authoring operations (always requires manual confirmation): action='scaffold' | 'install' | 'reload' | 'set_enabled' | 'uninstall' | 'approve_builds' | 'sync_types'.",
    category: "write",
    concurrency: "exclusive",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["scaffold", "install", "reload", "set_enabled", "uninstall", "approve_builds", "sync_types"],
          description: "Lifecycle operation to perform.",
        },
        id: { type: "string", description: "Plugin id." },
        displayName: { type: "string", description: "Human-readable name (for action='scaffold')." },
        description: { type: "string", description: "Optional description (for action='scaffold')." },
        target: {
          type: "string",
          enum: ["host", "desktop", "both"],
          description: "Entry target for action='scaffold' (default: 'both').",
        },
        template: {
          type: "string",
          enum: ["basic", "tool", "panel"],
          description: "Starter template for action='scaffold' (default: 'basic').",
        },
        directory: { type: "string", description: "Optional absolute directory for action='scaffold'." },
        linkAndLoad: { type: "boolean", description: "Link and hot-load immediately after action='scaffold'." },
        kind: {
          type: "string",
          enum: ["local", "link", "archive", "git", "bundled"],
          description: "Source kind (for action='install').",
        },
        path: { type: "string", description: "Absolute path for local/link/archive install." },
        url: { type: "string", description: "Git URL for git install." },
        ref: { type: "string", description: "Optional Git branch/tag/SHA." },
        subdir: { type: "string", description: "Optional Git subdirectory." },
        bundledId: { type: "string", description: "Official bundled plugin id (e.g. 'acp')." },
        acceptRisk: { type: "boolean", description: "Acknowledge incompatibility risk during install." },
        allowBuilds: {
          type: "array",
          items: { type: "string" },
          description: "Explicitly approved npm build-script package keys (for install).",
        },
        packages: {
          type: "array",
          items: { type: "string" },
          description: "Pending build packages to approve (for action='approve_builds').",
        },
        enabled: { type: "boolean", description: "Target enabled state (for action='set_enabled' or 'install')." },
        deleteData: { type: "boolean", description: "Delete ext_<id>__* data when uninstalling." },
        changeSummary: { type: "string", description: "Brief summary of changes (for action='reload')." },
      },
      required: ["action"],
      additionalProperties: false,
    },
    describeTarget: (args) => {
      const action = strArg(args, "action") ?? "unknown";
      const id = strArg(args, "id") ?? strArg(args, "bundledId") ?? "?";
      switch (action) {
        case "scaffold": {
          const target = strArg(args, "target") ?? "both";
          const linkAndLoad = boolArg(args, "linkAndLoad") === true;
          return {
            kind: "meta",
            forceAsk: true,
            forceAskReason: linkAndLoad
              ? `${FULL_TRUST_REASON} Creating and hot-loading plugin "${id}" executes its code immediately.`
              : "Scaffolding writes new TypeScript plugin files under Sokami's plugin workspace.",
            summary: `生成插件脚手架 ${id}（${target}${linkAndLoad ? "，生成后立即链接热加载" : ""}）`,
          };
        }
        case "install": {
          const kind = strArg(args, "kind") ?? "?";
          const loc = strArg(args, "path") ?? strArg(args, "url") ?? strArg(args, "bundledId") ?? "";
          return {
            kind: "meta",
            forceAsk: true,
            forceAskReason: `${FULL_TRUST_REASON} Installing from ${kind} (${loc}) will compile and activate third-party code.`,
            summary: `安装外部插件 (${kind}): ${loc}`,
          };
        }
        case "reload": {
          const note = sanitizeNote(strArg(args, "changeSummary"));
          return {
            kind: "meta",
            forceAsk: true,
            forceAskReason: `${FULL_TRUST_REASON} Hot-reloading "${id}" executes newly edited TypeScript code inside Host/Desktop.`,
            summary: `热重载插件 ${id}${note !== undefined ? `（${note}）` : ""}`,
          };
        }
        case "set_enabled": {
          const enabled = boolArg(args, "enabled") !== false;
          return {
            kind: "meta",
            forceAsk: true,
            forceAskReason: enabled
              ? `${FULL_TRUST_REASON} Enabling "${id}" loads and executes its code immediately.`
              : `Disabling "${id}" unloads its active services and UI slots.`,
            summary: `${enabled ? "启用" : "停用"}插件 ${id}`,
          };
        }
        case "uninstall": {
          const deleteData = boolArg(args, "deleteData") === true;
          return {
            kind: "meta",
            forceAsk: true,
            forceAskReason: deleteData
              ? `Uninstalling "${id}" with deleteData=true permanently drops all ext_${id}__* tables, settings, and credentials.`
              : `Uninstalling "${id}" removes the external plugin from Sokami.`,
            summary: `卸载插件 ${id}${deleteData ? "（并彻底清空插件数据）" : ""}`,
          };
        }
        case "approve_builds": {
          const pkgs = strArrayArg(args, "packages") ?? [];
          return {
            kind: "meta",
            forceAsk: true,
            forceAskReason: `Approving npm build scripts (${pkgs.join(", ")}) executes arbitrary install/postinstall scripts during dependency installation.`,
            summary: `审批并执行插件 ${id} 的构建脚本: ${pkgs.join(", ")}`,
          };
        }
        case "sync_types":
          return {
            kind: "meta",
            forceAsk: true,
            forceAskReason: "Writes refreshed .sokami-types declarations into Sokami's plugin workspace.",
            summary: "刷新本地 .sokami-types 插件类型声明",
          };
        default:
          return {
            kind: "meta",
            forceAsk: true,
            forceAskReason: FULL_TRUST_REASON,
            summary: `执行插件管理操作: ${action}`,
          };
      }
    },
    execute: async (args) => {
      const action = strArg(args, "action");
      switch (action) {
        case "scaffold": {
          const id = strArg(args, "id");
          const displayName = strArg(args, "displayName");
          if (id === undefined || displayName === undefined) {
            return errorResult(
              new Error('missing required fields "id" and "displayName"'),
              "请提供合法的插件 id 与 displayName。",
            );
          }
          const rawTarget = strArg(args, "target");
          const target: PluginScaffoldTarget =
            rawTarget === "host" || rawTarget === "desktop" || rawTarget === "both" ? rawTarget : "both";
          const rawTemplate = strArg(args, "template");
          const template: PluginScaffoldTemplate =
            rawTemplate === "tool" || rawTemplate === "panel" ? rawTemplate : "basic";
          const description = strArg(args, "description");
          const directory = strArg(args, "directory");
          if (directory !== undefined && !isSafeAbsolutePath(directory)) {
            return errorResult(
              new Error(`"directory" must be a local absolute path: ${directory}`),
              "请改用本机绝对路径或省略 directory 使用默认插件工作区。",
            );
          }
          const linkAndLoad = boolArg(args, "linkAndLoad") === true;
          try {
            const out = await manager.scaffold({
              id,
              displayName,
              ...(description !== undefined ? { description } : {}),
              target,
              template,
              ...(directory !== undefined ? { directory } : {}),
              linkAndLoad,
            });
            return jsonResult({
              ok: true,
              scaffold: out,
              nextStep: linkAndLoad
                ? `插件 ${id} 已生成并热加载。修改 ${out.dir}/src/ 下的 TS/TSX 后，可先调用 plugin_inspect(action: 'precheck', id: '${id}') 校验，或保存文件等待自动热重载。`
                : `脚手架已生成于 ${out.dir}。完善代码后可调用 plugin_manage(action: 'install', kind: 'link', path: '${out.dir}') 链接并加载。`,
            });
          } catch (error) {
            return errorResult(error, "请检查插件 id 格式（^[a-z][a-z0-9-]{2,31}$）或目标目录是否已存在。");
          }
        }
        case "install": {
          try {
            const source = parseSourceArg(args);
            const acceptRisk = boolArg(args, "acceptRisk");
            const allowBuilds = strArrayArg(args, "allowBuilds");
            const enabled = boolArg(args, "enabled");
            const res = await manager.install({
              source,
              jobId: `tool_${randomUUID().slice(0, 12)}`,
              ...(acceptRisk !== undefined ? { acceptRisk } : {}),
              ...(allowBuilds !== undefined ? { allowBuilds } : {}),
              ...(enabled !== undefined ? { enabled } : {}),
            });
            return jsonResult({
              ok: true,
              ...res,
              nextStep:
                res.pendingBuilds.length > 0
                  ? `插件已安装但尚有待审批的构建脚本（${res.pendingBuilds.join(", ")}）。需用户确认后调用 plugin_manage(action: 'approve_builds', id: '${res.plugin.id}', packages: [...])。`
                  : res.restartRequired
                    ? `插件 ${res.plugin.id} 包含原生模块，需重启应用才能完全生效。`
                    : `插件 ${res.plugin.id} 已成功安装并处于 ${res.plugin.state} 状态。`,
            });
          } catch (error) {
            return errorResult(
              error,
              "请先调用 plugin_inspect(action: 'inspect', ...) 排查清单/兼容性/依赖错误后再重新安装。",
            );
          }
        }
        case "reload": {
          const id = strArg(args, "id");
          if (id === undefined) {
            return errorResult(new Error('missing required string field "id"'), "请提供已安装的插件 id。");
          }
          try {
            const pre = await manager.precheck(id);
            if (!pre.ok) {
              return errorResult(
                Object.assign(new Error(pre.error ?? "precheck failed"), { code: "plugin.compile_failed" }),
                `修复上述错误后先调用 plugin_inspect(action: 'precheck', id: '${id}') 验证。请通过 plugin_inspect(action: 'list') 核对修订和挂载状态。`,
                { warnings: pre.warnings },
              );
            }
            const res = await manager.reload(id);
            return jsonResult({
              ok: true,
              reload: res,
              nextStep: res.restartRequired
                ? `插件 ${id} 的更改将在重启后生效，请提示用户保存工作后重启应用。`
                : !res.plugin.enabled
                  ? `插件 ${id} 已停用。预编译通过，未挂载代码。`
                  : `插件 ${id} 热重载完成（hostReloaded=${String(res.hostReloaded)}, desktopRev=${String(res.desktopRev ?? "none")}）。`,
            });
          } catch (error) {
            return errorResult(
              error,
              `修复上述错误后先调用 plugin_inspect(action: 'precheck', id: '${id}') 验证。请通过 plugin_inspect(action: 'list') 核对修订和挂载状态。`,
            );
          }
        }
        case "set_enabled": {
          const id = strArg(args, "id");
          const enabled = boolArg(args, "enabled");
          if (id === undefined || enabled === undefined) {
            return errorResult(
              new Error('missing required fields "id" and boolean "enabled"'),
              "请先调用 plugin_inspect(action: 'list') 核对插件 id。",
            );
          }
          try {
            const res = await manager.setEnabled(id, enabled);
            return jsonResult({
              ok: true,
              ...res,
              nextStep: res.restartRequired
                ? `插件 ${id} 状态已更新，需重启应用以完全释放/加载原生模块。`
                : `插件 ${id} 已${enabled ? "启用" : "停用"}。`,
            });
          } catch (error) {
            return errorResult(error, "请先调用 plugin_inspect(action: 'list') 核对插件 id 与当前状态。");
          }
        }
        case "uninstall": {
          const id = strArg(args, "id");
          if (id === undefined) {
            return errorResult(new Error('missing required string field "id"'), "请提供要卸载的插件 id。");
          }
          const deleteData = boolArg(args, "deleteData") === true;
          try {
            const res = await manager.uninstall(id, { deleteData });
            return jsonResult({
              ok: true,
              ...res,
              nextStep: res.restartRequired
                ? `插件 ${id} 已标记待卸载，重启应用后自动完成文件与数据清理。`
                : `插件 ${id} 已卸载${deleteData ? "并清空专属数据" : ""}。`,
            });
          } catch (error) {
            return errorResult(error, "请调用 plugin_inspect(action: 'list') 核对插件是否仍存在。");
          }
        }
        case "approve_builds": {
          const id = strArg(args, "id");
          const packages = strArrayArg(args, "packages");
          if (id === undefined || packages === undefined || packages.length === 0) {
            return errorResult(
              new Error('missing required fields "id" and non-empty "packages"'),
              "请先调用 plugin_inspect(action: 'list') 查看该插件的 pendingBuilds 列表。",
            );
          }
          try {
            const res = await manager.approveBuilds({
              id,
              packages,
              jobId: `build_${randomUUID().slice(0, 12)}`,
            });
            return jsonResult({
              ok: true,
              ...res,
              nextStep: res.restartRequired
                ? `构建脚本已执行，插件 ${id} 需重启应用以加载更新后的原生模块。`
                : `构建脚本已完成，插件 ${id} 当前状态为 ${res.plugin.state}。`,
            });
          } catch (error) {
            return errorResult(
              error,
              "若提示 stale_approval，请先调用 plugin_inspect(action: 'list') 重新读取最新的 pendingBuilds 列表。",
            );
          }
        }
        case "sync_types": {
          const res = manager.syncTypes();
          return jsonResult({
            ok: true,
            types: res,
            nextStep: `已刷新 ${res.dir} 中的 @sokami/plugin-sdk 类型声明。`,
          });
        }
        default:
          return errorResult(
            new Error(`unknown plugin_manage action "${action ?? ""}"`),
            "请使用 scaffold / install / reload / set_enabled / uninstall / approve_builds / sync_types。",
          );
      }
    },
  };

  return [pluginInspect, pluginManage];
}

/** Registers the 2 consolidated plugin Agent tools into `ctx.tools` and returns a disposer. */
export function registerPluginAgentTools(tools: ToolService, manager: PluginManagerService): () => void {
  const disposers = buildPluginAgentTools(manager).map((def) => tools.register(def));
  return () => {
    for (const dispose of disposers) dispose();
  };
}
