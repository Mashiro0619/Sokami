// Crash-loop boot guard and CLI safe-mode flag detection for external plugins.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SafeModeReason } from "@sokami/host-platform/protocol";
import { z } from "zod";

/** Name of the crash-counter file stored inside the per-home Electron runtime directory. */
export const BOOT_GUARD_FILENAME = "boot-guard.json";

/** Consecutive unconfirmed boots with external plugins enabled before entering one-shot safe mode automatically. */
export const BOOT_GUARD_THRESHOLD = 2;

/** How long the Host must stay up after reporting `host/bootStable` before `pendingCrashes` resets to `0`. */
export const BOOT_STABLE_GRACE_MS = 5_000;

/** Persisted state of `boot-guard.json`. Corrupt files degrade safely to `{ pendingCrashes: 0 }`. */
export interface BootGuardState {
  readonly pendingCrashes: number;
  readonly updatedAt?: string;
}

const bootGuardSchema = z.strictObject({
  pendingCrashes: z.number().int().min(0).max(100),
  updatedAt: z.string().exactOptional(),
});

/** Detects whether process argv explicitly requests starting without external plugins. */
export function hasSafeModeFlag(argv: readonly string[]): boolean {
  return argv.some((arg) => arg === "--safe-mode" || arg === "--disable-plugins");
}

/** Checks whether the `<root>/plugins/registry.json` file currently records at least one enabled external plugin. */
export function hasEnabledExternalPlugins(pluginsDir: string): boolean {
  const registryPath = join(pluginsDir, "registry.json");
  if (!existsSync(registryPath)) return false;
  try {
    const raw = JSON.parse(readFileSync(registryPath, "utf8")) as unknown;
    if (typeof raw !== "object" || raw === null || !("plugins" in raw)) return false;
    const list = (raw as { plugins?: unknown }).plugins;
    if (!Array.isArray(list)) return false;
    return list.some(
      (item) => typeof item === "object" && item !== null && (item as { enabled?: unknown }).enabled === true,
    );
  } catch {
    return false;
  }
}

/** Reads `boot-guard.json`. Missing or malformed content degrades safely to `0` pending crashes. */
export function readBootGuard(path: string): BootGuardState {
  try {
    const parsed = bootGuardSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (parsed.success) return parsed.data;
  } catch {
    // Missing or corrupt file never blocks startup.
  }
  return { pendingCrashes: 0 };
}

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_MAX_ATTEMPTS = 6;

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Fallback if SharedArrayBuffer is unavailable in the host runtime.
  }
}

/** Atomically writes `boot-guard.json` via a sibling temp file + Windows-retryable rename. */
export function writeBootGuard(path: string, state: BootGuardState): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    for (let attempt = 1; ; attempt += 1) {
      try {
        renameSync(temp, path);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt >= RENAME_MAX_ATTEMPTS || code === undefined || !RETRYABLE_RENAME_CODES.has(code)) {
          throw error;
        }
        sleepSyncMs(10 * attempt);
      }
    }
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Ignore cleanup failure; surface original error.
    }
    throw error;
  }
}

export interface BootDecision {
  readonly disablePlugins: boolean;
  readonly safeModeReason?: SafeModeReason;
  readonly pendingCrashes: number;
}

/**
 * Decides whether this boot enters Safe Mode and updates `boot-guard.json` atomically.
 * - CLI `--safe-mode` / `--disable-plugins` → `reason: "cli"` (does not increment counter).
 * - Otherwise, if `pendingCrashes >= BOOT_GUARD_THRESHOLD` → one-shot `reason: "crash_guard"` and resets counter to `0`
 *   so the next normal restart retries plugins cleanly after the user fixes or disables the broken plugin.
 * - Otherwise, when `hasPlugins` is true, increments `pendingCrashes` before launching the Host; reset via `clearBootGuard()`.
 */
export function beginGuardedBoot(
  guardPath: string,
  options: {
    readonly argv: readonly string[];
    readonly hasPlugins: boolean;
    readonly now?: () => string;
    readonly onError?: (error: unknown) => void;
  },
): BootDecision {
  const now = options.now ?? (() => new Date().toISOString());
  const current = readBootGuard(guardPath);
  if (hasSafeModeFlag(options.argv)) {
    return { disablePlugins: true, safeModeReason: "cli", pendingCrashes: current.pendingCrashes };
  }
  if (!options.hasPlugins) {
    if (current.pendingCrashes !== 0) {
      safeWrite(guardPath, { pendingCrashes: 0, updatedAt: now() }, options.onError);
    }
    return { disablePlugins: false, pendingCrashes: 0 };
  }
  if (current.pendingCrashes >= BOOT_GUARD_THRESHOLD) {
    safeWrite(guardPath, { pendingCrashes: 0, updatedAt: now() }, options.onError);
    return { disablePlugins: true, safeModeReason: "crash_guard", pendingCrashes: 0 };
  }
  const next = current.pendingCrashes + 1;
  safeWrite(guardPath, { pendingCrashes: next, updatedAt: now() }, options.onError);
  return { disablePlugins: false, pendingCrashes: next };
}

/** Clears the pending crash counter once the Host is confirmed healthy. */
export function clearBootGuard(
  guardPath: string,
  now: () => string = () => new Date().toISOString(),
  onError?: (error: unknown) => void,
): void {
  const current = readBootGuard(guardPath);
  if (current.pendingCrashes === 0) return;
  safeWrite(guardPath, { pendingCrashes: 0, updatedAt: now() }, onError);
}

function safeWrite(path: string, state: BootGuardState, onError?: (error: unknown) => void): void {
  try {
    writeBootGuard(path, state);
  } catch (error) {
    onError?.(error);
  }
}
