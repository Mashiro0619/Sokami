// Stdio LSP client managing one language server process per `(projectRoot, serverId)`.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  attachProcessTreeGuard,
  type ProcessTreeGuard,
  resolveSafeSubprocessLaunch,
  type SafeSubprocessLaunch,
} from "@sokami/process-tree";
import { encodeLspMessage, LspMessageParser } from "./framing.ts";
import { detectLspLanguageId, type ResolvedLspServer } from "./presets.ts";
import type { LspDiagnosticItem, LspDiagnosticSeverity } from "./protocol.ts";

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface RawLspDiagnostic {
  range?: {
    start?: { line?: number; character?: number };
    end?: { line?: number; character?: number };
  };
  severity?: number;
  code?: string | number;
  source?: string;
  message?: string;
}

function mapLspSeverity(code: number | undefined): LspDiagnosticSeverity {
  switch (code) {
    case 1:
      return "error";
    case 2:
      return "warning";
    case 3:
      return "info";
    case 4:
      return "hint";
    default:
      return "error";
  }
}

function normalizeUriKey(uri: string): string {
  try {
    const filePath = fileURLToPath(uri);
    return process.platform === "win32" ? filePath.toLowerCase() : filePath;
  } catch {
    return uri.toLowerCase();
  }
}

function mapDiagnostics(
  filePath: string,
  fallbackSource: string,
  rawList: readonly RawLspDiagnostic[],
): LspDiagnosticItem[] {
  const items: LspDiagnosticItem[] = [];
  for (const raw of rawList) {
    if (typeof raw.message !== "string" || raw.message.trim() === "") continue;
    const startLine = Math.max(1, (raw.range?.start?.line ?? 0) + 1);
    const startCol = Math.max(1, (raw.range?.start?.character ?? 0) + 1);
    const endLine = raw.range?.end?.line !== undefined ? Math.max(startLine, raw.range.end.line + 1) : undefined;
    const endCol = raw.range?.end?.character !== undefined ? Math.max(1, raw.range.end.character + 1) : undefined;
    items.push({
      filePath,
      line: startLine,
      col: startCol,
      ...(endLine !== undefined ? { endLine } : {}),
      ...(endCol !== undefined ? { endCol } : {}),
      severity: mapLspSeverity(raw.severity),
      message: raw.message.trim(),
      source: typeof raw.source === "string" && raw.source !== "" ? raw.source : `lsp:${fallbackSource}`,
      ...(raw.code !== undefined ? { code: String(raw.code) } : {}),
    });
  }
  return items;
}

export function resolveLspSpawn(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): SafeSubprocessLaunch {
  const resolved = resolveSafeSubprocessLaunch(command, args, platform);
  if ("error" in resolved) {
    throw new Error("Refused to spawn Windows LSP batch shim with unsafe shell characters");
  }
  return resolved;
}

export class LspClientProcess {
  readonly server: ResolvedLspServer;
  readonly projectRoot: string;

  private proc: ChildProcessWithoutNullStreams | null = null;
  private readonly parser = new LspMessageParser();
  private guard: ProcessTreeGuard | null = null;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly openDocs = new Map<string, { version: number; hash: string }>();
  private readonly latestPublished = new Map<string, LspDiagnosticItem[]>();
  private readonly publishWaiters = new Map<string, Set<(published: boolean) => void>>();
  private readonly fileQueues = new Map<string, Promise<unknown>>();
  private nextId = 1;
  private initPromise: Promise<void> | null = null;
  private supportsPullDiagnostics = false;
  private closed = false;
  lastUsedAt = Date.now();

  constructor(projectRoot: string, server: ResolvedLspServer) {
    this.projectRoot = projectRoot;
    this.server = server;
  }

  get isRunning(): boolean {
    return this.proc !== null && !this.closed && this.proc.exitCode === null;
  }

  async ensureInitialized(): Promise<void> {
    if (this.closed) throw new Error("LSP client is closed");
    if (this.initPromise !== null) return this.initPromise;
    this.initPromise = this.startAndInitialize().catch((error: unknown) => {
      this.initPromise = null;
      throw error;
    });
    return this.initPromise;
  }

  private async startAndInitialize(): Promise<void> {
    const launch = resolveLspSpawn(this.server.command, this.server.args);
    const child = spawn(launch.command, [...launch.args], {
      cwd: this.projectRoot,
      ...(launch.env !== undefined ? { env: launch.env } : {}),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
      ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    this.proc = child;
    const guard = attachProcessTreeGuard(child.pid);
    this.guard = guard;

    child.stdout.on("data", (chunk: Buffer) => {
      if (this.proc !== child) return;
      for (const message of this.parser.push(chunk)) {
        this.handleMessage(message);
      }
    });
    // Drain stderr so buffers never block the server process.
    child.stderr.on("data", () => {});
    child.on("exit", () => {
      guard.close();
      if (this.proc !== child) return;
      this.proc = null;
      this.guard = null;
      this.initPromise = null;
      this.rejectAllPending(new Error(`LSP server "${this.server.id}" exited unexpectedly`));
      this.settleAllPublishWaiters(false);
      // Clear document sync state so any restart re-sends `textDocument/didOpen` rather than invalid `didChange`.
      this.openDocs.clear();
      this.latestPublished.clear();
    });
    child.on("error", (err) => {
      guard.close();
      if (this.proc !== child) return;
      this.rejectAllPending(err instanceof Error ? err : new Error(String(err)));
      this.settleAllPublishWaiters(false);
    });

    const rootUri = pathToFileURL(this.projectRoot).href;
    let initResult: { capabilities?: { diagnosticProvider?: unknown } } | null;
    try {
      initResult = (await this.sendRequest(
        "initialize",
        {
          processId: process.pid,
          rootUri,
          workspaceFolders: [{ uri: rootUri, name: this.projectRoot }],
          capabilities: {
            textDocument: {
              synchronization: { didSave: true, dynamicRegistration: false },
              publishDiagnostics: { relatedInformation: false },
              diagnostic: { dynamicRegistration: false },
            },
          },
        },
        10_000,
      )) as { capabilities?: { diagnosticProvider?: unknown } } | null;
    } catch (error) {
      if (this.proc === child) {
        this.proc = null;
        this.guard = null;
        this.openDocs.clear();
        this.latestPublished.clear();
      }
      if (child.exitCode === null) guard.terminate();
      else guard.close();
      throw error;
    }

    this.supportsPullDiagnostics = Boolean(initResult?.capabilities?.diagnosticProvider);
    this.sendNotification("initialized", {});
  }

  /** Returns file paths currently opened in this LSP server session (used to refresh LSP diagnostics on project recheck). */
  listOpenFiles(): string[] {
    const out: string[] = [];
    for (const uri of this.openDocs.keys()) {
      try {
        out.push(fileURLToPath(uri));
      } catch {
        // Skip non-file URIs.
      }
    }
    return out;
  }

  /** Syncs a file from disk and collects diagnostics (serialized per-file to keep versions & publish waiters ordered). */
  diagnoseFile(absFilePath: string, timeoutMs = 12_000): Promise<LspDiagnosticItem[]> {
    const fileKey = process.platform === "win32" ? resolve(absFilePath).toLowerCase() : resolve(absFilePath);
    const prev = this.fileQueues.get(fileKey) ?? Promise.resolve();
    const run = prev.then(() => this.diagnoseFileSerial(absFilePath, timeoutMs));
    const tail = run
      .catch(() => {})
      .finally(() => {
        if (this.fileQueues.get(fileKey) === tail) {
          this.fileQueues.delete(fileKey);
        }
      });
    this.fileQueues.set(fileKey, tail);
    return run;
  }

  private async diagnoseFileSerial(absFilePath: string, timeoutMs: number): Promise<LspDiagnosticItem[]> {
    this.lastUsedAt = Date.now();
    await this.ensureInitialized();
    const text = await readFile(absFilePath, "utf8");
    const uri = pathToFileURL(absFilePath).href;
    const key = normalizeUriKey(uri);
    const languageId = detectLspLanguageId(absFilePath, this.server.languageId);

    const textHash = createHash("sha256").update(text).digest("hex");
    const prevDoc = this.openDocs.get(uri);
    // For push-model servers (pyright, rust-analyzer, gopls), re-sending identical text often produces NO new
    // `publishDiagnostics` notification — return cached published diagnostics immediately instead of waiting 12s and wiping them.
    if (
      prevDoc !== undefined &&
      prevDoc.hash === textHash &&
      !this.supportsPullDiagnostics &&
      this.latestPublished.has(key)
    ) {
      return this.latestPublished.get(key) ?? [];
    }

    const waitPromise = this.supportsPullDiagnostics ? null : this.waitForPublish(key, timeoutMs);

    if (prevDoc === undefined) {
      this.openDocs.set(uri, { version: 1, hash: textHash });
      this.sendNotification("textDocument/didOpen", {
        textDocument: { uri, languageId, version: 1, text },
      });
    } else if (prevDoc.hash !== textHash) {
      const nextVersion = prevDoc.version + 1;
      this.openDocs.set(uri, { version: nextVersion, hash: textHash });
      this.sendNotification("textDocument/didChange", {
        textDocument: { uri, version: nextVersion },
        contentChanges: [{ text }],
      });
      this.sendNotification("textDocument/didSave", {
        textDocument: { uri },
        text,
      });
    }

    if (this.supportsPullDiagnostics) {
      try {
        const res = (await this.sendRequest("textDocument/diagnostic", { textDocument: { uri } }, timeoutMs)) as {
          kind?: string;
          items?: RawLspDiagnostic[];
        } | null;
        if (res?.items !== undefined) {
          const mapped = mapDiagnostics(absFilePath, this.server.id, res.items);
          this.latestPublished.set(key, mapped);
          return mapped;
        }
      } catch {
        // Fallback to published diagnostics if pull throws MethodNotFound or unsupported.
      }
    }

    if (waitPromise !== null) {
      const published = await waitPromise;
      if (!published) {
        // Avoid returning stale pre-edit diagnostics after timeout while the server is still indexing.
        this.latestPublished.delete(key);
        return [];
      }
    }
    return this.latestPublished.get(key) ?? [];
  }

  private waitForPublish(uriKey: string, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      let settleTimer: ReturnType<typeof setTimeout> | null = null;
      const done = (published: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (settleTimer !== null) clearTimeout(settleTimer);
        const set = this.publishWaiters.get(uriKey);
        set?.delete(onSignal);
        if (set?.size === 0) this.publishWaiters.delete(uriKey);
        resolve(published);
      };
      const onSignal = (published: boolean): void => {
        if (!published) {
          done(false);
          return;
        }
        // Brief settle window in case the server pushes a quick follow-up batch.
        if (settleTimer !== null) clearTimeout(settleTimer);
        settleTimer = setTimeout(() => done(true), 80);
        settleTimer.unref?.();
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();

      let set = this.publishWaiters.get(uriKey);
      if (set === undefined) {
        set = new Set();
        this.publishWaiters.set(uriKey, set);
      }
      set.add(onSignal);
    });
  }

  private handleMessage(raw: unknown): void {
    if (typeof raw !== "object" || raw === null) return;
    const msg = raw as {
      id?: number;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { message?: string };
    };

    // Response to our request.
    if (typeof msg.id === "number" && msg.method === undefined) {
      const pending = this.pending.get(msg.id);
      if (pending === undefined) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error !== undefined) {
        pending.reject(new Error(msg.error.message ?? "LSP request failed"));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Server -> Client notification.
    if (msg.method === "textDocument/publishDiagnostics" && typeof msg.params === "object" && msg.params !== null) {
      const params = msg.params as { uri?: string; diagnostics?: RawLspDiagnostic[] };
      if (typeof params.uri === "string" && Array.isArray(params.diagnostics)) {
        const key = normalizeUriKey(params.uri);
        let filePath = params.uri;
        try {
          filePath = fileURLToPath(params.uri);
        } catch {
          // keep raw URI if non-file
        }
        const mapped = mapDiagnostics(filePath, this.server.id, params.diagnostics);
        this.latestPublished.set(key, mapped);
        const waiters = this.publishWaiters.get(key);
        if (waiters !== undefined) {
          for (const notify of [...waiters]) notify(true);
        }
      }
      return;
    }

    // Server -> Client request (e.g. `workspace/configuration` or `client/registerCapability`): respond cleanly with null.
    if (typeof msg.id === "number" && typeof msg.method === "string") {
      this.writeRaw({ jsonrpc: "2.0", id: msg.id, result: null });
    }
  }

  private sendRequest(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.proc === null || this.proc.stdin.destroyed) {
        reject(new Error("LSP process stdin is not writable"));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });
      this.writeRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  private sendNotification(method: string, params: unknown): void {
    this.writeRaw({ jsonrpc: "2.0", method, params });
  }

  private writeRaw(payload: unknown): void {
    if (this.proc === null || this.proc.stdin.destroyed) return;
    try {
      this.proc.stdin.write(encodeLspMessage(payload));
    } catch {
      // Ignore write-after-close race.
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  private settleAllPublishWaiters(published: boolean): void {
    for (const waiters of [...this.publishWaiters.values()]) {
      for (const notify of [...waiters]) notify(published);
    }
    this.publishWaiters.clear();
  }

  async stop(): Promise<void> {
    this.closed = true;
    const child = this.proc;
    const guard = this.guard;
    this.proc = null;
    this.guard = null;
    this.initPromise = null;
    this.settleAllPublishWaiters(false);
    if (child === null) {
      this.rejectAllPending(new Error("LSP client stopped"));
      return;
    }

    try {
      await Promise.race([
        (async () => {
          try {
            const id = this.nextId++;
            child.stdin.write(encodeLspMessage({ jsonrpc: "2.0", id, method: "shutdown", params: null }));
            child.stdin.write(encodeLspMessage({ jsonrpc: "2.0", method: "exit", params: null }));
          } catch {
            // ignore
          }
          await new Promise<void>((resolve) => {
            if (child.exitCode !== null) {
              resolve();
              return;
            }
            child.once("exit", () => resolve());
          });
        })(),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1000);
          t.unref?.();
        }),
      ]);
    } finally {
      if (child.exitCode === null) {
        guard?.terminate();
      } else {
        guard?.close();
      }
      this.rejectAllPending(new Error("LSP client stopped"));
      this.settleAllPublishWaiters(false);
    }
  }
}
