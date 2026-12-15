// ComputerUseService (`ctx.computerUse`): memory-only session grants (default OFF), dynamic 5-tool provider,
// anti-self-click & sensitive-window blocklist, POLICY_DENIED single-use `--headed` escalation, and screenshot staging.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { type Context, Service } from "@deepseek-ai/cordis";
import { type SessionId, SokamiError } from "@sokami/contracts";
import type { ModelContentPart } from "@sokami/host-models/protocol";
import type { PermissionService } from "@sokami/host-permissions";
import type { PlatformSelfIdentity } from "@sokami/host-platform/protocol";
import type { ResourceService } from "@sokami/host-resources";
import type { RpcService } from "@sokami/host-rpc";
import type { SessionService } from "@sokami/host-sessions";
import type { SettingsService } from "@sokami/host-settings";
import type { ToolDefinition, ToolExecutionContext, ToolResult, ToolScopeContext } from "@sokami/host-tools";
import { z } from "zod";
import { AgentDesktopCliBackend, type AgentDesktopEnvelope, type ComputerUseBackend } from "./backend.ts";
import {
  installAgentDesktopBinary,
  RECOMMENDED_AGENT_DESKTOP_VERSION,
  resolveAgentDesktopBinary,
} from "./binary-manager.ts";
import {
  evaluateTargetPolicy,
  extractSnapshotIdFromRef,
  normalizeSnapshotId,
  normalizeWindowHandle,
  type TargetDescriptor,
} from "./policy.ts";
import {
  type ComputerUseDoctorReport,
  type ComputerUseErrorCode,
  type ComputerUseGrantState,
  type ComputerUseInstallResult,
  ComputerUseSettingsKey,
} from "./protocol.ts";
import { probeWin32ForegroundWindow, probeWin32WindowAtPoint } from "./win32-window-probe.ts";

const MODEL_IMAGE_MAX_DIMENSION = 1568;
const MODEL_IMAGE_MAX_BYTES = 1_500_000;
const MAX_SNAPSHOT_CACHE = 256;
const MAX_TEXT_OUTPUT_CHARS = 32_000;
const MAX_TYPE_STDIN_BYTES = 10_000;
const MAX_SET_VALUE_STDIN_BYTES = 128 * 1024;
const MAX_BATCH_JSON_BYTES = 24 * 1024;

interface ScreenshotCoordinateMap {
  readonly origW: number;
  readonly origH: number;
  readonly scaledW: number;
  readonly scaledH: number;
  readonly capturedAt: number;
}

interface SessionScreenshotGeometry {
  screen?: ScreenshotCoordinateMap;
  readonly windows: Map<string, ScreenshotCoordinateMap>;
  lastWindow?: ScreenshotCoordinateMap;
}

function readPngDimensions(buf: Buffer): { readonly width: number; readonly height: number } | null {
  if (buf.length < 24) return null;
  // PNG magic `\x89PNG\r\n\x1a\n` followed by length=13 + `IHDR`
  if (buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a || buf.readUInt32BE(12) !== 0x49484452) {
    return null;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function applyBatchCoordinateMap(
  stepArgs: Record<string, unknown>,
  mapped: { readonly x: number; readonly y: number },
): Record<string, unknown> {
  const next = { ...stepArgs };
  if (typeof next.x === "number" && typeof next.y === "number") {
    next.x = mapped.x;
    next.y = mapped.y;
  }
  if (typeof next.xy === "string") {
    next.xy = `${mapped.x},${mapped.y}`;
  } else if (Array.isArray(next.xy) && next.xy.length === 2) {
    next.xy = [mapped.x, mapped.y];
  }
  if (typeof next.window_xy === "string") {
    next.window_xy = `${mapped.x},${mapped.y}`;
  } else if (Array.isArray(next.window_xy) && next.window_xy.length === 2) {
    next.window_xy = [mapped.x, mapped.y];
  }
  return next;
}

/** Explicit safe interactive allowlist for `desktop_batch` (blocks clipboard/notifications/close-app/launch/trace/etc.). */
const ALLOWED_BATCH_COMMANDS: ReadonlySet<string> = new Set([
  "click",
  "double-click",
  "triple-click",
  "right-click",
  "type",
  "set-value",
  "clear",
  "focus",
  "select",
  "toggle",
  "check",
  "uncheck",
  "expand",
  "collapse",
  "scroll",
  "scroll-to",
  "press",
  "hover",
  "mouse-click",
  "wait",
  "focus-window",
  "get",
  "is",
]);

export interface ComputerUseServiceDeps {
  readonly dataDir: string;
  readonly backend?: ComputerUseBackend;
  readonly getSelfIdentity: () => Promise<PlatformSelfIdentity>;
  readonly getSessions: () => Pick<SessionService, "getSummary"> | undefined;
  readonly getPermissions: () => Pick<PermissionService, "askExternal"> | undefined;
  readonly getResources: () => Pick<ResourceService, "createFromBuffer" | "ensureImageVariant" | "delete"> | undefined;
  readonly getSettings: () => Pick<SettingsService, "get"> | undefined;
  readonly getRpc: () => Pick<RpcService, "notifyOrigin"> | undefined;
  readonly fetchFn?: typeof fetch;
  readonly allowSokamiNameInPolicy?: boolean;
  /** Optional test/platform override for screen `(x, y)` -> top-level window lookup (defaults to Win32 `WindowFromPoint`). */
  readonly probeWindowAtPoint?: (x: number, y: number) => TargetDescriptor | null;
  /** Optional test/platform override for active foreground window lookup (defaults to Win32 `GetForegroundWindow`). */
  readonly probeForegroundWindow?: () => TargetDescriptor | null;
}

const snapshotArgsSchema = z.strictObject({
  app: z.string().min(1).max(160).optional(),
  windowId: z.string().min(1).max(160).optional(),
  interactive: z.boolean().optional(),
  compact: z.boolean().optional(),
  skeleton: z.boolean().optional(),
  root: z.string().min(1).max(120).optional(),
  surface: z.enum(["window", "focused", "menu", "menubar", "sheet", "popover", "alert"]).optional(),
  timeoutMs: z.number().int().min(500).max(30_000).optional(),
});

const actArgsSchema = z.strictObject({
  action: z.enum([
    "click",
    "double-click",
    "triple-click",
    "right-click",
    "type",
    "set-value",
    "clear",
    "focus",
    "select",
    "toggle",
    "check",
    "uncheck",
    "expand",
    "collapse",
    "scroll",
    "scroll-to",
    "press",
    "hover",
    "mouse-click",
    "wait",
    "focus-window",
    "launch",
  ]),
  ref: z.string().min(1).max(120).optional(),
  text: z.string().max(131_072).optional(),
  value: z.string().max(4_000).optional(),
  key: z.string().min(1).max(80).optional(),
  app: z.string().min(1).max(160).optional(),
  windowId: z.string().min(1).max(160).optional(),
  direction: z.enum(["up", "down", "left", "right"]).optional(),
  amount: z.number().int().min(1).max(100).optional(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  ms: z.number().int().min(10).max(30_000).optional(),
});

const batchStepSchema = z.strictObject({
  command: z.string().min(1).max(64),
  args: z.record(z.string(), z.unknown()).optional(),
});

const batchArgsSchema = z.strictObject({
  commands: z.array(batchStepSchema).min(1).max(30),
  stopOnError: z.boolean().optional(),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});

const screenshotArgsSchema = z.strictObject({
  app: z.string().trim().min(1).max(160).optional(),
  windowId: z.string().trim().min(1).max(160).optional(),
  display: z.number().int().min(0).max(16).optional(),
});

const appsArgsSchema = z.strictObject({
  includeWindows: z.boolean().optional(),
  app: z.string().min(1).max(160).optional(),
});

function toolErr(text: string, outcome: "error" | "denied" | "interrupted" = "error"): ToolResult {
  return { content: [{ type: "text", text }], isError: true, outcome };
}

function parseBatchXy(stepArgs: Record<string, unknown>): { x: number; y: number } | null {
  const rawX = stepArgs.x;
  const rawY = stepArgs.y;
  if (typeof rawX === "number" && Number.isFinite(rawX) && typeof rawY === "number" && Number.isFinite(rawY)) {
    return { x: rawX, y: rawY };
  }
  const rawXy = stepArgs.xy;
  if (typeof rawXy === "string") {
    const parts = rawXy.split(",").map((p) => Number(p.trim()));
    if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
      return { x: parts[0] as number, y: parts[1] as number };
    }
  }
  if (
    Array.isArray(rawXy) &&
    rawXy.length === 2 &&
    typeof rawXy[0] === "number" &&
    Number.isFinite(rawXy[0]) &&
    typeof rawXy[1] === "number" &&
    Number.isFinite(rawXy[1])
  ) {
    return { x: rawXy[0], y: rawXy[1] };
  }
  return null;
}

function truncateJson(value: unknown): string {
  const raw = JSON.stringify(value, null, 2);
  if (raw.length <= MAX_TEXT_OUTPUT_CHARS) return raw;
  return `${raw.slice(0, MAX_TEXT_OUTPUT_CHARS)}\n... [truncated ${raw.length - MAX_TEXT_OUTPUT_CHARS} chars; narrow scope with --root or --skeleton]`;
}

function parsePermissionGranted(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const norm = value.trim().toLowerCase();
    if (norm === "granted") return true;
    if (norm === "denied") return false;
    return null;
  }
  if (typeof value === "object" && value !== null) {
    const state = (value as Record<string, unknown>).state;
    if (typeof state === "string") {
      const norm = state.trim().toLowerCase();
      if (norm === "granted") return true;
      if (norm === "denied") return false;
    }
    const granted = (value as Record<string, unknown>).granted;
    if (typeof granted === "boolean") return granted;
  }
  return null;
}

function isHeadedEscalationCandidate(error: AgentDesktopEnvelope["error"]): boolean {
  if (error?.code !== "POLICY_DENIED") return false;
  const combined = `${error.message ?? ""}\n${error.suggestion ?? ""}`;
  // Never offer `--headed` for blocked dangerous key chords (those require `--force`, not physical focus).
  if (/\bblocked for safety\b/i.test(combined) || /--force\b/i.test(combined)) {
    return false;
  }
  return /(?:--headed|\bheaded\b|\bheadless\b|\bphysical\b|\bfocus\b|\bcursor\b|\bpointer\b|InvokePattern)/i.test(
    combined,
  );
}

function extractTargetFromData(data: unknown): TargetDescriptor {
  if (typeof data !== "object" || data === null) return {};
  const obj = data as Record<string, unknown>;
  const nestedWin =
    typeof obj.window === "object" && obj.window !== null ? (obj.window as Record<string, unknown>) : undefined;
  const app =
    typeof obj.app === "string"
      ? obj.app
      : typeof obj.app_name === "string"
        ? obj.app_name
        : typeof obj.process_name === "string"
          ? obj.process_name
          : typeof obj.name === "string"
            ? obj.name
            : undefined;
  const windowTitle =
    typeof nestedWin?.title === "string"
      ? nestedWin.title
      : typeof obj.title === "string"
        ? obj.title
        : typeof obj.window_title === "string"
          ? obj.window_title
          : typeof obj.name === "string"
            ? obj.name
            : undefined;
  const pid =
    typeof obj.pid === "number"
      ? obj.pid
      : typeof obj.process_id === "number"
        ? obj.process_id
        : typeof nestedWin?.pid === "number"
          ? nestedWin.pid
          : undefined;
  const hwnd =
    typeof nestedWin?.id === "string"
      ? nestedWin.id
      : typeof obj.window_id === "string"
        ? obj.window_id
        : typeof obj.id === "string"
          ? obj.id
          : typeof obj.hwnd === "string"
            ? obj.hwnd
            : typeof obj.hwnd === "number"
              ? `0x${obj.hwnd.toString(16)}`
              : undefined;
  return { app, windowTitle, pid, hwnd };
}

export class ComputerUseService extends Service {
  private readonly deps: ComputerUseServiceDeps;
  private readonly backend: ComputerUseBackend;
  /** Pure in-memory session grants (default OFF, NEVER persisted to disk). */
  private readonly sessionGrants = new Map<SessionId, boolean>();
  /** LRU cache mapping normalized `snapshot_id` -> observed target app/PID/HWND for ref policy checks. */
  private readonly snapshotTargets = new Map<string, TargetDescriptor>();
  /** Per-session latest screenshot dimensions for reverse-mapping scaled model coordinates to physical pixels. */
  private readonly sessionScreenshots = new Map<SessionId, SessionScreenshotGeometry>();

  constructor(ctx: Context, deps: ComputerUseServiceDeps) {
    super(ctx, "computerUse");
    this.deps = deps;
    this.backend =
      deps.backend ??
      new AgentDesktopCliBackend(async () => {
        const resolved = await this.resolveBinary();
        return resolved.path;
      });
  }

  private getConfiguredBinaryPath(): string | undefined {
    const raw = this.deps.getSettings()?.get(ComputerUseSettingsKey.binaryPath);
    return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined;
  }

  private getDefaultTimeoutMs(): number {
    const raw = this.deps.getSettings()?.get(ComputerUseSettingsKey.defaultTimeoutMs);
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1_000) {
      return Math.min(120_000, Math.round(raw));
    }
    return 30_000;
  }

  private resolveBinary() {
    const configured = this.getConfiguredBinaryPath();
    return resolveAgentDesktopBinary({
      ...(configured !== undefined ? { configuredPath: configured } : {}),
      dataDir: this.deps.dataDir,
    });
  }

  /** Resolves whether `sessionId` currently has memory-only Computer Use authorization (inherits parent chain). */
  getSessionGrant(sessionId: SessionId): ComputerUseGrantState {
    const direct = this.sessionGrants.get(sessionId);
    if (direct !== undefined) {
      return { sessionId, granted: direct, inherited: false };
    }
    const sessions = this.deps.getSessions();
    if (sessions !== undefined) {
      const seen = new Set<SessionId>([sessionId]);
      let cursor = sessions.getSummary(sessionId)?.parentSessionId;
      while (cursor !== undefined && !seen.has(cursor)) {
        seen.add(cursor);
        const parentGrant = this.sessionGrants.get(cursor);
        if (parentGrant !== undefined) {
          return { sessionId, granted: parentGrant, inherited: true };
        }
        cursor = sessions.getSummary(cursor)?.parentSessionId;
      }
    }
    return { sessionId, granted: false, inherited: false };
  }

  /** Grants or revokes pure-memory Computer Use authorization for `sessionId`. */
  setSessionGrant(sessionId: SessionId, granted: boolean): ComputerUseGrantState {
    if (granted) {
      this.sessionGrants.set(sessionId, true);
    } else {
      this.sessionGrants.set(sessionId, false);
    }
    const state: ComputerUseGrantState = { sessionId, granted, inherited: false };
    this.deps.getRpc()?.notifyOrigin("local", "computerUse/grantChanged", state);
    return state;
  }

  handleSessionDeleted(sessionId: SessionId): void {
    this.sessionGrants.delete(sessionId);
    this.sessionScreenshots.delete(sessionId);
  }

  dispose(): void {
    this.sessionGrants.clear();
    this.snapshotTargets.clear();
    this.sessionScreenshots.clear();
  }

  private rememberSnapshotTarget(snapshotId: string, target: TargetDescriptor): void {
    const normalized = normalizeSnapshotId(snapshotId);
    if (normalized === "") return;
    this.snapshotTargets.delete(normalized);
    this.snapshotTargets.set(normalized, target);
    if (this.snapshotTargets.size > MAX_SNAPSHOT_CACHE) {
      const oldest = this.snapshotTargets.keys().next().value;
      if (oldest !== undefined) this.snapshotTargets.delete(oldest);
    }
  }

  private rememberScreenshotGeometry(
    sessionId: SessionId,
    scope: { readonly windowId?: string | undefined; readonly app?: string | undefined },
    map: ScreenshotCoordinateMap,
  ): void {
    if (map.origW <= 0 || map.origH <= 0 || map.scaledW <= 0 || map.scaledH <= 0) return;
    let entry = this.sessionScreenshots.get(sessionId);
    if (entry === undefined) {
      entry = { windows: new Map() };
      this.sessionScreenshots.set(sessionId, entry);
    }
    if (scope.windowId !== undefined && scope.windowId.trim() !== "") {
      const key = normalizeWindowHandle(scope.windowId);
      entry.windows.set(key, map);
      entry.lastWindow = map;
      if (entry.windows.size > 32) {
        const oldest = entry.windows.keys().next().value;
        if (oldest !== undefined) entry.windows.delete(oldest);
      }
    } else if (scope.app !== undefined && scope.app.trim() !== "") {
      entry.lastWindow = map;
    } else {
      entry.screen = map;
    }
  }

  private mapScreenshotCoordinates(
    sessionId: SessionId,
    x: number,
    y: number,
    windowId?: string,
  ): { readonly x: number; readonly y: number; readonly mapped: boolean } {
    const entry = this.sessionScreenshots.get(sessionId);
    if (entry === undefined) return { x, y, mapped: false };
    const geom =
      windowId !== undefined && windowId.trim() !== ""
        ? (entry.windows.get(normalizeWindowHandle(windowId)) ?? entry.lastWindow)
        : entry.screen;
    if (geom === undefined || (geom.origW === geom.scaledW && geom.origH === geom.scaledH)) {
      return { x, y, mapped: false };
    }
    return {
      x: Math.round((x * geom.origW) / geom.scaledW),
      y: Math.round((y * geom.origH) / geom.scaledH),
      mapped: true,
    };
  }

  async doctor(): Promise<ComputerUseDoctorReport> {
    const platform = process.platform;
    const arch = process.arch;
    const supported = platform === "win32" || platform === "darwin" || platform === "linux";
    const resolved = await this.resolveBinary();
    const selfId = await this.deps.getSelfIdentity().catch(() => ({ pids: [process.pid], hwnds: [] }));
    const notes: string[] = [];

    let binaryVersion: string | null = null;
    let accessibilityGranted: boolean | null = null;
    let screenRecordingGranted: boolean | null = null;

    if (!resolved.found) {
      notes.push(
        `agent-desktop binary not found. Click Install or run \`npm install -g agent-desktop\` (recommended v${RECOMMENDED_AGENT_DESKTOP_VERSION}).`,
      );
    } else {
      const statusEnv = await this.backend.runCommand<Record<string, unknown>>(["status"], {
        sessionId: "sokami-doctor",
        timeoutMs: 8_000,
      });
      if (statusEnv.ok && typeof statusEnv.data === "object" && statusEnv.data !== null) {
        const d = statusEnv.data;
        if (typeof d.version === "string") binaryVersion = d.version;
        const perms = (typeof d.permissions === "object" && d.permissions !== null ? d.permissions : d) as Record<
          string,
          unknown
        >;
        accessibilityGranted = parsePermissionGranted(perms.accessibility);
        screenRecordingGranted = parsePermissionGranted(perms.screen_recording);
      } else if (statusEnv.error !== undefined) {
        notes.push(`agent-desktop status check returned ${statusEnv.error.code}: ${statusEnv.error.message}`);
      }
      if (binaryVersion === null) {
        const verEnv = await this.backend.runCommand<Record<string, unknown>>(["version"], {
          sessionId: "sokami-doctor",
          timeoutMs: 5_000,
        });
        if (
          verEnv.ok &&
          typeof verEnv.data === "object" &&
          verEnv.data !== null &&
          typeof verEnv.data.version === "string"
        ) {
          binaryVersion = verEnv.data.version;
        }
      }
    }

    return {
      platform,
      arch,
      supported,
      binaryFound: resolved.found,
      binaryPath: resolved.path,
      binarySource: resolved.source,
      binaryVersion,
      recommendedVersion: RECOMMENDED_AGENT_DESKTOP_VERSION,
      accessibilityGranted,
      screenRecordingGranted,
      selfPidsCount: selfId.pids.length,
      selfHwndsCount: selfId.hwnds.length,
      notes,
    };
  }

  installBinary(input?: {
    readonly version?: string;
    readonly downloadUrl?: string;
    readonly expectedSha256?: string;
    readonly signal?: AbortSignal;
  }): Promise<ComputerUseInstallResult> {
    return installAgentDesktopBinary({
      dataDir: this.deps.dataDir,
      ...(input?.version !== undefined ? { version: input.version } : {}),
      ...(input?.downloadUrl !== undefined ? { downloadUrl: input.downloadUrl } : {}),
      ...(input?.expectedSha256 !== undefined ? { expectedSha256: input.expectedSha256 } : {}),
      ...(this.deps.fetchFn !== undefined ? { fetchFn: this.deps.fetchFn } : {}),
      ...(input?.signal !== undefined ? { signal: input.signal } : {}),
    });
  }

  private async assertTargetAllowed(target: TargetDescriptor): Promise<string | null> {
    const selfId = await this.deps.getSelfIdentity().catch(() => ({ pids: [process.pid], hwnds: [] }));
    const verdict = evaluateTargetPolicy(target, selfId, {
      ...(this.deps.allowSokamiNameInPolicy === true ? { allowSokamiName: true } : {}),
    });
    return verdict.blocked
      ? (verdict.reason ?? "Target desktop application is blocked by Sokami security policy.")
      : null;
  }

  private async assertBarePointAllowed(x: number, y: number, actionLabel: string): Promise<string | null> {
    const probe = this.deps.probeWindowAtPoint ?? probeWin32WindowAtPoint;
    const hit = probe(x, y);
    if (hit === null) {
      return `Blocked bare coordinate ${actionLabel} at (${x}, ${y}): unable to verify owning window (off-screen, elevated/secure desktop, or unavailable window probe). Bind an explicit \`windowId\` or \`ref\`.`;
    }
    return this.assertTargetAllowed(hit);
  }

  private async assertForegroundAllowed(actionLabel: string): Promise<string | null> {
    const probe = this.deps.probeForegroundWindow ?? probeWin32ForegroundWindow;
    const hit = probe();
    if (hit === null) {
      return `Blocked targetless ${actionLabel}: unable to verify foreground window (elevated/secure desktop or unavailable window probe). Bind an explicit \`app\` or \`windowId\`.`;
    }
    return this.assertTargetAllowed(hit);
  }

  private async checkRefPolicy(refId: string | undefined): Promise<string | null> {
    if (refId === undefined) return null;
    const snapId = extractSnapshotIdFromRef(refId);
    if (snapId === null) {
      return `Blocked desktop ref "${refId}": invalid snapshot ref format (expected \`@<snapshot_id>:eN\`). Capture a fresh \`desktop_snapshot\` first.`;
    }
    const cached = this.snapshotTargets.get(normalizeSnapshotId(snapId));
    if (cached === undefined) {
      return `Blocked unverified desktop ref "${refId}": snapshot "${snapId}" is not in the active session snapshot cache (expired, evicted, or from a prior host run). Capture a fresh \`desktop_snapshot\` first.`;
    }
    return this.assertTargetAllowed(cached);
  }

  /**
   * Executes a backend command in headless mode first; if `agent-desktop` returns `POLICY_DENIED` (requiring
   * physical mouse/keyboard focus via `--headed`), asks the user via `ctx.permissions.askExternal` for a single-use
   * escalation and retries ONLY that single command with `--headed` if approved.
   */
  private async runWithHeadedEscalation<T = unknown>(
    cliArgs: readonly string[],
    execCtx: ToolExecutionContext,
    toolName: string,
    summary: string,
    options?: { readonly stdin?: string; readonly timeoutMs?: number },
  ): Promise<AgentDesktopEnvelope<T>> {
    const timeoutMs = options?.timeoutMs ?? this.getDefaultTimeoutMs();
    const first = await this.backend.runCommand<T>(cliArgs, {
      sessionId: execCtx.sessionId,
      agentId: execCtx.sessionId,
      headed: false,
      timeoutMs,
      ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
      signal: execCtx.signal,
    });
    if (first.ok || first.error === undefined || !isHeadedEscalationCandidate(first.error)) {
      return first;
    }

    const permissions = this.deps.getPermissions();
    if (permissions === undefined) {
      return {
        ok: false,
        error: {
          code: "POLICY_DENIED",
          message: `${first.error.message} (interactive confirmation service unavailable to approve --headed retry)`,
        },
      };
    }

    const approval = await permissions.askExternal({
      sessionId: execCtx.sessionId,
      turnId: execCtx.turnId,
      toolName,
      title: `Allow physical desktop input (--headed): ${summary}`,
      description:
        `${first.error.message}\n\n` +
        "Approving permits ONE single-use physical pointer/keyboard action (`--headed`) that may move your cursor or focus the target window.",
      command: `agent-desktop --headed ${cliArgs.join(" ")}`,
      riskLevel: "high",
      externalAgentName: "Computer Use (agent-desktop)",
      choices: [
        { id: "allow_once", label: "Allow once (--headed)", kind: "allow" },
        { id: "deny", label: "Deny", kind: "reject" },
      ],
      signal: execCtx.signal,
    });

    if (approval.outcome !== "selected" || approval.choiceId !== "allow_once") {
      return {
        ok: false,
        error: {
          code: "HEADED_DENIED",
          message: "User declined physical desktop input (--headed) escalation.",
        },
      };
    }

    return this.backend.runCommand<T>(cliArgs, {
      sessionId: execCtx.sessionId,
      agentId: execCtx.sessionId,
      headed: true,
      timeoutMs,
      ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
      signal: execCtx.signal,
    });
  }

  /**
   * Dynamic tool provider: returns ZERO tools unless `sessionId` (or an ancestor session) holds an active
   * pure-memory Computer Use grant — keeping normal coding sessions completely free of Prompt Cache bloat!
   */
  buildToolsForSession(scope: ToolScopeContext): ToolDefinition[] {
    if (!this.getSessionGrant(scope.sessionId).granted) {
      return [];
    }

    const desktopApps: ToolDefinition = {
      name: "desktop_apps",
      description:
        "List running desktop applications and optionally their open windows via the OS accessibility engine (agent-desktop). Sokami's own windows, password managers, and OS credential/UAC windows are automatically redacted/blocked.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          includeWindows: { type: "boolean", description: "Also list open windows (default true)." },
          app: { type: "string", description: "Optional app name filter when listing windows." },
        },
      },
      category: "read",
      concurrency: "shared",
      describeTarget: () => ({ kind: "meta", readOnly: true, summary: "List running desktop apps & windows" }),
      execute: async (rawArgs, execCtx) => {
        if (!this.getSessionGrant(execCtx.sessionId).granted) {
          return toolErr("Computer Use is not enabled for this session.", "denied");
        }
        const parsed = appsArgsSchema.safeParse(rawArgs);
        if (!parsed.success) return toolErr(`Invalid desktop_apps arguments: ${parsed.error.message}`);
        const selfId = await this.deps.getSelfIdentity().catch(() => ({ pids: [process.pid], hwnds: [] }));
        const appsEnv = await this.backend.runCommand<unknown>(["list-apps"], {
          sessionId: execCtx.sessionId,
          timeoutMs: 10_000,
          signal: execCtx.signal,
        });
        if (!appsEnv.ok) {
          return toolErr(
            `desktop_apps failed (${appsEnv.error?.code ?? "ERROR"}): ${appsEnv.error?.message ?? "unknown"}`,
          );
        }

        const filterEntry = (entry: unknown): unknown => {
          if (typeof entry !== "object" || entry === null) return entry;
          const desc = extractTargetFromData(entry);
          const verdict = evaluateTargetPolicy(desc, selfId, {
            ...(this.deps.allowSokamiNameInPolicy === true ? { allowSokamiName: true } : {}),
          });
          if (verdict.blocked) {
            return { blocked: true, category: verdict.category, reason: "Redacted by Sokami Computer Use policy" };
          }
          return entry;
        };

        const sanitizePayload = (payload: unknown): unknown => {
          if (Array.isArray(payload)) return payload.map(filterEntry);
          if (typeof payload === "object" && payload !== null) {
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
              out[k] = Array.isArray(v) ? v.map(filterEntry) : v;
            }
            return out;
          }
          return payload;
        };

        let windowsData: unknown;
        if (parsed.data.includeWindows !== false) {
          const winArgs = ["list-windows"];
          if (parsed.data.app !== undefined) winArgs.push("--app", parsed.data.app);
          const winEnv = await this.backend.runCommand<unknown>(winArgs, {
            sessionId: execCtx.sessionId,
            timeoutMs: 10_000,
            signal: execCtx.signal,
          });
          if (winEnv.ok) windowsData = sanitizePayload(winEnv.data);
        }

        return {
          content: [
            {
              type: "text",
              text: truncateJson({
                apps: sanitizePayload(appsEnv.data),
                ...(windowsData !== undefined ? { windows: windowsData } : {}),
              }),
            },
          ],
          isError: false,
        };
      },
    };

    const desktopSnapshot: ToolDefinition = {
      name: "desktop_snapshot",
      description:
        "Inspect a desktop application's native UI accessibility tree and receive snapshot-scoped element refs (`@<snapshot_id>:eN`). Prefer `interactive: true` and `compact: true` (or `skeleton: true` then `root: '@snap:eN'` on dense apps).",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          app: { type: "string", description: "Target application name (e.g. 'Notepad', 'Calculator')." },
          windowId: { type: "string", description: "Explicit window ID / HWND when multiple windows exist." },
          interactive: { type: "boolean", description: "Include only interactive controls (default true)." },
          compact: { type: "boolean", description: "Compact tree output (default true)." },
          skeleton: { type: "boolean", description: "Return high-level structural skeleton for dense apps." },
          root: { type: "string", description: "Drill into a subtree starting from a snapshot ref (`@snap:eN`)." },
          surface: {
            type: "string",
            enum: ["window", "focused", "menu", "menubar", "sheet", "popover", "alert"],
          },
          timeoutMs: { type: "number", description: "Observation timeout in ms (500..30000)." },
        },
      },
      category: "read",
      concurrency: "shared",
      describeTarget: (args) => ({
        kind: "meta",
        readOnly: true,
        summary: `Snapshot desktop app ${String(args.app ?? args.windowId ?? "(active)")}`,
      }),
      execute: async (rawArgs, execCtx) => {
        if (!this.getSessionGrant(execCtx.sessionId).granted) {
          return toolErr("Computer Use is not enabled for this session.", "denied");
        }
        const parsed = snapshotArgsSchema.safeParse(rawArgs);
        if (!parsed.success) return toolErr(`Invalid desktop_snapshot arguments: ${parsed.error.message}`);
        const d = parsed.data;

        const preBlock =
          (await this.assertTargetAllowed({ app: d.app, hwnd: d.windowId })) ?? (await this.checkRefPolicy(d.root));
        if (preBlock !== null) return toolErr(preBlock, "denied");

        const cliArgs = ["snapshot"];
        if (d.app !== undefined) cliArgs.push("--app", d.app);
        if (d.windowId !== undefined) cliArgs.push("--window-id", d.windowId);
        if (d.interactive !== false) cliArgs.push("-i");
        if (d.compact !== false) cliArgs.push("--compact");
        if (d.skeleton === true) cliArgs.push("--skeleton");
        if (d.root !== undefined) cliArgs.push("--root", d.root);
        if (d.surface !== undefined) cliArgs.push("--surface", d.surface);
        if (d.timeoutMs !== undefined) cliArgs.push("--timeout-ms", String(d.timeoutMs));

        const env = await this.backend.runCommand<Record<string, unknown>>(cliArgs, {
          sessionId: execCtx.sessionId,
          timeoutMs: (d.timeoutMs ?? 8_000) + 5_000,
          signal: execCtx.signal,
        });
        if (!env.ok) {
          return toolErr(
            `desktop_snapshot failed (${env.error?.code ?? "ERROR"}): ${env.error?.message ?? "unknown"}${env.error?.suggestion ? `\nHint: ${env.error.suggestion}` : ""}`,
          );
        }

        const observed = extractTargetFromData(env.data);
        const postBlock = await this.assertTargetAllowed({
          app: observed.app ?? d.app,
          windowTitle: observed.windowTitle,
          pid: observed.pid,
          hwnd: observed.hwnd ?? d.windowId,
        });
        if (postBlock !== null) {
          return toolErr(postBlock, "denied");
        }

        const snapId = typeof env.data?.snapshot_id === "string" ? env.data.snapshot_id : undefined;
        if (snapId !== undefined) {
          this.rememberSnapshotTarget(snapId, {
            app: observed.app ?? d.app,
            windowTitle: observed.windowTitle,
            pid: observed.pid,
            hwnd: observed.hwnd ?? d.windowId,
          });
        }

        return {
          content: [{ type: "text", text: truncateJson(env.data) }],
          isError: false,
          ...(snapId !== undefined ? { details: { snapshotId: snapId } } : {}),
        };
      },
    };

    const desktopAct: ToolDefinition = {
      name: "desktop_act",
      description:
        "Perform one desktop accessibility action (`click`, `double-click`, `right-click`, `type`, `set-value`, `clear`, `focus`, `select`, `toggle`, `scroll`, `press`, `hover`, `mouse-click`, `wait`, `focus-window`, `launch`). Runs headless via accessibility API by default; `type`/`set-value` pipe text via `--stdin`; if an action requires physical input (`POLICY_DENIED`), prompts the user for single-use `--headed` approval.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: [
              "click",
              "double-click",
              "triple-click",
              "right-click",
              "type",
              "set-value",
              "clear",
              "focus",
              "select",
              "toggle",
              "check",
              "uncheck",
              "expand",
              "collapse",
              "scroll",
              "scroll-to",
              "press",
              "hover",
              "mouse-click",
              "wait",
              "focus-window",
              "launch",
            ],
          },
          ref: { type: "string", description: "Snapshot-scoped ref (`@snap:eN`)." },
          text: { type: "string", description: "Text to type or set (piped via `--stdin`, never on argv)." },
          value: { type: "string", description: "Selection value for `select`." },
          key: { type: "string", description: "Key or shortcut chord for `press` (e.g. 'Enter', 'Ctrl+S')." },
          app: { type: "string", description: "Application name for `launch` / `focus-window`." },
          windowId: { type: "string", description: "Window ID for `focus-window`." },
          direction: { type: "string", enum: ["up", "down", "left", "right"] },
          amount: { type: "number", description: "Scroll amount (1..100)." },
          x: { type: "number", description: "Screen X coordinate for `mouse-click`." },
          y: { type: "number", description: "Screen Y coordinate for `mouse-click`." },
          ms: { type: "number", description: "Wait duration in ms for `wait`." },
        },
      },
      category: "execute",
      concurrency: "exclusive",
      describeTarget: (args) => ({
        kind: "meta",
        readOnly: args.action === "wait",
        summary: `Desktop ${String(args.action ?? "act")} ${String(args.ref ?? args.app ?? args.key ?? "")}`.trim(),
      }),
      execute: async (rawArgs, execCtx) => {
        if (!this.getSessionGrant(execCtx.sessionId).granted) {
          return toolErr("Computer Use is not enabled for this session.", "denied");
        }
        const parsed = actArgsSchema.safeParse(rawArgs);
        if (!parsed.success) return toolErr(`Invalid desktop_act arguments: ${parsed.error.message}`);
        const d = parsed.data;

        const policyErr =
          (await this.assertTargetAllowed({ app: d.app, hwnd: d.windowId })) ?? (await this.checkRefPolicy(d.ref));
        if (policyErr !== null) return toolErr(policyErr, "denied");

        const cliArgs: string[] = [d.action];
        let stdinText: string | undefined;

        switch (d.action) {
          case "click":
          case "double-click":
          case "triple-click":
          case "right-click":
          case "clear":
          case "focus":
          case "toggle":
          case "check":
          case "uncheck":
          case "expand":
          case "collapse":
          case "scroll-to":
            if (d.ref === undefined) return toolErr(`action="${d.action}" requires \`ref\`.`);
            cliArgs.push(d.ref);
            break;
          case "type":
          case "set-value": {
            if (d.ref === undefined || d.text === undefined) {
              return toolErr(`action="${d.action}" requires both \`ref\` and \`text\`.`);
            }
            const maxBytes = d.action === "type" ? MAX_TYPE_STDIN_BYTES : MAX_SET_VALUE_STDIN_BYTES;
            const byteLen = Buffer.byteLength(d.text, "utf8");
            if (byteLen > maxBytes) {
              return toolErr(
                `action="${d.action}" text exceeds agent-desktop limit (${byteLen} > ${maxBytes} UTF-8 bytes).`,
              );
            }
            cliArgs.push(d.ref, "--stdin");
            stdinText = d.text;
            break;
          }
          case "select":
            if (d.ref === undefined || d.value === undefined) {
              return toolErr('action="select" requires both `ref` and `value`.');
            }
            cliArgs.push(d.ref, d.value);
            break;
          case "scroll":
            if (d.ref === undefined) return toolErr('action="scroll" requires `ref`.');
            cliArgs.push(d.ref);
            if (d.direction !== undefined) cliArgs.push("--direction", d.direction);
            if (d.amount !== undefined) cliArgs.push("--amount", String(d.amount));
            break;
          case "press": {
            if (d.key === undefined) return toolErr('action="press" requires `key`.');
            const hasPressTarget =
              (d.app !== undefined && d.app.trim() !== "") || (d.windowId !== undefined && d.windowId.trim() !== "");
            if (!hasPressTarget) {
              const fgErr = await this.assertForegroundAllowed("press");
              if (fgErr !== null) return toolErr(fgErr, "denied");
            }
            cliArgs.push(d.key);
            if (d.app !== undefined) cliArgs.push("--app", d.app);
            if (d.windowId !== undefined) cliArgs.push("--window-id", d.windowId);
            break;
          }
          case "hover":
            if (d.ref !== undefined) cliArgs.push(d.ref);
            else if (d.x !== undefined && d.y !== undefined) {
              const hasWin = d.windowId !== undefined && d.windowId.trim() !== "";
              const mapped = this.mapScreenshotCoordinates(
                execCtx.sessionId,
                d.x,
                d.y,
                hasWin ? d.windowId : undefined,
              );
              if (!hasWin) {
                const ptErr = await this.assertBarePointAllowed(mapped.x, mapped.y, "hover");
                if (ptErr !== null) return toolErr(ptErr, "denied");
              }
              cliArgs.push(`--xy=${mapped.x},${mapped.y}`);
            } else return toolErr('action="hover" requires `ref` or both `x` and `y`.');
            break;
          case "mouse-click": {
            if (d.x === undefined || d.y === undefined) {
              return toolErr('action="mouse-click" requires both `x` and `y`.');
            }
            const hasWin = d.windowId !== undefined && d.windowId.trim() !== "";
            const mapped = this.mapScreenshotCoordinates(execCtx.sessionId, d.x, d.y, hasWin ? d.windowId : undefined);
            if (hasWin && d.windowId !== undefined) {
              cliArgs.push("--window-id", d.windowId, `--window-xy=${mapped.x},${mapped.y}`);
            } else {
              const ptErr = await this.assertBarePointAllowed(mapped.x, mapped.y, "mouse-click");
              if (ptErr !== null) return toolErr(ptErr, "denied");
              cliArgs.push(`--xy=${mapped.x},${mapped.y}`);
            }
            break;
          }
          case "wait":
            cliArgs.push(String(d.ms ?? 500));
            break;
          case "focus-window":
            if (d.windowId !== undefined) cliArgs.push("--window-id", d.windowId);
            else if (d.app !== undefined) cliArgs.push("--app", d.app);
            else return toolErr('action="focus-window" requires `windowId` or `app`.');
            break;
          case "launch":
            if (d.app === undefined) return toolErr('action="launch" requires `app`.');
            cliArgs.push(d.app);
            break;
        }

        const summary = `${d.action}${d.ref ? ` ${d.ref}` : d.app ? ` ${d.app}` : d.key ? ` ${d.key}` : ""}`;
        const env = await this.runWithHeadedEscalation(cliArgs, execCtx, "desktop_act", summary, {
          ...(stdinText !== undefined ? { stdin: stdinText } : {}),
        });
        if (!env.ok) {
          const outcome =
            env.error?.code === "HEADED_DENIED" || env.error?.code === "POLICY_DENIED" ? "denied" : "error";
          return toolErr(
            `desktop_act failed (${env.error?.code ?? "ERROR"}): ${env.error?.message ?? "unknown"}${env.error?.suggestion ? `\nHint: ${env.error.suggestion}` : ""}`,
            outcome,
          );
        }

        return {
          content: [{ type: "text", text: truncateJson(env.data ?? { ok: true }) }],
          isError: false,
        };
      },
    };

    const desktopBatch: ToolDefinition = {
      name: "desktop_batch",
      description:
        "Execute a multi-step sequence of desktop commands in a single `agent-desktop batch` invocation (faster than repeated single calls). Never pass secrets inside batch JSON (use `desktop_act` with `--stdin` instead).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["commands"],
        properties: {
          commands: {
            type: "array",
            items: {
              type: "object",
              required: ["command"],
              properties: {
                command: { type: "string" },
                args: { type: "object" },
              },
            },
          },
          stopOnError: { type: "boolean", description: "Halt on first failed step (default true)." },
          timeoutMs: { type: "number", description: "Wall-clock timeout for whole batch in ms (default 60000)." },
        },
      },
      category: "execute",
      concurrency: "exclusive",
      describeTarget: (args) => ({
        kind: "meta",
        summary: `Desktop batch (${Array.isArray(args.commands) ? args.commands.length : 0} steps)`,
      }),
      execute: async (rawArgs, execCtx) => {
        if (!this.getSessionGrant(execCtx.sessionId).granted) {
          return toolErr("Computer Use is not enabled for this session.", "denied");
        }
        const parsed = batchArgsSchema.safeParse(rawArgs);
        if (!parsed.success) return toolErr(`Invalid desktop_batch arguments: ${parsed.error.message}`);

        // Pre-validate every batch step against the safe command allowlist, `force` ban, byte caps,
        // coordinate mapping, and anti-self-click/vault policy!
        const normalizedCommands: Array<{ command: string; args?: Record<string, unknown> }> = [];
        for (const step of parsed.data.commands) {
          const cmd = step.command.trim();
          if (!ALLOWED_BATCH_COMMANDS.has(cmd)) {
            return toolErr(
              `Batch step "${step.command}" is not permitted in desktop_batch (allowed: ${[...ALLOWED_BATCH_COMMANDS].join(", ")}).`,
              "denied",
            );
          }
          let stepArgs: Record<string, unknown> = step.args ?? {};
          if (stepArgs.force === true) {
            return toolErr(`Batch step "${step.command}" cannot set \`force: true\`.`, "denied");
          }
          if (cmd === "type" || cmd === "set-value") {
            const textArg =
              typeof stepArgs.text === "string"
                ? stepArgs.text
                : typeof stepArgs.value === "string"
                  ? stepArgs.value
                  : undefined;
            if (textArg !== undefined) {
              const maxBytes = cmd === "type" ? MAX_TYPE_STDIN_BYTES : MAX_SET_VALUE_STDIN_BYTES;
              const byteLen = Buffer.byteLength(textArg, "utf8");
              if (byteLen > maxBytes) {
                return toolErr(
                  `Batch step "${step.command}" text exceeds limit (${byteLen} > ${maxBytes} UTF-8 bytes); use \`desktop_act\` instead.`,
                );
              }
            }
          }
          const app = typeof stepArgs.app === "string" && stepArgs.app.trim() !== "" ? stepArgs.app.trim() : undefined;
          const windowTitle =
            typeof stepArgs.title === "string" && stepArgs.title.trim() !== ""
              ? stepArgs.title
              : typeof stepArgs.window === "string" && stepArgs.window.trim() !== ""
                ? stepArgs.window
                : undefined;
          const windowId =
            typeof stepArgs.window_id === "string" && stepArgs.window_id.trim() !== ""
              ? stepArgs.window_id.trim()
              : typeof stepArgs.windowId === "string" && stepArgs.windowId.trim() !== ""
                ? stepArgs.windowId.trim()
                : undefined;
          const refCandidates = [
            stepArgs.ref_id,
            stepArgs.ref,
            stepArgs.element,
            stepArgs.root,
            stepArgs.from,
            stepArgs.to,
          ].filter((v): v is string => typeof v === "string" && v.trim() !== "");
          const targetBlock = await this.assertTargetAllowed({ app, windowTitle, hwnd: windowId });
          if (targetBlock !== null) return toolErr(`Batch step "${step.command}" rejected: ${targetBlock}`, "denied");
          for (const ref of refCandidates) {
            const refBlock = await this.checkRefPolicy(ref);
            if (refBlock !== null) return toolErr(`Batch step "${step.command}" rejected: ${refBlock}`, "denied");
          }
          if (cmd === "mouse-click") {
            const xy = parseBatchXy(stepArgs);
            if (windowId === undefined) {
              if (xy === null) {
                return toolErr(
                  `Batch step "${step.command}" rejected: unbound mouse-click requires verifiable (x, y) coordinates or an explicit \`window_id\`.`,
                  "denied",
                );
              }
              const mapped = this.mapScreenshotCoordinates(execCtx.sessionId, xy.x, xy.y);
              const ptErr = await this.assertBarePointAllowed(mapped.x, mapped.y, "desktop_batch mouse-click");
              if (ptErr !== null) return toolErr(`Batch step "${step.command}" rejected: ${ptErr}`, "denied");
              if (mapped.mapped) stepArgs = applyBatchCoordinateMap(stepArgs, mapped);
            } else if (xy !== null) {
              const mapped = this.mapScreenshotCoordinates(execCtx.sessionId, xy.x, xy.y, windowId);
              if (mapped.mapped) stepArgs = applyBatchCoordinateMap(stepArgs, mapped);
            }
          } else if (cmd === "hover" && refCandidates.length === 0) {
            const xy = parseBatchXy(stepArgs);
            if (windowId === undefined) {
              if (xy === null) {
                return toolErr(
                  `Batch step "${step.command}" rejected: unbound hover requires a \`ref\`, \`window_id\`, or verifiable (x, y) coordinates.`,
                  "denied",
                );
              }
              const mapped = this.mapScreenshotCoordinates(execCtx.sessionId, xy.x, xy.y);
              const ptErr = await this.assertBarePointAllowed(mapped.x, mapped.y, "desktop_batch hover");
              if (ptErr !== null) return toolErr(`Batch step "${step.command}" rejected: ${ptErr}`, "denied");
              if (mapped.mapped) stepArgs = applyBatchCoordinateMap(stepArgs, mapped);
            } else if (xy !== null) {
              const mapped = this.mapScreenshotCoordinates(execCtx.sessionId, xy.x, xy.y, windowId);
              if (mapped.mapped) stepArgs = applyBatchCoordinateMap(stepArgs, mapped);
            }
          } else if (cmd === "press" && app === undefined && windowId === undefined && refCandidates.length === 0) {
            const fgErr = await this.assertForegroundAllowed("desktop_batch press");
            if (fgErr !== null) return toolErr(`Batch step "${step.command}" rejected: ${fgErr}`, "denied");
          }
          normalizedCommands.push(step.args !== undefined ? { command: cmd, args: stepArgs } : { command: cmd });
        }

        const serializedBatch = JSON.stringify(normalizedCommands);
        const batchBytes = Buffer.byteLength(serializedBatch, "utf8");
        if (batchBytes > MAX_BATCH_JSON_BYTES) {
          return toolErr(
            `desktop_batch payload (${batchBytes} bytes) exceeds the ${MAX_BATCH_JSON_BYTES}-byte safe argv limit. Split into smaller batches or use single-step \`desktop_act\` (which pipes text over stdin).`,
          );
        }

        const cliArgs = ["batch", serializedBatch];
        if (parsed.data.stopOnError !== false) cliArgs.push("--stop-on-error");
        const timeoutMs = parsed.data.timeoutMs ?? 60_000;
        cliArgs.push("--timeout-ms", String(timeoutMs));

        // Never replay an entire batch with `--headed` on POLICY_DENIED: earlier steps may already have executed,
        // and replaying would duplicate side effects and escalate unrelated steps. Direct the model to `desktop_act`.
        const env = await this.backend.runCommand<unknown>(cliArgs, {
          sessionId: execCtx.sessionId,
          agentId: execCtx.sessionId,
          headed: false,
          timeoutMs: timeoutMs + 5_000,
          signal: execCtx.signal,
        });
        if (!env.ok) {
          const isPolicyDenied = env.error?.code === "HEADED_DENIED" || env.error?.code === "POLICY_DENIED";
          const hint = isPolicyDenied
            ? "\nHint: `desktop_batch` does not replay batches with `--headed` because earlier steps may already have run. Re-snapshot if needed and execute the single step requiring physical input via `desktop_act`."
            : env.error?.suggestion
              ? `\nHint: ${env.error.suggestion}`
              : "";
          return toolErr(
            `desktop_batch failed (${env.error?.code ?? "ERROR"}): ${env.error?.message ?? "unknown"}${hint}`,
            isPolicyDenied ? "denied" : "error",
          );
        }
        return {
          content: [{ type: "text", text: truncateJson(env.data ?? { ok: true }) }],
          isError: false,
        };
      },
    };

    const desktopScreenshot: ToolDefinition = {
      name: "desktop_screenshot",
      description:
        "Capture a PNG screenshot of a target desktop app, window, or display as a visual fallback when accessibility refs are insufficient (e.g. canvas/custom widgets). Automatically stages the image in `ctx.resources`.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          app: { type: "string", description: "Target application name." },
          windowId: { type: "string", description: "Target window ID / HWND." },
          display: { type: "number", description: "Optional display index." },
        },
      },
      category: "read",
      concurrency: "shared",
      describeTarget: (args) => {
        const hasApp = typeof args.app === "string" && args.app.trim() !== "";
        const hasWindow = typeof args.windowId === "string" && args.windowId.trim() !== "";
        const isFullscreen = !hasApp && !hasWindow;
        return {
          kind: "meta",
          readOnly: !isFullscreen,
          ...(isFullscreen
            ? {
                forceAsk: true,
                forceAskReason:
                  "Full-display screenshot may capture sensitive windows (password managers, credentials, or Sokami itself) outside any bound target window",
              }
            : {}),
          summary: isFullscreen
            ? `Desktop screenshot display${args.display !== undefined ? ` ${String(args.display)}` : ""}`
            : `Desktop screenshot ${String(hasApp ? args.app : args.windowId)}`,
        };
      },
      execute: async (rawArgs, execCtx) => {
        if (!this.getSessionGrant(execCtx.sessionId).granted) {
          return toolErr("Computer Use is not enabled for this session.", "denied");
        }
        const parsed = screenshotArgsSchema.safeParse(rawArgs);
        if (!parsed.success) return toolErr(`Invalid desktop_screenshot arguments: ${parsed.error.message}`);
        const d = parsed.data;

        const block = await this.assertTargetAllowed({ app: d.app, hwnd: d.windowId });
        if (block !== null) return toolErr(block, "denied");
        if (d.display !== undefined && (d.app !== undefined || d.windowId !== undefined)) {
          return toolErr("desktop_screenshot cannot combine `display` with `app` or `windowId`.");
        }

        const tmpDir = join(this.deps.dataDir, "computer-use", "tmp");
        await mkdir(tmpDir, { recursive: true });
        const outPath = join(tmpDir, `shot-${randomUUID()}.png`);
        const cliArgs = ["screenshot"];
        if (d.app !== undefined) cliArgs.push("--app", d.app);
        if (d.windowId !== undefined) cliArgs.push("--window-id", d.windowId);
        if (d.display !== undefined) cliArgs.push("--screen", String(d.display));
        cliArgs.push(outPath);

        try {
          const env = await this.backend.runCommand<Record<string, unknown>>(cliArgs, {
            sessionId: execCtx.sessionId,
            timeoutMs: 15_000,
            signal: execCtx.signal,
          });
          if (!env.ok) {
            return toolErr(
              `desktop_screenshot failed (${env.error?.code ?? "ERROR"}): ${env.error?.message ?? "unknown"}`,
            );
          }
          const observed = extractTargetFromData(env.data);
          const postBlock = await this.assertTargetAllowed({
            app: observed.app ?? d.app,
            windowTitle: observed.windowTitle,
            pid: observed.pid,
            hwnd: observed.hwnd ?? d.windowId,
          });
          if (postBlock !== null) return toolErr(postBlock, "denied");

          let rawBytes: Buffer;
          if (typeof env.data?.data === "string") {
            rawBytes = Buffer.from(env.data.data, "base64");
          } else if (typeof env.data?.base64 === "string") {
            rawBytes = Buffer.from(env.data.base64, "base64");
          } else {
            rawBytes = await readFile(outPath);
          }

          const pngDims = readPngDimensions(rawBytes);
          const dataOrigW =
            typeof env.data?.width === "number" && Number.isFinite(env.data.width) && env.data.width > 0
              ? Math.round(env.data.width)
              : undefined;
          const dataOrigH =
            typeof env.data?.height === "number" && Number.isFinite(env.data.height) && env.data.height > 0
              ? Math.round(env.data.height)
              : undefined;
          const shotScope = {
            ...(observed.hwnd !== undefined || d.windowId !== undefined
              ? { windowId: observed.hwnd ?? d.windowId }
              : {}),
            ...(observed.app !== undefined || d.app !== undefined ? { app: observed.app ?? d.app } : {}),
          };

          const resSvc = this.deps.getResources();
          if (resSvc !== undefined) {
            const saved = await resSvc.createFromBuffer({
              data: rawBytes,
              kind: "image",
              mimeType: "image/png",
              filename: `desktop-${Date.now()}.png`,
              sessionId: execCtx.sessionId,
            });
            const origW = dataOrigW ?? pngDims?.width ?? saved.width ?? 0;
            const origH = dataOrigH ?? pngDims?.height ?? saved.height ?? 0;
            if (!execCtx.modelSupportsImages) {
              return {
                content: [
                  {
                    type: "text",
                    text: `Captured desktop screenshot (${rawBytes.byteLength} bytes, resource ${saved.id}). The active model does not accept image inputs.`,
                  },
                ],
                isError: false,
                resourceIds: [saved.id],
                details: { resourceId: saved.id, bytes: rawBytes.byteLength },
              };
            }
            const variant = await resSvc.ensureImageVariant(saved.id, {
              maxDimension: MODEL_IMAGE_MAX_DIMENSION,
              maxBytes: MODEL_IMAGE_MAX_BYTES,
            });
            const effectiveOrigW = origW > 0 ? origW : variant.width;
            const effectiveOrigH = origH > 0 ? origH : variant.height;
            this.rememberScreenshotGeometry(execCtx.sessionId, shotScope, {
              origW: effectiveOrigW,
              origH: effectiveOrigH,
              scaledW: variant.width,
              scaledH: variant.height,
              capturedAt: Date.now(),
            });
            const wasScaled = effectiveOrigW !== variant.width || effectiveOrigH !== variant.height;
            const scaleNote = wasScaled
              ? ` scaled from ${effectiveOrigW}x${effectiveOrigH}; image coordinates are automatically mapped to physical pixels`
              : "";
            const parts: ModelContentPart[] = [
              {
                type: "text",
                text: `Captured desktop screenshot (${variant.width}x${variant.height}${scaleNote}, ${variant.mimeType}, resource ${saved.id}).`,
              },
              {
                type: "image",
                mimeType: variant.mimeType,
                data: Buffer.from(variant.buffer).toString("base64"),
              },
            ];
            return {
              content: parts,
              isError: false,
              resourceIds: [saved.id],
              details: {
                resourceId: saved.id,
                width: variant.width,
                height: variant.height,
                originalWidth: effectiveOrigW,
                originalHeight: effectiveOrigH,
              },
            };
          }

          if ((dataOrigW ?? pngDims?.width) !== undefined && (dataOrigH ?? pngDims?.height) !== undefined) {
            const w = dataOrigW ?? pngDims?.width ?? 0;
            const h = dataOrigH ?? pngDims?.height ?? 0;
            this.rememberScreenshotGeometry(execCtx.sessionId, shotScope, {
              origW: w,
              origH: h,
              scaledW: w,
              scaledH: h,
              capturedAt: Date.now(),
            });
          }

          const fallbackParts: ModelContentPart[] = [
            { type: "text", text: `Captured desktop screenshot (${rawBytes.byteLength} bytes).` },
            ...(execCtx.modelSupportsImages
              ? [{ type: "image" as const, mimeType: "image/png", data: rawBytes.toString("base64") }]
              : []),
          ];
          return { content: fallbackParts, isError: false };
        } finally {
          await rm(outPath, { force: true }).catch(() => {});
        }
      },
    };

    return [desktopApps, desktopSnapshot, desktopAct, desktopBatch, desktopScreenshot];
  }
}

export function throwComputerUseError(code: ComputerUseErrorCode, message: string): never {
  throw new SokamiError(code, message);
}
