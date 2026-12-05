// Host plugin `references`: bounded project file/dir indexing and session search for `@` mentions.

import { type Context, Service } from "@deepseek-ai/cordis";
import { isId, type ParamsOf, type ProjectId, type SessionId, SokamiError } from "@sokami/contracts";
import type {} from "@sokami/host-projects";
import type { ProjectErrorCode } from "@sokami/host-projects/protocol";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-sessions";
import { z } from "zod";
import { ProjectFileIndex, scoreTextMatch } from "./indexer.ts";
import type { ExternalReferenceEntry, FileReferenceEntry, SessionReferenceEntry } from "./protocol.ts";

const EXTERNAL_PROVIDER_TIMEOUT_MS = 1500;
const MAX_ITEMS_PER_EXTERNAL_PROVIDER = 500;

export type ExternalReferenceProvider = (input: {
  projectId: ProjectId | null;
  query: string;
  limit: number;
  signal?: AbortSignal;
}) => Promise<readonly ExternalReferenceEntry[]> | readonly ExternalReferenceEntry[];

/** `ctx.references`: fast fuzzy file/dir, session, and external resource lookup for composer `@` mentions. */
export class ReferenceService extends Service {
  private readonly fileIndex = new ProjectFileIndex();
  private readonly externalProviders: ExternalReferenceProvider[] = [];
  private readonly externalTimeoutMs: number;

  constructor(ctx: Context, options?: { externalTimeoutMs?: number }) {
    super(ctx, "references");
    this.externalTimeoutMs = options?.externalTimeoutMs ?? EXTERNAL_PROVIDER_TIMEOUT_MS;
  }

  /** Registers an external `@` mention provider (e.g. MCP resources) as a disposable effect. */
  registerExternalProvider(provider: ExternalReferenceProvider): () => void {
    return this.ctx.effect(() => {
      this.externalProviders.push(provider);
      return () => {
        const idx = this.externalProviders.indexOf(provider);
        if (idx !== -1) this.externalProviders.splice(idx, 1);
      };
    });
  }

  async listExternal(input: {
    projectId?: ProjectId | null;
    query?: string;
    limit?: number;
  }): Promise<ExternalReferenceEntry[]> {
    const limit = Math.max(1, Math.min(50, input.limit ?? 15));
    const query = (input.query ?? "").trim();
    const projectId = input.projectId ?? null;
    const providers = [...this.externalProviders];
    if (providers.length === 0) return [];

    // Run all external providers concurrently with strict per-provider timeout so one slow MCP server
    // never stalls local `@` file/session autocomplete!
    const settled = await Promise.allSettled(
      providers.map(async (provider) => {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const timeoutPromise = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(new Error(`external reference provider timed out after ${this.externalTimeoutMs}ms`));
            }, this.externalTimeoutMs);
            timer.unref?.();
          });
          const items = await Promise.race([
            Promise.resolve(provider({ projectId, query, limit, signal: controller.signal })),
            timeoutPromise,
          ]);
          const capped: ExternalReferenceEntry[] = [];
          const count = Math.min(items.length, MAX_ITEMS_PER_EXTERNAL_PROVIDER);
          for (let i = 0; i < count; i++) {
            const item = items[i];
            if (item !== undefined) capped.push(item);
          }
          return capped;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }),
    );

    const perProviderLists: ExternalReferenceEntry[][] = [];
    for (const res of settled) {
      if (res.status === "fulfilled") {
        if (res.value.length > 0) perProviderLists.push(res.value);
      } else {
        this.ctx.logger.warn("external reference provider failed", {
          error: res.reason instanceof Error ? res.reason.message : String(res.reason),
        });
      }
    }
    if (perProviderLists.length === 0) return [];

    if (query === "") {
      // Fair round-robin across providers with token deduplication so one prolific provider never starves others.
      const seenTokens = new Set<string>();
      const out: ExternalReferenceEntry[] = [];
      let round = 0;
      while (out.length < limit) {
        let progressed = false;
        for (const list of perProviderLists) {
          while (round < list.length) {
            const candidate = list[round];
            if (candidate !== undefined && !seenTokens.has(candidate.token)) {
              seenTokens.add(candidate.token);
              out.push(candidate);
              progressed = true;
              break;
            }
            // Skip duplicate at this round slot within same provider.
            break;
          }
          if (out.length >= limit) break;
        }
        round += 1;
        if (!progressed && perProviderLists.every((l) => round >= l.length)) break;
      }
      return out;
    }

    const bestByToken = new Map<string, { entry: ExternalReferenceEntry; score: number }>();
    for (const list of perProviderLists) {
      for (const entry of list) {
        const primary = Math.max(scoreTextMatch(entry.token, query), scoreTextMatch(entry.label, query));
        const descScore = entry.description !== undefined ? scoreTextMatch(entry.description, query) : -1;
        const badgeScore = entry.badge !== undefined ? scoreTextMatch(entry.badge, query) : -1;
        const secondary = Math.max(descScore, badgeScore);
        const score = Math.max(primary, secondary >= 0 ? Math.floor(secondary * 0.6) : -1);
        if (score < 0) continue;
        const existing = bestByToken.get(entry.token);
        if (existing === undefined || score > existing.score) {
          bestByToken.set(entry.token, { entry, score });
        }
      }
    }

    return [...bestByToken.values()]
      .sort((a, b) => b.score - a.score || a.entry.token.localeCompare(b.entry.token))
      .slice(0, limit)
      .map((item) => item.entry);
  }

  invalidateProject(key?: string): void {
    this.fileIndex.invalidate(key);
  }

  dropProject(key: string): void {
    this.fileIndex.drop(key);
  }

  async listFiles(input: {
    projectId?: ProjectId | null;
    sessionId?: SessionId;
    query?: string;
    dirPrefix?: string;
    limit?: number;
  }): Promise<{ entries: FileReferenceEntry[]; truncated: boolean }> {
    const searchOpts = {
      ...(input.query === undefined ? {} : { query: input.query }),
      ...(input.dirPrefix === undefined ? {} : { dirPrefix: input.dirPrefix }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
    };

    if (input.sessionId !== undefined) {
      const summary = this.ctx.sessions.getSummary(input.sessionId);
      if (summary !== undefined) {
        if (summary.worktree !== undefined && summary.worktree !== null) {
          return this.fileIndex.search(`wt:${summary.id}`, summary.worktree.path, searchOpts);
        }
        if (summary.projectId !== null) {
          const project = this.ctx.projects.get(summary.projectId);
          if (project !== undefined && !("removedAt" in project)) {
            return this.fileIndex.search(project.id, project.path, searchOpts);
          }
        }
        // Standalone / projectless session scratch workspace (`<dataDir>/workspaces/<sessionId>`).
        const cwd = this.ctx.sessions.resolveCwd(summary.id);
        return this.fileIndex.search(`ses:${summary.id}`, cwd, searchOpts);
      }
    }

    if (input.projectId === undefined || input.projectId === null) {
      return { entries: [], truncated: false };
    }
    const project = this.ctx.projects.get(input.projectId);
    if (project === undefined || "removedAt" in project) {
      throw new SokamiError("project.not_found" satisfies ProjectErrorCode, "the project does not exist", {
        details: { projectId: input.projectId },
      });
    }
    return this.fileIndex.search(project.id, project.path, searchOpts);
  }

  listSessions(input: { query?: string; excludeSessionId?: SessionId; limit?: number }): SessionReferenceEntry[] {
    const limit = Math.max(1, Math.min(50, input.limit ?? 15));
    const q = (input.query ?? "").trim();
    const all = this.ctx.sessions.list();
    const candidates: Array<{ entry: SessionReferenceEntry; score: number }> = [];
    for (const s of all) {
      if (input.excludeSessionId !== undefined && s.id === input.excludeSessionId) continue;
      // Exclude internal subagents and archived sessions from `@session` mention suggestions (`S-05`).
      if (s.kind === "subagent" || s.archivedAt !== undefined) continue;
      const title = s.title === "" ? s.id : s.title;
      const score = q === "" ? 100 : scoreTextMatch(title, q);
      if (score >= 0) {
        candidates.push({
          entry: { id: s.id, title: s.title, projectId: s.projectId, lastActivityAt: s.lastActivityAt },
          score,
        });
      }
    }
    candidates.sort((a, b) => b.score - a.score || b.entry.lastActivityAt - a.entry.lastActivityAt);
    return candidates.slice(0, limit).map((c) => c.entry);
  }
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    references: ReferenceService;
  }
}

export const name = "references";
export const inject = ["rpc", "projects", "sessions"];
export const Config = z.strictObject({});

const projectIdSchema = z.custom<ProjectId>((value) => isId("prj", value));
const sessionIdSchema = z.custom<SessionId>((value) => isId("ses", value));

const listFilesSchema: z.ZodType<ParamsOf<"reference/listFiles">> = z.strictObject({
  projectId: projectIdSchema.nullable().exactOptional(),
  sessionId: sessionIdSchema.exactOptional(),
  query: z.string().max(500).exactOptional(),
  dirPrefix: z.string().max(1000).exactOptional(),
  limit: z.number().int().min(1).max(200).exactOptional(),
});

const listSessionsSchema: z.ZodType<ParamsOf<"reference/listSessions">> = z.strictObject({
  query: z.string().max(500).exactOptional(),
  excludeSessionId: sessionIdSchema.exactOptional(),
  limit: z.number().int().min(1).max(50).exactOptional(),
});

const listExternalSchema: z.ZodType<ParamsOf<"reference/listExternal">> = z.strictObject({
  projectId: projectIdSchema.nullable().exactOptional(),
  query: z.string().max(500).exactOptional(),
  limit: z.number().int().min(1).max(50).exactOptional(),
});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const service = new ReferenceService(ctx);

  ctx.rpc.method("reference/listFiles", {
    params: listFilesSchema,
    handler: (params) => service.listFiles(params),
  });
  ctx.rpc.method("reference/listSessions", {
    params: listSessionsSchema,
    handler: (params) => ({ sessions: service.listSessions(params) }),
  });
  ctx.rpc.method("reference/listExternal", {
    params: listExternalSchema,
    handler: async (params) => ({ entries: await service.listExternal(params) }),
  });

  ctx.on("projects/removed", (projectId: ProjectId) => {
    service.dropProject(projectId);
  });
  ctx.on("projects/relocated", (projectId: ProjectId) => {
    service.invalidateProject(projectId);
  });
  ctx.on("sessions/workspaceMutated", (projectId: ProjectId | null, sessionId?: SessionId) => {
    if (projectId !== null) service.invalidateProject(projectId);
    if (sessionId !== undefined) {
      service.invalidateProject(`wt:${sessionId}`);
      service.invalidateProject(`ses:${sessionId}`);
    }
  });
  ctx.on("sessions/deleted", (sessionId: SessionId) => {
    service.dropProject(`wt:${sessionId}`);
    service.dropProject(`ses:${sessionId}`);
  });
}
