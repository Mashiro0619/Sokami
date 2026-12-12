// TerminalService: manages per-project PTY sessions with strict quotas, snapshot reattach, and clean shutdown.

import { existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { type Context, Service } from "@deepseek-ai/cordis";
import { newId, type ProjectId, type SessionId, SokamiError, type TerminalId } from "@sokami/contracts";
import type { ProjectService } from "@sokami/host-projects";
import {
  type AvailableTerminalShell,
  TerminalErrorCode,
  type TerminalInfo,
  TerminalLimits,
  type TerminalShellPreference,
} from "./protocol.ts";
import { ManagedPtySession } from "./pty-session.ts";
import { detectAvailableShells, resolveTerminalShell } from "./shells.ts";

export interface ResolvedSessionTerminalCwd {
  readonly cwd: string;
  readonly ensureDir: boolean;
  readonly projectId: ProjectId | null;
  readonly isolated: boolean;
}

export interface TerminalServiceDeps {
  projects: Pick<ProjectService, "get">;
  resolveSessionCwd?(sessionId: SessionId): ResolvedSessionTerminalCwd | "not_found" | undefined;
  isRemoving?(cwd: string): boolean;
  getDefaultShell(): TerminalShellPreference;
  now(): number;
  onData(terminalId: TerminalId, data: string): void;
  onExit(terminalId: TerminalId, exitCode: number | null): void;
  onUpdated(terminal: TerminalInfo): void;
  logWarn(message: string, fields?: Record<string, unknown>): void;
}

function clamp(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export class TerminalService extends Service {
  private readonly deps: TerminalServiceDeps;
  private readonly sessions = new Map<TerminalId, ManagedPtySession>();
  private nextTitleSeq = 1;

  constructor(ctx: Context, deps: TerminalServiceDeps) {
    super(ctx, "terminals");
    this.deps = deps;
  }

  listShells(): AvailableTerminalShell[] {
    return detectAvailableShells();
  }

  list(projectId?: ProjectId | null, sessionId?: SessionId): TerminalInfo[] {
    const out: TerminalInfo[] = [];
    for (const session of this.sessions.values()) {
      if (projectId !== undefined && session.projectId !== projectId) continue;
      if (sessionId !== undefined && session.sessionId !== sessionId) continue;
      out.push(session.getInfo());
    }
    return out;
  }

  create(input: {
    projectId?: ProjectId | null;
    sessionId?: SessionId;
    shell?: TerminalShellPreference;
    cols?: number;
    rows?: number;
    title?: string;
  }): TerminalInfo {
    const projectId = input.projectId ?? null;
    let cwd = homedir();
    let scopeSessionId: SessionId | undefined;
    const sessionCwd = input.sessionId !== undefined ? this.deps.resolveSessionCwd?.(input.sessionId) : undefined;
    if (sessionCwd === "not_found") {
      throw new SokamiError(TerminalErrorCode.spawnFailed, `Session "${input.sessionId}" does not exist`, {
        details: {
          projectId,
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        },
      });
    }
    if (sessionCwd !== undefined) {
      if (projectId !== null && sessionCwd.projectId !== projectId) {
        throw new SokamiError(
          TerminalErrorCode.spawnFailed,
          `Session "${input.sessionId}" does not belong to project "${projectId}"`,
          {
            details: {
              projectId,
              ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
            },
          },
        );
      }
      if (sessionCwd.isolated) {
        scopeSessionId = input.sessionId;
      }
      if (sessionCwd.ensureDir) {
        mkdirSync(sessionCwd.cwd, { recursive: true });
      }
      if (!existsSync(sessionCwd.cwd) || !statSync(sessionCwd.cwd).isDirectory()) {
        throw new SokamiError(
          TerminalErrorCode.spawnFailed,
          `Workspace directory "${sessionCwd.cwd}" does not exist on disk`,
          {
            details: {
              projectId,
              ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
              path: sessionCwd.cwd,
            },
          },
        );
      }
      cwd = sessionCwd.cwd;
    } else if (projectId !== null) {
      const project = this.deps.projects.get(projectId);
      if (project === undefined || "removedAt" in project) {
        throw new SokamiError(TerminalErrorCode.projectNotFound, `Project "${projectId}" does not exist`, {
          details: { projectId },
        });
      }
      if (!existsSync(project.path) || !statSync(project.path).isDirectory()) {
        throw new SokamiError(
          TerminalErrorCode.spawnFailed,
          `Project directory "${project.path}" does not exist on disk`,
          { details: { projectId, path: project.path } },
        );
      }
      cwd = project.path;
    }

    if (this.deps.isRemoving?.(cwd))
      throw new SokamiError(TerminalErrorCode.spawnFailed, "Worktree removal in progress", { details: { cwd } });
    let scopeCount = 0;
    for (const existing of this.sessions.values()) {
      if (existing.projectId === projectId && existing.sessionId === scopeSessionId) scopeCount += 1;
    }
    if (scopeCount >= TerminalLimits.maxPerScope || this.sessions.size >= TerminalLimits.maxTotal) {
      throw new SokamiError(TerminalErrorCode.limitReached, "Maximum open terminal limit reached", {
        details: { scopeCount, total: this.sessions.size },
      });
    }

    const shell = resolveTerminalShell(input.shell ?? this.deps.getDefaultShell());
    const cols = clamp(input.cols, TerminalLimits.minCols, TerminalLimits.maxCols, TerminalLimits.defaultCols);
    const rows = clamp(input.rows, TerminalLimits.minRows, TerminalLimits.maxRows, TerminalLimits.defaultRows);
    const id = newId("trm");
    const title = input.title?.trim() || `${shell.label} #${this.nextTitleSeq++}`;

    let managed: ManagedPtySession;
    try {
      managed = new ManagedPtySession({
        id,
        projectId,
        ...(scopeSessionId !== undefined ? { sessionId: scopeSessionId } : {}),
        title,
        shell,
        cwd,
        cols,
        rows,
        now: this.deps.now,
        onData: (terminalId, data) => this.deps.onData(terminalId, data),
        onExit: (terminalId, info) => {
          this.deps.onExit(terminalId, info.exitCode);
          this.deps.onUpdated(info);
        },
        logWarn: this.deps.logWarn,
      });
    } catch (error) {
      throw new SokamiError(TerminalErrorCode.spawnFailed, `Failed to start terminal "${shell.label}"`, {
        cause: error,
      });
    }

    this.sessions.set(id, managed);
    const info = managed.getInfo();
    this.deps.onUpdated(info);
    return info;
  }

  async attach(
    terminalId: TerminalId,
    cols?: number,
    rows?: number,
  ): Promise<{ readonly terminal: TerminalInfo; readonly snapshot: string }> {
    const session = this.requireSession(terminalId);
    if (cols !== undefined && rows !== undefined) {
      session.resize(
        clamp(cols, TerminalLimits.minCols, TerminalLimits.maxCols, TerminalLimits.defaultCols),
        clamp(rows, TerminalLimits.minRows, TerminalLimits.maxRows, TerminalLimits.defaultRows),
      );
    }
    const snapshot = await session.serializeSnapshot();
    return { terminal: session.getInfo(), snapshot };
  }

  write(terminalId: TerminalId, data: string): void {
    const session = this.requireSession(terminalId);
    session.write(data);
  }

  resize(terminalId: TerminalId, cols: number, rows: number): void {
    const session = this.requireSession(terminalId);
    session.resize(
      clamp(cols, TerminalLimits.minCols, TerminalLimits.maxCols, TerminalLimits.defaultCols),
      clamp(rows, TerminalLimits.minRows, TerminalLimits.maxRows, TerminalLimits.defaultRows),
    );
  }

  kill(terminalId: TerminalId): Promise<boolean> {
    const session = this.requireSession(terminalId);
    return session.kill();
  }

  async close(terminalId: TerminalId): Promise<boolean> {
    const session = this.sessions.get(terminalId);
    if (session === undefined) return false;
    this.sessions.delete(terminalId);
    await session.close();
    return true;
  }

  async closeProject(projectId: ProjectId): Promise<void> {
    const victims: ManagedPtySession[] = [];
    for (const [id, session] of this.sessions) {
      if (session.projectId === projectId) {
        this.sessions.delete(id);
        victims.push(session);
      }
    }
    await Promise.all(victims.map((session) => session.close()));
  }

  async closeSession(sessionId: SessionId): Promise<void> {
    const victims: ManagedPtySession[] = [];
    for (const [id, session] of this.sessions) {
      if (session.sessionId === sessionId) {
        this.sessions.delete(id);
        victims.push(session);
      }
    }
    await Promise.all(victims.map((session) => session.close()));
  }

  async disposeAll(): Promise<void> {
    const all = Array.from(this.sessions.values());
    this.sessions.clear();
    await Promise.all(all.map((session) => session.close()));
  }

  private requireSession(terminalId: TerminalId): ManagedPtySession {
    const session = this.sessions.get(terminalId);
    if (session === undefined) {
      throw new SokamiError(TerminalErrorCode.notFound, `Terminal "${terminalId}" does not exist`, {
        details: { terminalId },
      });
    }
    return session;
  }
}
