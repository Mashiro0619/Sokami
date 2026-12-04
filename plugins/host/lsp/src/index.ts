// Host plugin `lsp`: optional Tier 2 stdio LSP client service (`ctx.lsp`), idle eviction, and RPC controls.

import { existsSync } from "node:fs";
import { type Context, Service } from "@deepseek-ai/cordis";
import { isId, type ParamsOf, type ProjectId, SokamiError } from "@sokami/contracts";
import type { ProjectService } from "@sokami/host-projects";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-settings";
import { z } from "zod";
import { LspClientProcess } from "./client.ts";
import { findLspServerForFile, probeProjectLspServers } from "./presets.ts";
import { type LspDiagnosticItem, LspErrorCode, type LspServerConfig, type LspServerStatus } from "./protocol.ts";

export { LspClientProcess, resolveLspSpawn } from "./client.ts";
export { encodeLspMessage, LspMessageParser } from "./framing.ts";
export { detectLspLanguageId, findLspServerForFile, probeProjectLspServers } from "./presets.ts";
export type {
  LspDiagnosticItem,
  LspDiagnosticSeverity,
  LspServerConfig,
  LspServerStatus,
} from "./protocol.ts";
export { LspErrorCode } from "./protocol.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    lsp: LspService;
  }
}

export const name = "lsp";
export const inject = ["projects", "settings", "rpc"];

export const Config = z.strictObject({});

const IDLE_EVICT_MS = 15 * 60 * 1000;
const EVICT_SWEEP_MS = 60 * 1000;

const serverConfigSchema: z.ZodType<LspServerConfig> = z.strictObject({
  command: z.string().min(1),
  args: z.array(z.string()).exactOptional(),
  extensions: z.array(z.string().min(1)).min(1),
  languageId: z.string().min(1).exactOptional(),
});

const serversRecordSchema: z.ZodType<Record<string, LspServerConfig>> = z.record(z.string(), serverConfigSchema);

const projectIdSchema = z.custom<ProjectId>((value) => isId("prj", value), "must be a project ID");
const projectOnlySchema: z.ZodType<ParamsOf<"lsp/status">> = z.strictObject({ projectId: projectIdSchema });

export interface LspServiceDeps {
  projects: Pick<ProjectService, "get">;
  isEnabled(): boolean;
  getCustomServers(): Readonly<Record<string, LspServerConfig>>;
}

export class LspService extends Service {
  private readonly deps: LspServiceDeps;
  private readonly clients = new Map<string, LspClientProcess>();
  private readonly rootGenerations = new Map<string, number>();

  private rootGenKey(projectRoot: string): string {
    return process.platform === "win32" ? projectRoot.toLowerCase() : projectRoot;
  }

  private getRootGen(projectRoot: string): number {
    return this.rootGenerations.get(this.rootGenKey(projectRoot)) ?? 0;
  }

  private bumpRootGen(projectRoot: string): void {
    const k = this.rootGenKey(projectRoot);
    this.rootGenerations.set(k, (this.rootGenerations.get(k) ?? 0) + 1);
  }
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(ctx: Context, deps: LspServiceDeps) {
    super(ctx, "lsp");
    this.deps = deps;

    this.sweepTimer = setInterval(() => {
      void this.evictIdle();
    }, EVICT_SWEEP_MS);
    this.sweepTimer.unref?.();

    ctx.effect(() => () => {
      if (this.sweepTimer !== null) {
        clearInterval(this.sweepTimer);
        this.sweepTimer = null;
      }
      void this.stopAll();
    });
  }

  isEnabled(): boolean {
    return this.deps.isEnabled();
  }

  private keyFor(projectRoot: string, serverId: string): string {
    const norm = process.platform === "win32" ? projectRoot.toLowerCase() : projectRoot;
    return `${norm}\0${serverId}`;
  }

  private getProjectRoot(projectId: ProjectId): string {
    const project = this.deps.projects.get(projectId);
    if (project === undefined || "removedAt" in project) {
      throw new SokamiError(LspErrorCode.projectNotFound, `Project "${projectId}" does not exist`);
    }
    return project.path;
  }

  async status(projectId: ProjectId): Promise<{ enabled: boolean; servers: readonly LspServerStatus[] }> {
    const root = this.getProjectRoot(projectId);
    const probed = await probeProjectLspServers(root, this.deps.getCustomServers());
    return {
      enabled: this.deps.isEnabled(),
      servers: probed.map(({ server, available }) => {
        const running = this.clients.get(this.keyFor(root, server.id))?.isRunning === true;
        return {
          id: server.id,
          command: server.command,
          available,
          running,
          extensions: server.extensions,
        };
      }),
    };
  }

  /** Runs optional Tier 2 LSP diagnostics on a single file when `lsp.enabled` is true and a local server exists. */
  async diagnoseFile(projectRoot: string, absFilePath: string, timeoutMs = 12_000): Promise<LspDiagnosticItem[]> {
    if (!this.deps.isEnabled()) return [];
    const gen = this.getRootGen(projectRoot);
    const server = await findLspServerForFile(projectRoot, absFilePath, this.deps.getCustomServers());
    if (server === null || this.getRootGen(projectRoot) !== gen) return [];

    const key = this.keyFor(projectRoot, server.id);
    let client = this.clients.get(key);
    if (client === undefined) {
      client = new LspClientProcess(projectRoot, server);
      this.clients.set(key, client);
    }
    try {
      return await client.diagnoseFile(absFilePath, timeoutMs);
    } catch {
      return [];
    }
  }

  /** Re-runs diagnostics across all files currently opened in active LSP clients for `projectRoot`. */
  async recheckOpenFiles(projectRoot: string, timeoutMs = 12_000): Promise<LspDiagnosticItem[]> {
    if (!this.deps.isEnabled()) return [];
    const prefix = `${this.rootGenKey(projectRoot)}\0`;
    const activeClients = [...this.clients.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, client]) => client);
    if (activeClients.length === 0) return [];
    const items: LspDiagnosticItem[] = [];
    for (const client of activeClients) {
      const files = client.listOpenFiles().filter((file) => existsSync(file));
      for (const file of files) {
        try {
          const found = await client.diagnoseFile(file, timeoutMs);
          items.push(...found);
        } catch {
          // Ignore transient per-file LSP error during whole-project refresh.
        }
      }
    }
    return items;
  }

  /** Stops all LSP server processes attached to a specific filesystem root (e.g. before/after project relocation). */
  async stopByRoot(projectRoot: string): Promise<number> {
    this.bumpRootGen(projectRoot);
    const prefix = `${this.rootGenKey(projectRoot)}\0`;
    let stopped = 0;
    for (const [key, client] of [...this.clients.entries()]) {
      if (key.startsWith(prefix)) {
        this.clients.delete(key);
        await client.stop();
        stopped += 1;
      }
    }
    return stopped;
  }

  async stopProject(projectId: ProjectId): Promise<number> {
    const project = this.deps.projects.get(projectId);
    if (project === undefined) return 0;
    return this.stopByRoot(project.path);
  }

  async restartProject(projectId: ProjectId): Promise<number> {
    this.getProjectRoot(projectId);
    return this.stopProject(projectId);
  }

  private async evictIdle(): Promise<void> {
    const now = Date.now();
    for (const [key, client] of [...this.clients.entries()]) {
      if (now - client.lastUsedAt > IDLE_EVICT_MS) {
        this.clients.delete(key);
        await client.stop();
      }
    }
  }

  async stopAll(): Promise<void> {
    for (const key of [...this.rootGenerations.keys()]) {
      this.rootGenerations.set(key, (this.rootGenerations.get(key) ?? 0) + 1);
    }
    for (const key of this.clients.keys()) {
      const root = key.split("\0")[0];
      if (root) this.rootGenerations.set(root, (this.rootGenerations.get(root) ?? 0) + 1);
    }
    const list = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(list.map((client) => client.stop()));
  }
}

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  ctx.settings.declare("lsp.enabled", { schema: z.boolean(), default: false });
  ctx.settings.declare("lsp.servers", { schema: serversRecordSchema, default: {} });

  const service = new LspService(ctx, {
    projects: ctx.projects,
    isEnabled: () => ctx.settings.get("lsp.enabled"),
    getCustomServers: () => ctx.settings.get("lsp.servers"),
  });

  ctx.settings.watch("lsp.enabled", (enabled) => {
    if (!enabled) void service.stopAll();
  });
  ctx.settings.watch("lsp.servers", () => {
    void service.stopAll();
  });

  ctx.on("projects/removed", (projectId) => {
    void service.stopProject(projectId);
  });
  ctx.on("projects/relocated", (_projectId, previousPath) => {
    void service.stopByRoot(previousPath);
  });

  ctx.rpc.method("lsp/status", {
    params: projectOnlySchema,
    handler: ({ projectId }) => service.status(projectId),
  });
  ctx.rpc.method("lsp/restart", {
    params: projectOnlySchema,
    handler: async ({ projectId }) => ({ stopped: await service.restartProject(projectId) }),
  });
}
