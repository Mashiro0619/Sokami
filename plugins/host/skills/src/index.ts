// Host plugin `skills`: Sokami-managed SKILL.md discovery, read-only external discovery + explicit import, `skill` tool, catalog injection & `/` invocation.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type ParamsOf, type ProjectId, type SessionId } from "@sokami/contracts";
import type {} from "@sokami/host-platform";
import type { ProjectService } from "@sokami/host-projects";
import type { RpcService } from "@sokami/host-rpc";
import type { SessionService } from "@sokami/host-sessions";
import type { SettingsService } from "@sokami/host-settings";
import type {} from "@sokami/host-tools";
import { z } from "zod";
import { SkillSettingsKey } from "./protocol.ts";
import { SkillsService } from "./service.ts";

export {
  assertPublicRemoteHost,
  isPrivateOrReservedIp,
  parseAndValidateRemoteSkillSource,
  validateRemoteGitRef,
} from "./remote.ts";
export type { SkillsService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    skills: SkillsService;
  }
}

export const name = "skills";
export const inject: readonly string[] = [];
export const Config = z.strictObject({});

const projectIdSchema = z.custom<ProjectId>((value) => isId("prj", value));

const listSchema: z.ZodType<ParamsOf<"skills/list">> = z.strictObject({
  projectId: projectIdSchema.nullable().exactOptional(),
  cwd: z.string().min(1).max(4096).exactOptional(),
});

const getSchema: z.ZodType<ParamsOf<"skills/get">> = z.strictObject({
  name: z.string().min(1).max(64),
  key: z.string().min(1).max(4096).exactOptional(),
  projectId: projectIdSchema.nullable().exactOptional(),
  cwd: z.string().min(1).max(4096).exactOptional(),
});

const setEnabledSchema: z.ZodType<ParamsOf<"skills/setEnabled">> = z.strictObject({
  skillKey: z.string().min(1).max(4096),
  enabled: z.boolean(),
});

const setExtraDirsSchema: z.ZodType<ParamsOf<"skills/setExtraDirs">> = z.strictObject({
  dirs: z.array(z.string().min(1).max(4096)).max(32),
});

const refreshSchema: z.ZodType<ParamsOf<"skills/refresh">> = z.strictObject({
  projectId: projectIdSchema.nullable().exactOptional(),
});

const trustProjectSchema: z.ZodType<ParamsOf<"skills/trustProject">> = z.strictObject({
  projectId: projectIdSchema,
  digest: z.string().length(64),
});

const revokeTrustSchema: z.ZodType<ParamsOf<"skills/revokeProjectTrust">> = z.strictObject({
  projectId: projectIdSchema,
});

const importSchema: z.ZodType<ParamsOf<"skills/import">> = z.strictObject({
  sourceDirs: z.array(z.string().min(1).max(4096)).min(1).max(64),
  overwrite: z.boolean().exactOptional(),
});

const importLocalSchema: z.ZodType<ParamsOf<"skills/importLocal">> = z.strictObject({
  paths: z.array(z.string().min(1).max(4096)).min(1).max(64),
  overwrite: z.boolean().exactOptional(),
});

const removeSchema: z.ZodType<ParamsOf<"skills/remove">> = z.strictObject({
  name: z.string().min(1).max(64),
});

const searchRegistrySchema: z.ZodType<ParamsOf<"skills/searchRegistry">> = z.strictObject({
  query: z.string().trim().min(1).max(200),
  owner: z.string().trim().min(1).max(100).exactOptional(),
  limit: z.number().int().min(1).max(50).exactOptional(),
});

const resolveRemoteSchema: z.ZodType<ParamsOf<"skills/resolveRemote">> = z.strictObject({
  source: z.string().trim().min(1).max(512),
  ref: z.string().trim().min(1).max(128).exactOptional(),
});

const installRemoteSchema: z.ZodType<ParamsOf<"skills/installRemote">> = z.strictObject({
  source: z.string().trim().min(1).max(512),
  skills: z.array(z.string().trim().min(1).max(64)).max(32).exactOptional(),
  ref: z.string().trim().min(1).max(128).exactOptional(),
  overwrite: z.boolean().exactOptional(),
});

const skillToolArgsSchema = z.object({
  name: z.string().min(1).max(64),
  file: z.string().min(1).max(512).optional(),
});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  let dataDir: string | undefined;
  let projects: Pick<ProjectService, "get"> | undefined;
  let settings: Pick<SettingsService, "get" | "set"> | undefined;
  let rpc: Pick<RpcService, "notifyOrigin"> | undefined;
  let sessions: Pick<SessionService, "getEvents"> | undefined;

  const service = new SkillsService(ctx, {
    getDataDir: () => dataDir,
    getProjects: () => projects,
    getSettings: () => settings,
    getRpc: () => rpc,
    getSessions: () => sessions,
  });

  ctx.effect(() => () => service.disposeWatchers());

  ctx.plugin({
    name: "skills",
    inject: ["platform"],
    apply(inner: Context) {
      dataDir = inner.platform.paths().data;
      inner.effect(() => () => {
        dataDir = undefined;
      });
    },
  });

  ctx.plugin({
    name: "skills",
    inject: ["projects"],
    apply(inner: Context) {
      projects = inner.projects;
      inner.effect(() => () => {
        projects = undefined;
      });
    },
  });

  ctx.plugin({
    name: "skills",
    inject: ["settings"],
    apply(inner: Context) {
      inner.settings.declare(SkillSettingsKey.extraDirs, {
        schema: z.array(z.string().min(1).max(4096)).max(32),
        default: [],
      });
      inner.settings.declare(SkillSettingsKey.disabledKeys, {
        schema: z.array(z.string().min(1).max(4096)).max(512),
        default: [],
      });
      inner.settings.declare(SkillSettingsKey.trustedProjectDigests, {
        schema: z.record(z.string().min(1).max(4096), z.string().length(64)),
        default: {},
      });
      settings = inner.settings;
      inner.effect(() => () => {
        settings = undefined;
      });
    },
  });

  ctx.plugin({
    name: "skills",
    inject: ["rpc"],
    apply(inner: Context) {
      rpc = inner.rpc;
      inner.rpc.method("skills/list", {
        params: listSchema,
        handler: ({ projectId, cwd }) => {
          const out = service.list({
            ...(projectId === undefined ? {} : { projectId }),
            ...(cwd === undefined ? {} : { cwd }),
          });
          return {
            skills: out.skills,
            diagnostics: out.diagnostics,
            roots: out.roots,
            projectTrust: out.projectTrust,
            externalCandidates: out.externalCandidates,
            externalRoots: out.externalRoots,
          };
        },
      });
      inner.rpc.method("skills/get", {
        params: getSchema,
        handler: ({ name: skillName, key, projectId, cwd }) => ({
          skill: service.get(skillName, {
            ...(key === undefined ? {} : { key }),
            ...(projectId === undefined ? {} : { projectId }),
            ...(cwd === undefined ? {} : { cwd }),
            allowInactive: true,
          }),
        }),
      });
      inner.rpc.method("skills/setEnabled", {
        params: setEnabledSchema,
        handler: ({ skillKey, enabled }) => {
          service.setEnabled(skillKey, enabled);
          return { ok: true as const };
        },
      });
      inner.rpc.method("skills/setExtraDirs", {
        params: setExtraDirsSchema,
        handler: ({ dirs }) => ({ dirs: service.setExtraDirs(dirs) }),
      });
      inner.rpc.method("skills/refresh", {
        params: refreshSchema,
        handler: ({ projectId }) => {
          service.invalidate();
          const out = service.list(projectId === undefined ? undefined : { projectId });
          return { count: out.skills.length, externalCount: out.externalCandidates.length };
        },
      });
      inner.rpc.method("skills/trustProject", {
        params: trustProjectSchema,
        handler: ({ projectId, digest }) => {
          service.trustProject(projectId, digest);
          return { ok: true as const };
        },
      });
      inner.rpc.method("skills/revokeProjectTrust", {
        params: revokeTrustSchema,
        handler: ({ projectId }) => {
          service.revokeProjectTrust(projectId);
          return { ok: true as const };
        },
      });
      inner.rpc.method("skills/import", {
        params: importSchema,
        handler: ({ sourceDirs, overwrite }) =>
          service.importExternal(sourceDirs, overwrite === undefined ? undefined : { overwrite }),
      });
      inner.rpc.method("skills/importLocal", {
        params: importLocalSchema,
        handler: ({ paths, overwrite }) =>
          service.importLocal(paths, overwrite === undefined ? undefined : { overwrite }),
      });
      inner.rpc.method("skills/remove", {
        params: removeSchema,
        handler: ({ name: skillName }) => {
          service.removeManaged(skillName);
          return { ok: true as const };
        },
      });
      inner.rpc.method("skills/searchRegistry", {
        params: searchRegistrySchema,
        handler: async (params, call) => ({
          skills: await service.searchRegistry({ ...params, signal: call.signal }),
        }),
      });
      inner.rpc.method("skills/resolveRemote", {
        params: resolveRemoteSchema,
        handler: (params, call) => service.resolveRemote({ ...params, signal: call.signal }),
      });
      inner.rpc.method("skills/installRemote", {
        params: installRemoteSchema,
        handler: (params, call) => service.installRemote({ ...params, signal: call.signal }),
      });
      inner.effect(() => () => {
        rpc = undefined;
      });
    },
  });

  // Register static `skill` tool so the model can load skill instructions and companion files on demand.
  ctx.plugin({
    name: "skills",
    inject: ["tools"],
    apply(inner: Context) {
      inner.tools.register({
        name: "skill",
        description:
          "Load an installed skill's full SKILL.md instructions by name, or read a companion reference/script file inside that skill's directory.",
        category: "read",
        concurrency: "shared",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "Exact skill name from the Available Skills catalog." },
            file: {
              type: "string",
              description:
                "Optional relative path to a companion file inside the skill directory (e.g. references/guide.md).",
            },
          },
          required: ["name"],
          additionalProperties: false,
        },
        describeTarget(args) {
          const skillName = typeof args.name === "string" ? args.name : "";
          const file = typeof args.file === "string" ? args.file : undefined;
          return {
            kind: "meta",
            summary: file ? `skill:${skillName} (${file})` : `skill:${skillName}`,
          };
        },
        async execute(args, execCtx) {
          const parsed = skillToolArgsSchema.safeParse(args);
          if (!parsed.success) {
            return {
              content: [
                { type: "text", text: `Invalid arguments for skill: ${parsed.error.issues[0]?.message ?? "invalid"}` },
              ],
              isError: true,
              outcome: "error",
            };
          }
          try {
            const lookup = {
              ...(execCtx.projectId === undefined ? {} : { projectId: execCtx.projectId }),
              cwd: execCtx.cwd,
            };
            if (parsed.data.file !== undefined) {
              const fileContent = service.readCompanionFile(parsed.data.name, parsed.data.file, {
                ...lookup,
                enforceModelAccess: true,
                sessionId: execCtx.sessionId,
              });
              return {
                content: [{ type: "text", text: fileContent }],
                isError: false,
                details: { skillName: parsed.data.name, file: parsed.data.file },
              };
            }
            const detail = service.get(parsed.data.name, lookup);
            if (!detail.enabled) {
              return {
                content: [{ type: "text", text: `Skill "${detail.name}" is currently disabled.` }],
                isError: true,
                outcome: "error",
              };
            }
            if (detail.disableModelInvocation) {
              return {
                content: [
                  {
                    type: "text",
                    text: `Skill "${detail.name}" disables automatic model invocation; ask the user to invoke /${detail.name}.`,
                  },
                ],
                isError: true,
                outcome: "error",
              };
            }
            return {
              content: [{ type: "text", text: service.formatSkillForModel(detail) }],
              isError: false,
              details: { skillName: detail.name, source: detail.sourceLabel, fileCount: detail.files.length },
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
              isError: true,
              outcome: "error",
            };
          }
        },
      });
    },
  });

  // Wire skills catalog injection and `/<skill-name>` explicit slash invocation into `ctx.sessions`.
  ctx.plugin({
    name: "skills",
    inject: ["sessions"],
    apply(inner: Context) {
      sessions = inner.sessions;
      inner.effect(() => () => {
        sessions = undefined;
      });
      inner.sessions.registerContextSource({
        id: "skills-catalog",
        auxiliary: true,
        order: 20,
        refreshWhenChanged: true,
        collect: ({ projectId, cwd }) => service.renderCatalogForContext({ projectId, cwd }),
      });
      inner.sessions.addBeforeUserMessageHook(({ projectId, cwd, text }) => {
        const invoked = service.resolveSlashInvocation(text, { projectId, cwd });
        if (invoked === null) return undefined;
        // Do NOT pre-mark `manualInvokedBySession` before remaining `UserPromptSubmit` hooks settle;
        // once accepted, `context.message(source: "skill:<name>")` is appended and read by `isManuallyInvoked`.
        return {
          additionalContext: invoked.contextText,
          source: `skill:${invoked.skillName}`,
        };
      });
      inner.on("sessions/deleted", (sessionId: SessionId) => {
        service.clearSession(sessionId);
      });
    },
  });

  ctx.on("projects/removed", (projectId: ProjectId) => {
    service.handleProjectRemoved(projectId);
  });
  ctx.on("projects/relocated", () => {
    service.invalidate();
  });
}
