// Pure bilingual localization helpers for Host `PendingApproval.reason` and `PendingApproval.dangerousReason`.
// Exact built-in Host strings are mapped to i18n dictionary keys; unknown or dynamic text is preserved verbatim.

import type { zhCN } from "./locales/zh-CN.ts";

export type PermissionsMessageKey = keyof typeof zhCN;
export type PermissionsTranslate = (key: PermissionsMessageKey, params?: Record<string, string | number>) => string;

const DANGER_REASON_KEYS: Readonly<Record<string, PermissionsMessageKey>> = {
  "Destructive disk/boot utility": "permissions.approval.danger.diskBootUtility",
  "System shutdown/restart command": "permissions.approval.danger.systemShutdown",
  "Filesystem formatting command": "permissions.approval.danger.filesystemFormat",
  "Raw block-device write via dd": "permissions.approval.danger.rawBlockWrite",
  "Recursive forced deletion of root/home path": "permissions.approval.danger.rmRootHome",
  "Recursive forced deletion of drive root": "permissions.approval.danger.rmDriveRoot",
  "Remote download piped directly into shell execution": "permissions.approval.danger.downloadPipeShell",
  "Windows LOLBin execution": "permissions.approval.danger.windowsLolbin",
  "Windows certutil download abuse": "permissions.approval.danger.windowsCertutil",
  "Windows Registry deletion": "permissions.approval.danger.windowsRegistryDelete",
  "Recursive forced delete (rm -rf)": "permissions.approval.danger.rmRf",
  "Recursive forced delete (Remove-Item -Recurse -Force)": "permissions.approval.danger.removeItemRf",
  "Forced delete (del /f)": "permissions.approval.danger.delForce",
  "Recursive directory removal (rd /s)": "permissions.approval.danger.rdRecursive",
  "Destructive git reset --hard": "permissions.approval.danger.gitResetHard",
  "Force git push": "permissions.approval.danger.gitForcePush",
  "Destructive git clean -f": "permissions.approval.danger.gitCleanForce",
  "ShellExecute URL launch": "permissions.approval.danger.shellExecuteUrl",
  "Broad permission/ownership modification": "permissions.approval.danger.broadPermissionChange",
  "Encoded or nested shell execution": "permissions.approval.danger.encodedOrNestedShell",
};

const MCP_MARKED_DESTRUCTIVE_RE = /^MCP server "([^"]+)" marked "([^"]+)" as destructive$/u;
const MCP_DESTRUCTIVE_SERVER_RE = /^Destructive MCP tool on server "([^"]+)"$/u;
const BROWSER_PERSISTENT_INTERACT_RE =
  /^Interacting \(([^)]+)\) with persistent non-local page "([^"]+)" requires confirmation\.$/u;
const BROWSER_UNKNOWN_TAB_RE =
  /^Interacting \(([^)]+)\) with browser page requires confirmation because target tab state is unknown\.$/u;
const BROWSER_INTERACTION_RE = /^Browser interaction "[\s\S]+" requires confirmation(?: \([\s\S]+\))?$/u;
const PLUGIN_FULL_TRUST_PREFIX =
  "External plugins run in-process with full trust (no sandbox isolation) and require manual confirmation.";
const PLUGIN_APPROVE_BUILDS_RE =
  /^Approving npm build scripts (?:executes arbitrary install\/postinstall code locally for: ([\s\S]+)|\(([^)]+)\) executes arbitrary install\/postinstall scripts during dependency installation\.)$/u;
const PLUGIN_UNINSTALL_DELETE_DATA_RE =
  /^Uninstalling(?: "[^"]+")? with deleteData(?:=true)? permanently (?:erases the plugin's SQLite tables, settings, and encrypted credentials|drops all ext_[^\s]+ tables, settings, and credentials)\.$/u;
const MCP_UNTRUSTED_READ_ONLY_RE =
  /^MCP tool "([^"]+)" on server "([^"]+)" claims readOnlyHint \(untrusted\) and requires confirmation in Plan mode$/iu;
const MCP_TOOL_CONFIRM_RE = /^MCP tool "([^"]+)" on server "([^"]+)" requires confirmation/iu;
const FETCH_EXTERNAL_RE = /^Fetching external URL \(([^)]+)\) requires confirmation/iu;
const SWARM_FORCE_KILL_RE =
  /^Force-killing Swarm worker(?:\s+"([^"]+)"|\s+@?([^\s"]+))? permanently discards uncommitted worktree edits and deletes its branch\.$/u;

function localizeSingleDangerReason(segment: string, t: PermissionsTranslate): string {
  const trimmed = segment.trim();
  if (trimmed === "") return "";
  const exactKey = Object.hasOwn(DANGER_REASON_KEYS, trimmed) ? DANGER_REASON_KEYS[trimmed] : undefined;
  if (exactKey !== undefined) {
    return t(exactKey);
  }
  const markedMatch = MCP_MARKED_DESTRUCTIVE_RE.exec(trimmed);
  if (markedMatch !== null) {
    return t("permissions.approval.danger.mcpMarkedDestructive", {
      server: markedMatch[1] ?? "",
      tool: markedMatch[2] ?? "",
    });
  }
  const serverMatch = MCP_DESTRUCTIVE_SERVER_RE.exec(trimmed);
  if (serverMatch !== null) {
    return t("permissions.approval.danger.mcpDestructiveServer", {
      server: serverMatch[1] ?? "",
    });
  }
  return trimmed;
}

/** Localizes `"; "`-joined Host `dangerousReason` entries while preserving unknown custom entries verbatim. */
export function localizeDangerousReason(dangerousReason: string, t: PermissionsTranslate): string {
  const parts = dangerousReason
    .split("; ")
    .map((part) => localizeSingleDangerReason(part, t))
    .filter((part) => part !== "");
  if (parts.length === 0) return dangerousReason;
  return parts.join(t("permissions.approval.danger.separator"));
}

/**
 * Localizes built-in Host approval `reason` strings in specificity order so high-risk, hook, MCP,
 * and tool-specific notices are never shadowed by generic shell/manual patterns. Unknown dynamic
 * or custom hook reasons are returned verbatim.
 */
export function localizeApprovalReason(
  reason: string,
  t: PermissionsTranslate,
  riskLevel?: "low" | "medium" | "high" | "critical",
): string {
  const trimmed = reason.trim();
  const lower = trimmed.toLowerCase();

  if (trimmed === "Executing arbitrary JavaScript in the built-in browser page requires manual approval.") {
    return t("permissions.approval.reason.browserEval");
  }
  const persistentBrowser = BROWSER_PERSISTENT_INTERACT_RE.exec(trimmed);
  if (persistentBrowser !== null) {
    return t("permissions.approval.reason.browserPersistentInteract", {
      action: persistentBrowser[1] ?? "",
      url: persistentBrowser[2] ?? "",
    });
  }
  const unknownBrowserTab = BROWSER_UNKNOWN_TAB_RE.exec(trimmed);
  if (unknownBrowserTab !== null) {
    return t("permissions.approval.reason.browserUnknownTab", {
      action: unknownBrowserTab[1] ?? "",
    });
  }
  if (BROWSER_INTERACTION_RE.test(trimmed)) {
    return t("permissions.approval.reason.browserInteraction");
  }
  if (trimmed === PLUGIN_FULL_TRUST_PREFIX) {
    return t("permissions.approval.reason.pluginFullTrust");
  }
  if (trimmed.startsWith(`${PLUGIN_FULL_TRUST_PREFIX}\nChange summary: `)) {
    return t("permissions.approval.reason.pluginFullTrustWithSummary", {
      summary: trimmed.slice(`${PLUGIN_FULL_TRUST_PREFIX}\nChange summary: `.length),
    });
  }
  if (trimmed.startsWith(`${PLUGIN_FULL_TRUST_PREFIX}\nWarning: also allows dependency build scripts for: `)) {
    return t("permissions.approval.reason.pluginFullTrustWithBuilds", {
      packages: trimmed.slice(
        `${PLUGIN_FULL_TRUST_PREFIX}\nWarning: also allows dependency build scripts for: `.length,
      ),
    });
  }
  if (trimmed.startsWith(`${PLUGIN_FULL_TRUST_PREFIX} `)) {
    return t("permissions.approval.reason.pluginFullTrust");
  }
  if (
    trimmed ===
    "Inspecting a remote Git plugin source performs a shallow clone over the network; confirm the repository URL is trusted."
  ) {
    return t("permissions.approval.reason.pluginInspectGit");
  }
  if (PLUGIN_UNINSTALL_DELETE_DATA_RE.test(trimmed)) {
    return t("permissions.approval.reason.pluginUninstallDeleteData");
  }
  const approveBuilds = PLUGIN_APPROVE_BUILDS_RE.exec(trimmed);
  if (approveBuilds !== null) {
    return t("permissions.approval.reason.pluginApproveBuilds", {
      packages: approveBuilds[1] ?? approveBuilds[2] ?? "",
    });
  }
  if (trimmed === "Saving a global cross-project memory requires user confirmation.") {
    return t("permissions.approval.reason.memorySaveGlobal");
  }
  if (trimmed === "Deleting a persistent memory requires user confirmation.") {
    return t("permissions.approval.reason.memoryDelete");
  }
  const swarmKill = SWARM_FORCE_KILL_RE.exec(trimmed);
  if (swarmKill !== null) {
    const worker = swarmKill[1] ?? swarmKill[2];
    return worker !== undefined && worker !== ""
      ? t("permissions.approval.reason.swarmForceKillNamed", { worker })
      : t("permissions.approval.reason.swarmForceKill");
  }
  if (
    /^hook requested (?:manual )?confirmation(?:\s+for\s+[a-z0-9_.:-]+)?$/u.test(lower) ||
    lower === "lifecycle hook requested manual confirmation"
  ) {
    return t("permissions.approval.reason.hookConfirm");
  }
  if (lower.startsWith("destructive mcp tool ")) {
    return t("permissions.approval.reason.mcpDestructive");
  }
  const mcpReadOnly = MCP_UNTRUSTED_READ_ONLY_RE.exec(trimmed);
  if (mcpReadOnly !== null) {
    return t("permissions.approval.reason.mcpUntrustedReadOnly", {
      server: mcpReadOnly[2] ?? "",
    });
  }
  const mcpTool = MCP_TOOL_CONFIRM_RE.exec(trimmed);
  if (mcpTool !== null) {
    return t("permissions.approval.reason.mcpTool", {
      server: mcpTool[2] ?? "",
    });
  }
  if (lower.startsWith("critical destructive command")) {
    return t("permissions.approval.reason.criticalDanger");
  }
  if (lower.startsWith("high-risk command detected:")) {
    return t(
      riskLevel === "critical"
        ? "permissions.approval.reason.criticalDanger"
        : "permissions.approval.reason.highRiskCommand",
    );
  }
  if (
    lower.startsWith("unsafe command path argument") ||
    lower === "unc or windows device path requires confirmation" ||
    lower.startsWith("powershell provider or uri path (") ||
    lower === "home directory path expansion (~) requires confirmation" ||
    lower === "shell brace expansion path requires confirmation" ||
    lower === "wildcard path argument requires confirmation" ||
    lower.startsWith("ambiguous powershell parameter abbreviation (")
  ) {
    return t("permissions.approval.reason.unsafePathArg");
  }
  if (
    lower.startsWith("command targets path outside workspace") ||
    lower.startsWith("path read outside workspace") ||
    lower.startsWith("path write outside workspace") ||
    lower.startsWith("shell command targets a working directory outside the workspace")
  ) {
    return t("permissions.approval.reason.outsideWorkspace");
  }
  if (
    lower.startsWith("protected path ") ||
    lower.startsWith("protected working directory") ||
    lower.startsWith("command targets protected path") ||
    lower.startsWith("targets a protected ")
  ) {
    return t("permissions.approval.reason.protectedPath");
  }
  if (lower.includes("no verifiable target path")) {
    return t("permissions.approval.reason.unverifiablePath");
  }
  const externalFetch = FETCH_EXTERNAL_RE.exec(trimmed);
  if (externalFetch !== null) {
    return t("permissions.approval.reason.externalFetch", {
      domain: externalFetch[1] ?? "",
    });
  }
  if (lower.startsWith("creating a git worktree ")) {
    return t("permissions.approval.reason.gitWorktree");
  }
  if (lower.startsWith("command contains complex/opaque shell syntax")) {
    return t("permissions.approval.reason.opaqueCommand");
  }
  if (
    lower.startsWith("guardian ") &&
    (lower.includes("escalated") ||
      lower.includes("confirmation") ||
      lower.includes("fallback") ||
      lower.includes("review"))
  ) {
    return t("permissions.approval.reason.guardianFallback");
  }
  if (
    /^(?:file (?:read|write)|tool "[^"]+") requires confirmation in "ask" mode$/u.test(lower) ||
    lower === "ask mode requires confirmation"
  ) {
    return t("permissions.approval.reason.manualConfirm");
  }
  if (lower === "shell command may modify state and requires confirmation") {
    return t("permissions.approval.reason.shellCommand");
  }
  return reason;
}
