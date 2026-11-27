// McpService (`ctx.mcp`): config layering, `.mcp.json` Trust-by-Digest, connection pool, deferred tool loading, and tools/resources/prompts.

import { type Context, Service } from "@deepseek-ai/cordis";
import { type CredentialId, isId, newId, type ProjectId, type SessionId, SokamiError } from "@sokami/contracts";
import type { CredentialsService } from "@sokami/host-credentials";
import type { ProjectService } from "@sokami/host-projects";
import type { ExternalReferenceEntry } from "@sokami/host-references/protocol";
import type { RpcService } from "@sokami/host-rpc";
import type { SettingsService } from "@sokami/host-settings";
import type { StorageService } from "@sokami/host-storage";
import type { ToolDefinition, ToolScopeContext } from "@sokami/host-tools";
import { z } from "zod";
import { McpConnection } from "./client-manager.ts";
import {
  computeServerTrustDigest,
  globalMcpConfigPath,
  projectMcpConfigPath,
  readMcpConfigFile,
  sanitizeMcpToolName,
  writeGlobalMcpConfigFile,
} from "./config.ts";
import { createMcpOAuthStore, type McpOAuthStore, SokamiMcpOAuthProvider } from "./oauth.ts";
import {
  McpErrorCode,
  type McpPromptInfo,
  type McpPromptMessage,
  type McpResourceInfo,
  type McpServerConfig,
  type McpServerSource,
  type McpServerState,
  McpSettingsKey,
  type McpToolInfo,
  type McpToolLoadingMode,
} from "./protocol.ts";

const DEFAULT_DEFER_THRESHOLD = 20;
const CATALOG_MAX_CHARS = 16_000;

interface ServerOverride {
  enabled?: boolean;
  toolLoading?: McpToolLoadingMode;
  disabledTools?: string[];
}

interface ResolvedServerEntry {
  key: string;
  source: McpServerSource;
  projectId: ProjectId | null;
  projectPath?: string;
  config: McpServerConfig;
  effectiveEnabled: boolean;
  effectiveToolLoading: McpToolLoadingMode;
  effectiveDisabledTools: Set<string>;
  digest: string;
  trusted: boolean;
}

export interface McpServiceDeps {
  storage: StorageService;
  getDataDir: () => string | undefined;
  getProjects: () => Pick<ProjectService, "get" | "list"> | undefined;
  getSettings: () => Pick<SettingsService, "get" | "set"> | undefined;
  getCredentials: () => Pick<CredentialsService, "get" | "set" | "delete"> | undefined;
  getRpc: () => Pick<RpcService, "notify"> | undefined;
  warn: (message: string, fields: Record<string, unknown>) => void;
}

const loadToolsArgsSchema = z.strictObject({
  query: z.string().max(200).optional(),
  server: z.string().max(128).optional(),
  tools: z.array(z.string().min(1).max(128)).max(50).optional(),
});

const listResourcesArgsSchema = z.strictObject({
  server: z.string().max(128).optional(),
});

const readResourceArgsSchema = z.strictObject({
  server: z.string().min(1).max(128),
  uri: z.string().min(1).max(2048),
});

export class McpService extends Service {
  private readonly deps: McpServiceDeps;
  private readonly oauthStore: McpOAuthStore;
  private readonly connections = new Map<string, McpConnection>();
  private readonly oauthProviders = new Map<string, SokamiMcpOAuthProvider>();
  private readonly oauthErrors = new Map<string, string>();
  private readonly keyLocks = new Map<string, Promise<void>>();
  private readonly sessionActivatedTools = new Map<SessionId, Set<string>>();
  private revision = 0;

  private readonly stmtGetTrust;
  private readonly stmtUpsertTrust;
  private readonly stmtDeleteTrust;
  private readonly stmtDeleteProjectTrust;
  private readonly stmtGetOverride;
  private readonly stmtUpsertOverride;
  private readonly stmtDeleteOverride;
  private readonly stmtDeleteOverridesByPrefix;
  private readonly stmtCheckSecretGrant;
  private readonly stmtInsertSecretGrant;
  private readonly stmtListSecretGrantsByServer;
  private readonly stmtDeleteSecretGrantsByServer;
  private readonly stmtListSecretGrantsByPrefix;
  private readonly stmtDeleteSecretGrantsByPrefix;

  constructor(ctx: Context, deps: McpServiceDeps) {
    super(ctx, "mcp");
    this.deps = deps;
    this.oauthStore = createMcpOAuthStore(deps.storage);

    this.stmtGetTrust = deps.storage.prepare(
      "SELECT config_digest FROM mcp_project_trust WHERE project_id = ? AND server_name = ?",
    );
    this.stmtUpsertTrust = deps.storage.prepare(
      "INSERT INTO mcp_project_trust (project_id, server_name, config_digest, trusted_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(project_id, server_name) DO UPDATE SET config_digest = excluded.config_digest, trusted_at = excluded.trusted_at",
    );
    this.stmtDeleteTrust = deps.storage.prepare(
      "DELETE FROM mcp_project_trust WHERE project_id = ? AND server_name = ?",
    );
    this.stmtDeleteProjectTrust = deps.storage.prepare("DELETE FROM mcp_project_trust WHERE project_id = ?");
    this.stmtGetOverride = deps.storage.prepare(
      "SELECT enabled, tool_loading, disabled_tools_json FROM mcp_server_overrides WHERE server_key = ?",
    );
    this.stmtUpsertOverride = deps.storage.prepare(
      "INSERT INTO mcp_server_overrides (server_key, enabled, tool_loading, disabled_tools_json, updated_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(server_key) DO UPDATE SET enabled = excluded.enabled, tool_loading = excluded.tool_loading, " +
        "disabled_tools_json = excluded.disabled_tools_json, updated_at = excluded.updated_at",
    );
    this.stmtDeleteOverride = deps.storage.prepare("DELETE FROM mcp_server_overrides WHERE server_key = ?");
    this.stmtDeleteOverridesByPrefix = deps.storage.prepare("DELETE FROM mcp_server_overrides WHERE server_key LIKE ?");
    this.stmtCheckSecretGrant = deps.storage.prepare(
      "SELECT 1 AS ok FROM mcp_secret_grants WHERE credential_id = ? AND server_key = ?",
    );
    this.stmtInsertSecretGrant = deps.storage.prepare(
      "INSERT OR REPLACE INTO mcp_secret_grants (credential_id, server_key, created_at) VALUES (?, ?, ?)",
    );
    this.stmtListSecretGrantsByServer = deps.storage.prepare(
      "SELECT credential_id FROM mcp_secret_grants WHERE server_key = ?",
    );
    this.stmtDeleteSecretGrantsByServer = deps.storage.prepare("DELETE FROM mcp_secret_grants WHERE server_key = ?");
    this.stmtListSecretGrantsByPrefix = deps.storage.prepare(
      "SELECT credential_id FROM mcp_secret_grants WHERE server_key LIKE ?",
    );
    this.stmtDeleteSecretGrantsByPrefix = deps.storage.prepare("DELETE FROM mcp_secret_grants WHERE server_key LIKE ?");
  }

  /** Serializes connect/disconnect/reconnect operations per `serverKey` so concurrent callers never leak processes. */
  private async withServerLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = this.keyLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.catch(() => {}).then(() => gate);
    this.keyLocks.set(key, tail);
    await prev.catch(() => {});
    try {
      return await task();
    } finally {
      release();
      if (this.keyLocks.get(key) === tail) {
        this.keyLocks.delete(key);
      }
    }
  }

  /** Checks whether `credentialId` is explicitly granted to `serverKey` for `${secret:...}` template resolution. */
  isSecretAuthorized(serverKey: string, credentialId: CredentialId): boolean {
    const row = this.stmtCheckSecretGrant.get(credentialId, serverKey) as { ok?: unknown } | undefined;
    return row?.ok === 1;
  }

  /** Encrypts a secret in `@sokami/host-credentials` and grants access exclusively to `serverKey`. */
  async storeServerSecret(serverKey: string, secret: string): Promise<CredentialId> {
    const creds = this.deps.getCredentials();
    if (creds === undefined) {
      throw new SokamiError(McpErrorCode.invalidConfig, "Credential vault is unavailable");
    }
    const id = newId("crd", Date.now());
    await creds.set(id, secret);
    this.stmtInsertSecretGrant.run(id, serverKey, Date.now());
    return id;
  }

  private notifyUpdated(): void {
    this.revision += 1;
    this.deps.getRpc()?.notify("mcp/updated", { revision: this.revision });
  }

  getDeferThreshold(): number {
    const val = this.deps.getSettings()?.get(McpSettingsKey.deferThreshold);
    return typeof val === "number" && Number.isInteger(val) && val >= 0 ? val : DEFAULT_DEFER_THRESHOLD;
  }

  private getGlobalFilePath(): string | null {
    const dir = this.deps.getDataDir();
    return dir !== undefined && dir !== "" ? globalMcpConfigPath(dir) : null;
  }

  private readGlobalConfigs(): McpServerConfig[] {
    const file = this.getGlobalFilePath();
    return file === null ? [] : readMcpConfigFile(file);
  }

  private getOverride(serverKey: string): ServerOverride {
    const row = this.stmtGetOverride.get(serverKey) as
      | { enabled?: number | null; tool_loading?: string | null; disabled_tools_json?: string | null }
      | undefined;
    if (row === undefined) return {};
    const out: ServerOverride = {};
    if (typeof row.enabled === "number") out.enabled = row.enabled !== 0;
    if (row.tool_loading === "auto" || row.tool_loading === "eager" || row.tool_loading === "deferred") {
      out.toolLoading = row.tool_loading;
    }
    if (typeof row.disabled_tools_json === "string") {
      try {
        const parsed = JSON.parse(row.disabled_tools_json) as unknown;
        if (Array.isArray(parsed)) {
          out.disabledTools = parsed.filter((v): v is string => typeof v === "string");
        }
      } catch {
        // Ignore corrupt JSON.
      }
    }
    return out;
  }

  private saveOverride(serverKey: string, next: ServerOverride): void {
    this.stmtUpsertOverride.run(
      serverKey,
      next.enabled === undefined ? null : next.enabled ? 1 : 0,
      next.toolLoading ?? null,
      next.disabledTools === undefined ? null : JSON.stringify(next.disabledTools),
      Date.now(),
    );
  }

  private isProjectServerTrusted(projectId: ProjectId, serverName: string, digest: string): boolean {
    const row = this.stmtGetTrust.get(projectId, serverName) as { config_digest?: unknown } | undefined;
    return typeof row?.config_digest === "string" && row.config_digest === digest;
  }

  private resolveEntries(projectId?: ProjectId | null): ResolvedServerEntry[] {
    const out: ResolvedServerEntry[] = [];

    for (const cfg of this.readGlobalConfigs()) {
      const key = `global:${cfg.name}`;
      const ov = this.getOverride(key);
      const effectiveEnabled = ov.enabled ?? cfg.enabled !== false;
      const effectiveToolLoading = ov.toolLoading ?? cfg.toolLoading ?? "auto";
      const effectiveDisabledTools = new Set<string>(ov.disabledTools ?? cfg.disabledTools ?? []);
      out.push({
        key,
        source: "global",
        projectId: null,
        config: cfg,
        effectiveEnabled,
        effectiveToolLoading,
        effectiveDisabledTools,
        digest: computeServerTrustDigest(cfg),
        trusted: true,
      });
    }

    if (projectId !== undefined && projectId !== null) {
      const proj = this.deps.getProjects()?.get(projectId);
      if (proj !== undefined && !("removedAt" in proj)) {
        const projConfigs = readMcpConfigFile(projectMcpConfigPath(proj.path));
        for (const cfg of projConfigs) {
          const key = `project:${projectId}:${cfg.name}`;
          const ov = this.getOverride(key);
          const digest = computeServerTrustDigest(cfg);
          const trusted = this.isProjectServerTrusted(projectId, cfg.name, digest);
          const effectiveEnabled = ov.enabled ?? cfg.enabled !== false;
          const effectiveToolLoading = ov.toolLoading ?? cfg.toolLoading ?? "auto";
          const effectiveDisabledTools = new Set<string>(ov.disabledTools ?? cfg.disabledTools ?? []);
          out.push({
            key,
            source: "project",
            projectId,
            projectPath: proj.path,
            config: cfg,
            effectiveEnabled,
            effectiveToolLoading,
            effectiveDisabledTools,
            digest,
            trusted,
          });
        }
      }
    }

    return out;
  }

  private getOrCreateOAuthProvider(entry: ResolvedServerEntry): SokamiMcpOAuthProvider | undefined {
    if (entry.config.transport !== "http") return undefined;
    let provider = this.oauthProviders.get(entry.key);
    if (provider === undefined) {
      provider = new SokamiMcpOAuthProvider({
        serverKey: entry.key,
        serverName: entry.config.name,
        oauthStore: this.oauthStore,
        getCredentials: this.deps.getCredentials,
        ...(entry.config.oauth?.scopes === undefined ? {} : { scopes: entry.config.oauth.scopes }),
        ...(entry.config.oauth?.clientId === undefined ? {} : { staticClientId: entry.config.oauth.clientId }),
      });
      this.oauthProviders.set(entry.key, provider);
    }
    return provider;
  }

  /** Connects all enabled & trusted servers for the given scope and disconnects removed/disabled/untrusted ones. */
  async ensureConnectedForScope(projectId?: ProjectId | null): Promise<void> {
    const entries = this.resolveEntries(projectId);
    const activeKeys = new Set<string>(entries.map((e) => e.key));
    const tasks: Promise<void>[] = [];

    // 1. Disconnect any live server removed from global `mcp.json` or this project's `.mcp.json`.
    const projectPrefix = projectId !== undefined && projectId !== null ? `project:${projectId}:` : null;
    for (const key of [...this.connections.keys()]) {
      const inScope = key.startsWith("global:") || (projectPrefix !== null && key.startsWith(projectPrefix));
      if (!inScope || activeKeys.has(key)) continue;
      tasks.push(
        this.withServerLock(key, async () => {
          const stale = this.connections.get(key);
          if (stale !== undefined) {
            this.connections.delete(key);
            await stale.disconnect();
          }
        }),
      );
    }

    // 2. Reconcile active entries under per-serverKey single-flight lock.
    for (const entry of entries) {
      tasks.push(
        this.withServerLock(entry.key, async () => {
          const existing = this.connections.get(entry.key);

          // Disconnect immediately if disabled or untrusted!
          if (!entry.effectiveEnabled || !entry.trusted) {
            if (existing !== undefined) {
              this.connections.delete(entry.key);
              await existing.disconnect();
            }
            return;
          }

          const existingDigest = existing !== undefined ? computeServerTrustDigest(existing.config) : null;
          if (existing !== undefined && existingDigest === entry.digest && existing.status === "connected") {
            return;
          }

          // Always cleanly disconnect any existing non-connected/stale connection before replacing!
          if (existing !== undefined) {
            this.connections.delete(entry.key);
            await existing.disconnect();
          }

          const oauthProvider = this.getOrCreateOAuthProvider(entry);
          const conn = new McpConnection({
            serverKey: entry.key,
            config: entry.config,
            ...(oauthProvider === undefined ? {} : { oauthProvider }),
            callbacks: {
              getCredentials: this.deps.getCredentials,
              isSecretAuthorized: (sk, cid) => this.isSecretAuthorized(sk, cid),
              onCatalogChanged: () => this.notifyUpdated(),
              warn: this.deps.warn,
            },
          });
          this.connections.set(entry.key, conn);
          try {
            await conn.connect(entry.projectPath);
            this.oauthErrors.delete(entry.key);
          } catch {
            // Status & error recorded on `conn`; surfaced in UI.
          }
        }),
      );
    }

    await Promise.allSettled(tasks);
  }

  /** Computes exposed tool table across all entries in scope, respecting collision-free names and defer threshold. */
  private computeScopedCatalog(projectId?: ProjectId | null): {
    entries: ResolvedServerEntry[];
    toolsByKey: Map<string, McpToolInfo[]>;
    allEnabledTools: Array<{ entry: ResolvedServerEntry; conn: McpConnection; info: McpToolInfo; deferred: boolean }>;
    totalEnabledTools: number;
    deferThreshold: number;
  } {
    const entries = this.resolveEntries(projectId);
    const usedNames = new Set<string>();
    const toolsByKey = new Map<string, McpToolInfo[]>();
    const rawList: Array<{ entry: ResolvedServerEntry; conn: McpConnection; info: McpToolInfo }> = [];

    for (const entry of entries) {
      const conn = this.connections.get(entry.key);
      if (conn === undefined || conn.status !== "connected" || !entry.effectiveEnabled || !entry.trusted) {
        toolsByKey.set(entry.key, []);
        continue;
      }
      const infos = conn.buildToolInfos(entry.effectiveDisabledTools, (serverName, origName) => {
        const sanitized = sanitizeMcpToolName(serverName, origName, usedNames, entry.key);
        usedNames.add(sanitized);
        return sanitized;
      });
      toolsByKey.set(entry.key, infos);
      for (const info of infos) {
        if (info.enabled) {
          rawList.push({ entry, conn, info });
        }
      }
    }

    const deferThreshold = this.getDeferThreshold();
    const totalEnabledTools = rawList.length;
    const allEnabledTools = rawList.map((item) => {
      const mode = item.entry.effectiveToolLoading;
      const deferred = mode === "deferred" || (mode === "auto" && totalEnabledTools > deferThreshold);
      return { ...item, deferred };
    });

    return { entries, toolsByKey, allEnabledTools, totalEnabledTools, deferThreshold };
  }

  async listServers(projectId?: ProjectId | null): Promise<{
    servers: McpServerState[];
    deferThreshold: number;
    totalEnabledTools: number;
  }> {
    const { entries, toolsByKey, totalEnabledTools, deferThreshold } = this.computeScopedCatalog(projectId);
    const servers: McpServerState[] = [];
    for (const entry of entries) {
      const conn = this.connections.get(entry.key);
      const oauthProvider = this.getOrCreateOAuthProvider(entry);
      const oauthConnected = oauthProvider !== undefined ? await oauthProvider.hasStoredTokens() : false;
      const tools = toolsByKey.get(entry.key) ?? [];
      const effectiveDeferred =
        entry.effectiveToolLoading === "deferred" ||
        (entry.effectiveToolLoading === "auto" && totalEnabledTools > deferThreshold);

      const oauthError = this.oauthErrors.get(entry.key);
      const status = !entry.trusted
        ? "untrusted"
        : !entry.effectiveEnabled
          ? "disconnected"
          : (conn?.status ?? (oauthError !== undefined ? "auth_required" : "disconnected"));
      const errorText = conn?.error ?? oauthError;

      servers.push({
        key: entry.key,
        name: entry.config.name,
        source: entry.source,
        projectId: entry.projectId,
        config: {
          ...entry.config,
          enabled: entry.effectiveEnabled,
          toolLoading: entry.effectiveToolLoading,
          disabledTools: [...entry.effectiveDisabledTools],
        },
        status,
        trusted: entry.trusted,
        trustDigest: entry.digest,
        ...(errorText === undefined ? {} : { error: errorText }),
        toolLoading: entry.effectiveToolLoading,
        effectiveDeferred,
        tools,
        resourceCount: conn?.resources.length ?? 0,
        promptCount: conn?.prompts.length ?? 0,
        oauthConnected,
        lastUpdatedAt: conn?.lastUpdatedAt ?? Date.now(),
      });
    }
    return { servers, deferThreshold, totalEnabledTools };
  }

  async upsertGlobalServer(config: McpServerConfig): Promise<McpServerState> {
    const filePath = this.getGlobalFilePath();
    if (filePath === null) {
      throw new SokamiError(McpErrorCode.invalidConfig, "Host data directory is unavailable");
    }
    const trimmedName = config.name.trim();
    if (trimmedName === "") {
      throw new SokamiError(McpErrorCode.invalidConfig, "MCP server name cannot be empty");
    }
    if (config.transport === "stdio" && (config.command === undefined || config.command.trim() === "")) {
      throw new SokamiError(McpErrorCode.invalidConfig, "Stdio MCP server requires a command");
    }
    if (config.transport === "http" && (config.url === undefined || config.url.trim() === "")) {
      throw new SokamiError(McpErrorCode.invalidConfig, "HTTP MCP server requires a URL");
    }
    const normalized: McpServerConfig = { ...config, name: trimmedName };
    const existing = this.readGlobalConfigs().filter((c) => c.name !== trimmedName);
    existing.push(normalized);
    writeGlobalMcpConfigFile(filePath, existing);

    const key = `global:${trimmedName}`;
    this.stmtDeleteOverride.run(key);
    const oldConn = this.connections.get(key);
    if (oldConn !== undefined) {
      this.connections.delete(key);
      await oldConn.disconnect();
    }
    if (normalized.enabled !== false) {
      await this.ensureConnectedForScope(null);
    }
    this.notifyUpdated();
    const { servers } = await this.listServers(null);
    const created = servers.find((s) => s.key === key);
    if (created === undefined) {
      throw new SokamiError(McpErrorCode.notFound, `Failed to load saved server "${trimmedName}"`);
    }
    return created;
  }

  async removeGlobalServer(name: string): Promise<void> {
    const filePath = this.getGlobalFilePath();
    if (filePath === null) return;
    const existing = this.readGlobalConfigs();
    const next = existing.filter((c) => c.name !== name);
    if (next.length === existing.length) {
      throw new SokamiError(McpErrorCode.notFound, `Global MCP server "${name}" not found`);
    }
    writeGlobalMcpConfigFile(filePath, next);
    const key = `global:${name}`;
    this.stmtDeleteOverride.run(key);
    this.oauthErrors.delete(key);
    await this.withServerLock(key, async () => {
      const conn = this.connections.get(key);
      if (conn !== undefined) {
        this.connections.delete(key);
        await conn.disconnect();
      }
    });
    const oauth = this.oauthProviders.get(key);
    if (oauth !== undefined) {
      oauth.closeLoopbackCallback();
      await oauth.revokeAll();
      this.oauthProviders.delete(key);
    } else {
      const credId = this.oauthStore.getCredentialId(key);
      this.oauthStore.deleteCredentialId(key);
      if (credId !== null) {
        await this.deps
          .getCredentials()
          ?.delete(credId)
          .catch(() => {});
      }
    }
    const grantedRows = this.stmtListSecretGrantsByServer.all(key) as Array<{ credential_id?: unknown }>;
    this.stmtDeleteSecretGrantsByServer.run(key);
    for (const row of grantedRows) {
      if (typeof row.credential_id === "string" && isId("crd", row.credential_id)) {
        await this.deps
          .getCredentials()
          ?.delete(row.credential_id)
          .catch(() => {});
      }
    }
    this.notifyUpdated();
  }

  async setServerEnabled(key: string, enabled: boolean): Promise<void> {
    const ov = this.getOverride(key);
    this.saveOverride(key, { ...ov, enabled });
    if (!enabled) {
      await this.withServerLock(key, async () => {
        const conn = this.connections.get(key);
        if (conn !== undefined) {
          this.connections.delete(key);
          await conn.disconnect();
        }
      });
    } else {
      const projectId = key.startsWith("project:") ? (key.split(":")[1] as ProjectId) : null;
      await this.ensureConnectedForScope(projectId);
    }
    this.notifyUpdated();
  }

  setToolEnabled(key: string, toolName: string, enabled: boolean): void {
    const ov = this.getOverride(key);
    const projectId = key.startsWith("project:") ? (key.split(":")[1] as ProjectId) : null;
    const entry = this.resolveEntries(projectId).find((e) => e.key === key);
    const baseDisabled = ov.disabledTools ?? entry?.config.disabledTools ?? [];
    const set = new Set<string>(baseDisabled);
    if (enabled) set.delete(toolName);
    else set.add(toolName);
    this.saveOverride(key, { ...ov, disabledTools: [...set].sort() });
    this.notifyUpdated();
  }

  setToolLoading(key: string, mode: McpToolLoadingMode): void {
    const ov = this.getOverride(key);
    this.saveOverride(key, { ...ov, toolLoading: mode });
    this.notifyUpdated();
  }

  async trustProjectServer(projectId: ProjectId, serverName: string, digest: string): Promise<void> {
    const entries = this.resolveEntries(projectId);
    const match = entries.find((e) => e.source === "project" && e.config.name === serverName);
    if (match === undefined) {
      throw new SokamiError(McpErrorCode.notFound, `Project MCP server "${serverName}" not found`);
    }
    if (match.digest !== digest) {
      throw new SokamiError(
        McpErrorCode.untrusted,
        "Project .mcp.json changed since inspection; refresh and verify the new digest before trusting",
      );
    }
    this.stmtUpsertTrust.run(projectId, serverName, digest, Date.now());
    await this.ensureConnectedForScope(projectId);
    this.notifyUpdated();
  }

  async revokeProjectTrust(projectId: ProjectId, serverName: string): Promise<void> {
    this.stmtDeleteTrust.run(projectId, serverName);
    const key = `project:${projectId}:${serverName}`;
    const conn = this.connections.get(key);
    if (conn !== undefined) {
      this.connections.delete(key);
      await conn.disconnect();
    }
    this.notifyUpdated();
  }

  async reconnect(key: string): Promise<void> {
    this.oauthErrors.delete(key);
    await this.withServerLock(key, async () => {
      const old = this.connections.get(key);
      if (old !== undefined) {
        this.connections.delete(key);
        await old.disconnect();
      }
    });
    const projectId = key.startsWith("project:") ? (key.split(":")[1] as ProjectId) : null;
    const entry = this.resolveEntries(projectId).find((e) => e.key === key);
    if (entry === undefined) {
      throw new SokamiError(McpErrorCode.notFound, `MCP server "${key}" not found`);
    }
    if (!entry.trusted) {
      throw new SokamiError(McpErrorCode.untrusted, `Project MCP server "${entry.config.name}" is not trusted`);
    }
    await this.ensureConnectedForScope(projectId);
    this.notifyUpdated();
  }

  async startOAuth(key: string): Promise<{ authUrl: string }> {
    const projectId = key.startsWith("project:") ? (key.split(":")[1] as ProjectId) : null;
    const entry = this.resolveEntries(projectId).find((e) => e.key === key);
    if (entry === undefined) {
      throw new SokamiError(McpErrorCode.notFound, `MCP server "${key}" not found`);
    }
    if (!entry.trusted) {
      throw new SokamiError(McpErrorCode.untrusted, "Trust project server before starting OAuth");
    }
    const oauthProvider = this.getOrCreateOAuthProvider(entry);
    if (oauthProvider === undefined) {
      throw new SokamiError(McpErrorCode.oauthFailed, "OAuth is only available for Streamable HTTP servers");
    }
    this.oauthErrors.delete(key);
    const tempConn = new McpConnection({
      serverKey: entry.key,
      config: entry.config,
      oauthProvider,
      callbacks: {
        getCredentials: this.deps.getCredentials,
        isSecretAuthorized: (sk, cid) => this.isSecretAuthorized(sk, cid),
        onCatalogChanged: () => this.notifyUpdated(),
        warn: this.deps.warn,
      },
    });
    try {
      const authUrl = await tempConn.startOAuthFlow(
        async () => {
          this.oauthErrors.delete(key);
          await this.reconnect(key);
        },
        (message) => {
          this.oauthErrors.set(key, message);
        },
      );
      return { authUrl };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.oauthErrors.set(key, msg);
      this.notifyUpdated();
      throw new SokamiError(McpErrorCode.oauthFailed, msg, {
        cause: error,
      });
    }
  }

  async revokeOAuth(key: string): Promise<void> {
    this.oauthErrors.delete(key);
    const oauth = this.oauthProviders.get(key);
    if (oauth !== undefined) {
      oauth.closeLoopbackCallback();
      await oauth.revokeAll();
      this.oauthProviders.delete(key);
    } else {
      const credId = this.oauthStore.getCredentialId(key);
      this.oauthStore.deleteCredentialId(key);
      if (credId !== null) {
        await this.deps
          .getCredentials()
          ?.delete(credId)
          .catch(() => {});
      }
    }
    await this.withServerLock(key, async () => {
      const conn = this.connections.get(key);
      if (conn !== undefined) {
        this.connections.delete(key);
        await conn.disconnect();
      }
    });
    this.notifyUpdated();
  }

  listPrompts(projectId?: ProjectId | null): McpPromptInfo[] {
    const out: McpPromptInfo[] = [];
    for (const entry of this.resolveEntries(projectId)) {
      const conn = this.connections.get(entry.key);
      if (conn?.status === "connected" && entry.effectiveEnabled && entry.trusted) {
        out.push(...conn.prompts);
      }
    }
    return out;
  }

  private findConnectedEntryByName(
    serverName: string,
    projectId?: ProjectId | null,
  ): { entry: ResolvedServerEntry; conn: McpConnection } | undefined {
    const candidates = this.resolveEntries(projectId).filter(
      (e) => e.config.name === serverName && e.effectiveEnabled && e.trusted,
    );
    // Prefer project-scoped connected server when a global and project server share the same name.
    for (const entry of [...candidates].reverse()) {
      const conn = this.connections.get(entry.key);
      if (conn !== undefined && conn.status === "connected") {
        return { entry, conn };
      }
    }
    return undefined;
  }

  async getPrompt(input: {
    serverName: string;
    promptName: string;
    args?: Record<string, string>;
    projectId?: ProjectId | null;
  }): Promise<{ description?: string; messages: McpPromptMessage[] }> {
    const matched = this.findConnectedEntryByName(input.serverName, input.projectId);
    if (matched === undefined) {
      throw new SokamiError(McpErrorCode.notFound, `Connected MCP server "${input.serverName}" not found`);
    }
    return matched.conn.getPrompt(input.promptName, input.args);
  }

  listResources(projectId?: ProjectId | null, serverName?: string): McpResourceInfo[] {
    const out: McpResourceInfo[] = [];
    for (const entry of this.resolveEntries(projectId)) {
      if (serverName !== undefined && entry.config.name !== serverName) continue;
      const conn = this.connections.get(entry.key);
      if (conn?.status === "connected" && entry.effectiveEnabled && entry.trusted) {
        out.push(...conn.resources);
      }
    }
    return out;
  }

  async readResource(input: {
    serverName: string;
    uri: string;
    projectId?: ProjectId | null;
  }): Promise<Array<{ uri: string; mimeType?: string; text?: string; blobBase64?: string }>> {
    const matched = this.findConnectedEntryByName(input.serverName, input.projectId);
    if (matched === undefined) {
      throw new SokamiError(McpErrorCode.notFound, `Connected MCP server "${input.serverName}" not found`);
    }
    return matched.conn.readResource(input.uri);
  }

  /** External `@mcp:<server>:<uri>` entries for `@sokami/host-references`. */
  listExternalReferences(projectId: ProjectId | null): ExternalReferenceEntry[] {
    return this.listResources(projectId).map((r) => ({
      kind: "mcp_resource",
      token: `mcp:${r.serverName}:${r.uri}`,
      label: `${r.serverName}: ${r.name}`,
      ...(r.description === undefined ? {} : { description: r.description }),
      badge: `MCP · ${r.serverName}`,
    }));
  }

  /** Renders compact `mcp-catalog` context listing deferred MCP tools when any are deferred for this scope. */
  renderDeferredCatalog(projectId?: ProjectId | null): string | null {
    const { allEnabledTools } = this.computeScopedCatalog(projectId);
    const deferred = allEnabledTools.filter((item) => item.deferred);
    if (deferred.length === 0) return null;

    const header = [
      "Deferred MCP Tools (call `mcp_load_tools` with `query`, `server`, or `tools` to load schemas on demand before calling them):",
      "",
    ].join("\n");
    const lines: string[] = [header];
    let chars = header.length;
    let omitted = 0;

    for (const item of deferred) {
      const desc = item.info.description.replace(/\s+/g, " ").slice(0, 140);
      const line = `- \`${item.info.exposedName}\` (${item.info.serverName}): ${desc}`;
      if (chars + line.length + 1 > CATALOG_MAX_CHARS) {
        omitted += 1;
        continue;
      }
      lines.push(line);
      chars += line.length + 1;
    }
    if (omitted > 0) {
      lines.push(`- ... (${omitted} more deferred MCP tools available via mcp_load_tools search)`);
    }
    return lines.join("\n");
  }

  /** Builds dynamic `ToolDefinition[]` for `scope`: eager + session-activated MCP tools + `mcp_load_tools` + resource tools. */
  buildDynamicToolsForSession(scope: ToolScopeContext): ToolDefinition[] {
    const { allEnabledTools } = this.computeScopedCatalog(scope.projectId);
    const resources = this.listResources(scope.projectId);
    const activated = this.sessionActivatedTools.get(scope.sessionId);
    const defs: ToolDefinition[] = [];

    let hasDeferred = false;
    for (const item of allEnabledTools) {
      if (item.deferred) {
        hasDeferred = true;
        if (activated === undefined || !activated.has(item.info.exposedName)) continue;
      }
      const ann = item.info.annotations;
      const isReadOnly = ann?.readOnlyHint === true && ann?.destructiveHint !== true;
      defs.push({
        name: item.info.exposedName,
        description: `[MCP:${item.info.serverName}] ${item.info.description}`,
        parameters: item.info.inputSchema,
        category: isReadOnly ? "read" : "write",
        concurrency: isReadOnly ? "shared" : "exclusive",
        describeTarget: (args) => ({
          kind: "mcp_tool",
          mcpServer: item.info.serverName,
          ...(ann === undefined ? {} : { mcpAnnotations: ann }),
          summary: `${item.info.serverName}/${item.info.originalName}(${JSON.stringify(args).slice(0, 100)})`,
        }),
        execute: async (args, execCtx) => {
          try {
            const res = await item.conn.callTool(item.info.originalName, args, execCtx.signal);
            return {
              content: res.content,
              isError: res.isError,
              details: { mcpServer: item.info.serverName, mcpTool: item.info.originalName },
            };
          } catch (error) {
            return {
              content: [
                {
                  type: "text",
                  text: `MCP tool ${item.info.exposedName} failed: ${error instanceof Error ? error.message : String(error)}`,
                },
              ],
              isError: true,
              outcome: execCtx.signal.aborted ? "interrupted" : "error",
            };
          }
        },
      });
    }

    if (hasDeferred) {
      defs.push({
        name: "mcp_load_tools",
        description:
          "Search and activate deferred MCP tools into the current session so their full schemas become callable on the next step.",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            query: { type: "string", description: "Keywords to match tool names, server names, or descriptions." },
            server: { type: "string", description: "Optional MCP server name to filter by." },
            tools: {
              type: "array",
              items: { type: "string" },
              description: "Exact exposed or original MCP tool names to load.",
            },
          },
        },
        category: "read",
        concurrency: "shared",
        describeTarget: (args) => ({
          kind: "meta",
          summary: `Load deferred MCP tools (${JSON.stringify(args).slice(0, 80)})`,
        }),
        execute: async (rawArgs, execCtx) => {
          const parsed = loadToolsArgsSchema.safeParse(rawArgs);
          if (!parsed.success) {
            return {
              content: [{ type: "text", text: `Invalid mcp_load_tools arguments: ${parsed.error.message}` }],
              isError: true,
              outcome: "error",
            };
          }
          const catalog = this.computeScopedCatalog(execCtx.projectId ?? null).allEnabledTools;
          const q = parsed.data.query?.trim().toLowerCase() ?? "";
          const serverFilter = parsed.data.server?.trim().toLowerCase();
          const wantedNames = new Set((parsed.data.tools ?? []).map((s) => s.trim().toLowerCase()));

          const matched = catalog.filter((item) => {
            if (serverFilter !== undefined && item.info.serverName.toLowerCase() !== serverFilter) return false;
            if (wantedNames.size > 0) {
              return (
                wantedNames.has(item.info.exposedName.toLowerCase()) ||
                wantedNames.has(item.info.originalName.toLowerCase())
              );
            }
            if (q === "") return item.deferred;
            const hay =
              `${item.info.exposedName} ${item.info.originalName} ${item.info.serverName} ${item.info.description}`.toLowerCase();
            return q.split(/\s+/).every((tok) => hay.includes(tok));
          });

          const limited = matched.slice(0, 15);
          let set = this.sessionActivatedTools.get(execCtx.sessionId);
          if (set === undefined) {
            set = new Set<string>();
            this.sessionActivatedTools.set(execCtx.sessionId, set);
          }
          for (const item of limited) {
            set.add(item.info.exposedName);
          }

          if (limited.length === 0) {
            return {
              content: [{ type: "text", text: "No matching deferred MCP tools found." }],
              isError: false,
            };
          }
          const summaryLines = [
            `Loaded ${limited.length} MCP tool(s) into this session (now directly callable):`,
            ...limited.map((item) => `- \`${item.info.exposedName}\`: ${item.info.description}`),
          ];
          return {
            content: [{ type: "text", text: summaryLines.join("\n") }],
            isError: false,
            details: { loadedTools: limited.map((i) => i.info.exposedName) },
          };
        },
      });
    }

    if (resources.length > 0) {
      defs.push(
        {
          name: "mcp_list_resources",
          description: "List available resources exposed by connected MCP servers.",
          parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
              server: { type: "string", description: "Optional MCP server name filter." },
            },
          },
          category: "read",
          concurrency: "shared",
          describeTarget: () => ({ kind: "meta", summary: "List MCP resources" }),
          execute: async (rawArgs, execCtx) => {
            const parsed = listResourcesArgsSchema.safeParse(rawArgs);
            if (!parsed.success) {
              return { content: [{ type: "text", text: parsed.error.message }], isError: true, outcome: "error" };
            }
            const list = this.listResources(execCtx.projectId ?? null, parsed.data.server);
            const text =
              list.length === 0
                ? "No MCP resources available."
                : list
                    .map(
                      (r) =>
                        `- [${r.serverName}] ${r.name} (${r.uri})${r.description !== undefined ? ` — ${r.description}` : ""}`,
                    )
                    .join("\n");
            return { content: [{ type: "text", text }], isError: false };
          },
        },
        {
          name: "mcp_read_resource",
          description: "Read the contents of a specific MCP resource by server name and URI.",
          parameters: {
            type: "object",
            additionalProperties: false,
            required: ["server", "uri"],
            properties: {
              server: { type: "string", description: "MCP server name." },
              uri: { type: "string", description: "Resource URI to read." },
            },
          },
          category: "read",
          concurrency: "shared",
          describeTarget: (args) => ({
            kind: "mcp_tool",
            mcpServer: typeof args.server === "string" ? args.server : "unknown",
            mcpAnnotations: { readOnlyHint: true },
            summary: `Read MCP resource ${String(args.server ?? "")}:${String(args.uri ?? "").slice(0, 80)}`,
          }),
          execute: async (rawArgs, execCtx) => {
            const parsed = readResourceArgsSchema.safeParse(rawArgs);
            if (!parsed.success) {
              return { content: [{ type: "text", text: parsed.error.message }], isError: true, outcome: "error" };
            }
            try {
              const contents = await this.readResource({
                serverName: parsed.data.server,
                uri: parsed.data.uri,
                projectId: execCtx.projectId ?? null,
              });
              const text = contents
                .map((c) => c.text ?? `[Binary ${c.mimeType ?? "application/octet-stream"} (${c.uri})]`)
                .join("\n\n");
              return { content: [{ type: "text", text: text || "(empty resource)" }], isError: false };
            } catch (error) {
              return {
                content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
                isError: true,
                outcome: "error",
              };
            }
          },
        },
      );
    }

    return defs;
  }

  clearSession(sessionId: SessionId): void {
    this.sessionActivatedTools.delete(sessionId);
  }

  async handleProjectRemoved(projectId: ProjectId): Promise<void> {
    this.stmtDeleteProjectTrust.run(projectId);
    const prefix = `project:${projectId}:`;
    this.stmtDeleteOverridesByPrefix.run(`${prefix}%`);

    // Delete stored OAuth credentials and close loopback callbacks for removed project servers.
    const oauthEntries = this.oauthStore.listCredentialIdsByPrefix(prefix);
    this.oauthStore.deleteByPrefix(prefix);
    for (const [key, provider] of [...this.oauthProviders.entries()]) {
      if (!key.startsWith(prefix)) continue;
      provider.closeLoopbackCallback();
      this.oauthProviders.delete(key);
    }
    for (const key of [...this.oauthErrors.keys()]) {
      if (key.startsWith(prefix)) this.oauthErrors.delete(key);
    }
    const creds = this.deps.getCredentials();
    if (creds !== undefined) {
      for (const { credentialId } of oauthEntries) {
        await creds.delete(credentialId).catch(() => {});
      }
      const grantedRows = this.stmtListSecretGrantsByPrefix.all(`${prefix}%`) as Array<{ credential_id?: unknown }>;
      for (const row of grantedRows) {
        if (typeof row.credential_id === "string" && isId("crd", row.credential_id)) {
          await creds.delete(row.credential_id).catch(() => {});
        }
      }
    }
    this.stmtDeleteSecretGrantsByPrefix.run(`${prefix}%`);

    const tasks: Promise<void>[] = [];
    for (const [key, conn] of [...this.connections.entries()]) {
      if (!key.startsWith(prefix)) continue;
      this.connections.delete(key);
      tasks.push(conn.disconnect());
    }
    await Promise.allSettled(tasks);
    this.notifyUpdated();
  }

  async shutdown(): Promise<void> {
    for (const oauth of this.oauthProviders.values()) {
      oauth.closeLoopbackCallback();
    }
    this.oauthProviders.clear();
    const conns = [...this.connections.values()];
    this.connections.clear();
    await Promise.allSettled(conns.map((c) => c.disconnect()));
    this.sessionActivatedTools.clear();
  }
}
