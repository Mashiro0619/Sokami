// Stdio LSP client managing one language server process per `(projectRoot, serverId)`.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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

const NODE_CMD_SHIM_RE =
  /^[ \t]*(?:@?call[ \t]+)?(?:"[^"\r\n]*[\\/])?node(?:\.exe)?"?[ \t]+"(?:%~dp0|%dp0%)\\?([^"\r\n]+)"[ \t]+%\*/im;
const NPM_PROG_NODE_DECL_RE =
  /^[ \t]*@?SET[ \t]+"?_prog=(?:node(?:\.exe)?|(?:"?(?:%~dp0|%dp0%)\\?node\.exe"?))"?[ \t]*$/im;
const NPM_PROG_CMD_SHIM_RE =
  /(?:^[ \t]*|&[ \t]*)(?:@?call[ \t]+)?"%_prog%"[ \t]+"(?:%~dp0|%dp0%)\\?([^"\r\n]+)"[ \t]+%\*/im;
const SHIM_NODE_PATH_RE = /^[ \t]*@?SET[ \t]+"?NODE_PATH=([^"\r\n]+)"?[ \t]*$/im;
const EXE_CMD_SHIM_RE = /^[ \t]*(?:@?call[ \t]+)?"(?:%~dp0|%dp0%)\\?([^"\r\n]+\.exe)"[ \t]+%\*/im;
// Inside double quotes with `cmd.exe /v:off`, `(` and `)` are literal (needed for `Program Files (x86)` & Next.js routes).
const UNSAFE_CMD_ARG_RE = /[&|<>^!"%\r\n\0]/;
const WIN_ABS_PATH_RE = /^(?:[a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/;

function applyShimNodePath(shimText: string, binDir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const match = SHIM_NODE_PATH_RE.exec(shimText);
  if (match?.[1] === undefined) return env;
  const binPrefix = binDir.endsWith("\\") || binDir.endsWith("/") ? binDir : `${binDir}\\`;
  const existing = env.NODE_PATH ?? "";
  const expanded = match[1]
    .replace(/%~dp0\\?|%dp0%\\?/gi, binPrefix)
    .replace(/%NODE_PATH%/gi, existing)
    .split(";")
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "")
    .join(";");
  return expanded === "" ? env : { ...env, NODE_PATH: expanded };
}

function buildSafeLspEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const isWin = process.platform === "win32";
  const delim = isWin ? ";" : ":";
  const sanitize = (raw: string): string =>
    raw
      .split(delim)
      .map((s) => {
        const t = s.trim();
        return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1).trim() : t;
      })
      .filter((s) => s !== "" && (isWin ? WIN_ABS_PATH_RE.test(s) : s.startsWith("/")))
      .join(delim);
  if (isWin) {
    env.NoDefaultCurrentDirectoryInExePath = "1";
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "path" && typeof env[key] === "string") {
        env[key] = sanitize(env[key]);
      }
    }
  } else if (typeof env.PATH === "string") {
    env.PATH = sanitize(env.PATH);
  }
  return env;
}

function quoteCmdArg(value: string): string {
  return `"${value.replace(/(\\+)$/, "$1$1")}"`;
}

export function resolveLspSpawn(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly windowsVerbatimArguments?: boolean;
} {
  const safeEnv = buildSafeLspEnv();
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(command)) {
    return { command, args, env: safeEnv };
  }
  try {
    const text = readFileSync(command, "utf8");
    const binDir = dirname(command);
    const nodeMatch =
      NODE_CMD_SHIM_RE.exec(text) ?? (NPM_PROG_NODE_DECL_RE.test(text) ? NPM_PROG_CMD_SHIM_RE.exec(text) : null);
    if (nodeMatch?.[1] !== undefined) {
      const scriptPath = resolve(binDir, nodeMatch[1]);
      if (existsSync(scriptPath)) {
        const localNode = join(binDir, "node.exe");
        const nodeExe = existsSync(localNode) ? localNode : process.execPath;
        const withNodePath = applyShimNodePath(text, binDir, safeEnv);
        const env =
          nodeExe === process.execPath && "electron" in process.versions
            ? { ...withNodePath, ELECTRON_RUN_AS_NODE: "1" }
            : withNodePath;
        return {
          command: nodeExe,
          args: [scriptPath, ...args],
          env,
        };
      }
    }
    const exeMatch = EXE_CMD_SHIM_RE.exec(text);
    if (exeMatch?.[1] !== undefined) {
      const exePath = resolve(binDir, exeMatch[1]);
      if (existsSync(exePath)) return { command: exePath, args, env: safeEnv };
    }
  } catch {
    // Fall through to strict cmd.exe fallback below.
  }

  for (const part of [command, ...args]) {
    if (UNSAFE_CMD_ARG_RE.test(part)) {
      throw new Error("Refused to spawn Windows LSP batch shim with unsafe shell characters");
    }
  }
  const cmdExe = process.env.ComSpec ?? "cmd.exe";
  const line = [quoteCmdArg(command), ...args.map(quoteCmdArg)].join(" ");
  return {
    command: cmdExe,
    args: ["/d", "/v:off", "/s", "/c", `"${line}"`],
    env: safeEnv,
    windowsVerbatimArguments: true,
  };
}

function killLspProcessTree(child: ChildProcessWithoutNullStreams): void {
  const pid = child.pid;
  if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref?.();
    } catch {
      // Fallback below.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // ignore
  }
}

export class LspClientProcess {
  readonly server: ResolvedLspServer;
  readonly projectRoot: string;

  private proc: ChildProcessWithoutNullStreams | null = null;
  private readonly parser = new LspMessageParser();
  private readonly pending = new Map<number, PendingRequest>();
  private readonly openDocs = new Map<string, number>();
  private readonly latestPublished = new Map<string, LspDiagnosticItem[]>();
  private readonly publishWaiters = new Map<string, Set<() => void>>();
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

    child.stdout.on("data", (chunk: Buffer) => {
      for (const message of this.parser.push(chunk)) {
        this.handleMessage(message);
      }
    });
    // Drain stderr so buffers never block the server process.
    child.stderr.on("data", () => {});
    child.on("exit", () => {
      this.rejectAllPending(new Error(`LSP server "${this.server.id}" exited unexpectedly`));
      if (this.proc === child) this.proc = null;
      this.initPromise = null;
      // Clear document sync state so any restart re-sends `textDocument/didOpen` rather than invalid `didChange`.
      this.openDocs.clear();
      this.latestPublished.clear();
    });
    child.on("error", (err) => {
      this.rejectAllPending(err instanceof Error ? err : new Error(String(err)));
    });

    const rootUri = pathToFileURL(this.projectRoot).href;
    const initResult = (await this.sendRequest(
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

    const prevVersion = this.openDocs.get(uri);
    const waitPromise = this.supportsPullDiagnostics ? null : this.waitForPublish(key, timeoutMs);

    if (prevVersion === undefined) {
      this.openDocs.set(uri, 1);
      this.sendNotification("textDocument/didOpen", {
        textDocument: { uri, languageId, version: 1, text },
      });
    } else {
      const nextVersion = prevVersion + 1;
      this.openDocs.set(uri, nextVersion);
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
      const done = (published: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.publishWaiters.get(uriKey);
        set?.delete(onPublish);
        if (set?.size === 0) this.publishWaiters.delete(uriKey);
        resolve(published);
      };
      const onPublish = (): void => {
        // Brief settle window in case the server pushes a quick follow-up batch.
        setTimeout(() => done(true), 80).unref?.();
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();

      let set = this.publishWaiters.get(uriKey);
      if (set === undefined) {
        set = new Set();
        this.publishWaiters.set(uriKey, set);
      }
      set.add(onPublish);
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
          for (const notify of [...waiters]) notify();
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

  async stop(): Promise<void> {
    this.closed = true;
    const child = this.proc;
    this.proc = null;
    this.initPromise = null;
    if (child === null) return;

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
        killLspProcessTree(child);
      }
      this.rejectAllPending(new Error("LSP client stopped"));
    }
  }
}
