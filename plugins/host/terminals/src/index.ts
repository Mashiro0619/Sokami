// Host plugin `terminals`: interactive Windows-first multi-tab PTY service with headless reattach snapshots.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type ParamsOf, type ProjectId, type SessionId, type TerminalId } from "@sokami/contracts";
import type {} from "@sokami/host-platform";
import type {} from "@sokami/host-projects";
import type {} from "@sokami/host-rpc";
import type { SessionService } from "@sokami/host-sessions";
import type {} from "@sokami/host-settings";
import { z } from "zod";
import { TerminalLimits, type TerminalShellPreference } from "./protocol.ts";
import { TerminalService } from "./service.ts";

export type { TerminalService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    terminals: TerminalService;
  }
}

export const name = "terminals";
export const inject = ["projects", "settings", "rpc"];

export const Config = z.strictObject({});

const projectIdSchema = z.custom<ProjectId>((value) => isId("prj", value), "must be a project ID");
const sessionIdSchema = z.custom<SessionId>((value) => isId("ses", value), "must be a session ID");
const terminalIdSchema = z.custom<TerminalId>((value) => isId("trm", value), "must be a terminal ID");
const shellPrefSchema = z.enum(["auto", "pwsh", "powershell", "cmd", "git-bash", "wsl"]);

const createSchema: z.ZodType<ParamsOf<"terminal/create">> = z.strictObject({
  projectId: projectIdSchema.nullable().exactOptional(),
  sessionId: sessionIdSchema.exactOptional(),
  shell: shellPrefSchema.exactOptional(),
  cols: z.number().int().min(TerminalLimits.minCols).max(TerminalLimits.maxCols).exactOptional(),
  rows: z.number().int().min(TerminalLimits.minRows).max(TerminalLimits.maxRows).exactOptional(),
  title: z.string().max(120).exactOptional(),
});

const listSchema: z.ZodType<ParamsOf<"terminal/list">> = z.strictObject({
  projectId: projectIdSchema.nullable().exactOptional(),
  sessionId: sessionIdSchema.exactOptional(),
});

const attachSchema: z.ZodType<ParamsOf<"terminal/attach">> = z.strictObject({
  terminalId: terminalIdSchema,
  cols: z.number().int().min(TerminalLimits.minCols).max(TerminalLimits.maxCols).exactOptional(),
  rows: z.number().int().min(TerminalLimits.minRows).max(TerminalLimits.maxRows).exactOptional(),
});

const writeSchema: z.ZodType<ParamsOf<"terminal/write">> = z.strictObject({
  terminalId: terminalIdSchema,
  data: z.string().max(TerminalLimits.maxWriteChars),
});

const resizeSchema: z.ZodType<ParamsOf<"terminal/resize">> = z.strictObject({
  terminalId: terminalIdSchema,
  cols: z.number().int().min(TerminalLimits.minCols).max(TerminalLimits.maxCols),
  rows: z.number().int().min(TerminalLimits.minRows).max(TerminalLimits.maxRows),
});

const idOnlySchema: z.ZodType<ParamsOf<"terminal/kill">> = z.strictObject({
  terminalId: terminalIdSchema,
});

const emptySchema = z.strictObject({});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;

  ctx.settings.declare("terminals.defaultShell", {
    schema: shellPrefSchema,
    default: "auto" satisfies TerminalShellPreference,
  });

  let sessions: Pick<SessionService, "getSummary" | "resolveCwd"> | undefined;
  let notifyActivity = (): void => {};

  const removals = new Set<(path: string) => boolean>();
  const service = new TerminalService(ctx, {
    isRemoving: (cwd) => Array.from(removals).some((contains) => contains(cwd)),
    projects: ctx.projects,
    resolveSessionCwd: (sessionId) => {
      if (sessions === undefined) return undefined;
      const summary = sessions.getSummary(sessionId);
      if (summary === undefined) return "not_found";
      const wtPath = summary.worktree?.path;
      if (wtPath !== undefined && wtPath !== "") {
        return { cwd: wtPath, ensureDir: false, projectId: summary.projectId, isolated: true };
      }
      if (summary.projectId === null) {
        return { cwd: sessions.resolveCwd(sessionId), ensureDir: true, projectId: null, isolated: true };
      }
      return { cwd: sessions.resolveCwd(sessionId), ensureDir: false, projectId: summary.projectId, isolated: false };
    },
    getDefaultShell: () => ctx.settings.get("terminals.defaultShell"),
    now: Date.now,
    onData: (terminalId, data, seq) =>
      ctx.rpc.notifyTopic(`terminal:${terminalId}`, "terminal/data", { terminalId, data, seq }),
    onRemoved: (terminalId) => {
      ctx.rpc.clearTopic(`terminal:${terminalId}`);
      ctx.rpc.notifyOrigin("local", "terminal/removed", { terminalId });
      notifyActivity();
    },
    onExit: (terminalId, exitCode) => {
      ctx.rpc.notifyOrigin("local", "terminal/exit", { terminalId, exitCode });
      notifyActivity();
    },
    onUpdated: (terminal) => {
      ctx.rpc.notifyOrigin("local", "terminal/updated", { terminal });
      notifyActivity();
    },
    logWarn: (message, fields) => logger.warn(message, fields),
  });

  ctx.plugin({
    name: "terminals-activity",
    inject: ["platform"],
    apply(inner: Context) {
      notifyActivity = () => inner.platform.notifyActivityChanged();
      inner.platform.registerActivityProvider("terminals", () => {
        const active = service.list(undefined, undefined).filter((t) => t.status !== "exited");
        return {
          runningTerminals: active.length,
          items: active.slice(0, 6).map((t) => ({
            kind: "terminal" as const,
            label: t.title || t.id,
          })),
        };
      });
      inner.effect(() => () => {
        notifyActivity = () => {};
      });
    },
  });

  ctx.plugin({
    name: "terminals-sessions",
    inject: ["sessions"],
    apply(inner: Context) {
      sessions = inner.sessions;
      inner.on("sessions/deleted", (sessionId) => service.closeSession(sessionId));
      inner.effect(() => () => {
        sessions = undefined;
      });
    },
  });

  ctx.effect(() => () => service.disposeAll());

  ctx.on("git/collectWorktreeUsage", (report) => {
    for (const terminal of service.list()) {
      if (terminal.status !== "exited")
        report(terminal.cwd, { kind: "terminal", id: terminal.id, title: terminal.title });
    }
  });
  ctx.on("git/prepareWorktreeRemoval", ({ contains, block, onRelease }) => {
    for (const terminal of service.list()) {
      if (terminal.status !== "exited" && contains(terminal.cwd)) block(`terminal ${terminal.id} (${terminal.title})`);
    }
    removals.add(contains);
    onRelease(() => removals.delete(contains));
  });

  ctx.on("projects/removed", (projectId) => service.closeProject(projectId));

  ctx.rpc.method("terminal/create", {
    params: createSchema,
    handler: (params) => {
      const terminal = service.create(params);
      notifyActivity();
      return { terminal };
    },
  });
  ctx.rpc.method("terminal/list", {
    params: listSchema,
    handler: ({ projectId, sessionId }) => ({ terminals: service.list(projectId, sessionId) }),
  });
  const attachedByTerminal = new Map<TerminalId, Set<string>>();
  const trackAttach = (terminalId: TerminalId, connId: string): number => {
    let set = attachedByTerminal.get(terminalId);
    if (set === undefined) {
      set = new Set();
      attachedByTerminal.set(terminalId, set);
    }
    set.add(connId);
    return set.size;
  };
  const trackDetach = (terminalId: TerminalId, connId: string): number => {
    const set = attachedByTerminal.get(terminalId);
    if (set === undefined) return 0;
    set.delete(connId);
    if (set.size === 0) attachedByTerminal.delete(terminalId);
    return set.size;
  };
  ctx.on("rpc/disconnected", (connId) => {
    for (const [terminalId, set] of [...attachedByTerminal.entries()]) {
      if (!set.delete(connId)) continue;
      if (set.size === 0) attachedByTerminal.delete(terminalId);
      service.setAttachedClients(terminalId, set.size);
    }
  });

  ctx.rpc.method("terminal/attach", {
    params: attachSchema,
    handler: ({ terminalId, cols, rows }, { connection }) =>
      service.attach(
        terminalId,
        cols,
        rows,
        () => ctx.rpc.subscribe(connection, `terminal:${terminalId}`),
        trackAttach(terminalId, connection),
      ),
  });
  ctx.rpc.method("terminal/detach", {
    params: idOnlySchema,
    handler: ({ terminalId }, { connection }) => {
      const detached = ctx.rpc.unsubscribe(connection, `terminal:${terminalId}`);
      service.setAttachedClients(terminalId, trackDetach(terminalId, connection));
      return { detached };
    },
  });
  ctx.rpc.method("terminal/write", {
    params: writeSchema,
    handler: async ({ terminalId, data }) => {
      await service.write(terminalId, data);
      return { ok: true as const };
    },
  });
  ctx.rpc.method("terminal/resize", {
    params: resizeSchema,
    handler: async ({ terminalId, cols, rows }) => {
      await service.resize(terminalId, cols, rows);
      return { ok: true as const };
    },
  });
  ctx.rpc.method("terminal/kill", {
    params: idOnlySchema,
    handler: async ({ terminalId }) => {
      const killed = await service.kill(terminalId);
      notifyActivity();
      return { killed };
    },
  });
  ctx.rpc.method("terminal/close", {
    params: idOnlySchema,
    handler: async ({ terminalId }) => {
      const closed = await service.close(terminalId);
      notifyActivity();
      return { closed };
    },
  });
  ctx.rpc.method("terminal/shells", {
    params: emptySchema,
    handler: () => ({ shells: service.listShells() }),
  });
}
