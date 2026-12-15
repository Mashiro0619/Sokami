// Shared exclusive home-directory lock (`<homeDir>/.sokami.lock`) coordinating Desktop and Headless Host instances
// so two Hosts never concurrently open the same SQLite database or mix incompatible credential cipher formats (F-P1-79).

import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";

export const HOME_LOCK_FILENAME = ".sokami.lock";
const STALE_PARSE_GRACE_MS = 5_000;
const MAX_ACQUIRE_ATTEMPTS = 4;

export type HomeLockMode = "desktop" | "headless";

export interface HomeLockHandle {
  readonly path: string;
  readonly mode: HomeLockMode;
  release(): void;
}

export class HomeLockBusyError extends Error {
  readonly code = "home.locked";
  readonly lockPath: string;
  readonly ownerPid: number | null;
  readonly ownerMode: string | null;

  constructor(lockPath: string, ownerPid: number | null, ownerMode: string | null) {
    const ownerDesc =
      ownerPid !== null
        ? `${ownerMode ?? "unknown"} process (PID ${ownerPid})`
        : `${ownerMode ?? "another"} Sokami process`;
    super(`Sokami home directory is already in use by ${ownerDesc} (${lockPath}).`);
    this.name = "HomeLockBusyError";
    this.lockPath = lockPath;
    this.ownerPid = ownerPid;
    this.ownerMode = ownerMode;
  }
}

interface LockPayload {
  readonly pid: number;
  readonly mode: HomeLockMode;
  readonly token: string;
  readonly startedAt: number;
}

const inProcessLocks = new Set<string>();

function normalizeKey(homeDir: string): string {
  const abs = resolve(homeDir);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

function readExistingLock(lockPath: string): { payload: LockPayload | null; mtimeMs: number | null } {
  try {
    const stat = lstatSync(lockPath);
    if (!stat.isFile() || stat.size > 4096) {
      return { payload: null, mtimeMs: stat.mtimeMs };
    }
    const raw = readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      (parsed.mode === "desktop" || parsed.mode === "headless") &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0
    ) {
      return {
        payload: {
          pid: parsed.pid,
          mode: parsed.mode,
          token: parsed.token,
          startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
        },
        mtimeMs: stat.mtimeMs,
      };
    }
    return { payload: null, mtimeMs: stat.mtimeMs };
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { payload: null, mtimeMs: null };
    return { payload: null, mtimeMs: Date.now() };
  }
}

/**
 * Acquires an exclusive cross-process (and in-process) lock at `<homeDir>/.sokami.lock`.
 * Reclaims stale lock files left behind by dead PIDs after crashes; fails closed with `HomeLockBusyError` when alive.
 */
export function acquireHomeLock(
  homeDir: string,
  mode: HomeLockMode,
  options?: { readonly isPidAlive?: (pid: number) => boolean; readonly now?: () => number },
): HomeLockHandle {
  const resolvedHome = resolve(homeDir);
  const key = normalizeKey(resolvedHome);
  const lockPath = join(resolvedHome, HOME_LOCK_FILENAME);
  const isAlive = options?.isPidAlive ?? defaultIsPidAlive;
  const now = options?.now ?? Date.now;

  if (inProcessLocks.has(key)) {
    throw new HomeLockBusyError(lockPath, process.pid, mode);
  }

  mkdirSync(resolvedHome, { recursive: true });
  const token = randomUUID();
  const payload: LockPayload = { pid: process.pid, mode, token, startedAt: now() };
  const serialized = `${JSON.stringify(payload)}\n`;

  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt++) {
    let fd: number | undefined;
    try {
      fd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
      const buf = Buffer.from(serialized, "utf8");
      let offset = 0;
      while (offset < buf.byteLength) {
        offset += writeSync(fd, buf, offset, buf.byteLength - offset);
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      inProcessLocks.add(key);

      let released = false;
      return {
        path: lockPath,
        mode,
        release(): void {
          if (released) return;
          released = true;
          inProcessLocks.delete(key);
          try {
            const current = readExistingLock(lockPath).payload;
            if (current === null || current.token === token) {
              unlinkSync(lockPath);
            }
          } catch {
            // Lock already removed or home directory cleaned up.
          }
        },
      };
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close error on failure path.
        }
      }
      if (!isErrno(error, "EEXIST")) throw error;

      const existing = readExistingLock(lockPath);
      if (existing.payload !== null) {
        if (existing.payload.pid === process.pid || isAlive(existing.payload.pid)) {
          throw new HomeLockBusyError(lockPath, existing.payload.pid, existing.payload.mode);
        }
      } else if (existing.mtimeMs !== null && now() - existing.mtimeMs < STALE_PARSE_GRACE_MS) {
        // Another process may be mid-write on the lock file.
        throw new HomeLockBusyError(lockPath, null, null);
      }

      // Stale lock left by a dead process: unlink and retry atomic O_EXCL creation.
      try {
        unlinkSync(lockPath);
      } catch (unlinkErr) {
        if (!isErrno(unlinkErr, "ENOENT")) {
          throw new HomeLockBusyError(lockPath, existing.payload?.pid ?? null, existing.payload?.mode ?? null);
        }
      }
    }
  }

  const finalExisting = readExistingLock(lockPath).payload;
  throw new HomeLockBusyError(lockPath, finalExisting?.pid ?? null, finalExisting?.mode ?? null);
}
