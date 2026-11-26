// Host plugin `references`: bounded project file/dir indexing and session search for `@` mentions.

import { type Context, Service } from "@deepseek-ai/cordis";
import { isId, type ParamsOf, type ProjectId, type SessionId, SokamiError } from "@sokami/contracts";
import type {} from "@sokami/host-projects";
import type { ProjectErrorCode } from "@sokami/host-projects/protocol";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-sessions";
import { z } from "zod";
import { ProjectFileIndex, scoreTextMatch } from "./indexer.ts";
import type { FileReferenceEntry, SessionReferenceEntry } from "./protocol.ts";

/** `ctx.references`: fast fuzzy file/dir & session lookup for composer `@` mentions. */
export class ReferenceService extends Service {
  private readonly fileIndex = new ProjectFileIndex();

  constructor(ctx: Context) {
    super(ctx, "references");
  }

  invalidateProject(projectId?: ProjectId): void {
    this.fileIndex.invalidate(projectId);
  }

  async listFiles(input: {
    projectId: ProjectId;
    query?: string;
    dirPrefix?: string;
    limit?: number;
  }): Promise<{ entries: FileReferenceEntry[]; truncated: boolean }> {
    const project = this.ctx.projects.get(input.projectId);
    if (project === undefined || "removedAt" in project) {
      throw new SokamiError("project.not_found" satisfies ProjectErrorCode, "the project does not exist", {
        details: { projectId: input.projectId },
      });
    }
    return this.fileIndex.search(project.id, project.path, {
      ...(input.query === undefined ? {} : { query: input.query }),
      ...(input.dirPrefix === undefined ? {} : { dirPrefix: input.dirPrefix }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
    });
  }

  listSessions(input: { query?: string; excludeSessionId?: SessionId; limit?: number }): SessionReferenceEntry[] {
    const limit = Math.max(1, Math.min(50, input.limit ?? 15));
    const q = (input.query ?? "").trim();
    const all = this.ctx.sessions.list();
    const candidates: Array<{ entry: SessionReferenceEntry; score: number }> = [];
    for (const s of all) {
      if (input.excludeSessionId !== undefined && s.id === input.excludeSessionId) continue;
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
  projectId: projectIdSchema,
  query: z.string().max(500).exactOptional(),
  dirPrefix: z.string().max(1000).exactOptional(),
  limit: z.number().int().min(1).max(200).exactOptional(),
});

const listSessionsSchema: z.ZodType<ParamsOf<"reference/listSessions">> = z.strictObject({
  query: z.string().max(500).exactOptional(),
  excludeSessionId: sessionIdSchema.exactOptional(),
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

  ctx.on("projects/removed", (projectId: ProjectId) => {
    service.invalidateProject(projectId);
  });
  ctx.on("sessions/workspaceMutated", (projectId: ProjectId) => {
    service.invalidateProject(projectId);
  });
}
