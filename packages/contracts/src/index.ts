// Package entry: the minimal contracts shared by the Host, the GUI and the main process.

/** A value that survives a JSON round trip. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** A JSON object. */
export type JsonObject = { [key: string]: JsonValue };

/** Version of the GUI connection protocol; both ends compare it during the handshake. */
export const PROTOCOL_VERSION = 1;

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
  ClarificationId,
  CredentialId,
  HookRunId,
  Id,
  IdPrefix,
  ItemId,
  McpServerId,
  MemoryTombstoneId,
  ModelId,
  ModelProviderId,
  PermissionRuleId,
  ProjectId,
  QueuedMessageId,
  ResourceId,
  SessionId,
  StepId,
  TerminalId,
  TurnId,
  WorktreeId,
} from "./id.ts";
export { isId, newId } from "./id.ts";
export type { LogArgs } from "./log-args.ts";
export { readLogArgs } from "./log-args.ts";
export { REDACTED, redact } from "./redact.ts";
export { isSokamiError, SokamiError } from "./sokami-error.ts";
