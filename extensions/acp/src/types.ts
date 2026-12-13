// Shared DTO types for the official bundled `acp` external plugin (Host & Desktop).

export type AcpProfileKind = "codex" | "claude" | "custom";

/** Three-tier interactive permission policy applied to ACP `session/request_permission` callbacks. */
export type AcpPermissionTier = "ask" | "auto_workspace" | "auto_all";

/** Wire dialect negotiated from ACP `initialize` (`"info" in response` selects v2; Antigravity quirk falls back to v1). */
export type AcpProtocolDialect = "v1" | "v2";

/** Three-state portable handoff delivery lifecycle stored per `(session_id, agent_id)` in `ext_acp__thread`. */
export type AcpHandoffState = "pending" | "inline" | "delivered";

export interface AcpAgentRecord {
  id: string;
  profile: AcpProfileKind;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  model: string | null;
  mode: string | null;
  defaultPermissionTier: AcpPermissionTier;
  enabled: boolean;
  revision: string;
  createdAt: number;
  updatedAt: number;
}

export interface AcpDetectEntry {
  profile: Exclude<AcpProfileKind, "custom">;
  displayName: string;
  cliCommand: string;
  cliPath: string | null;
  adapterPackage: string;
  adapterCommand: string;
  adapterPath: string | null;
  managedAdapterPath: string | null;
  effectiveCommand: string | null;
  installHint: string;
}

export interface AcpCheckResult {
  ok: boolean;
  dialect?: AcpProtocolDialect;
  protocolVersion?: number;
  agentName?: string;
  agentVersion?: string;
  supportsResume?: boolean;
  supportsLoad?: boolean;
  reason?: "missingTarget" | "unloading";
  error?: string;
  durationMs: number;
}

export interface AcpConfigOptionValue {
  id: string;
  label: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  label: string;
  type: "id" | "boolean";
  currentValue?: string | boolean;
  values?: AcpConfigOptionValue[];
}

export interface AcpOptionsResult {
  dialect: AcpProtocolDialect;
  modes: AcpConfigOptionValue[];
  models: AcpConfigOptionValue[];
  configOptions: AcpConfigOption[];
}

export type AcpInstallStep =
  | { kind: "starting"; packageName: string }
  | { kind: "output"; line: string }
  | { kind: "checking"; bin: string };

export type AcpInstallFailure =
  | { kind: "managerMissing" }
  | { kind: "launch"; detail: string }
  | { kind: "timeout"; minutes: number }
  | { kind: "exit"; code: number | null; signal: string | null }
  | { kind: "entry"; bin: string };

export type AcpInstallProgress = {
  installId: string;
  profile: Exclude<AcpProfileKind, "custom">;
} & (
  | { stage: "running"; step: AcpInstallStep }
  | { stage: "completed"; adapterPath: string }
  | { stage: "failed"; error: AcpInstallFailure }
  | { stage: "cancelled" }
);

export interface AcpFailureState {
  sessionId: string;
  turnId: string;
  agentId: string;
  agentName: string;
  message: string;
  at: number;
}

export interface AcpSessionState {
  sessionId: string;
  permissionTier: AcpPermissionTier;
  nativeThreadId: string | null;
  handoffState: AcpHandoffState | null;
  dialect: AcpProtocolDialect | null;
  lastFailure: AcpFailureState | null;
}

export interface AcpDiffItem {
  path: string;
  oldText?: string;
  newText?: string;
  patch?: string;
}

export interface AcpCatalogPreset {
  readonly id: string;
  readonly displayName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly installHint?: string;
}

export interface AcpUsageSummary {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  contextUsed?: number;
  contextSize?: number;
  costAmount?: number;
  costCurrency?: string;
}
