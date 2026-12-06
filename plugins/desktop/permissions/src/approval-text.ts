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
};

const MCP_MARKED_DESTRUCTIVE_RE = /^MCP server "([^"]+)" marked "([^"]+)" as destructive$/u;
const MCP_DESTRUCTIVE_SERVER_RE = /^Destructive MCP tool on server "([^"]+)"$/u;
const BROWSER_PERSISTENT_INTERACT_RE =
  /^Interacting \(([^)]+)\) with persistent non-local page "([^"]+)" requires confirmation\.$/u;
const BROWSER_INTERACTION_RE = /^Browser interaction "(.+)" requires confirmation(?: \((.+)\))?$/u;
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
  if (BROWSER_INTERACTION_RE.test(trimmed)) {
    return t("permissions.approval.reason.browserInteraction");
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
    /^hook requested (?:manual )?confirmation\b/u.test(lower) ||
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
  if (lower.startsWith("unsafe command path argument")) {
    return t("permissions.approval.reason.unsafePathArg");
  }
  if (
    lower.includes("protected path") ||
    lower.includes("protected working directory") ||
    lower.includes("sensitive")
  ) {
    return t("permissions.approval.reason.protectedPath");
  }
  if (lower.includes("outside workspace") || lower.includes("outside the workspace")) {
    return t("permissions.approval.reason.outsideWorkspace");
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
  if (lower.includes("opaque") || lower.includes("static")) {
    return t("permissions.approval.reason.opaqueCommand");
  }
  if (lower.includes("guardian")) {
    return t("permissions.approval.reason.guardianFallback");
  }
  if (lower.includes("ask mode") || lower.includes('"ask" mode')) {
    return t("permissions.approval.reason.manualConfirm");
  }
  if (lower.startsWith("shell command")) {
    return t("permissions.approval.reason.shellCommand");
  }
  return reason;
}
