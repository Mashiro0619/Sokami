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
  "Encoded or nested shell execution": "approval.danger.encodedOrNestedShell",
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
  const unknownTab = BROWSER_UNKNOWN_TAB_RE.exec(trimmed);
  if (unknownTab !== null) {
    return t("approval.reason.browserUnknownTab", {
      action: unknownTab[1] ?? "",
    });
  }
  if (BROWSER_INTERACTION_RE.test(trimmed)) return t("approval.reason.browserInteraction");
  if (trimmed === PLUGIN_FULL_TRUST_PREFIX) return t("approval.reason.pluginFullTrust");
  if (trimmed.startsWith(`${PLUGIN_FULL_TRUST_PREFIX}\nChange summary: `)) {
    return t("approval.reason.pluginFullTrustWithSummary", {
      summary: trimmed.slice(`${PLUGIN_FULL_TRUST_PREFIX}\nChange summary: `.length),
    });
  }
  if (trimmed.startsWith(`${PLUGIN_FULL_TRUST_PREFIX}\nWarning: also allows dependency build scripts for: `)) {
    return t("approval.reason.pluginFullTrustWithBuilds", {
      packages: trimmed.slice(
        `${PLUGIN_FULL_TRUST_PREFIX}\nWarning: also allows dependency build scripts for: `.length,
      ),
    });
  }
  if (trimmed.startsWith(`${PLUGIN_FULL_TRUST_PREFIX} `)) return t("approval.reason.pluginFullTrust");
  if (
    trimmed ===
    "Inspecting a remote Git plugin source performs a shallow clone over the network; confirm the repository URL is trusted."
  ) {
    return t("approval.reason.pluginInspectGit");
  }
  if (PLUGIN_UNINSTALL_DELETE_DATA_RE.test(trimmed)) {
    return t("approval.reason.pluginUninstallDeleteData");
  }
  const approveBuilds = PLUGIN_APPROVE_BUILDS_RE.exec(trimmed);
  if (approveBuilds !== null) {
    return t("approval.reason.pluginApproveBuilds", {
      packages: approveBuilds[1] ?? approveBuilds[2] ?? "",
    });
  }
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
    /^hook requested (?:manual )?confirmation(?:\s+for\s+[a-z0-9_.:-]+)?$/u.test(lower) ||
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
  if (
    lower.startsWith("unsafe command path argument") ||
    lower === "unc or windows device path requires confirmation" ||
    lower.startsWith("powershell provider or uri path (") ||
    lower === "home directory path expansion (~) requires confirmation" ||
    lower === "shell brace expansion path requires confirmation" ||
    lower === "wildcard path argument requires confirmation" ||
    lower.startsWith("ambiguous powershell parameter abbreviation (")
  ) {
    return t("approval.reason.unsafePathArg");
  }
  if (
    lower.startsWith("command targets path outside workspace") ||
    lower.startsWith("path read outside workspace") ||
    lower.startsWith("path write outside workspace") ||
    lower.startsWith("shell command targets a working directory outside the workspace")
  ) {
    return t("approval.reason.outsideWorkspace");
  }
  if (
    lower.startsWith("protected path ") ||
    lower.startsWith("protected working directory") ||
    lower.startsWith("command targets protected path") ||
    lower.startsWith("targets a protected ")
  ) {
    return t("approval.reason.protectedPath");
  }
  if (lower.includes("no verifiable target path")) return t("approval.reason.unverifiablePath");
  const externalFetch = FETCH_EXTERNAL_RE.exec(trimmed);
  if (externalFetch !== null) {
    return t("approval.reason.externalFetch", { domain: externalFetch[1] ?? "" });
  }
  if (lower.startsWith("creating a git worktree ")) return t("approval.reason.gitWorktree");
  if (lower.startsWith("command contains complex/opaque shell syntax")) return t("approval.reason.opaqueCommand");
  if (
    lower.startsWith("guardian ") &&
    (lower.includes("escalated") ||
      lower.includes("confirmation") ||
      lower.includes("fallback") ||
      lower.includes("review"))
  ) {
    return t("approval.reason.guardianFallback");
  }
  if (
    /^(?:file (?:read|write)|tool "[^"]+") requires confirmation in "ask" mode$/u.test(lower) ||
    lower === "ask mode requires confirmation"
  ) {
    return t("approval.reason.manualConfirm");
  }
  if (lower === "shell command may modify state and requires confirmation") return t("approval.reason.shellCommand");
  return reason;
}
