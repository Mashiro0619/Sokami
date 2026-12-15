// SandboxService (`ctx.sandbox`): manages Tier 1 OS write sandboxing (Windows zero-UAC ACL, macOS sandbox-exec,
// Linux bwrap), per-session isolated private temp directories, and Tier 2 instantiable egress proxies + sentinels.

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, Service } from "@deepseek-ai/cordis";
import type { SessionId } from "@sokami/contracts";
import type { SettingsService } from "@sokami/host-settings";
import { type SessionEgressProxy, startSessionEgressProxy } from "./network-guard.ts";
import { buildLinuxBwrapArgs, wrapInvocationMacOs } from "./posix-sandbox.ts";
import { type SandboxBackendKind, type SandboxMode, SandboxSettingsKey, type SandboxStatus } from "./protocol.ts";
import {
  assertDisjointSandboxPaths,
  computeCapabilitySid,
  ensurePrivateSessionTempDir,
  grantWindowsReadExecuteAcl,
  grantWindowsWriteAcl,
  probeWindowsAclSandbox,
  resolveWinAclRunner,
  revokeWindowsReadExecuteAcl,
  revokeWindowsWriteAcl,
} from "./windows-acl.ts";

export interface SandboxServiceDeps {
  readonly getTempBaseDir: () => string;
  readonly getSettings: () => Pick<SettingsService, "get"> | undefined;
  readonly warn: (message: string, fields: Record<string, unknown>) => void;
}

export interface PreparedShellExecution {
  readonly executable: string;
  readonly args: string[];
  readonly extraEnv: Record<string, string>;
  readonly tempDir?: string;
  readonly workspaceSid?: string;
  readonly backend: SandboxBackendKind;
  readonly cleanup?: () => void;
}

function hasBinary(cmd: string): boolean {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", [cmd], {
      stdio: "ignore",
      timeout: 2_000,
    });
    return true;
  } catch {
    return false;
  }
}

function isWindowsUncPath(p: string): boolean {
  return process.platform === "win32" && /^[\\/]{2}/u.test(p);
}

export class SandboxService extends Service {
  private readonly deps: SandboxServiceDeps;
  private readonly sessionTempDirs = new Map<string, string>();
  private readonly sessionProxies = new Map<string, SessionEgressProxy>();
  private readonly pendingProxies = new Map<string, Promise<SessionEgressProxy>>();
  private readonly scopeEpochs = new Map<string, number>();
  private readonly grantedTempAcls = new Map<string, { readonly dir: string; readonly sid: string }>();
  private readonly grantedWorkspaceAcls = new Map<string, { readonly dir: string; readonly sid: string }>();
  private readonly grantedReadOnlyAcls = new Map<string, Array<{ readonly dir: string; readonly sid: string }>>();
  private backendStatus: { backend: SandboxBackendKind; available: boolean; reason?: string } | null = null;
  private proxyGeneration = 0;
  private disposed = false;

  constructor(ctx: Context, deps: SandboxServiceDeps) {
    super(ctx, "sandbox");
    this.deps = deps;
  }

  getMode(): SandboxMode {
    const raw = this.deps.getSettings()?.get(SandboxSettingsKey.mode);
    return raw === "off" || raw === "read-only" || raw === "workspace-write" ? raw : "workspace-write";
  }

  isNetworkProxyEnabled(): boolean {
    return this.deps.getSettings()?.get(SandboxSettingsKey.networkProxyEnabled) === true;
  }

  async detectBackend(): Promise<{ backend: SandboxBackendKind; available: boolean; reason?: string }> {
    if (this.backendStatus !== null) return this.backendStatus;
    if (process.platform === "win32") {
      const probe = await probeWindowsAclSandbox();
      this.backendStatus = {
        backend: "windows-acl",
        available: probe.available,
        ...(probe.reason !== undefined ? { reason: probe.reason } : {}),
      };
      return this.backendStatus;
    }
    if (process.platform === "darwin") {
      const ok = hasBinary("sandbox-exec");
      this.backendStatus = {
        backend: "macos-seatbelt",
        available: ok,
        ...(!ok ? { reason: "/usr/bin/sandbox-exec not found" } : {}),
      };
      return this.backendStatus;
    }
    if (process.platform === "linux") {
      const ok = hasBinary("bwrap");
      this.backendStatus = {
        backend: "linux-bwrap",
        available: ok,
        ...(!ok ? { reason: "bwrap (bubblewrap) not found in PATH" } : {}),
      };
      return this.backendStatus;
    }
    this.backendStatus = { backend: "none", available: false, reason: `Unsupported platform: ${process.platform}` };
    return this.backendStatus;
  }

  async status(): Promise<SandboxStatus> {
    const detected = await this.detectBackend();
    return {
      mode: this.getMode(),
      backend: detected.backend,
      available: detected.available,
      networkProxyEnabled: this.isNetworkProxyEnabled(),
      ...(detected.reason !== undefined ? { reason: detected.reason } : {}),
    };
  }

  private lockDir(): string {
    return join(this.deps.getTempBaseDir() || tmpdir(), "sandbox-locks");
  }

  /** Gets or creates an isolated private temp directory (disjoint from workspaceRoot, off C: when configured). */
  getOrCreateSessionTempDir(scopeKey: string, workspaceRoot?: string): string {
    const existing = this.sessionTempDirs.get(scopeKey);
    if (existing !== undefined) return existing;
    const base = this.deps.getTempBaseDir() || tmpdir();
    const dir = ensurePrivateSessionTempDir(base, scopeKey, workspaceRoot);
    this.sessionTempDirs.set(scopeKey, dir);
    return dir;
  }

  /** Returns a host-only-writable directory for shell wrapper scripts (disjoint from workspace & sandbox tempDir). */
  getOrCreateShellWrapperDir(): string {
    const dir = join(this.deps.getTempBaseDir() || tmpdir(), "shell-wrappers");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Returns an isolated empty directory suitable as a read-only sandbox root for cwd-less stdio processes. */
  getOrCreateEmptyReadOnlyRoot(): string {
    const dir = join(this.deps.getTempBaseDir() || tmpdir(), "sandbox-empty");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Gets or starts an instantiable Tier 2 egress proxy for a scope when `sandbox.networkProxyEnabled` is true. */
  async getOrCreateSessionProxy(scopeKey: string): Promise<SessionEgressProxy> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.disposed) {
        throw new Error("SandboxService is disposed");
      }
      const existing = this.sessionProxies.get(scopeKey);
      if (existing !== undefined) return existing;
      const inflight = this.pendingProxies.get(scopeKey);
      if (inflight !== undefined) {
        const waitGen = this.proxyGeneration;
        const waitEpoch = this.scopeEpochs.get(scopeKey) ?? 0;
        const proxy = await inflight;
        if (this.disposed || (this.scopeEpochs.get(scopeKey) ?? 0) !== waitEpoch) {
          throw new Error("SandboxService scope cleaned up while starting egress proxy");
        }
        if (this.proxyGeneration !== waitGen) {
          continue;
        }
        return proxy;
      }
      const gen = this.proxyGeneration;
      const scopeEpoch = this.scopeEpochs.get(scopeKey) ?? 0;
      const allowedDomains = this.deps.getSettings()?.get(SandboxSettingsKey.allowedDomains) ?? [];
      const deniedDomains = this.deps.getSettings()?.get(SandboxSettingsKey.deniedDomains) ?? [];
      const startPromise = startSessionEgressProxy({
        ...(allowedDomains.length > 0 ? { allowedDomains } : {}),
        ...(deniedDomains.length > 0 ? { deniedDomains } : {}),
        denyPrivate: true,
      })
        .then(async (proxy) => {
          if (this.disposed || (this.scopeEpochs.get(scopeKey) ?? 0) !== scopeEpoch) {
            await proxy.close().catch(() => {});
            throw new Error("SandboxService scope cleaned up while starting egress proxy");
          }
          if (this.proxyGeneration !== gen) {
            await proxy.close().catch(() => {});
            return proxy;
          }
          this.sessionProxies.set(scopeKey, proxy);
          return proxy;
        })
        .finally(() => {
          if (this.pendingProxies.get(scopeKey) === startPromise) {
            this.pendingProxies.delete(scopeKey);
          }
        });
      this.pendingProxies.set(scopeKey, startPromise);
      const proxy = await startPromise;
      if (this.disposed || (this.scopeEpochs.get(scopeKey) ?? 0) !== scopeEpoch) {
        throw new Error("SandboxService scope cleaned up while starting egress proxy");
      }
      if (this.proxyGeneration !== gen) {
        continue;
      }
      return proxy;
    }
    throw new Error("SandboxService egress proxy invalidated repeatedly");
  }

  /** Closes all cached session/process egress proxies so policy updates take effect immediately on the next spawn. */
  async invalidateProxies(): Promise<void> {
    this.proxyGeneration += 1;
    const pending = [...this.pendingProxies.entries()];
    const entries = [...this.sessionProxies.entries()];
    for (const [k, p] of pending) {
      if (this.pendingProxies.get(k) === p) this.pendingProxies.delete(k);
    }
    for (const [k, proxy] of entries) {
      if (this.sessionProxies.get(k) === proxy) this.sessionProxies.delete(k);
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending.map(([, p]) => p));
    }
    await Promise.allSettled(entries.map(([, proxy]) => proxy.close().catch(() => {})));
  }

  private async prepareScopedExecution(input: {
    readonly scopeKey: string;
    readonly workspaceRoot: string;
    readonly executable: string;
    readonly args: readonly string[];
    readonly readOnlyDirs?: readonly string[];
    readonly modeOverride?: SandboxMode;
    readonly ephemeral?: boolean;
  }): Promise<PreparedShellExecution> {
    const mode = input.modeOverride ?? this.getMode();
    if (mode === "off") {
      return {
        executable: input.executable,
        args: [...input.args],
        extraEnv: {},
        backend: "none",
      };
    }

    const tempDir = this.getOrCreateSessionTempDir(input.scopeKey, input.workspaceRoot);

    const extraEnv: Record<string, string> = {
      TEMP: tempDir,
      TMP: tempDir,
      TMPDIR: tempDir,
    };

    let proxyPort: number | undefined;
    if (this.isNetworkProxyEnabled()) {
      const proxy = await this.getOrCreateSessionProxy(input.scopeKey);
      proxyPort = proxy.port;
      Object.assign(extraEnv, proxy.proxyEnv(input.scopeKey));
    }

    const cleanup =
      input.ephemeral === true
        ? () => {
            void this.cleanupScope(input.scopeKey);
          }
        : undefined;

    try {
      const detected = await this.detectBackend();
      if (!detected.available) {
        throw new Error(
          `Sandbox mode "${mode}" is active, but OS sandbox backend "${detected.backend}" is unavailable: ${detected.reason ?? "not supported"}`,
        );
      }

      if (detected.backend === "macos-seatbelt") {
        const wrapped = wrapInvocationMacOs({
          mode,
          workspaceRoot: input.workspaceRoot,
          tempDir,
          executable: input.executable,
          args: input.args,
          ...(proxyPort !== undefined ? { proxyPort } : {}),
        });
        return {
          executable: wrapped.executable,
          args: wrapped.args,
          extraEnv: { ...extraEnv, ...wrapped.extraEnv },
          tempDir,
          backend: "macos-seatbelt",
          ...(cleanup !== undefined ? { cleanup } : {}),
        };
      }

      if (detected.backend === "linux-bwrap") {
        if (mode === "read-only" && proxyPort !== undefined) {
          throw new Error(
            'Linux bwrap read-only sandbox requires "--unshare-net" and cannot combine with loopback egress proxy without a Unix socket bridge.',
          );
        }
        const wrapped = buildLinuxBwrapArgs({
          mode,
          workspaceRoot: input.workspaceRoot,
          tempDir,
          executable: input.executable,
          args: input.args,
          unshareNet: mode === "read-only" && proxyPort === undefined,
        });
        return {
          executable: wrapped.executable,
          args: wrapped.args,
          extraEnv,
          tempDir,
          backend: "linux-bwrap",
          ...(cleanup !== undefined ? { cleanup } : {}),
        };
      }

      if (detected.backend === "windows-acl") {
        if (isWindowsUncPath(input.workspaceRoot)) {
          throw new Error(
            `Sandbox mode "${mode}" refuses unsandboxed execution on UNC / network share path "${input.workspaceRoot}". Switch sandbox.mode to "off" explicitly if intended.`,
          );
        }
        const runner = resolveWinAclRunner();
        if (runner === null) {
          throw new Error(
            `Sandbox mode "${mode}" is active, but no usable Windows sandbox runner (sokami-win-sandbox.exe or unpacked node runner) was found.`,
          );
        }
        const lockDir = this.lockDir();
        const workspaceSid = computeCapabilitySid("workspace", input.workspaceRoot);
        const tmpSid = computeCapabilitySid("temp", tempDir);
        if (mode === "workspace-write") {
          // Always invoke `grantWindowsWriteAcl(..., { protectWorkspaceSubpaths: true })` (O(1) idempotent fast-skip
          // via `hasExactAce`) so protected subpaths created later (e.g. `.git`, `.mcp.json`, `.sokami`) are locked immediately.
          await grantWindowsWriteAcl(input.workspaceRoot, workspaceSid, lockDir, {
            protectWorkspaceSubpaths: true,
          });
          this.grantedWorkspaceAcls.set(input.workspaceRoot.toLowerCase(), {
            dir: input.workspaceRoot,
            sid: workspaceSid,
          });
        }
        // Grant isolated private tempDir write ACL in BOTH `workspace-write` and `read-only` modes (matches macOS/Linux).
        const existingTmp = this.grantedTempAcls.get(input.scopeKey);
        if (existingTmp === undefined || existingTmp.dir !== tempDir) {
          await grantWindowsWriteAcl(tempDir, tmpSid, lockDir);
          this.grantedTempAcls.set(input.scopeKey, { dir: tempDir, sid: tmpSid });
        }
        // Grant strictly read+execute (`RX`, zero write bits, integrity label untouched) on host-owned helper directories
        // such as `shell-wrappers/` so sandboxed PowerShell can execute wrapper scripts without ever modifying them.
        if (input.readOnlyDirs !== undefined && input.readOnlyDirs.length > 0) {
          let grantedList = this.grantedReadOnlyAcls.get(input.scopeKey);
          if (grantedList === undefined) {
            grantedList = [];
            this.grantedReadOnlyAcls.set(input.scopeKey, grantedList);
          }
          for (const roDir of input.readOnlyDirs) {
            if (roDir === "") continue;
            assertDisjointSandboxPaths(input.workspaceRoot, roDir);
            assertDisjointSandboxPaths(tempDir, roDir);
            if (!grantedList.some((entry) => entry.dir === roDir && entry.sid === tmpSid)) {
              await grantWindowsReadExecuteAcl(roDir, tmpSid, lockDir);
              grantedList.push({ dir: roDir, sid: tmpSid });
            }
          }
        }
        if (runner.kind === "native-exe") {
          return {
            executable: runner.executable,
            args: [
              "--mode",
              mode,
              "--workspace",
              input.workspaceRoot,
              "--temp",
              tempDir,
              ...(mode === "workspace-write" ? ["--ws-sid", workspaceSid] : []),
              "--tmp-sid",
              tmpSid,
              "--skip-dacls",
              "--",
              input.executable,
              ...input.args,
            ],
            extraEnv,
            tempDir,
            workspaceSid,
            backend: "windows-acl",
            ...(cleanup !== undefined ? { cleanup } : {}),
          };
        }
        return {
          executable: runner.executable,
          args: [
            runner.scriptPath,
            "--mode",
            mode,
            "--workspace",
            input.workspaceRoot,
            "--temp",
            tempDir,
            "--lock-dir",
            lockDir,
            "--skip-dacls",
            "--",
            input.executable,
            ...input.args,
          ],
          extraEnv,
          tempDir,
          workspaceSid,
          backend: "windows-acl",
          ...(cleanup !== undefined ? { cleanup } : {}),
        };
      }

      throw new Error(`Sandbox mode "${mode}" has no supported OS sandbox backend on platform "${process.platform}".`);
    } catch (err) {
      cleanup?.();
      throw err;
    }
  }

  /**
   * Prepares a session-scoped shell execution with:
   * - Isolated per-session `TEMP`/`TMP`/`TMPDIR` directory (disjoint from workspaceRoot, off C: when configured).
   * - Tier 1 OS write sandbox wrapping: Windows zero-UAC ACL + Restricted Token (`win-acl-runner`), macOS Seatbelt
   *   (`sandbox-exec`), or Linux Bubblewrap (`bwrap`).
   * - Tier 2 per-session loopback egress proxy env when `sandbox.networkProxyEnabled` is enabled.
   */
  async prepareShellExecution(input: {
    readonly sessionId: SessionId;
    readonly workspaceRoot: string;
    readonly executable: string;
    readonly args: readonly string[];
    readonly readOnlyDirs?: readonly string[];
    readonly modeOverride?: SandboxMode;
  }): Promise<PreparedShellExecution> {
    return await this.prepareScopedExecution({
      scopeKey: input.sessionId,
      workspaceRoot: input.workspaceRoot,
      executable: input.executable,
      args: input.args,
      ...(input.readOnlyDirs !== undefined ? { readOnlyDirs: input.readOnlyDirs } : {}),
      ...(input.modeOverride !== undefined ? { modeOverride: input.modeOverride } : {}),
      ephemeral: false,
    });
  }

  /**
   * Prepares a non-session process execution (e.g., stdio MCP server or shell hook) with an ephemeral per-process
   * private temp directory and Tier 1 OS sandbox confinement. Callers MUST invoke `prepared.cleanup?.()` on exit.
   */
  async prepareProcessExecution(input: {
    readonly scopeKey: string;
    readonly workspaceRoot: string;
    readonly executable: string;
    readonly args: readonly string[];
    readonly modeOverride?: SandboxMode;
  }): Promise<PreparedShellExecution> {
    return await this.prepareScopedExecution({
      scopeKey: input.scopeKey,
      workspaceRoot: input.workspaceRoot,
      executable: input.executable,
      args: input.args,
      ...(input.modeOverride !== undefined ? { modeOverride: input.modeOverride } : {}),
      ephemeral: true,
    });
  }

  private async cleanupScope(scopeKey: string): Promise<void> {
    this.scopeEpochs.set(scopeKey, (this.scopeEpochs.get(scopeKey) ?? 0) + 1);
    const pending = this.pendingProxies.get(scopeKey);
    if (pending !== undefined) {
      this.pendingProxies.delete(scopeKey);
      await pending.catch(() => {});
    }
    const proxy = this.sessionProxies.get(scopeKey);
    if (proxy !== undefined) {
      this.sessionProxies.delete(scopeKey);
      await proxy.close().catch(() => {});
    }
    const grantedTemp = this.grantedTempAcls.get(scopeKey);
    if (grantedTemp !== undefined) {
      this.grantedTempAcls.delete(scopeKey);
      await revokeWindowsWriteAcl(grantedTemp.dir, grantedTemp.sid, this.lockDir()).catch(() => {});
    }
    const grantedReadOnly = this.grantedReadOnlyAcls.get(scopeKey);
    if (grantedReadOnly !== undefined) {
      this.grantedReadOnlyAcls.delete(scopeKey);
      for (const entry of grantedReadOnly) {
        await revokeWindowsReadExecuteAcl(entry.dir, entry.sid, this.lockDir()).catch(() => {});
      }
    }
    const dir = this.sessionTempDirs.get(scopeKey);
    if (dir !== undefined) {
      this.sessionTempDirs.delete(scopeKey);
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of temp dir.
      }
    }
  }

  /** Tears down per-session private temp dir (revoking Windows temp ACL) & egress proxy when a session is deleted. */
  async cleanupSession(sessionId: SessionId): Promise<void> {
    await this.cleanupScope(sessionId);
  }

  /**
   * Reclaims Windows workspace capability ACEs + Low Mandatory Integrity Label when a project is removed or relocated
   * (F-P1-22), leaving unrelated foreign grants intact.
   */
  async cleanupWorkspace(workspaceRoot: string): Promise<boolean> {
    const key = workspaceRoot.toLowerCase();
    const tracked = this.grantedWorkspaceAcls.get(key);
    this.grantedWorkspaceAcls.delete(key);
    if (process.platform !== "win32") return false;
    const dir = tracked?.dir ?? workspaceRoot;
    const sid = tracked?.sid ?? computeCapabilitySid("workspace", dir);
    return await revokeWindowsWriteAcl(dir, sid, this.lockDir(), { protectWorkspaceSubpaths: true }).catch(() => false);
  }

  /** Reclaims workspace ACLs + Low IL labels for tracked workspaces no longer owned by any active project (F-P1-22). */
  async reconcileActiveWorkspaces(activeProjectPaths: readonly string[]): Promise<number> {
    if (process.platform !== "win32" || this.grantedWorkspaceAcls.size === 0) return 0;
    const activeLower = new Set(activeProjectPaths.map((p) => p.replace(/[\\/]+$/u, "").toLowerCase()));
    let revoked = 0;
    for (const [key, entry] of [...this.grantedWorkspaceAcls.entries()]) {
      const normalized = entry.dir.replace(/[\\/]+$/u, "").toLowerCase();
      if (activeLower.has(normalized)) continue;
      this.grantedWorkspaceAcls.delete(key);
      const ok = await revokeWindowsWriteAcl(entry.dir, entry.sid, this.lockDir(), {
        protectWorkspaceSubpaths: true,
      }).catch(() => false);
      if (ok) revoked += 1;
    }
    return revoked;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const ids = new Set<string>([
      ...this.pendingProxies.keys(),
      ...this.sessionProxies.keys(),
      ...this.sessionTempDirs.keys(),
      ...this.grantedTempAcls.keys(),
      ...this.grantedReadOnlyAcls.keys(),
    ]);
    await Promise.allSettled([...ids].map((id) => this.cleanupScope(id)));
  }
}
