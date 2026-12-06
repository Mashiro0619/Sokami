// Bilingual localization helpers for Host approval `reason` and `dangerousReason` in the lightweight Web client.

import type { WebMessageKey } from "../i18n.ts";

type WebTranslate = (key: WebMessageKey, params?: Record<string, string | number>) => string;

const DANGER_REASON_KEYS: Readonly<Record<string, WebMessageKey>> = {
  "Destructive disk/boot utility": "approval.danger.diskBootUtility",
  "System shutdown/restart command": "approval.danger.systemShutdown",
  "Filesystem formatting command": "approval.danger.filesystemFormat",
  "Raw block-device write via dd": "approval.danger.rawBlockWrite",
  "Recursive forced deletion of root/home path": "approval.danger.rmRootHome",
  "Recursive forced deletion of drive root": "approval.danger.rmDriveRoot",
  "Remote download piped directly into shell execution": "approval.danger.downloadPipeShell",
  "Windows LOLBin execution": "approval.danger.windowsLolbin",
  "Windows certutil download abuse": "approval.danger.windowsCertutil",
  "Windows Registry deletion": "approval.danger.windowsRegistryDelete",
  "Recursive forced delete (rm -rf)": "approval.danger.rmRf",
  "Recursive forced delete (Remove-Item -Recurse -Force)": "approval.danger.removeItemRf",
  "Forced delete (del /f)": "approval.danger.delForce",
  "Recursive directory removal (rd /s)": "approval.danger.rdRecursive",
  "Destructive git reset --hard": "approval.danger.gitResetHard",
  "Force git push": "approval.danger.gitForcePush",
  "Destructive git clean -f": "approval.danger.gitCleanForce",
  "ShellExecute URL launch": "approval.danger.shellExecuteUrl",
  "Broad permission/ownership modification": "approval.danger.broadPermissionChange",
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

export function localizeWebDangerousReason(dangerousReason: string, t: WebTranslate): string {
  const parts = dangerousReason
    .split("; ")
    .map((segment) => {
      const trimmed = segment.trim();
      if (trimmed === "") return "";
      const key = Object.hasOwn(DANGER_REASON_KEYS, trimmed) ? DANGER_REASON_KEYS[trimmed] : undefined;
      if (key !== undefined) return t(key);
      const marked = MCP_MARKED_DESTRUCTIVE_RE.exec(trimmed);
      if (marked !== null) {
        return t("approval.danger.mcpMarkedDestructive", { server: marked[1] ?? "", tool: marked[2] ?? "" });
      }
      const server = MCP_DESTRUCTIVE_SERVER_RE.exec(trimmed);
      if (server !== null) {
        return t("approval.danger.mcpDestructiveServer", { server: server[1] ?? "" });
      }
      return trimmed;
    })
    .filter((part) => part !== "");
  return parts.length === 0 ? dangerousReason : parts.join(t("approval.danger.separator"));
}

export function localizeWebApprovalReason(
  reason: string,
  t: WebTranslate,
  riskLevel?: "low" | "medium" | "high" | "critical",
): string {
  const trimmed = reason.trim();
  const lower = trimmed.toLowerCase();
  if (trimmed === "Executing arbitrary JavaScript in the built-in browser page requires manual approval.") {
    return t("approval.reason.browserEval");
  }
  const persistent = BROWSER_PERSISTENT_INTERACT_RE.exec(trimmed);
  if (persistent !== null) {
    return t("approval.reason.browserPersistentInteract", {
      action: persistent[1] ?? "",
      url: persistent[2] ?? "",
    });
  }
  if (BROWSER_INTERACTION_RE.test(trimmed)) return t("approval.reason.browserInteraction");
  if (trimmed === "Saving a global cross-project memory requires user confirmation.") {
    return t("approval.reason.memorySaveGlobal");
  }
  if (trimmed === "Deleting a persistent memory requires user confirmation.") {
    return t("approval.reason.memoryDelete");
  }
  const swarmKill = SWARM_FORCE_KILL_RE.exec(trimmed);
  if (swarmKill !== null) {
    const worker = swarmKill[1] ?? swarmKill[2];
    return worker !== undefined && worker !== ""
      ? t("approval.reason.swarmForceKillNamed", { worker })
      : t("approval.reason.swarmForceKill");
  }
  if (
    /^hook requested (?:manual )?confirmation\b/u.test(lower) ||
    lower === "lifecycle hook requested manual confirmation"
  ) {
    return t("approval.reason.hookConfirm");
  }
  if (lower.startsWith("destructive mcp tool ")) return t("approval.reason.mcpDestructive");
  const mcpReadOnly = MCP_UNTRUSTED_READ_ONLY_RE.exec(trimmed);
  if (mcpReadOnly !== null) {
    return t("approval.reason.mcpUntrustedReadOnly", { server: mcpReadOnly[2] ?? "" });
  }
  const mcpTool = MCP_TOOL_CONFIRM_RE.exec(trimmed);
  if (mcpTool !== null) {
    return t("approval.reason.mcpTool", { server: mcpTool[2] ?? "" });
  }
  if (lower.startsWith("critical destructive command")) return t("approval.reason.criticalDanger");
  if (lower.startsWith("high-risk command detected:")) {
    return t(riskLevel === "critical" ? "approval.reason.criticalDanger" : "approval.reason.highRiskCommand");
  }
  if (lower.startsWith("unsafe command path argument")) return t("approval.reason.unsafePathArg");
  if (
    lower.includes("protected path") ||
    lower.includes("protected working directory") ||
    lower.includes("sensitive")
  ) {
    return t("approval.reason.protectedPath");
  }
  if (lower.includes("outside workspace") || lower.includes("outside the workspace")) {
    return t("approval.reason.outsideWorkspace");
  }
  if (lower.includes("no verifiable target path")) return t("approval.reason.unverifiablePath");
  const externalFetch = FETCH_EXTERNAL_RE.exec(trimmed);
  if (externalFetch !== null) {
    return t("approval.reason.externalFetch", { domain: externalFetch[1] ?? "" });
  }
  if (lower.startsWith("creating a git worktree ")) return t("approval.reason.gitWorktree");
  if (lower.includes("opaque") || lower.includes("static")) return t("approval.reason.opaqueCommand");
  if (lower.includes("guardian")) return t("approval.reason.guardianFallback");
  if (lower.includes("ask mode") || lower.includes('"ask" mode')) return t("approval.reason.manualConfirm");
  if (lower.startsWith("shell command")) return t("approval.reason.shellCommand");
  return reason;
}
