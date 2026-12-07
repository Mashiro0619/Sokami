// Agent self-authoring tools (`plugin_*`) with mandatory high-risk approval (`forceAsk: true`),
// in-memory compiler precheck before HMR reload, and authoritative `nextStep` hints.

import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type { JsonObject } from "@sokami/contracts";
import type { ToolDefinition, ToolResult, ToolService } from "@sokami/host-tools";
import type { PluginInstallSource, PluginScaffoldTarget } from "./protocol.ts";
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
  // Block Windows UNC / device paths (`\\server\share`, `//server/share`, `\\?\...`) in agent plugin tools.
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

/** Builds the 8 focused Agent plugin management & self-authoring tool definitions. */
export function buildPluginAgentTools(manager: PluginManagerService): ToolDefinition[] {
  const pluginList: ToolDefinition = {
    name: "plugin_list",
    description:
      "List all installed external Sokami plugins, their lifecycle state (active/disabled/failed/pending_builds/safe_mode), revisions, errors, and available official bundled plugins. Read-only.",
    category: "read",
    concurrency: "shared",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    describeTarget: () => ({
      kind: "meta",
      summary: "列出已安装的外部插件与官方内置扩展",
    }),
    execute: async () => {
      const data = manager.list();
      return jsonResult({
        ok: true,
        ...data,
        nextStep: data.safeMode
          ? "当前处于安全模式，外部插件未加载。可排查失败插件后提示用户在“设置 → 插件”点击恢复插件并重启。"
          : data.pendingRestart
            ? `插件 ${data.pendingRestartIds.join(", ")} 需要重启应用才能完成生效。`
            : "可调用 plugin_scaffold 创建新插件，或调用 plugin_reload 对开发中的插件执行预编译检查与热重载。",
      });
    },
  };

  const pluginInspect: ToolDefinition = {
    name: "plugin_inspect",
    description:
      "Inspect a candidate plugin source (local directory, dev-link, .zip/.tgz archive, Git URL, or official bundledId) without installing it. Reports manifest metadata, declared permissions, compatibility, dependencies, and bundled binaries. Read-only.",
    category: "read",
    concurrency: "shared",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["local", "link", "archive", "git", "bundled"] },
        path: { type: "string", description: "Absolute path for local, link, or archive sources." },
        url: { type: "string", description: "Git repository URL for git source (no embedded credentials)." },
        ref: { type: "string", description: "Optional Git branch, tag, or 40-char commit SHA." },
        subdir: { type: "string", description: "Optional subdirectory inside the Git repo." },
        bundledId: { type: "string", description: "Official bundled plugin id (e.g. 'acp')." },
      },
      required: ["kind"],
      additionalProperties: false,
    },
    describeTarget: (args) => {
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
                ? "清单校验通过。如确认信任此插件，可向用户说明权限与来源后调用 plugin_install。"
                : `版本不兼容（${info.compatibilityReason ?? "未知原因"}）。仅在用户明确同意承担风险时传 acceptRisk: true。`,
        });
      } catch (error) {
        return errorResult(error, "请核对来源路径/URL 与 package.json 中的 sokami 清单字段后重试。");
      }
    },
  };

  const pluginScaffold: ToolDefinition = {
    name: "plugin_scaffold",
    description:
      "Generate a zero-build TypeScript/TSX starter external plugin (host, desktop, or both), refresh `.sokami-types/`, and optionally link & hot-load it immediately. Always requires manual confirmation.",
    category: "write",
    concurrency: "exclusive",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Plugin id matching ^[a-z][a-z0-9-]{2,31}$." },
        displayName: { type: "string", description: "Human-readable plugin display name." },
        description: { type: "string", description: "Optional short description." },
        target: {
          type: "string",
          enum: ["host", "desktop", "both"],
          description: "Which sides to generate (default both).",
        },
        directory: {
          type: "string",
          description: "Optional absolute destination directory (default <plugins>/workspace/<id>).",
        },
        linkAndLoad: { type: "boolean", description: "If true, also register as dev-link and hot-load right away." },
      },
      required: ["id", "displayName"],
      additionalProperties: false,
    },
    describeTarget: (args) => {
      const id = strArg(args, "id") ?? "?";
      const displayName = strArg(args, "displayName") ?? id;
      const directory = strArg(args, "directory");
      const dirPart = directory !== undefined ? `，目标目录：${directory}` : "";
      const link = boolArg(args, "linkAndLoad") === true ? "并立即链接热加载" : "（仅生成文件）";
      return {
        kind: "meta",
        forceAsk: true,
        forceAskReason: FULL_TRUST_REASON,
        summary: `创建外部插件脚手架 "${displayName}" (${id})${dirPart}${link}`,
      };
    },
    execute: async (args) => {
      try {
        const id = strArg(args, "id");
        const displayName = strArg(args, "displayName");
        if (id === undefined || displayName === undefined) {
          throw new Error('both "id" and "displayName" are required');
        }
        const description = strArg(args, "description");
        const target = strArg(args, "target") as PluginScaffoldTarget | undefined;
        const directory = strArg(args, "directory");
        if (directory !== undefined && !isSafeAbsolutePath(directory)) {
          throw new Error(`"directory" must be a local absolute path: ${directory}`);
        }
        const linkAndLoad = boolArg(args, "linkAndLoad");
        const out = await manager.scaffold({
          id,
          displayName,
          ...(description !== undefined ? { description } : {}),
          ...(target !== undefined ? { target } : {}),
          ...(directory !== undefined ? { directory } : {}),
          ...(linkAndLoad !== undefined ? { linkAndLoad } : {}),
        });
        return jsonResult({
          ok: true,
          ...out,
          nextStep: linkAndLoad
            ? `插件 ${id} 已生成并热加载。修改 ${out.dir}/src/ 下的 TS/TSX 后，先调用 plugin_reload(id: "${id}", precheckOnly: true) 校验，再热重载。`
            : `脚手架已生成于 ${out.dir}。完善代码后可调用 plugin_install(kind: "link", path: "${out.dir}") 链接并加载。`,
        });
      } catch (error) {
        return errorResult(
          error,
          "请检查插件 ID 格式（3–32 位小写字母/数字/连字符，不可与内置插件重名）及目标目录是否已存在。",
        );
      }
    },
  };

  const pluginReload: ToolDefinition = {
    name: "plugin_reload",
    description:
      "Compile-precheck or transactionally hot-reload an installed external plugin (both Host ESM and Desktop TSX/CSS with automatic rollback on runtime failure). Pass `precheckOnly: true` for a read-only in-memory compile check with no side effects.",
    category: "write",
    concurrency: "exclusive",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Installed plugin id." },
        precheckOnly: {
          type: "boolean",
          description: "When true, only runs in-memory TS/TSX compilation check without touching live fibers.",
        },
        changeSummary: {
          type: "string",
          description: "Short summary / diff explanation of your plugin edits for the user approval prompt.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    describeTarget: (args) => {
      const id = strArg(args, "id") ?? "?";
      const precheckOnly = boolArg(args, "precheckOnly") === true;
      const note = sanitizeNote(strArg(args, "changeSummary"));
      if (precheckOnly) {
        return { kind: "meta", summary: `预编译检查外部插件 "${id}"（只读，不改动运行态）` };
      }
      return {
        kind: "meta",
        forceAsk: true,
        forceAskReason: note !== undefined ? `${FULL_TRUST_REASON}\nChange summary: ${note}` : FULL_TRUST_REASON,
        summary: `热重载外部插件 "${id}"${note !== undefined ? ` — ${note}` : ""}`,
      };
    },
    execute: async (args) => {
      const id = strArg(args, "id");
      if (id === undefined) return errorResult(new Error('missing required field "id"'), "请传入已安装插件的 id。");
      const precheckOnly = boolArg(args, "precheckOnly") === true;
      try {
        const res = await manager.reload(id, { precheckOnly });
        return jsonResult({
          ok: true,
          precheckOnly,
          ...res,
          nextStep: precheckOnly
            ? `预编译通过，无语法或打包错误。现在可调用 plugin_reload(id: "${id}", changeSummary: "...") 执行热重载。`
            : res.restartRequired
              ? `插件 "${id}" 包含原生 .node 扩展，无法进程内卸载 DLL；请提示用户在“设置 → 插件”点击立即重启。`
              : `插件 "${id}" 已完成双端热重载（Host rev=${res.plugin.hostRev ?? "-"}，Desktop rev=${res.desktopRev ?? "-"}），可立即验证新行为。`,
        });
      } catch (error) {
        return errorResult(
          error,
          `修复上述错误后先调用 plugin_reload(id: "${id}", precheckOnly: true) 验证。原有可用版本已自动保持或回滚，未被破坏。`,
          { pluginId: id, precheckOnly },
        );
      }
    },
  };

  const pluginSetEnabled: ToolDefinition = {
    name: "plugin_set_enabled",
    description: "Enable or disable an installed external plugin live (requires manual confirmation).",
    category: "write",
    concurrency: "exclusive",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        enabled: { type: "boolean" },
      },
      required: ["id", "enabled"],
      additionalProperties: false,
    },
    describeTarget: (args) => {
      const id = strArg(args, "id") ?? "?";
      const enabled = boolArg(args, "enabled") === true;
      return {
        kind: "meta",
        forceAsk: true,
        forceAskReason: FULL_TRUST_REASON,
        summary: `${enabled ? "启用" : "停用"}外部插件 "${id}"`,
      };
    },
    execute: async (args) => {
      try {
        const id = strArg(args, "id");
        const enabled = boolArg(args, "enabled");
        if (id === undefined || enabled === undefined) throw new Error('"id" and "enabled" are required');
        const res = await manager.setEnabled(id, enabled);
        return jsonResult({
          ok: true,
          ...res,
          nextStep: res.restartRequired
            ? "该插件包含原生 .node 扩展，需重启应用以完全释放。"
            : `插件 "${id}" 当前状态：${res.plugin.state}。`,
        });
      } catch (error) {
        return errorResult(error, "请先调用 plugin_list 核对插件 id 与当前状态。");
      }
    },
  };

  const pluginInstall: ToolDefinition = {
    name: "plugin_install",
    description:
      "Install or dev-link an external plugin from a local folder, link, archive (.zip/.tgz), Git repo, or official bundledId. Always call `plugin_inspect` first and present permissions/warnings clearly. Always requires manual confirmation.",
    category: "write",
    concurrency: "exclusive",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["local", "link", "archive", "git", "bundled"] },
        path: { type: "string" },
        url: { type: "string" },
        ref: { type: "string" },
        subdir: { type: "string" },
        bundledId: { type: "string" },
        enabled: { type: "boolean" },
        acceptRisk: { type: "boolean" },
        overwrite: { type: "boolean" },
        allowBuilds: { type: "array", items: { type: "string" } },
      },
      required: ["kind"],
      additionalProperties: false,
    },
    describeTarget: (args) => {
      const kind = strArg(args, "kind") ?? "?";
      const target = strArg(args, "path") ?? strArg(args, "url") ?? strArg(args, "bundledId") ?? "";
      const ref = strArg(args, "ref");
      const subdir = strArg(args, "subdir");
      const allowBuilds = strArrayArg(args, "allowBuilds") ?? [];
      const flags: string[] = [];
      if (ref !== undefined) flags.push(`ref=${ref}`);
      if (subdir !== undefined) flags.push(`subdir=${subdir}`);
      if (boolArg(args, "overwrite") === true) flags.push("覆盖已有版本");
      if (boolArg(args, "acceptRisk") === true) flags.push("豁免版本兼容性");
      if (allowBuilds.length > 0) flags.push(`允许执行构建脚本=${allowBuilds.join(",")}`);
      const detailLine = flags.length > 0 ? ` [${flags.join("；")}]` : "";
      const reason =
        allowBuilds.length > 0
          ? `${FULL_TRUST_REASON}\nWarning: also allows dependency build scripts for: ${allowBuilds.join(", ")}`
          : FULL_TRUST_REASON;
      return {
        kind: "meta",
        forceAsk: true,
        forceAskReason: reason,
        summary: `安装外部插件 (${kind}): ${target}${detailLine}`,
      };
    },
    execute: async (args, execCtx) => {
      const jobId = `job_${randomUUID().slice(0, 12)}`;
      const onAbort = (): void => {
        manager.cancelInstall(jobId);
      };
      execCtx.signal.addEventListener("abort", onAbort, { once: true });
      try {
        const source = parseSourceArg(args);
        const enabled = boolArg(args, "enabled");
        const acceptRisk = boolArg(args, "acceptRisk");
        const overwrite = boolArg(args, "overwrite");
        const allowBuilds = strArrayArg(args, "allowBuilds");
        const res = await manager.install({
          source,
          jobId,
          ...(enabled !== undefined ? { enabled } : {}),
          ...(acceptRisk !== undefined ? { acceptRisk } : {}),
          ...(overwrite !== undefined ? { overwrite } : {}),
          ...(allowBuilds !== undefined ? { allowBuilds } : {}),
        });
        return jsonResult({
          ok: true,
          ...res,
          nextStep:
            res.pendingBuilds.length > 0
              ? `插件已暂存，但有 ${res.pendingBuilds.length} 个依赖的构建脚本被默认拦截：${res.pendingBuilds.join(", ")}。请向用户说明后再调用 plugin_approve_builds。`
              : res.restartRequired
                ? "安装完成，需要重启应用后生效。"
                : `插件 "${res.plugin.id}" v${res.plugin.version} 已安装并处于 ${res.plugin.state} 状态。`,
        });
      } catch (error) {
        return errorResult(error, "请检查来源、兼容性与编译错误信息；如需先查看详情请调用 plugin_inspect。");
      } finally {
        execCtx.signal.removeEventListener("abort", onAbort);
      }
    },
  };

  const pluginUninstall: ToolDefinition = {
    name: "plugin_uninstall",
    description:
      "Uninstall an external plugin. Dev-linked source directories are never deleted. Optionally set `deleteData: true` to wipe the plugin's SQLite tables (`ext_<safeId>__*`, where `-` becomes `_`), settings (`ext.<id>.*`), and encrypted credentials. Always requires manual confirmation.",
    category: "write",
    concurrency: "exclusive",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        deleteData: { type: "boolean", description: "Also erase plugin database tables, settings, and credentials." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    describeTarget: (args) => {
      const id = strArg(args, "id") ?? "?";
      const wipe = boolArg(args, "deleteData") === true ? "（同时永久删除插件数据与凭据）" : "";
      return {
        kind: "meta",
        forceAsk: true,
        forceAskReason:
          boolArg(args, "deleteData") === true
            ? "Uninstalling with deleteData permanently erases the plugin's SQLite tables, settings, and encrypted credentials."
            : FULL_TRUST_REASON,
        summary: `卸载外部插件 "${id}"${wipe}`,
      };
    },
    execute: async (args) => {
      try {
        const id = strArg(args, "id");
        if (id === undefined) throw new Error('"id" is required');
        const deleteData = boolArg(args, "deleteData");
        const res = await manager.uninstall(id, deleteData === undefined ? undefined : { deleteData });
        return jsonResult({
          ok: true,
          ...res,
          nextStep: res.deferred
            ? "插件目录正被占用，已标记为延迟卸载，将在下次重启应用时自动清理。"
            : `插件 "${id}" 已卸载完成。`,
        });
      } catch (error) {
        return errorResult(error, "请调用 plugin_list 核对插件是否仍存在。");
      }
    },
  };

  const pluginApproveBuilds: ToolDefinition = {
    name: "plugin_approve_builds",
    description:
      "Approve specific pending dependency build scripts (`preinstall`/`install`/`postinstall`/`prepare`) for an external plugin and re-run installation. Rejects stale or wildcard package keys. Always requires manual confirmation.",
    category: "write",
    concurrency: "exclusive",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        packages: { type: "array", items: { type: "string" }, minItems: 1 },
      },
      required: ["id", "packages"],
      additionalProperties: false,
    },
    describeTarget: (args) => {
      const id = strArg(args, "id") ?? "?";
      const pkgs = strArrayArg(args, "packages") ?? [];
      return {
        kind: "meta",
        forceAsk: true,
        forceAskReason: `Approving npm build scripts executes arbitrary install/postinstall code locally for: ${pkgs.join(", ")}`,
        summary: `批准插件 "${id}" 的依赖构建脚本：${pkgs.join(", ")}`,
      };
    },
    execute: async (args, execCtx) => {
      const jobId = `job_${randomUUID().slice(0, 12)}`;
      const onAbort = (): void => {
        manager.cancelInstall(jobId);
      };
      execCtx.signal.addEventListener("abort", onAbort, { once: true });
      try {
        const id = strArg(args, "id");
        const packages = strArrayArg(args, "packages");
        if (id === undefined || packages === undefined || packages.length === 0) {
          throw new Error('"id" and non-empty "packages" are required');
        }
        const res = await manager.approveBuilds({ id, packages, jobId });
        return jsonResult({
          ok: true,
          ...res,
          nextStep:
            res.pendingBuilds.length > 0
              ? `仍有待批准的构建脚本：${res.pendingBuilds.join(", ")}。`
              : res.restartRequired
                ? "构建脚本已执行完毕，因包含 .node 原生扩展需重启应用。"
                : `插件 "${id}" 的依赖已就绪并处于 ${res.plugin.state} 状态。`,
        });
      } catch (error) {
        return errorResult(error, "若提示 stale_approval，请先调用 plugin_list 重新读取最新的 pendingBuilds 列表。");
      } finally {
        execCtx.signal.removeEventListener("abort", onAbort);
      }
    },
  };

  return [
    pluginList,
    pluginInspect,
    pluginScaffold,
    pluginReload,
    pluginSetEnabled,
    pluginInstall,
    pluginUninstall,
    pluginApproveBuilds,
  ];
}

/** Registers all external plugin self-authoring tools on `tools` (disposed automatically with caller's Cordis fiber). */
export function registerPluginAgentTools(
  tools: Pick<ToolService, "register">,
  manager: PluginManagerService,
): () => void {
  const disposers = buildPluginAgentTools(manager).map((def) => tools.register(def));
  return () => {
    for (const dispose of disposers) dispose();
  };
}
