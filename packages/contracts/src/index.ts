// Package entry: the minimal contracts shared by the Host, the GUI and the main process.

/** A value that survives a JSON round trip. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** A JSON object. */
export type JsonObject = { [key: string]: JsonValue };

/** Version of the GUI connection protocol; both ends compare it during the handshake. */
export const PROTOCOL_VERSION = 1;

/** Shared wire values. The permissions plugin determines which are available for each session. */
export const PermissionModes = ["plan", "ask", "workspace_auto", "auto_review", "full_access"] as const;
export type PermissionMode = (typeof PermissionModes)[number];

/** String bounds in UTF-16 code units shared by RPC validation and native form controls. */
export const PromptTextLimits = { denial: 1000, clarification: 4000, plan: 8000 } as const;

/**
 * Single source of truth for protected agent configuration entries shared by Host path guards and
 * all three OS sandboxes (Windows ACL, macOS Seatbelt, Linux Bubblewrap) — F-P1-22.
 */
export const PROTECTED_AGENT_CONFIG_NAMES = [".sokami", ".agents", ".claude", ".codex", ".mcp.json"] as const;

/** Registry of RPC methods. Host plugins add their methods by declaration merging in `protocol.ts`. */
// biome-ignore lint/suspicious/noEmptyInterface: filled in by declaration merging.
export interface Methods {}

/** Registry of notifications. Host plugins add theirs by declaration merging in `protocol.ts`. */
// biome-ignore lint/suspicious/noEmptyInterface: filled in by declaration merging.
export interface Notifications {}

/** Name of a registered RPC method. */
export type MethodName = keyof Methods & string;

/** Params type of a registered method. */
export type ParamsOf<M extends MethodName> = Methods[M] extends { params: infer P } ? P : never;

/** Result type of a registered method. */
export type ResultOf<M extends MethodName> = Methods[M] extends { result: infer R } ? R : never;

/** Name of a registered notification. */
export type NotificationName = keyof Notifications & string;

/** Payload type of a registered notification. */
export type PayloadOf<N extends NotificationName> = Notifications[N];

/** Registry of setting keys and their value types, filled in by declaration merging. */
// biome-ignore lint/suspicious/noEmptyInterface: filled in by declaration merging.
export interface SettingValues {}

/** A registered setting key. */
export type SettingKey = keyof SettingValues & string;

/** Exhaustiveness check for closed unions: compiles only when every member is handled, throws if reached. */
export function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${JSON.stringify(value)}`);
}

export type {
  ApprovalId,
  BackgroundJobId,
  BrowserTabId,
  ClarificationId,
  CredentialId,
  ExternalAgentId,
  HookRunId,
  Id,
  IdPrefix,
  ItemId,
  MemoryTombstoneId,
  ModelId,
  ModelProviderId,
  PermissionRuleId,
  ProjectId,
  QueuedMessageId,
  RemoteDeviceId,
  ResourceId,
  SessionId,
  StepId,
  SwarmId,
  SwarmMessageId,
  SwarmTaskId,
  TerminalId,
  TurnId,
  WorktreeId,
} from "./id.ts";
export { isId, newId } from "./id.ts";
export type { LogArgs } from "./log-args.ts";
export { readLogArgs } from "./log-args.ts";
export { REDACTED, redact, redactText } from "./redact.ts";
export { isSendReceiptFor, type SendReceipt } from "./send-receipt.ts";
export { isSokamiError, SokamiError } from "./sokami-error.ts";

/** Serializes async tasks sharing the same string key while allowing unrelated keys to run concurrently. */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.catch(() => {}).then(() => gate);
    this.tails.set(key, tail);
    await prev.catch(() => {});
    try {
      return await task();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }

  get(key: string): Promise<void> | undefined {
    return this.tails.get(key);
  }

  keys(): IterableIterator<string> {
    return this.tails.keys();
  }
}

/** Replays a sequenced append-only log, dropping entries past `keepThroughSeq` whenever `rewindTarget` returns a number. */
export function projectRewindableLog<T extends { readonly seq: number }>(
  entries: readonly T[],
  rewindTarget: (entry: T) => number | undefined,
): { readonly active: T[]; readonly maxRewindSeq: number } {
  let active: T[] = [];
  let maxRewindSeq = 0;
  for (const entry of entries) {
    const target = rewindTarget(entry);
    if (target !== undefined) {
      if (entry.seq > maxRewindSeq) maxRewindSeq = entry.seq;
      if (Number.isFinite(target)) active = active.filter((item) => item.seq <= target);
      continue;
    }
    active.push(entry);
  }
  return { active, maxRewindSeq };
}
