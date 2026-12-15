// HooksService (`ctx.hooks`): manages global/project configs, Trust-by-Digest gate, 200-run audit buffer, and event dispatch.

import { type Context, Service } from "@deepseek-ai/cordis";
import { type JsonObject, type ProjectId, type SessionId, SokamiError } from "@sokami/contracts";
import type { ProjectService } from "@sokami/host-projects";
import type { RpcService } from "@sokami/host-rpc";
import type { SandboxService } from "@sokami/host-sandbox";
import type { SettingsService } from "@sokami/host-settings";
import type { StorageService } from "@sokami/host-storage";
import type { ToolPreGuardDecision } from "@sokami/host-tools";
import type { ProcessTreeGuard } from "@sokami/process-tree";
import {
  computeHooksDigest,
  globalHooksPath,
  matchesHookTarget,
  parseHooksFile,
  projectClaudeSettingsPath,
  projectSokamiHooksPath,
  writeGlobalHooksFile,
} from "./config.ts";
import {
  HookErrorCode,
  type HookEventName,
  type HookRule,
  type HookRunRecord,
  HookSettingsKey,
  type HookSource,
  type HookSourceGroup,
} from "./protocol.ts";
import { type HookExecutionPayload, runHookCommand } from "./runner.ts";

const MAX_AUDIT_RUNS = 200;
const GLOBAL_TRUST_PROJECT_KEY = "__global__";

export interface HooksServiceDeps {
  storage: StorageService;
  getDataDir: () => string | undefined;
  getProjects: () => Pick<ProjectService, "get"> | undefined;
  getSettings: () => Pick<SettingsService, "get" | "set"> | undefined;
  getSandbox?: () => Pick<SandboxService, "prepareProcessExecution" | "getMode"> | undefined;
  getRpc: () => Pick<RpcService, "notifyOrigin"> | undefined;
  warn: (message: string, fields: Record<string, unknown>) => void;
}

export class HooksService extends Service {
  private readonly deps: HooksServiceDeps;
  private readonly recentRunsBuf: HookRunRecord[] = [];
  private readonly activeGuards = new Set<ProcessTreeGuard>();
  private revision = 0;

  private readonly stmtGetTrust;
  private readonly stmtUpsertTrust;
  private readonly stmtDeleteTrust;
  private readonly stmtDeleteProjectTrust;

  constructor(ctx: Context, deps: HooksServiceDeps) {
    super(ctx, "hooks");
    this.deps = deps;
    this.stmtGetTrust = deps.storage.prepare(
      "SELECT config_digest FROM hooks_project_trust WHERE project_id = ? AND source = ?",
    );
    this.stmtUpsertTrust = deps.storage.prepare(
      "INSERT INTO hooks_project_trust (project_id, source, config_digest, trusted_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(project_id, source) DO UPDATE SET config_digest = excluded.config_digest, trusted_at = excluded.trusted_at",
    );
    this.stmtDeleteTrust = deps.storage.prepare("DELETE FROM hooks_project_trust WHERE project_id = ? AND source = ?");
    this.stmtDeleteProjectTrust = deps.storage.prepare("DELETE FROM hooks_project_trust WHERE project_id = ?");
  }

  private notifyUpdated(): void {
    this.revision += 1;
    this.deps.getRpc()?.notifyOrigin("local", "hooks/updated", { revision: this.revision });
  }

  private recordRun(record: HookRunRecord): void {
    this.recentRunsBuf.unshift(record);
    if (this.recentRunsBuf.length > MAX_AUDIT_RUNS) {
      this.recentRunsBuf.length = MAX_AUDIT_RUNS;
    }
    this.deps.getRpc()?.notifyOrigin("local", "hooks/runCompleted", { run: record });
  }

  isEnabled(): boolean {
    return this.deps.getSettings()?.get(HookSettingsKey.enabled) !== false;
  }

  isCompatClaudeEnabled(): boolean {
    return this.deps.getSettings()?.get(HookSettingsKey.compatClaudeSettings) !== false;
  }

  private isSourceTrusted(projectId: ProjectId, source: "project_sokami" | "project_claude", digest: string): boolean {
    const row = this.stmtGetTrust.get(projectId, source) as { config_digest?: unknown } | undefined;
    return typeof row?.config_digest === "string" && row.config_digest === digest;
  }

  private isGlobalTrusted(digest: string): boolean {
    const row = this.stmtGetTrust.get(GLOBAL_TRUST_PROJECT_KEY, "global") as { config_digest?: unknown } | undefined;
    return typeof row?.config_digest === "string" && row.config_digest === digest;
  }

  private resolveProjectDir(projectId?: ProjectId | null): string | undefined {
    if (projectId === undefined || projectId === null) return undefined;
    const proj = this.deps.getProjects()?.get(projectId);
    return proj !== undefined && !("removedAt" in proj) ? proj.path : undefined;
  }

  listGroups(projectId?: ProjectId | null): {
    enabled: boolean;
    compatClaudeSettings: boolean;
    groups: HookSourceGroup[];
  } {
    const enabled = this.isEnabled();
    const compatClaudeSettings = this.isCompatClaudeEnabled();
    const groups: HookSourceGroup[] = [];

    const dataDir = this.deps.getDataDir();
    if (dataDir !== undefined && dataDir !== "") {
      const filePath = globalHooksPath(dataDir);
      const parsed = parseHooksFile(filePath);
      const globalDigest = computeHooksDigest(parsed.rules, dataDir);
      groups.push({
        source: "global",
        filePath,
        exists: parsed.exists,
        trusted: parsed.rules.length === 0 || this.isGlobalTrusted(globalDigest),
        digest: globalDigest,
        rules: parsed.rules,
      });
    }

    const projectDir = this.resolveProjectDir(projectId);
    if (projectId !== undefined && projectId !== null && projectDir !== undefined) {
      const sokamiFile = projectSokamiHooksPath(projectDir);
      const sokamiParsed = parseHooksFile(sokamiFile);
      const sokamiDigest = computeHooksDigest(sokamiParsed.rules, projectDir);
      groups.push({
        source: "project_sokami",
        filePath: sokamiFile,
        exists: sokamiParsed.exists,
        trusted: sokamiParsed.rules.length === 0 || this.isSourceTrusted(projectId, "project_sokami", sokamiDigest),
        digest: sokamiDigest,
        rules: sokamiParsed.rules,
      });

      if (compatClaudeSettings) {
        const claudeFile = projectClaudeSettingsPath(projectDir);
        const claudeParsed = parseHooksFile(claudeFile);
        if (claudeParsed.rules.length > 0) {
          const claudeDigest = computeHooksDigest(claudeParsed.rules, projectDir);
          groups.push({
            source: "project_claude",
            filePath: claudeFile,
            exists: claudeParsed.exists,
            trusted: this.isSourceTrusted(projectId, "project_claude", claudeDigest),
            digest: claudeDigest,
            rules: claudeParsed.rules,
          });
        }
      }
    }

    return { enabled, compatClaudeSettings, groups };
  }

  saveGlobalRules(rules: readonly HookRule[]): HookRule[] {
    const dataDir = this.deps.getDataDir();
    if (dataDir === undefined || dataDir === "") {
      throw new SokamiError(HookErrorCode.invalidConfig, "Host data directory is unavailable");
    }
    const saved = writeGlobalHooksFile(globalHooksPath(dataDir), rules);
    if (saved.length > 0) {
      this.stmtUpsertTrust.run(GLOBAL_TRUST_PROJECT_KEY, "global", computeHooksDigest(saved, dataDir), Date.now());
    } else {
      this.stmtDeleteTrust.run(GLOBAL_TRUST_PROJECT_KEY, "global");
    }
    this.notifyUpdated();
    return saved;
  }

  trustGlobal(digest: string): void {
    const listed = this.listGroups(null);
    const group = listed.groups.find((g) => g.source === "global");
    if (group === undefined) {
      throw new SokamiError(HookErrorCode.invalidConfig, "Global hooks configuration is unavailable");
    }
    if (group.digest !== digest) {
      throw new SokamiError(
        HookErrorCode.untrusted,
        "Global hooks configuration changed since inspection; refresh and re-verify before trusting",
      );
    }
    this.stmtUpsertTrust.run(GLOBAL_TRUST_PROJECT_KEY, "global", digest, Date.now());
    this.notifyUpdated();
  }

  revokeGlobalTrust(): void {
    this.stmtDeleteTrust.run(GLOBAL_TRUST_PROJECT_KEY, "global");
    this.notifyUpdated();
  }

  trustProject(projectId: ProjectId, source: "project_sokami" | "project_claude", digest: string): void {
    const listed = this.listGroups(projectId);
    const group = listed.groups.find((g) => g.source === source);
    if (group === undefined) {
      throw new SokamiError(HookErrorCode.projectNotFound, `Hook source "${source}" not found for project`);
    }
    if (group.digest !== digest) {
      throw new SokamiError(
        HookErrorCode.untrusted,
        "Project hooks configuration changed since inspection; refresh and re-verify before trusting",
      );
    }
    this.stmtUpsertTrust.run(projectId, source, digest, Date.now());
    this.notifyUpdated();
  }

  revokeProjectTrust(projectId: ProjectId, source: "project_sokami" | "project_claude"): void {
    this.stmtDeleteTrust.run(projectId, source);
    this.notifyUpdated();
  }

  deleteProjectTrust(projectId: ProjectId): void {
    this.stmtDeleteProjectTrust.run(projectId);
  }

  recentRuns(limit = 50): HookRunRecord[] {
    const bounded = Math.max(1, Math.min(MAX_AUDIT_RUNS, limit));
    return this.recentRunsBuf.slice(0, bounded);
  }

  /** Terminates all in-flight sync and async hook processes on plugin unload / Host shutdown. */
  dispose(): void {
    for (const guard of [...this.activeGuards]) {
      this.activeGuards.delete(guard);
      try {
        guard.terminate();
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  async testRun(input: {
    rule: HookRule;
    source?: HookSource;
    projectId?: ProjectId | null;
    sampleToolName?: string;
    sampleInput?: Record<string, unknown>;
  }): Promise<HookRunRecord> {
    const { groups } = this.listGroups(input.projectId);
    let resolvedSource: HookSource = input.source ?? "global";

    if (resolvedSource === "project_sokami" || resolvedSource === "project_claude") {
      const group = groups.find((g) => g.source === resolvedSource);
      if (group === undefined || !group.trusted) {
        throw new SokamiError(
          HookErrorCode.untrusted,
          `Project hooks source "${resolvedSource}" is not trusted; trust it before running test hooks`,
        );
      }
      const existsInGroup = group.rules.some((r) => r.event === input.rule.event && r.command === input.rule.command);
      if (!existsInGroup) {
        throw new SokamiError(
          HookErrorCode.untrusted,
          `Rule is not part of the trusted "${resolvedSource}" configuration`,
        );
      }
    } else if (input.source === "global") {
      const globalGroup = groups.find((g) => g.source === "global");
      if (globalGroup !== undefined && globalGroup.rules.length > 0 && !globalGroup.trusted) {
        throw new SokamiError(
          HookErrorCode.untrusted,
          "Global hooks configuration has changed on disk and is not trusted; verify and trust it before running test hooks",
        );
      }
    } else if (input.source === undefined) {
      const globalGroup = groups.find((g) => g.source === "global");
      const inGlobal = globalGroup?.rules.some((r) => r.event === input.rule.event && r.command === input.rule.command);
      if (inGlobal && globalGroup !== undefined && !globalGroup.trusted) {
        throw new SokamiError(
          HookErrorCode.untrusted,
          "Global hooks configuration has changed on disk and is not trusted; verify and trust it before running test hooks",
        );
      }
      if (!inGlobal) {
        const projMatch = groups.find(
          (g) =>
            g.source !== "global" &&
            g.rules.some((r) => r.event === input.rule.event && r.command === input.rule.command),
        );
        if (projMatch !== undefined) {
          if (!projMatch.trusted) {
            throw new SokamiError(
              HookErrorCode.untrusted,
              `Project hooks source "${projMatch.source}" is not trusted; trust it before running test hooks`,
            );
          }
          resolvedSource = projMatch.source;
        }
      }
    }

    const projectDir = this.resolveProjectDir(input.projectId);
    const defaultPayloadForEvent = (event: HookEventName): HookExecutionPayload => {
      const base = {
        event,
        ...(projectDir === undefined ? {} : { cwd: projectDir, projectDir }),
      };
      const toolName = input.sampleToolName ?? "shell";
      const toolInput = (input.sampleInput ?? { command: "echo hello" }) as JsonObject;
      switch (event) {
        case "PreToolUse":
          return { ...base, toolName, toolInput };
        case "PostToolUse":
          return { ...base, toolName, toolInput, toolResult: { isError: false, textPreview: "hello" } };
        case "PostToolUseFailure":
          return { ...base, toolName, toolInput, toolResult: { isError: true, textPreview: "command failed" } };
        case "UserPromptSubmit":
          return { ...base, prompt: "Sample user prompt for hook test" };
        case "Stop":
          return { ...base, stopHookActive: false };
        case "SessionStart":
          return { ...base, trigger: "startup" };
        case "PreCompact":
          return { ...base, trigger: "manual" };
        case "PermissionRequest":
          return {
            ...base,
            toolName,
            approval: {
              toolName,
              summary: `Run ${toolName}`,
              riskLevel: "low",
              reason: "Sample approval request for hook test",
            },
          };
      }
    };
    const sandbox = this.deps.getSandbox?.();
    const res = await runHookCommand({
      rule: { ...input.rule, async: false },
      source: resolvedSource,
      payload: defaultPayloadForEvent(input.rule.event),
      activeGuards: this.activeGuards,
      ...(sandbox === undefined ? {} : { sandbox }),
      warn: this.deps.warn,
    });
    this.recordRun(res.record);
    return res.record;
  }

  /** Collects all enabled, trusted, deduplicated rules matching `(event, subject)` across global + project layers. */
  private collectMatchingRules(
    event: HookEventName,
    projectId: ProjectId | null | undefined,
    subject?: string,
  ): Array<{ source: HookSource; rule: HookRule }> {
    if (!this.isEnabled()) return [];
    const { groups } = this.listGroups(projectId);
    const out: Array<{ source: HookSource; rule: HookRule }> = [];
    const byKey = new Map<string, number>();

    for (const group of groups) {
      if (!group.trusted) continue;
      for (const rule of group.rules) {
        if (rule.enabled === false || rule.event !== event) continue;
        if (!matchesHookTarget(rule.matcher, subject)) continue;
        const dedupeKey = `${group.source}:${rule.event}:${rule.command}`;
        const prevIdx = byKey.get(dedupeKey);
        if (prevIdx !== undefined) {
          // Preserve stricter semantics (`failClosed: true` and synchronous execution) when merging duplicate commands.
          const prev = out[prevIdx];
          if (prev !== undefined) {
            out[prevIdx] = {
              source: prev.source,
              rule: {
                ...prev.rule,
                ...(prev.rule.failClosed === true || rule.failClosed === true ? { failClosed: true } : {}),
                ...(prev.rule.async === true && rule.async === true ? { async: true } : { async: false }),
              },
            };
          }
          continue;
        }
        byKey.set(dedupeKey, out.length);
        out.push({ source: group.source, rule });
      }
    }
    return out;
  }

  async runPreToolUse(input: {
    sessionId: SessionId;
    projectId: ProjectId | null;
    cwd: string;
    permissionMode?: string;
    toolName: string;
    args: JsonObject;
    signal: AbortSignal;
  }): Promise<ToolPreGuardDecision | undefined> {
    const matched = this.collectMatchingRules("PreToolUse", input.projectId, input.toolName);
    if (matched.length === 0) return undefined;

    const projectDir = this.resolveProjectDir(input.projectId);
    let currentArgs = input.args;
    let argsChanged = false;
    let forceAsk = false;
    let askReason: string | undefined;
    const extraContexts: string[] = [];

    for (const { source, rule } of matched) {
      const res = await this.execRule(
        source,
        rule,
        {
          event: "PreToolUse",
          sessionId: input.sessionId,
          cwd: input.cwd,
          ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
          ...(projectDir === undefined ? {} : { projectDir }),
          toolName: input.toolName,
          toolInput: currentArgs,
        },
        extraContexts,
        input.signal,
      );
      if (res.blocked) {
        return {
          decision: "deny",
          reason: res.output.reason ?? `Blocked by PreToolUse hook (${rule.command})`,
          ...(extraContexts.length > 0 ? { additionalContext: extraContexts.join("\n\n") } : {}),
          source: "hook:PreToolUse",
        };
      }
      if (res.output.updatedInput !== undefined) {
        currentArgs = res.output.updatedInput;
        argsChanged = true;
      }
      if (res.output.decision === "ask") {
        forceAsk = true;
        if (res.output.reason !== undefined) askReason = res.output.reason;
      }
    }

    if (forceAsk || argsChanged || extraContexts.length > 0) {
      return {
        decision: forceAsk ? "ask" : "allow",
        ...(forceAsk && askReason !== undefined ? { reason: askReason } : {}),
        ...(argsChanged ? { updatedArgs: currentArgs } : {}),
        ...(extraContexts.length > 0 ? { additionalContext: extraContexts.join("\n\n") } : {}),
        source: "hook:PreToolUse",
      };
    }
    return undefined;
  }

  private async execRule(
    source: HookSource,
    rule: HookRule,
    payload: HookExecutionPayload,
    contexts: string[],
    signal?: AbortSignal,
  ) {
    const sandbox = this.deps.getSandbox?.();
    const res = await runHookCommand({
      rule,
      source,
      payload,
      ...(signal === undefined ? {} : { signal }),
      activeGuards: this.activeGuards,
      ...(sandbox === undefined ? {} : { sandbox }),
      onAsyncCompleted: (rec) => this.recordRun(rec),
      warn: this.deps.warn,
    });
    this.recordRun(res.record);
    const extra = res.output.additionalContext?.trim();
    if (extra !== undefined && extra !== "") contexts.push(extra);
    return res;
  }

  async runPostToolUse(input: {
    event: "PostToolUse" | "PostToolUseFailure";
    sessionId: SessionId;
    projectId: ProjectId | null;
    cwd: string;
    permissionMode?: string;
    toolName: string;
    args: JsonObject;
    isError: boolean;
    textPreview: string;
    signal: AbortSignal;
  }): Promise<string | null> {
    const matched = this.collectMatchingRules(input.event, input.projectId, input.toolName);
    if (matched.length === 0) return null;

    const projectDir = this.resolveProjectDir(input.projectId);
    const contexts: string[] = [];
    const payload: HookExecutionPayload = {
      event: input.event,
      sessionId: input.sessionId,
      cwd: input.cwd,
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
      ...(projectDir === undefined ? {} : { projectDir }),
      toolName: input.toolName,
      toolInput: input.args,
      toolResult: { isError: input.isError, textPreview: input.textPreview.slice(0, 4000) },
    };
    for (const { source, rule } of matched) {
      await this.execRule(source, rule, payload, contexts, input.signal);
    }
    return contexts.length > 0 ? contexts.join("\n\n") : null;
  }

  async runUserPromptSubmit(input: {
    sessionId: SessionId;
    projectId: ProjectId | null;
    cwd: string;
    permissionMode?: string;
    text: string;
    signal?: AbortSignal;
  }): Promise<{ blockReason?: string; additionalContext?: string }> {
    const matched = this.collectMatchingRules("UserPromptSubmit", input.projectId);
    if (matched.length === 0) return {};

    const projectDir = this.resolveProjectDir(input.projectId);
    const contexts: string[] = [];
    const payload: HookExecutionPayload = {
      event: "UserPromptSubmit",
      sessionId: input.sessionId,
      cwd: input.cwd,
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
      ...(projectDir === undefined ? {} : { projectDir }),
      prompt: input.text,
    };
    for (const { source, rule } of matched) {
      const res = await this.execRule(source, rule, payload, contexts, input.signal);
      if (res.blocked) {
        return { blockReason: res.output.reason ?? `Prompt blocked by UserPromptSubmit hook (${rule.command})` };
      }
    }
    return contexts.length > 0 ? { additionalContext: contexts.join("\n\n") } : {};
  }

  async runStop(input: {
    sessionId: SessionId;
    projectId: ProjectId | null;
    cwd: string;
    permissionMode?: string;
    stopHookActive: boolean;
    signal?: AbortSignal;
  }): Promise<{ action: "allow"; additionalContext?: string } | { action: "continue"; reason: string }> {
    const matched = this.collectMatchingRules("Stop", input.projectId);
    if (matched.length === 0) return { action: "allow" };

    const projectDir = this.resolveProjectDir(input.projectId);
    const contexts: string[] = [];
    const payload: HookExecutionPayload = {
      event: "Stop",
      sessionId: input.sessionId,
      cwd: input.cwd,
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
      ...(projectDir === undefined ? {} : { projectDir }),
      stopHookActive: input.stopHookActive,
    };
    for (const { source, rule } of matched) {
      const res = await this.execRule(source, rule, payload, contexts, input.signal);
      if (input.signal?.aborted) return { action: "allow" };
      if (res.blocked && !input.stopHookActive) {
        const baseReason = res.output.reason ?? `Stop hook requested continuation (${rule.command})`;
        const combined =
          contexts.length > 0 && !contexts.every((c) => baseReason.includes(c))
            ? `${baseReason}\n\n${contexts.join("\n\n")}`
            : baseReason;
        return { action: "continue", reason: combined };
      }
    }
    return contexts.length > 0 ? { action: "allow", additionalContext: contexts.join("\n\n") } : { action: "allow" };
  }

  async runNotificationEvent(
    event: "SessionStart" | "PermissionRequest" | "PreCompact",
    payload: Omit<HookExecutionPayload, "event">,
    projectId: ProjectId | null,
    subject?: string,
    signal?: AbortSignal,
  ): Promise<{ additionalContext?: string }> {
    const matched = this.collectMatchingRules(event, projectId, subject);
    if (matched.length === 0) return {};
    const projectDir = this.resolveProjectDir(projectId);
    const contexts: string[] = [];
    const fullPayload: HookExecutionPayload = {
      ...payload,
      event,
      ...(projectDir === undefined ? {} : { projectDir }),
    };
    for (const { source, rule } of matched) {
      if (signal?.aborted) break;
      await this.execRule(source, rule, fullPayload, contexts, signal);
    }
    return contexts.length > 0 ? { additionalContext: contexts.join("\n\n") } : {};
  }
}
