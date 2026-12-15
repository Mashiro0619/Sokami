// Dual-generation ACP (Agent Client Protocol) v1 + v2 NDJSON stdio client powered by `@agentclientprotocol/sdk`.
// Uses official `ndJsonStream`, `RequestError`, `MessageTooLargeError`, and protocol method constants from
// `@agentclientprotocol/sdk`, paired with a thin dual-dialect + Antigravity shim:
// - Official `ndJsonStream` NDJSON framing, JSON-RPC batch rejection, and max-message byte caps
// - Negotiating `initialize` payload (v2 `info`/`capabilities` + v1 `clientInfo`/`clientCapabilities`)
// - Antigravity quirk: detects v2 via `"info" in response`, NOT `protocolVersion === 2`
// - v1 `session/set_config_option` (`configId`), v2 `subject.toolCall`, `UsageUpdate.{used,size,cost}`,
//   v2 `Notice.{severity,title,message}`, stale v2 `state_update: idle` race guard, `$/cancel_request`,
//   v2 state-only `session/resume` (no wasteful `replayFrom: "start"`), and v1 `session/resume` -> `session/load`
// - `acpx`-aligned structured error normalization (`isHardReconnectFailure`) & `selectRejectOption` (`codex-acp` fix)
// - Windows-safe spawning (`detached: false`, Win32 Job Object via `@sokami/process-tree`, scrubbed env)

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { Readable } from "node:stream";
import {
  AGENT_METHODS,
  type AnyMessage,
  CLIENT_METHODS,
  MessageTooLargeError,
  ndJsonStream,
  PROTOCOL_METHODS,
  RequestError,
  type Stream,
} from "@agentclientprotocol/sdk";
import {
  attachProcessTreeGuard,
  findExecutableOnPath,
  type ProcessTreeGuard,
  resolveSafeSubprocessLaunch,
  scrubbedChildEnv,
} from "@sokami/process-tree";
import { sliceSuffixSafe } from "./profiles.ts";
import type {
  AcpConfigOption,
  AcpConfigOptionValue,
  AcpDiffItem,
  AcpProtocolDialect,
  AcpUsageSummary,
} from "./types.ts";

/** Fits comfortably inside signed 32-bit int IDs used by Rust/Go/Java ACP agents. */
const RPC_REQUEST_ID_START = 2 ** 30;
const MAX_TOOL_OUTPUT_CHARS = 8_000;
const MAX_STDERR_TAIL_CHARS = 4_000;
const MAX_STDOUT_BUFFER_BYTES = 16 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const ABORT_SETTLE_GRACE_MS = 1_000;
const GRACEFUL_EXIT_TIMEOUT_MS = 1_500;

export interface AcpLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
  debug?(message: string, fields?: Record<string, unknown>): void;
}

export interface AcpInitializeInfo {
  readonly dialect: AcpProtocolDialect;
  readonly protocolVersion: number;
  readonly agentName?: string;
  readonly agentVersion?: string;
  readonly supportsResume: boolean;
  readonly supportsLoad: boolean;
  readonly modes: AcpConfigOptionValue[];
  readonly models: AcpConfigOptionValue[];
  readonly configOptions: AcpConfigOption[];
}

export interface AcpNormalizedPermissionOption {
  readonly id: string;
  readonly label: string;
  readonly kind: "allow" | "allow_always" | "reject";
  readonly rawKind?: string;
}

export interface AcpPermissionRequest {
  readonly sessionId: string;
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly kind: string;
  readonly title: string;
  readonly description?: string;
  readonly command?: string;
  readonly paths?: string[];
  readonly options: readonly AcpNormalizedPermissionOption[];
}

export type AcpPermissionReply = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

export type AcpNormalizedUpdate =
  | { readonly type: "message_chunk"; readonly text: string }
  | { readonly type: "thought_chunk"; readonly text: string }
  | {
      readonly type: "tool_call";
      readonly toolCallId: string;
      readonly kind: string;
      readonly title: string;
      readonly detail?: string;
      readonly command?: string;
      readonly paths?: string[];
      readonly status: "running" | "completed" | "error" | "interrupted";
      readonly output?: string;
      readonly diffs?: AcpDiffItem[];
    }
  | {
      readonly type: "tool_call_update";
      readonly toolCallId: string;
      readonly title?: string;
      readonly clearTitle?: boolean;
      readonly detail?: string;
      readonly clearDetail?: boolean;
      readonly status?: "running" | "completed" | "error" | "interrupted";
      readonly output?: string;
      readonly appendOutput?: string;
      readonly clearOutput?: boolean;
      readonly diffs?: AcpDiffItem[];
      readonly clearDiffs?: boolean;
    }
  | { readonly type: "usage"; readonly usage: AcpUsageSummary }
  | { readonly type: "mode_update"; readonly modeId: string }
  | { readonly type: "config_update"; readonly options: AcpConfigOption[] }
  | { readonly type: "notice"; readonly text: string; readonly severity?: string; readonly title?: string }
  | {
      readonly type: "state_update";
      readonly state: string;
      readonly stopReason?: string;
      readonly usage?: AcpUsageSummary;
      readonly error?: string;
    };

export interface AcpPromptResult {
  readonly stopReason: string;
  readonly usage?: AcpUsageSummary;
  readonly error?: string;
  /** True when an aborted turn did not settle within the grace window; caller must discard the child process. */
  readonly dirty?: boolean;
}

export interface AcpSpawnOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly logger?: AcpLogger;
  /** Optional stdout NDJSON line framing buffer cap in bytes (defaults to 16 MiB). */
  readonly maxStdoutBufferChars?: number;
}

/** Structured ACP JSON-RPC error preserving numeric code & data for reconnect classification. */
export class AcpRpcError extends Error {
  readonly method: string;
  readonly code: number | undefined;
  readonly data: unknown;

  constructor(method: string, message: string, code?: number, data?: unknown) {
    const suffix = code !== undefined ? ` [${String(code)}]` : "";
    super(`${method}${suffix}: ${message}`);
    this.name = "AcpRpcError";
    this.method = method;
    this.code = code;
    this.data = data;
  }
}

interface PendingOutgoing {
  readonly method: string;
  readonly onResponseSync?: (ok: boolean, result: unknown) => void;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer?: ReturnType<typeof setTimeout>;
}

interface PendingPermission {
  readonly rpcId: string | number;
  readonly sessionId: string;
  readonly abortController: AbortController;
  settled: boolean;
}

interface TrackedToolCall {
  toolCallId: string;
  kind: string;
  title: string;
  detail?: string;
  command?: string;
  paths?: string[];
  output: string;
  diffs?: AcpDiffItem[];
}

interface ActivePromptWaiter {
  readonly sessionId: string;
  /** Guards against stale `state_update: idle` notifications arriving before `session/prompt` ack or working state. */
  promptAcked: boolean;
  sawNonIdle: boolean;
  onUpdate(update: AcpNormalizedUpdate): void;
  onPermission?: (req: AcpPermissionRequest, signal: AbortSignal) => Promise<AcpPermissionReply>;
  resolveIdle?: (res: AcpPromptResult) => void;
  rejectIdle?: (err: Error) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function extractTextFromContent(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const entry of raw) {
      const text = extractTextFromContent(entry);
      if (text !== "") parts.push(text);
    }
    return parts.join("");
  }
  if (!isRecord(raw)) return "";
  if (typeof raw.text === "string") return raw.text;
  if (raw.type === "content" && raw.content !== undefined) return extractTextFromContent(raw.content);
  if (isRecord(raw.content) && typeof raw.content.text === "string") return raw.content.text;
  return "";
}

const MAX_ACP_DIFF_ITEMS = 32;
const MAX_ACP_DIFF_TOTAL_BYTES = 256 * 1024;
const MAX_ACP_DIFF_FIELD_BYTES = 64 * 1024;

function clampDiffText(text: string | undefined, budget: { remaining: number }): string | undefined {
  if (text === undefined || budget.remaining <= 0) return undefined;
  const cap = Math.min(MAX_ACP_DIFF_FIELD_BYTES, budget.remaining);
  if (Buffer.byteLength(text, "utf8") <= cap) {
    budget.remaining -= Buffer.byteLength(text, "utf8");
    return text;
  }
  let end = Math.max(0, Math.floor(cap / 3));
  if (end > 0) {
    const lastCode = text.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  }
  const clipped = text.slice(0, end).toWellFormed();
  budget.remaining = Math.max(0, budget.remaining - Buffer.byteLength(clipped, "utf8"));
  return `${clipped}\n... [truncated]`;
}

function extractDiffs(raw: unknown): AcpDiffItem[] {
  const diffs: AcpDiffItem[] = [];
  const budget = { remaining: MAX_ACP_DIFF_TOTAL_BYTES };
  const visit = (node: unknown): void => {
    if (diffs.length >= MAX_ACP_DIFF_ITEMS || budget.remaining <= 0) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isRecord(node)) return;
    const path = asNonEmptyString(node.path) ?? asNonEmptyString(node.filePath);
    if (
      path !== undefined &&
      (node.type === "diff" || typeof node.newText === "string" || typeof node.oldText === "string")
    ) {
      const oldText = clampDiffText(asString(node.oldText), budget);
      const newText = clampDiffText(asString(node.newText), budget);
      diffs.push({
        path,
        ...(oldText === undefined ? {} : { oldText }),
        ...(newText === undefined ? {} : { newText }),
      });
      return;
    }
    if (isRecord(node.patch) && typeof node.patch.text === "string") {
      const firstChangePath =
        Array.isArray(node.changes) && isRecord(node.changes[0])
          ? (asNonEmptyString(node.changes[0].path) ?? asNonEmptyString(node.changes[0].newPath))
          : undefined;
      const patch = clampDiffText(node.patch.text, budget);
      if (patch !== undefined) {
        diffs.push({
          path: path ?? firstChangePath ?? "patch",
          patch,
        });
      }
      return;
    }
    if (node.type === "git_patch" && typeof node.text === "string") {
      const patch = clampDiffText(node.text, budget);
      if (patch !== undefined) {
        diffs.push({ path: path ?? "patch", patch });
      }
      return;
    }
    if (node.diff !== undefined) visit(node.diff);
    if (node.content !== undefined) visit(node.content);
  };
  visit(raw);
  return diffs;
}

const DIRECT_PATH_KEYS = [
  "path",
  "filePath",
  "file_path",
  "targetPath",
  "target_path",
  "dest",
  "destination",
  "destPath",
  "dest_path",
  "newPath",
  "new_path",
  "oldPath",
  "old_path",
  "source",
  "src",
  "srcPath",
  "src_path",
  "uri",
] as const;

export function extractPaths(raw: unknown, depth = 0): string[] | undefined {
  if (depth > 5) return undefined;
  const out = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === "string" && value.trim() !== "") out.add(value);
  };
  const addFrom = (nested: unknown): void => {
    const sub = extractPaths(nested, depth + 1);
    if (sub !== undefined) {
      for (const p of sub) out.add(p);
    }
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") add(item);
      else if (isRecord(item)) addFrom(item);
    }
  } else if (isRecord(raw)) {
    for (const key of DIRECT_PATH_KEYS) add(raw[key]);
    for (const listKey of ["paths", "files", "locations", "changes"] as const) {
      const list = raw[listKey];
      if (Array.isArray(list)) addFrom(list);
    }
    if (raw.diff !== undefined) addFrom(raw.diff);
    if (raw.content !== undefined) addFrom(raw.content);
    if (isRecord(raw.rawInput)) addFrom(raw.rawInput);
    if (isRecord(raw.input)) addFrom(raw.input);
    if (isRecord(raw.arguments)) addFrom(raw.arguments);
  }
  return out.size > 0 ? [...out] : undefined;
}

export function mergePathLists(...sources: ReadonlyArray<readonly string[] | undefined>): string[] | undefined {
  const merged = new Set<string>();
  for (const list of sources) {
    if (list === undefined) continue;
    for (const p of list) {
      if (p.trim() !== "") merged.add(p);
    }
  }
  return merged.size > 0 ? [...merged] : undefined;
}

function extractCommand(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined;
  const direct = asNonEmptyString(raw.command) ?? asNonEmptyString(raw.cmd);
  if (direct !== undefined) return direct;
  for (const nestedKey of ["rawInput", "input", "arguments"] as const) {
    const container = raw[nestedKey];
    if (!isRecord(container)) continue;
    const nested = asNonEmptyString(container.command) ?? asNonEmptyString(container.cmd);
    if (nested !== undefined) return nested;
    if (Array.isArray(container.argv)) {
      const joined = container.argv.filter((x): x is string => typeof x === "string").join(" ");
      if (joined !== "") return joined;
    }
  }
  return undefined;
}

function normalizeToolStatus(raw: unknown): "running" | "completed" | "error" | "interrupted" | undefined {
  if (typeof raw !== "string") return undefined;
  switch (raw.toLowerCase()) {
    case "pending":
    case "in_progress":
    case "running":
    case "started":
      return "running";
    case "completed":
    case "complete":
    case "done":
    case "success":
    case "succeeded":
      return "completed";
    case "failed":
    case "error":
    case "rejected":
    case "denied":
      return "error";
    case "cancelled":
    case "canceled":
    case "interrupted":
    case "aborted":
      return "interrupted";
    default:
      return undefined;
  }
}

/** Normalizes both token-based usage AND official ACP `UsageUpdate` (`{ used, size, cost?: { amount, currency } }`). */
export function normalizeUsage(raw: unknown): AcpUsageSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const inputTokens =
    asNonNegativeNumber(raw.inputTokens) ??
    asNonNegativeNumber(raw.input_tokens) ??
    asNonNegativeNumber(raw.promptTokens);
  const outputTokens =
    asNonNegativeNumber(raw.outputTokens) ??
    asNonNegativeNumber(raw.output_tokens) ??
    asNonNegativeNumber(raw.completionTokens);
  const cachedTokens =
    asNonNegativeNumber(raw.cachedTokens) ??
    asNonNegativeNumber(raw.cachedReadTokens) ??
    asNonNegativeNumber(raw.cache_read_input_tokens);
  const contextUsed = asNonNegativeNumber(raw.used) ?? asNonNegativeNumber(raw.contextUsed);
  const contextSize = asNonNegativeNumber(raw.size) ?? asNonNegativeNumber(raw.contextSize);
  const costObj = isRecord(raw.cost) ? raw.cost : undefined;
  const costAmount = asNonNegativeNumber(costObj?.amount);
  const costCurrency = asNonEmptyString(costObj?.currency);
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedTokens === undefined &&
    contextUsed === undefined &&
    contextSize === undefined &&
    costAmount === undefined
  ) {
    return undefined;
  }
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cachedTokens === undefined ? {} : { cachedTokens }),
    ...(contextUsed === undefined ? {} : { contextUsed }),
    ...(contextSize === undefined ? {} : { contextSize }),
    ...(costAmount === undefined ? {} : { costAmount }),
    ...(costCurrency === undefined ? {} : { costCurrency }),
  };
}

function parseOptionValues(raw: unknown): AcpConfigOptionValue[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpConfigOptionValue[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item !== "") {
      out.push({ id: item, label: item });
      continue;
    }
    if (!isRecord(item)) continue;
    const id = asNonEmptyString(item.id) ?? asNonEmptyString(item.modeId) ?? asNonEmptyString(item.modelId);
    if (id === undefined) continue;
    const label = asNonEmptyString(item.name) ?? asNonEmptyString(item.label) ?? id;
    const description = asNonEmptyString(item.description);
    out.push({ id, label, ...(description === undefined ? {} : { description }) });
  }
  return out;
}

function parseConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpConfigOption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = asNonEmptyString(item.id) ?? asNonEmptyString(item.configId);
    if (id === undefined) continue;
    const label = asNonEmptyString(item.name) ?? asNonEmptyString(item.label) ?? id;
    const type: "id" | "boolean" = item.type === "boolean" ? "boolean" : "id";
    const currentValue =
      typeof item.currentValue === "string" || typeof item.currentValue === "boolean"
        ? item.currentValue
        : typeof item.value === "string" || typeof item.value === "boolean"
          ? item.value
          : undefined;
    const values = parseOptionValues(item.options ?? item.values);
    out.push({
      id,
      label,
      type,
      ...(currentValue === undefined ? {} : { currentValue }),
      ...(values.length > 0 ? { values } : {}),
    });
  }
  return out;
}

const REJECT_OPTION_RE =
  /\b(?:reject|deny|denied|cancel|abort|decline|skip|disallow|block|forbid|refuse|unapproved)\b|拒绝|取消|跳过|禁止|阻止/;
const ALLOW_OPTION_RE = /\b(?:allow|approve|approved|accept|permit|grant|yes|ok)\b|允许|同意|批准|放行/;
const ALWAYS_OPTION_RE = /\b(?:always|session|forever|remember|persist)\b|总是|始终|永久|不再询问/;

/** Classifies an ACP permission option kind/label; checks rejection first and fails closed to `"reject"`. */
export function mapPermissionOptionKind(
  rawKind: string | undefined,
  label: string,
): "allow" | "allow_always" | "reject" {
  const kindNorm = (rawKind ?? "").toLowerCase().replaceAll("_", " ").replaceAll("-", " ").trim();
  if (kindNorm !== "") {
    if (REJECT_OPTION_RE.test(kindNorm)) return "reject";
    if (ALLOW_OPTION_RE.test(kindNorm)) {
      return ALWAYS_OPTION_RE.test(kindNorm) ? "allow_always" : "allow";
    }
  }
  const labelNorm = label.toLowerCase().replaceAll("_", " ").replaceAll("-", " ").trim();
  if (REJECT_OPTION_RE.test(labelNorm)) return "reject";
  if (ALLOW_OPTION_RE.test(labelNorm)) {
    return ALWAYS_OPTION_RE.test(labelNorm) ? "allow_always" : "allow";
  }
  return "reject";
}

/**
 * Picks an explicit reject option for `codex-acp` / strict ACP agents when a user declines a permission prompt
 * (returning `{ outcome: "selected", optionId }` instead of `{ outcome: "cancelled" }`, which aborts the whole turn).
 */
export function selectRejectOption(options: readonly AcpNormalizedPermissionOption[]): AcpPermissionReply {
  const rejectOnce = options.find(
    (opt) => opt.rawKind === "reject_once" || (opt.kind === "reject" && opt.rawKind !== "reject_always"),
  );
  if (rejectOnce !== undefined) {
    return { outcome: "selected", optionId: rejectOnce.id };
  }
  const anyReject = options.find((opt) => opt.kind === "reject");
  if (anyReject !== undefined) {
    return { outcome: "selected", optionId: anyReject.id };
  }
  return { outcome: "cancelled" };
}

function parsePermissionOptions(raw: unknown): AcpNormalizedPermissionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpNormalizedPermissionOption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = asNonEmptyString(item.optionId) ?? asNonEmptyString(item.id);
    if (id === undefined) continue;
    const label = asNonEmptyString(item.name) ?? asNonEmptyString(item.label) ?? id;
    const rawKind = asNonEmptyString(item.kind);
    out.push({
      id,
      label,
      kind: mapPermissionOptionKind(rawKind, label),
      ...(rawKind === undefined ? {} : { rawKind }),
    });
  }
  return out;
}

/**
 * Extracts structured error details from an ACP RPC error or generic Error (`acpx`-aligned classification).
 */
export function extractAcpErrorDetails(error: unknown): {
  readonly code?: number;
  readonly message: string;
  readonly isAuth: boolean;
  readonly isRateLimit: boolean;
  readonly isSessionNotFound: boolean;
  readonly isMethodNotFound: boolean;
  readonly isInvalidParams: boolean;
} {
  const code = error instanceof AcpRpcError || error instanceof RequestError ? error.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  const isAuth =
    code === -32000 ||
    /\b(?:401|403|unauthorized|unauthenticated|authentication|auth required|invalid api key|forbidden|billing|quota|insufficient_quota|payment required)\b/i.test(
      lower,
    );
  const isRateLimit = /\b(?:429|rate[ _-]?limit|too many requests)\b/i.test(lower);
  const isSessionNotFound =
    code === -32002 ||
    code === -32001 ||
    /\b(?:session not found|unknown session|thread not found|no such session|invalid resume)\b/i.test(lower);
  const isMethodNotFound = code === -32601 || /\b(?:method not found|not supported|unsupported method)\b/i.test(lower);
  const isInvalidParams = code === -32602 && !isSessionNotFound;
  return {
    ...(code === undefined ? {} : { code }),
    message,
    isAuth,
    isRateLimit,
    isSessionNotFound,
    isMethodNotFound,
    isInvalidParams,
  };
}

/**
 * Returns `true` when a `session/resume` or `session/load` error is a hard operational failure (auth, billing,
 * rate-limit, invalid params) that must surface directly rather than silently wiping & recreating the user's thread!
 */
export function isHardReconnectFailure(error: unknown): boolean {
  const details = extractAcpErrorDetails(error);
  if (details.isSessionNotFound || details.isMethodNotFound) return false;
  return details.isAuth || details.isRateLimit || details.isInvalidParams;
}

/**
 * Pure dialect detector for ACP `initialize` responses.
 * Antigravity quirk: returns `protocolVersion: 2` alongside a v1 payload (`agentInfo`, no `info`).
 * Presence of an object `info` field is the authoritative v2 discriminator!
 */
export function detectAcpDialect(initResponse: Record<string, unknown>): AcpProtocolDialect {
  return "info" in initResponse && isRecord(initResponse.info) ? "v2" : "v1";
}

/** Stateful dual-gen ACP v1/v2 stdio client backed by `@agentclientprotocol/sdk`'s `ndJsonStream`. */
export class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly guard: ProcessTreeGuard;
  private readonly stream: Stream;
  private readonly writer: WritableStreamDefaultWriter<AnyMessage>;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly logger: AcpLogger | undefined;
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly pendingOutgoing = new Map<number, PendingOutgoing>();
  private readonly pendingPermissions = new Set<PendingPermission>();
  private readonly trackedTools = new Map<string, TrackedToolCall>();
  private readonly warnedOnce = new Set<string>();
  private readonly activePrompts = new Map<string, ActivePromptWaiter>();
  private nextRequestId = RPC_REQUEST_ID_START;
  private stderrTail = "";
  private exited = false;
  private closed = false;
  private exitError: Error | null = null;
  private initInfo: AcpInitializeInfo | null = null;
  private readonly exitPromise: Promise<void>;

  private constructor(
    child: ChildProcessWithoutNullStreams,
    guard: ProcessTreeGuard,
    options: AcpSpawnOptions,
    exitPromise: Promise<void>,
  ) {
    this.child = child;
    this.guard = guard;
    this.logger = options.logger;
    this.clientName = options.clientName ?? "sokami";
    this.clientVersion = options.clientVersion ?? "0.1.0";
    this.exitPromise = exitPromise;

    const maxMessageBytes =
      options.maxStdoutBufferChars !== undefined &&
      Number.isFinite(options.maxStdoutBufferChars) &&
      options.maxStdoutBufferChars > 0
        ? Math.floor(options.maxStdoutBufferChars)
        : MAX_STDOUT_BUFFER_BYTES;

    child.stderr.setEncoding("utf8");
    child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      // Ignore EPIPE / destroyed-stream errors when the child is already exiting so `close` surfaces the real exit code & stderr.
      if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") return;
      this.handleProcessExit(new Error(`ACP process stdin error: ${err.message}`));
    });
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = sliceSuffixSafe(this.stderrTail + chunk, MAX_STDERR_TAIL_CHARS);
    });
    child.on("error", (err) => {
      this.handleProcessExit(new Error(`ACP process spawn/IO error: ${err.message}`));
    });
    child.on("close", (code, signal) => {
      const detail = this.stderrTail.trim();
      const suffix = detail !== "" ? ` — ${sliceSuffixSafe(detail, 600)}` : "";
      const err = new Error(
        `ACP process exited (code=${String(code ?? "null")}, signal=${String(signal ?? "null")})${suffix}`,
      );
      this.handleProcessExit(err);
    });

    const stdinWeb = new WritableStream<Uint8Array>({
      write: (chunk) => {
        if (this.exited || this.closed || this.child.stdin.destroyed || this.child.exitCode !== null) {
          return;
        }
        return new Promise<void>((resolve, reject) => {
          this.child.stdin.write(chunk, (err) => {
            const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
            if (err && code !== "EPIPE" && code !== "ERR_STREAM_DESTROYED" && !this.exited && !this.closed) {
              reject(err);
            } else {
              resolve();
            }
          });
        });
      },
    });
    const stdoutWeb = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
    this.stream = ndJsonStream(stdinWeb, stdoutWeb, { maxMessageBytes });
    this.writer = this.stream.writable.getWriter();
    void this.pumpReadable();
  }

  private async pumpReadable(): Promise<void> {
    const reader = this.stream.readable.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (isRecord(value)) {
          this.handleMessage(value as Record<string, unknown>);
        }
      }
    } catch (err: unknown) {
      if (err instanceof MessageTooLargeError) {
        this.guard.terminate();
        this.handleProcessExit(new Error(`ACP stdout framing buffer exceeded limit: ${err.message}`));
      } else if (!this.exited && !this.closed) {
        this.handleProcessExit(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore already-released reader lock.
      }
    }
  }

  /** Spawns an ACP stdio agent using Windows-safe launch & Win32 Job Object containment (`detached: false`). */
  static spawn(options: AcpSpawnOptions): AcpClient {
    const isBareCommand = !options.command.includes("/") && !options.command.includes("\\");
    const resolvedCmd = isBareCommand ? (findExecutableOnPath(options.command) ?? options.command) : options.command;
    const launch = resolveSafeSubprocessLaunch(resolvedCmd, [...options.args]);
    if ("error" in launch) {
      throw new Error(launch.error);
    }
    const env = scrubbedChildEnv(options.env, launch.env);
    if (launch.env.NODE_PATH !== undefined && options.env?.NODE_PATH !== undefined) {
      const delim = process.platform === "win32" ? ";" : ":";
      env.NODE_PATH = `${options.env.NODE_PATH}${delim}${launch.env.NODE_PATH}`;
    }
    if (launch.command === process.execPath && "electron" in process.versions) {
      env.ELECTRON_RUN_AS_NODE = "1";
    }
    const child = spawn(launch.command, [...launch.args], {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(launch.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
      detached: process.platform !== "win32",
      shell: false,
    });
    let exited = false;
    const exitPromise = new Promise<void>((resolve) => {
      child.once("close", () => {
        exited = true;
        resolve();
      });
      child.once("error", () => {
        exited = true;
        resolve();
      });
    });
    const guard: ProcessTreeGuard =
      child.pid !== undefined
        ? attachProcessTreeGuard(child.pid, {
            isExited: () => exited,
            warn: (msg, fields) => options.logger?.warn(msg, fields),
          })
        : {
            terminate() {
              if (!exited) child.kill();
            },
            close() {},
          };
    return new AcpClient(child, guard, options, exitPromise);
  }

  get isAlive(): boolean {
    return !this.exited && !this.closed;
  }

  get dialect(): AcpProtocolDialect {
    return this.initInfo?.dialect ?? "v1";
  }

  get info(): AcpInitializeInfo | null {
    return this.initInfo;
  }

  get stderr(): string {
    return this.stderrTail;
  }

  private warnOnce(key: string, message: string, fields?: Record<string, unknown>): void {
    if (this.warnedOnce.has(key)) return;
    this.warnedOnce.add(key);
    this.logger?.warn(message, fields);
  }

  private sendMessage(message: AnyMessage): void {
    if (this.exited || this.closed || this.child.stdin.destroyed) {
      throw this.exitError ?? new Error("ACP stdin is closed");
    }
    // Serialize all writes through a single held writer so concurrent calls (e.g. `session/cancel`
    // while permission/RPC responses are in flight) never throw `WritableStream is locked`.
    this.writeChain = this.writeChain
      .then(() => {
        if (this.exited || this.closed || this.child.stdin.destroyed) return;
        return this.writer.write(message);
      })
      .catch(() => {
        // Ignore broken-pipe / shutdown write errors; process close handler reports real exit status.
      });
  }

  private request(
    method: string,
    params: unknown,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    onResponseSync?: (ok: boolean, result: unknown) => void,
  ): Promise<unknown> {
    if (this.exited || this.closed) {
      return Promise.reject(this.exitError ?? new Error(`ACP process is not running (${method})`));
    }
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    return new Promise<unknown>((resolve, reject) => {
      const entry: PendingOutgoing = {
        method,
        ...(onResponseSync === undefined ? {} : { onResponseSync }),
        resolve,
        reject,
      };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (this.pendingOutgoing.delete(id)) {
            this.notify(PROTOCOL_METHODS.cancel_request, { requestId: id });
            reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`));
          }
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.pendingOutgoing.set(id, entry);
      try {
        this.sendMessage({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        this.pendingOutgoing.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private notify(method: string, params: unknown): void {
    if (this.exited || this.closed || this.child.stdin.destroyed) return;
    try {
      this.sendMessage({ jsonrpc: "2.0", method, params });
    } catch {
      // Best-effort notification when shutting down.
    }
  }

  /** Performs dual-generation ACP `initialize` handshake (detecting Antigravity v1-in-v2 quirk). */
  async initialize(timeoutMs = 10_000): Promise<AcpInitializeInfo> {
    if (this.initInfo !== null) return this.initInfo;
    const raw = await this.request(
      AGENT_METHODS.initialize,
      {
        protocolVersion: 2,
        // ACP v2 fields
        info: { name: this.clientName, version: this.clientVersion },
        capabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        // ACP v1 compatibility fields
        clientInfo: { name: this.clientName, version: this.clientVersion },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      },
      timeoutMs,
    );
    const res = isRecord(raw) ? raw : {};
    const dialect = detectAcpDialect(res);
    const protocolVersion = asFiniteNumber(res.protocolVersion) ?? (dialect === "v2" ? 2 : 1);
    const meta = dialect === "v2" ? (isRecord(res.info) ? res.info : {}) : isRecord(res.agentInfo) ? res.agentInfo : {};
    const caps = isRecord(res.capabilities)
      ? res.capabilities
      : isRecord(res.agentCapabilities)
        ? res.agentCapabilities
        : {};
    const sessionCaps = isRecord(caps.sessionCapabilities)
      ? caps.sessionCapabilities
      : isRecord(caps.session)
        ? caps.session
        : {};
    const supportsResume =
      dialect === "v2"
        ? sessionCaps.resume !== false && caps.resumeSession !== false
        : sessionCaps.resume !== undefined || caps.resumeSession === true;
    const supportsLoad = caps.loadSession === true || sessionCaps.load !== undefined;

    const agentName = asNonEmptyString(meta.name) ?? asNonEmptyString(meta.title);
    const agentVersion = asNonEmptyString(meta.version);
    const info: AcpInitializeInfo = {
      dialect,
      protocolVersion,
      ...(agentName === undefined ? {} : { agentName }),
      ...(agentVersion === undefined ? {} : { agentVersion }),
      supportsResume,
      supportsLoad,
      modes: parseOptionValues(res.modes),
      models: parseOptionValues(res.models),
      configOptions: parseConfigOptions(res.configOptions),
    };
    this.initInfo = info;
    return info;
  }

  /** Creates a fresh native ACP session in `cwd`. */
  async createSession(cwd: string): Promise<{
    sessionId: string;
    modes: AcpConfigOptionValue[];
    models: AcpConfigOptionValue[];
    configOptions: AcpConfigOption[];
  }> {
    const raw = await this.request(AGENT_METHODS.session_new, { cwd, mcpServers: [] });
    if (!isRecord(raw) || typeof raw.sessionId !== "string" || raw.sessionId === "") {
      throw new Error("ACP session/new returned an invalid sessionId");
    }
    const modesObj = isRecord(raw.modes) ? raw.modes.availableModes : raw.modes;
    const modelsObj = isRecord(raw.models) ? raw.models.availableModels : raw.models;
    return {
      sessionId: raw.sessionId,
      modes: parseOptionValues(modesObj),
      models: parseOptionValues(modelsObj),
      configOptions: parseConfigOptions(raw.configOptions),
    };
  }

  /**
   * Resumes an existing native ACP session:
   * - On v2: calls `session/resume` WITHOUT `replayFrom` (synchronizes state without replaying Sokami's SQLite history).
   * - On v1: prefers `session/resume` when advertised (falling back to `session/load` on `-32601`).
   */
  async resumeSession(sessionId: string, cwd: string): Promise<void> {
    if (this.dialect === "v2") {
      await this.request("session/resume", { sessionId, cwd, mcpServers: [] });
      return;
    }
    if (this.initInfo?.supportsResume) {
      try {
        await this.request("session/resume", { sessionId, cwd, mcpServers: [] });
        return;
      } catch (err: unknown) {
        if (!extractAcpErrorDetails(err).isMethodNotFound) {
          throw err;
        }
      }
    }
    await this.request(AGENT_METHODS.session_load, { sessionId, cwd, mcpServers: [] });
  }

  /** Applies an optional mode override (v1 `session/set_mode` or v2 `session/set_config_option`). */
  async setMode(sessionId: string, modeId: string): Promise<void> {
    if (this.dialect === "v2") {
      await this.setConfigOption(sessionId, "mode", modeId);
      return;
    }
    await this.request(AGENT_METHODS.session_set_mode, { sessionId, modeId });
  }

  /** Applies an optional model override (v1 `session/set_model` or v2 `session/set_config_option`). */
  async setModel(sessionId: string, modelId: string): Promise<void> {
    if (this.dialect === "v2") {
      await this.setConfigOption(sessionId, "model", modelId);
      return;
    }
    await this.request("session/set_model", { sessionId, modelId });
  }

  /** Sets a session config option using the official ACP v1 (`configId` + boolean `type`) / v2 (`configId` + `type`) wire shape. */
  async setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<void> {
    if (this.dialect === "v2") {
      await this.request(AGENT_METHODS.session_set_config_option, {
        sessionId,
        configId,
        type: typeof value === "boolean" ? "boolean" : "id",
        value,
      });
      return;
    }
    await this.request(AGENT_METHODS.session_set_config_option, {
      sessionId,
      configId,
      ...(typeof value === "boolean" ? { type: "boolean" } : {}),
      value,
    });
  }

  /**
   * Sends a user prompt turn on `sessionId`, streaming normalized updates and interactive permissions.
   * - v1 settles when `session/prompt` returns `{ stopReason, usage? }`.
   * - v2 returns immediately from `session/prompt` and settles on `session/update` `state_update: "idle"`
   *   (ignoring stale `idle` snapshots arriving before `session/prompt` ack or working state!).
   */
  async prompt(input: {
    sessionId: string;
    text: string;
    signal: AbortSignal;
    onUpdate: (update: AcpNormalizedUpdate) => void;
    onPermission?: (req: AcpPermissionRequest, signal: AbortSignal) => Promise<AcpPermissionReply>;
  }): Promise<AcpPromptResult> {
    if (input.signal.aborted) {
      return { stopReason: "cancelled" };
    }
    const waiter: ActivePromptWaiter = {
      sessionId: input.sessionId,
      promptAcked: false,
      sawNonIdle: false,
      onUpdate: input.onUpdate,
      ...(input.onPermission === undefined ? {} : { onPermission: input.onPermission }),
    };
    this.activePrompts.set(input.sessionId, waiter);

    let v2IdlePromise: Promise<AcpPromptResult> | undefined;
    if (this.dialect === "v2") {
      v2IdlePromise = new Promise<AcpPromptResult>((resolve, reject) => {
        waiter.resolveIdle = resolve;
        waiter.rejectIdle = reject;
      });
      v2IdlePromise.catch(() => {});
    }

    let resolveAborted!: () => void;
    const abortedPromise = new Promise<void>((resolve) => {
      resolveAborted = resolve;
    });

    const onAbort = (): void => {
      this.cancelPendingPermissionsForSession(input.sessionId);
      this.notify(AGENT_METHODS.session_cancel, { sessionId: input.sessionId });
      resolveAborted();
    };
    input.signal.addEventListener("abort", onAbort, { once: true });

    const waitGracefulAbort = async (settlePromise: Promise<unknown>): Promise<AcpPromptResult> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const settled = await Promise.race([
          settlePromise.then(
            () => true,
            () => true,
          ),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), ABORT_SETTLE_GRACE_MS);
            timer.unref?.();
          }),
        ]);
        return settled ? { stopReason: "cancelled" } : { stopReason: "cancelled", dirty: true };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    try {
      const promptParams = { sessionId: input.sessionId, prompt: [{ type: "text", text: input.text }] };
      const rpcPromise = this.request(AGENT_METHODS.session_prompt, promptParams, 0, (ok) => {
        if (ok) waiter.promptAcked = true;
      });
      rpcPromise.catch(() => {});

      if (this.dialect === "v2" && v2IdlePromise !== undefined) {
        const ackRace = await Promise.race([
          rpcPromise.then((value) => ({ kind: "ack" as const, value })),
          abortedPromise.then(() => ({ kind: "aborted" as const })),
        ]).catch((err: unknown) => {
          if (input.signal.aborted) return { kind: "aborted" as const };
          throw err;
        });
        if (ackRace.kind === "aborted") {
          return await waitGracefulAbort(v2IdlePromise);
        }
        waiter.promptAcked = true;
        const ack = ackRace.value;
        if (isRecord(ack) && typeof ack.stopReason === "string") {
          const usage = normalizeUsage(ack.usage);
          return { stopReason: ack.stopReason, ...(usage === undefined ? {} : { usage }) };
        }
        const idleRace = await Promise.race([
          v2IdlePromise.then((result) => ({ kind: "idle" as const, result })),
          abortedPromise.then(() => ({ kind: "aborted" as const })),
        ]);
        if (idleRace.kind === "aborted") {
          return await waitGracefulAbort(v2IdlePromise);
        }
        return idleRace.result;
      }

      const v1Race = await Promise.race([
        rpcPromise.then((value) => ({ kind: "done" as const, value })),
        abortedPromise.then(() => ({ kind: "aborted" as const })),
      ]).catch((err: unknown) => {
        if (input.signal.aborted) return { kind: "aborted" as const };
        throw err;
      });
      if (v1Race.kind === "aborted") {
        return await waitGracefulAbort(rpcPromise);
      }
      const res = isRecord(v1Race.value) ? v1Race.value : {};
      const stopReason = asNonEmptyString(res.stopReason) ?? "end_turn";
      const usage = normalizeUsage(res.usage);
      const errText = isRecord(res.error) ? asNonEmptyString(res.error.message) : asNonEmptyString(res.error);
      return {
        stopReason,
        ...(usage === undefined ? {} : { usage }),
        ...(errText === undefined ? {} : { error: errText }),
      };
    } finally {
      input.signal.removeEventListener("abort", onAbort);
      this.cancelPendingPermissionsForSession(input.sessionId);
      if (this.activePrompts.get(input.sessionId) === waiter) {
        this.activePrompts.delete(input.sessionId);
      }
      this.clearTrackedToolsForSession(input.sessionId);
    }
  }

  /** Gracefully closes stdin, waits briefly, then terminates the entire Windows Job / process tree. */
  async close(): Promise<void> {
    if (this.closed) {
      await this.exitPromise;
      return;
    }
    this.cancelAllPendingPermissions();
    this.closed = true;
    if (!this.exited) {
      try {
        this.child.stdin.end();
      } catch {
        // Ignore broken pipe.
      }
      const timer = setTimeout(() => {
        if (!this.exited) {
          this.guard.terminate();
        }
      }, GRACEFUL_EXIT_TIMEOUT_MS);
      timer.unref?.();
      let hardTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.exitPromise,
          new Promise<void>((resolveHard) => {
            hardTimer = setTimeout(() => {
              if (!this.exited) this.guard.terminate();
              resolveHard();
            }, GRACEFUL_EXIT_TIMEOUT_MS + 3_000);
            hardTimer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
        if (hardTimer !== undefined) clearTimeout(hardTimer);
      }
    }
    try {
      this.writer.releaseLock();
    } catch {
      // Ignore already-released writer lock.
    }
    this.guard.close();
  }

  private cancelPendingPermissionsForSession(sessionId: string): void {
    for (const pending of [...this.pendingPermissions]) {
      if (pending.sessionId !== sessionId) continue;
      this.replyPermission(pending, { outcome: "cancelled" });
      pending.abortController.abort();
    }
  }

  private cancelPendingPermissionById(requestId: string | number): void {
    for (const pending of [...this.pendingPermissions]) {
      if (pending.rpcId !== requestId) continue;
      this.replyPermission(pending, { outcome: "cancelled" });
      pending.abortController.abort();
    }
  }

  private cancelAllPendingPermissions(): void {
    for (const pending of [...this.pendingPermissions]) {
      this.replyPermission(pending, { outcome: "cancelled" });
      pending.abortController.abort();
    }
  }

  private replyPermission(pending: PendingPermission, reply: AcpPermissionReply): void {
    if (pending.settled) return;
    pending.settled = true;
    this.pendingPermissions.delete(pending);
    if (this.exited || this.child.stdin.destroyed) return;
    const outcome =
      reply.outcome === "selected" ? { outcome: "selected", optionId: reply.optionId } : { outcome: "cancelled" };
    try {
      this.sendMessage({ jsonrpc: "2.0", id: pending.rpcId, result: { outcome } });
    } catch {
      // Child already closing.
    }
  }

  private toolKey(sessionId: string, toolCallId: string): string {
    return `${sessionId}:${toolCallId}`;
  }

  private clearTrackedToolsForSession(sessionId: string): void {
    const prefix = `${sessionId}:`;
    for (const key of this.trackedTools.keys()) {
      if (key.startsWith(prefix)) {
        this.trackedTools.delete(key);
      }
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    if (msg.jsonrpc !== "2.0") {
      this.warnOnce("jsonrpc:version", "dropped non-JSON-RPC-2.0 message from ACP process");
      return;
    }
    const hasId = typeof msg.id === "number" || typeof msg.id === "string";
    const method = asString(msg.method);

    // 1. Response to our outgoing JSON-RPC request.
    if (hasId && method === undefined) {
      if (typeof msg.id !== "number") return;
      const pending = this.pendingOutgoing.get(msg.id);
      if (pending === undefined) return;
      this.pendingOutgoing.delete(msg.id);
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      if (isRecord(msg.error)) {
        const message = asString(msg.error.message) ?? "ACP RPC error";
        const code = asFiniteNumber(msg.error.code);
        pending.onResponseSync?.(false, undefined);
        pending.reject(new AcpRpcError(pending.method, message, code, msg.error.data));
      } else {
        pending.onResponseSync?.(true, msg.result);
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Incoming request from ACP agent (e.g. `session/request_permission`).
    if (hasId && method !== undefined) {
      const rpcId = msg.id as string | number;
      if (method === CLIENT_METHODS.session_request_permission) {
        this.handlePermissionRequest(rpcId, msg.params);
        return;
      }
      const err = RequestError.methodNotFound(method);
      try {
        this.sendMessage({
          jsonrpc: "2.0",
          id: rpcId,
          error: { code: err.code, message: `Method "${method}" is not supported by Sokami ACP client` },
        });
      } catch {
        // Ignore broken pipe.
      }
      return;
    }

    // 3. Notifications from ACP agent (`session/update`, `$/cancel_request`).
    if (method === CLIENT_METHODS.session_update) {
      this.handleSessionUpdate(msg.params);
      return;
    }
    if (method === PROTOCOL_METHODS.cancel_request && isRecord(msg.params)) {
      const targetId = msg.params.requestId ?? msg.params.id;
      if (typeof targetId === "string" || typeof targetId === "number") {
        this.cancelPendingPermissionById(targetId);
      }
      return;
    }

    if (method !== undefined) {
      this.warnOnce(`notif:${method}`, "ignored unknown ACP notification", { method });
    }
  }

  private handlePermissionRequest(rpcId: string | number, params: unknown): void {
    const sendCancelled = (): void => {
      try {
        this.sendMessage({ jsonrpc: "2.0", id: rpcId, result: { outcome: { outcome: "cancelled" } } });
      } catch {
        // Ignore broken pipe while shutting down.
      }
    };
    if (!isRecord(params)) {
      sendCancelled();
      return;
    }
    const sessionId = asNonEmptyString(params.sessionId) ?? "";
    const waiter = this.activePrompts.get(sessionId);
    const options = parsePermissionOptions(params.options);
    if (waiter?.onPermission === undefined || options.length === 0) {
      sendCancelled();
      return;
    }

    // v1 sends `{ toolCall, options }`; v2 sends `{ title, description?, subject: { toolCall?, ... }, options }`.
    const subjectObj = isRecord(params.subject) ? params.subject : undefined;
    const toolCallRaw = isRecord(params.toolCall)
      ? params.toolCall
      : isRecord(subjectObj?.toolCall)
        ? subjectObj.toolCall
        : subjectObj;
    const toolCallId =
      asNonEmptyString(toolCallRaw?.toolCallId) ??
      asNonEmptyString(toolCallRaw?.id) ??
      asNonEmptyString(subjectObj?.toolCallId) ??
      asNonEmptyString(params.toolCallId);
    const tracked = toolCallId !== undefined ? this.trackedTools.get(this.toolKey(sessionId, toolCallId)) : undefined;

    const subjectType = asNonEmptyString(subjectObj?.type);
    const kind =
      asNonEmptyString(toolCallRaw?.kind) ??
      tracked?.kind ??
      (subjectType !== undefined && subjectType !== "tool_call" ? subjectType : undefined) ??
      "tool";
    const title =
      asNonEmptyString(params.title) ??
      asNonEmptyString(toolCallRaw?.title) ??
      tracked?.title ??
      (toolCallId !== undefined ? `Tool ${toolCallId}` : "External tool action");
    const description =
      asNonEmptyString(params.description) ?? asNonEmptyString(toolCallRaw?.description) ?? tracked?.detail;
    const command =
      extractCommand(toolCallRaw) ?? extractCommand(subjectObj) ?? extractCommand(params) ?? tracked?.command;
    const paths = mergePathLists(
      extractPaths(toolCallRaw),
      extractPaths(subjectObj),
      extractPaths(params),
      tracked?.paths,
    );
    const toolName = asNonEmptyString(toolCallRaw?.name) ?? `acp.${kind}`;

    if (toolCallId !== undefined && tracked === undefined) {
      this.trackedTools.set(this.toolKey(sessionId, toolCallId), {
        toolCallId,
        kind,
        title,
        ...(description === undefined ? {} : { detail: description }),
        ...(command === undefined ? {} : { command }),
        ...(paths === undefined ? {} : { paths }),
        output: "",
      });
    }

    const pending: PendingPermission = {
      rpcId,
      sessionId,
      abortController: new AbortController(),
      settled: false,
    };
    this.pendingPermissions.add(pending);

    const requestObj: AcpPermissionRequest = {
      sessionId,
      ...(toolCallId === undefined ? {} : { toolCallId }),
      toolName,
      kind,
      title,
      ...(description === undefined ? {} : { description }),
      ...(command === undefined ? {} : { command }),
      ...(paths === undefined ? {} : { paths }),
      options,
    };

    void waiter
      .onPermission(requestObj, pending.abortController.signal)
      .then((reply) => {
        this.replyPermission(pending, reply);
      })
      .catch(() => {
        this.replyPermission(pending, { outcome: "cancelled" });
      });
  }

  private handleSessionUpdate(params: unknown): void {
    if (!isRecord(params)) {
      this.warnOnce("update:malformed", "dropped non-object session/update notification");
      return;
    }
    const sessionId = asNonEmptyString(params.sessionId);
    const update = isRecord(params.update) ? params.update : params;
    const updateKind = asNonEmptyString(update.sessionUpdate) ?? asNonEmptyString(update.type);
    if (sessionId === undefined || updateKind === undefined) {
      this.warnOnce("update:missing-fields", "dropped session/update missing sessionId or sessionUpdate");
      return;
    }
    const waiter = this.activePrompts.get(sessionId);
    const isV2 = this.dialect === "v2";

    switch (updateKind) {
      case "agent_message_chunk": {
        const text = extractTextFromContent(update.content ?? update.text ?? update.delta);
        if (text !== "") waiter?.onUpdate({ type: "message_chunk", text });
        return;
      }
      case "agent_thought_chunk": {
        const text = extractTextFromContent(update.content ?? update.text ?? update.delta);
        if (text !== "") waiter?.onUpdate({ type: "thought_chunk", text });
        return;
      }
      case "tool_call": {
        const toolCallId = asNonEmptyString(update.toolCallId) ?? asNonEmptyString(update.id);
        if (toolCallId === undefined) {
          this.warnOnce("update:tool_call:noid", "dropped tool_call without toolCallId");
          return;
        }
        const kind = asNonEmptyString(update.kind) ?? "tool";
        const title = asNonEmptyString(update.title) ?? toolCallId;
        const detail = asNonEmptyString(update.description) ?? asNonEmptyString(update.detail);
        const command = extractCommand(update);
        const paths = extractPaths(update);
        const status = normalizeToolStatus(update.status) ?? "running";
        const rawOut = extractTextFromContent(update.content ?? update.output);
        const output = rawOut !== "" ? sliceSuffixSafe(rawOut, MAX_TOOL_OUTPUT_CHARS) : undefined;
        const diffs = extractDiffs(update);
        this.trackedTools.set(this.toolKey(sessionId, toolCallId), {
          toolCallId,
          kind,
          title,
          ...(detail === undefined ? {} : { detail }),
          ...(command === undefined ? {} : { command }),
          ...(paths === undefined ? {} : { paths }),
          output: output ?? "",
          ...(diffs.length > 0 ? { diffs } : {}),
        });
        waiter?.onUpdate({
          type: "tool_call",
          toolCallId,
          kind,
          title,
          ...(detail === undefined ? {} : { detail }),
          ...(command === undefined ? {} : { command }),
          ...(paths === undefined ? {} : { paths }),
          status,
          ...(output === undefined ? {} : { output }),
          ...(diffs.length > 0 ? { diffs } : {}),
        });
        return;
      }
      case "tool_call_update": {
        const toolCallId = asNonEmptyString(update.toolCallId) ?? asNonEmptyString(update.id);
        if (toolCallId === undefined) {
          this.warnOnce("update:tool_call_update:noid", "dropped tool_call_update without toolCallId");
          return;
        }
        const key = this.toolKey(sessionId, toolCallId);
        const tracked = this.trackedTools.get(key) ?? {
          toolCallId,
          kind: asNonEmptyString(update.kind) ?? "tool",
          title: toolCallId,
          output: "",
        };
        this.trackedTools.set(key, tracked);

        // Critical dialect difference: in v1 `null` means unchanged; in v2 `null` explicitly clears the field!
        let nextTitle: string | undefined;
        let clearTitle = false;
        if (update.title === null && isV2) {
          clearTitle = true;
          tracked.title = toolCallId;
        } else if (typeof update.title === "string") {
          nextTitle = update.title;
          tracked.title = update.title;
        }

        let nextDetail: string | undefined;
        let clearDetail = false;
        const rawDetail = "detail" in update ? update.detail : update.description;
        if (rawDetail === null && isV2) {
          clearDetail = true;
          delete tracked.detail;
        } else if (typeof rawDetail === "string") {
          nextDetail = rawDetail;
          tracked.detail = rawDetail;
        }

        if ((update.rawInput === null || update.command === null) && isV2) {
          delete tracked.command;
        } else {
          const cmd = extractCommand(update);
          if (cmd !== undefined) tracked.command = cmd;
        }
        if ((update.locations === null || update.paths === null) && isV2) {
          delete tracked.paths;
        } else {
          const paths = mergePathLists(tracked.paths, extractPaths(update));
          if (paths !== undefined) tracked.paths = paths;
        }

        const status = normalizeToolStatus(update.status);
        const isEmptyContentArray = Array.isArray(update.content) && update.content.length === 0;

        let output: string | undefined;
        let appendOutput: string | undefined;
        let clearOutput = false;
        const rawDelta = asString(update.outputDelta);
        if (rawDelta !== undefined && rawDelta !== "") {
          tracked.output = sliceSuffixSafe(tracked.output + rawDelta, MAX_TOOL_OUTPUT_CHARS);
          appendOutput = rawDelta;
        } else if ((update.content === null || update.output === null || isEmptyContentArray) && isV2) {
          clearOutput = true;
          tracked.output = "";
        } else if (update.content !== undefined || update.output !== undefined) {
          const text = extractTextFromContent(update.content ?? update.output);
          if (text !== "") {
            tracked.output = sliceSuffixSafe(text, MAX_TOOL_OUTPUT_CHARS);
            output = tracked.output;
          }
        }

        let diffs: AcpDiffItem[] | undefined;
        let clearDiffs = false;
        if ((update.diff === null || update.content === null || isEmptyContentArray) && isV2) {
          clearDiffs = true;
          delete tracked.diffs;
        } else {
          const parsedDiffs = extractDiffs(update);
          if (parsedDiffs.length > 0) {
            tracked.diffs = parsedDiffs;
            diffs = parsedDiffs;
          }
        }

        waiter?.onUpdate({
          type: "tool_call_update",
          toolCallId,
          ...(nextTitle === undefined ? {} : { title: nextTitle }),
          ...(clearTitle ? { clearTitle: true } : {}),
          ...(nextDetail === undefined ? {} : { detail: nextDetail }),
          ...(clearDetail ? { clearDetail: true } : {}),
          ...(status === undefined ? {} : { status }),
          ...(output === undefined ? {} : { output }),
          ...(appendOutput === undefined ? {} : { appendOutput }),
          ...(clearOutput ? { clearOutput: true } : {}),
          ...(diffs === undefined ? {} : { diffs }),
          ...(clearDiffs ? { clearDiffs: true } : {}),
        });
        return;
      }
      case "usage_update": {
        const usage = normalizeUsage(update.usage ?? update);
        if (usage !== undefined) waiter?.onUpdate({ type: "usage", usage });
        return;
      }
      case "current_mode_update": {
        const modeId = asNonEmptyString(update.currentModeId) ?? asNonEmptyString(update.modeId);
        if (modeId !== undefined) waiter?.onUpdate({ type: "mode_update", modeId });
        return;
      }
      case "config_option_update": {
        const options = parseConfigOptions(update.configOptions ?? [update]);
        if (options.length > 0) waiter?.onUpdate({ type: "config_update", options });
        return;
      }
      case "notice": {
        const severity = asNonEmptyString(update.severity);
        const title = asNonEmptyString(update.title);
        const body =
          asNonEmptyString(update.description) ?? asNonEmptyString(update.message) ?? asNonEmptyString(update.text);
        const parts: string[] = [];
        if (severity !== undefined) parts.push(`[${severity}]`);
        if (title !== undefined) parts.push(title);
        if (body !== undefined) parts.push(body);
        const text = parts.join(": ").replace(/^(\[[^\]]+\]): /, "$1 ");
        if (text !== "") {
          waiter?.onUpdate({
            type: "notice",
            text,
            ...(severity === undefined ? {} : { severity }),
            ...(title === undefined ? {} : { title }),
          });
        }
        return;
      }
      case "state_update": {
        const state = asNonEmptyString(update.state) ?? "";
        const stopReason = asNonEmptyString(update.stopReason);
        const usage = normalizeUsage(update.usage);
        const errorText = isRecord(update.error)
          ? asNonEmptyString(update.error.message)
          : asNonEmptyString(update.error);
        if (waiter !== undefined && state !== "" && state !== "idle") {
          waiter.sawNonIdle = true;
        }
        waiter?.onUpdate({
          type: "state_update",
          state,
          ...(stopReason === undefined ? {} : { stopReason }),
          ...(usage === undefined ? {} : { usage }),
          ...(errorText === undefined ? {} : { error: errorText }),
        });
        if (state === "idle" || state === "error" || state === "failed") {
          // Ignore stale `idle` snapshots arriving before `session/prompt` ack or working state (ACP v2 race fix).
          if (state === "idle" && waiter !== undefined && !waiter.promptAcked && !waiter.sawNonIdle) {
            return;
          }
          waiter?.resolveIdle?.({
            stopReason: stopReason ?? (state === "idle" ? "end_turn" : "error"),
            ...(usage === undefined ? {} : { usage }),
            ...(errorText === undefined ? {} : { error: errorText }),
          });
        }
        return;
      }
      // Valid ACP v2 lifecycle/metadata updates that don't require warning spam:
      case "replay_complete":
      case "plan":
      case "plan_update":
      case "plan_removed":
      case "available_commands_update":
      case "session_info_update":
      case "subagent_update":
      case "user_message_chunk":
        return;
      default:
        this.warnOnce(`update:${updateKind}`, "ignored unknown ACP session/update type", { sessionUpdate: updateKind });
    }
  }

  private handleProcessExit(err: Error): void {
    if (this.exited) return;
    this.exited = true;
    this.exitError = err;
    try {
      this.guard.terminate();
    } catch {
      // Best-effort process-tree cleanup on stdin/IO failure.
    }
    try {
      this.guard.close();
    } catch {
      // Ignore handle close failures.
    }
    for (const [id, pending] of this.pendingOutgoing) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      this.pendingOutgoing.delete(id);
      pending.reject(err);
    }
    this.cancelAllPendingPermissions();
    for (const waiter of this.activePrompts.values()) {
      waiter.rejectIdle?.(err);
    }
    this.activePrompts.clear();
  }
}
