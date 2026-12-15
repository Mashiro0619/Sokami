// Standalone headless Sokami Host daemon entry (no Electron required).
// Usage: node apps/host/src/headless.ts [--home <dir>] [--enable-remote] [--host 127.0.0.1] [--port 7420]
//        [--tls-cert <pem>] [--tls-key <pem>] [--web-dir <dir>] [--no-web]
//        [--key-file <path>] [--init-key-file] [--print-pairing-code] [--disable-plugins] [--quiet]

import { fork } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect, parseArgs } from "node:util";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import { PROTOCOL_VERSION, redact } from "@sokami/contracts";
import type { PlatformErrorCode, StartFailure } from "@sokami/host-platform/protocol";
import { type ProfileEntry, type ProfilePatchSection, parseProfilePatch } from "@sokami/profile-desktop";
import hostEntries from "@sokami/profile-desktop/host";
import { type Connection, isDisconnectedError, RPC_CODE, RpcError, type Transport } from "@sokami/rpc";
import { createConnection, type PortLike, portTransport } from "@sokami/rpc/node";
import { z } from "zod";
import { createHeadlessCredentialCrypto, type HeadlessCredentialCrypto } from "./headless-crypto.ts";
import { acquireHomeLock } from "./home-lock.ts";
import { runHost } from "./host.ts";
import type { StartMessage } from "./messages.ts";
import { createPluginCompiler } from "./plugin-compiler.ts";

const MAX_PLAINTEXT_LENGTH = 65_536;
const MAX_CIPHERTEXT_LENGTH = 1_048_576;
const SHUTDOWN_TIMEOUT_MS = 15_000;
// An external plugin can stall before the manager's per-fiber mount timeout (e.g. module evaluation).
const STARTUP_TIMEOUT_MS = 120_000;

const encryptParamsSchema = z.strictObject({
  plaintext: z.string().min(1).max(MAX_PLAINTEXT_LENGTH),
});

const decryptParamsSchema = z.strictObject({
  ciphertext: z.base64().min(1).max(MAX_CIPHERTEXT_LENGTH),
});

export interface HeadlessHostOptions {
  readonly homeDir: string;
  readonly appVersion?: string;
  readonly consoleLog?: boolean;
  readonly disablePlugins?: boolean;
  readonly bundledExtensions?: string;
  readonly webRoot?: string;
  readonly masterKeyEnv?: string;
  readonly keyFile?: string;
  readonly initKeyFile?: boolean;
  readonly enableRemote?: boolean;
  /** First-party assembly is complete. Extension boot and listener readiness are separate. */
  readonly onAssembled?: (plugins: readonly string[]) => void;
  readonly remoteHost?: string;
  readonly remotePort?: number;
  readonly tlsCertPath?: string;
  readonly tlsKeyPath?: string;
  readonly serveWeb?: boolean;
  readonly entries?: readonly ProfileEntry[];
  readonly writeStdout?: (text: string) => void;
}

export interface HeadlessRemoteSummary {
  readonly enabled: boolean;
  readonly listening: boolean;
  readonly tls: boolean;
  readonly host: string;
  readonly port: number;
  readonly urls: readonly string[];
  readonly nonLoopbackWithoutTls: boolean;
  readonly lastError: string | null;
}

export type HeadlessShutdownResult =
  | { readonly status: "completed" }
  | { readonly status: "timeout" }
  | { readonly status: "connection_closed" }
  | { readonly status: "failed"; readonly message: string };

export async function requestHeadlessShutdown(
  request: () => Promise<unknown>,
  timeoutMs = SHUTDOWN_TIMEOUT_MS,
): Promise<HeadlessShutdownResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<HeadlessShutdownResult>((resolve) => {
    timer = setTimeout(() => resolve({ status: "timeout" }), timeoutMs);
  });
  try {
    return await Promise.race([request().then(() => ({ status: "completed" as const })), timeout]);
  } catch (error) {
    if (isDisconnectedError(error)) return { status: "connection_closed" };
    return { status: "failed", message: redact(error instanceof Error ? error.message : String(error)) };
  } finally {
    clearTimeout(timer);
  }
}

function shutdownFailure(result: Exclude<HeadlessShutdownResult, { status: "completed" }>) {
  if (result.status === "failed") return `Host shutdown failed: ${result.message}`;
  return result.status === "timeout"
    ? "Host shutdown timed out"
    : "Platform connection closed before Host shutdown acknowledgement";
}

function requireRemote(status: HeadlessRemoteSummary | null) {
  if (!status?.listening)
    throw new Error(
      `headless.remote_unavailable: ${redact(status === null ? "remote plugin not mounted" : (status.lastError ?? "remote server is disabled"))}`,
    );
}

export interface HeadlessHostHandle {
  readonly homeDir: string;
  readonly encryptionAvailable: boolean;
  readonly encryptionSource: "none" | "env" | "key-file";
  readonly plugins: readonly string[];
  /** Opens a local in-process JSON-RPC client connection to this headless Host. */
  connectClient(): Promise<Connection>;
  /** Queries `remote/status` if `@sokami/host-remote` is mounted. */
  getRemoteStatus(): Promise<HeadlessRemoteSummary | null>;
  /** Creates a single-use pairing code via `remote/createPairingCode`. */
  createPairingCode(ttlSeconds?: number): Promise<{ code: string; expiresAt: number; urls: readonly string[] }>;
  /** Always closes connections and disposes of the credential key, even on timeout or a negative reply. */
  shutdown(): Promise<HeadlessShutdownResult>;
}

function adaptWorkerPort(port: MessagePort): PortLike {
  const wrappers = new Map<(event: { data: unknown }) => void, (data: unknown) => void>();
  return {
    on(event: "message" | "close", listener: ((event: { data: unknown }) => void) | (() => void)) {
      if (event === "close") {
        port.on("close", listener as () => void);
        return;
      }
      const wrapper = (data: unknown): void => listener({ data });
      wrappers.set(listener, wrapper);
      port.on("message", wrapper);
    },
    off(_event, listener) {
      const wrapper = wrappers.get(listener);
      if (wrapper !== undefined) {
        wrappers.delete(listener);
        port.off("message", wrapper);
      }
    },
    postMessage: (message) => port.postMessage(message),
    start: () => port.start(),
    close: () => port.close(),
  };
}

function createInProcessTransportPair(): [Transport, Transport] {
  const { port1, port2 } = new MessageChannel();
  return [portTransport(adaptWorkerPort(port1)), portTransport(adaptWorkerPort(port2))];
}

function platformFailure(code: PlatformErrorCode, message: string): RpcError {
  return new RpcError(RPC_CODE.application, message, { code });
}

function readHostPatch(homeDir: string): ProfilePatchSection {
  const patchPath = join(homeDir, "profile.patch.json");
  if (!existsSync(patchPath)) return {};
  const text = readFileSync(patchPath, "utf8");
  const parsed = parseProfilePatch(text);
  return parsed.host ?? {};
}

function resolveDefaultAppVersion(): string {
  try {
    const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.length > 0) return parsed.version;
  } catch {
    // Fall back when bundled without adjacent package.json.
  }
  return "0.1.0";
}

function resolveNonEmptyPath(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? "" : resolve(trimmed);
}

/** Captures and strips `SOKAMI_MASTER_KEY` (case-insensitively on Windows) from `process.env` so subprocesses never inherit it. */
export function consumeMasterKeyEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  let captured: string | undefined;
  for (const key of Object.keys(env)) {
    if (/^SOKAMI_MASTER_KEY$/i.test(key)) {
      if (captured === undefined && env[key] !== undefined) {
        captured = env[key];
      }
      delete env[key];
    }
  }
  return captured;
}

/** Starts a standalone headless Sokami Host in-process and resolves once plugins finish initializing. */
export async function startHeadlessHost(options: HeadlessHostOptions): Promise<HeadlessHostHandle> {
  const homeDir = resolve(options.homeDir);
  const paths = {
    root: homeDir,
    data: join(homeDir, "data"),
    credentials: join(homeDir, "credentials"),
    logs: join(homeDir, "logs"),
    plugins: join(homeDir, "plugins"),
  };
  mkdirSync(paths.root, { recursive: true });
  // Acquire shared exclusive `<homeDir>/.sokami.lock` before opening SQLite or deriving credentials (F-P1-79).
  const homeLock = acquireHomeLock(paths.root, "headless");

  const resolvedKeyFile = resolveNonEmptyPath(options.keyFile);
  let crypto: HeadlessCredentialCrypto;
  try {
    crypto = createHeadlessCredentialCrypto({
      credentialsDir: paths.credentials,
      homeDir: paths.root,
      ...(options.masterKeyEnv !== undefined ? { masterKeyEnv: options.masterKeyEnv } : {}),
      ...(resolvedKeyFile !== undefined && resolvedKeyFile.length > 0 ? { keyFile: resolvedKeyFile } : {}),
      ...(options.initKeyFile !== undefined ? { initKeyFile: options.initKeyFile } : {}),
    });
  } catch (error) {
    homeLock.release();
    throw error;
  }

  let patch: ProfilePatchSection;
  try {
    patch = readHostPatch(homeDir);
  } catch (error) {
    crypto.dispose();
    homeLock.release();
    throw error;
  }

  const remoteOverrides: Record<string, unknown> = {};
  if (options.tlsCertPath !== undefined) remoteOverrides.tlsCertPath = resolveNonEmptyPath(options.tlsCertPath) ?? "";
  if (options.tlsKeyPath !== undefined) remoteOverrides.tlsKeyPath = resolveNonEmptyPath(options.tlsKeyPath) ?? "";
  if (options.remoteHost !== undefined) remoteOverrides.host = options.remoteHost;
  if (options.remotePort !== undefined) remoteOverrides.port = options.remotePort;
  if (options.serveWeb !== undefined) remoteOverrides.serveWeb = options.serveWeb;
  if (options.enableRemote !== undefined) remoteOverrides.enabled = options.enableRemote;

  // Inject CLI remote overrides into `host-remote`'s plugin config BEFORE initial mount so the server never
  // briefly binds plaintext HTTP using stale DB settings and never overwrites shared SQLite settings silently.
  const effectiveEntries = options.entries ?? hostEntries;
  if (Object.keys(remoteOverrides).length > 0 && effectiveEntries.some((item) => item.id === "remote")) {
    const existingRemote = patch.remote ?? {};
    const existingCfg = existingRemote.config ?? {};
    const existingOverrides =
      typeof existingCfg.overrides === "object" &&
      existingCfg.overrides !== null &&
      !Array.isArray(existingCfg.overrides)
        ? (existingCfg.overrides as Record<string, unknown>)
        : {};
    patch = {
      ...patch,
      remote: {
        ...existingRemote,
        config: {
          ...existingCfg,
          overrides: {
            ...existingOverrides,
            ...remoteOverrides,
          },
        },
      },
    };
  }

  const appVersion = options.appVersion ?? resolveDefaultAppVersion();
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const bundledExtOpt = resolveNonEmptyPath(options.bundledExtensions);
  const bundledExtensions =
    bundledExtOpt !== undefined && bundledExtOpt.length > 0
      ? bundledExtOpt
      : existsSync(join(repoRoot, "extensions"))
        ? join(repoRoot, "extensions")
        : undefined;
  const webRootOpt = resolveNonEmptyPath(options.webRoot);
  // Always pass candidate path so RemoteService re-checks `index.html` dynamically on reconcile.
  const webRoot =
    webRootOpt !== undefined && webRootOpt.length > 0 ? webRootOpt : join(repoRoot, "apps", "web", "dist");

  let messageListener: ((data: unknown, transports: readonly Transport[]) => void) | undefined;
  const openClients = new Set<Connection>();
  // Capture early completion, including safe mode and profiles without a plugin manager.
  const boot = Promise.withResolvers<void>();
  const startupFailure = Promise.withResolvers<never>();

  const [platformEndTransport, platformHostTransport] = createInProcessTransportPair();
  const compilePlugin = createPluginCompiler((env) => {
    const entry = new URL("../../../plugins/host/plugin-manager/src/compiler-process.ts", import.meta.url);
    const child = fork(entry, [], { env, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
    return { child, send: (message) => child.send(message) };
  });
  const platformConn = createConnection(platformEndTransport, {
    async onRequest(method, params, signal) {
      if (method === "platform/plugin/compile") return compilePlugin(params, signal);
      if (method === "platform/credential/encrypt") {
        const parsed = encryptParamsSchema.safeParse(params);
        if (!parsed.success) throw new RpcError(RPC_CODE.invalidParams, "Invalid params");
        if (!(await crypto.isAsyncEncryptionAvailable())) {
          throw platformFailure("platform.encryption_unavailable", "Headless credential encryption is unavailable");
        }
        try {
          const encrypted = await crypto.encryptStringAsync(parsed.data.plaintext);
          return { ciphertext: Buffer.from(encrypted).toString("base64") };
        } catch {
          throw platformFailure("platform.encryption_unavailable", "Encryption failed");
        }
      }
      if (method === "platform/credential/decrypt") {
        const parsed = decryptParamsSchema.safeParse(params);
        if (!parsed.success) throw new RpcError(RPC_CODE.invalidParams, "Invalid params");
        if (!(await crypto.isAsyncEncryptionAvailable())) {
          throw platformFailure("platform.encryption_unavailable", "Headless credential encryption is unavailable");
        }
        try {
          const { result, shouldReEncrypt } = await crypto.decryptStringAsync(
            Buffer.from(parsed.data.ciphertext, "base64"),
          );
          return { plaintext: result, reencrypt: shouldReEncrypt };
        } catch {
          throw platformFailure("platform.decrypt_failed", "The credential cannot be decrypted");
        }
      }
      if (method === "platform/browser/call") {
        throw platformFailure("platform.browser_unavailable", "Built-in browser is unavailable in headless Host mode");
      }
      throw new RpcError(RPC_CODE.methodNotFound, `Method not found: ${method}`);
    },
    onNotification(method, params) {
      if (method === "host/bootStable") boot.resolve();
      if (method === "host/startFailed") {
        const failure = params as Partial<StartFailure> | undefined;
        startupFailure.reject(new Error(failure?.message ?? "Headless Host failed to start"));
      }
    },
  });

  try {
    runHost(
      {
        onExternalBootFailure(error) {
          startupFailure.reject(
            new Error(`headless.boot_unavailable: ${redact(error instanceof Error ? error.message : String(error))}`, {
              cause: error,
            }),
          );
        },
        onMessage(listener) {
          messageListener = listener;
        },
        writeStdout(text) {
          if (options.writeStdout !== undefined) options.writeStdout(text);
          else process.stdout.write(text);
        },
      },
      options.entries ?? hostEntries,
    );
  } catch (error) {
    platformConn.close();
    crypto.dispose();
    throw error;
  }

  const startMsg: StartMessage = {
    type: "start",
    appVersion,
    paths: {
      ...paths,
      ...(bundledExtensions !== undefined ? { bundledExtensions } : {}),
      webRoot,
    },
    patch,
    consoleLog: options.consoleLog ?? true,
    supportsBrowser: false,
    ...(options.disablePlugins === true ? { disablePlugins: true, safeModeReason: "cli" } : {}),
  };

  if (messageListener === undefined) {
    crypto.dispose();
    platformConn.close();
    throw new Error("Host did not register a process message listener");
  }
  messageListener(startMsg, [platformHostTransport]);

  let shuttingDown: Promise<HeadlessShutdownResult> | undefined;
  const connectRawClient = async (): Promise<{ conn: Connection; plugins: string[] }> => {
    if (shuttingDown !== undefined) {
      throw new Error("Headless Host is shutting down");
    }
    const [clientTransport, hostTransport] = createInProcessTransportPair();
    messageListener?.({ type: "client" }, [hostTransport]);
    const conn = createConnection(clientTransport);
    openClients.add(conn);
    void conn.closed.then(() => {
      openClients.delete(conn);
    });
    try {
      const init = (await conn.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        client: { name: "sokami-headless", version: appVersion },
      })) as { plugins: string[] };
      return { conn, plugins: init.plugins };
    } catch (error) {
      conn.close();
      await conn.closed;
      throw error;
    }
  };

  const shutdown = (): Promise<HeadlessShutdownResult> => {
    shuttingDown ??= (async () => {
      try {
        for (const client of [...openClients]) client.close();
        return await requestHeadlessShutdown(() => platformConn.request("host/shutdown", {}));
      } finally {
        try {
          platformConn.close();
          await platformConn.closed;
        } finally {
          crypto.dispose();
          homeLock.release();
        }
      }
    })();
    return shuttingDown;
  };

  let plugins: string[];
  const startupTimer = setTimeout(
    () => startupFailure.reject(new Error("headless.boot_unavailable: Host startup timed out")),
    STARTUP_TIMEOUT_MS,
  );
  void platformConn.closed.then(() =>
    startupFailure.reject(new Error("headless.boot_unavailable: platform disconnected before startup completed")),
  );
  const prepare = async () => {
    // Let initialize complete independently. Extensions may need first-party RPCs to mount.
    const { conn: adminConn, plugins: assembled } = await connectRawClient();
    options.onAssembled?.(assembled);
    await boot.promise;
    let status: HeadlessRemoteSummary | null = null;

    if (assembled.includes("remote")) {
      // Wait for the initial reconcile (already using in-memory `config.overrides`) to finish before returning
      // so `--print-pairing-code` and `getRemoteStatus()` immediately observe the final bound listener.
      status = ((await adminConn.request("remote/updateConfig", {})) as { status: HeadlessRemoteSummary }).status;
    }
    if (options.enableRemote === true) requireRemote(status);
    adminConn.close();
    await adminConn.closed;
    return assembled;
  };
  try {
    plugins = await Promise.race([prepare(), startupFailure.promise]);
  } catch (error) {
    const result = await shutdown();
    if (result.status !== "completed")
      throw new Error(`${error instanceof Error ? error.message : String(error)}. ${shutdownFailure(result)}`, {
        cause: error,
      });
    throw error;
  } finally {
    clearTimeout(startupTimer);
  }

  return {
    homeDir,
    encryptionAvailable: crypto.available,
    encryptionSource: crypto.source,
    plugins,
    async connectClient() {
      const { conn } = await connectRawClient();
      return conn;
    },
    async getRemoteStatus() {
      if (!plugins.includes("remote")) return null;
      const { conn } = await connectRawClient();
      try {
        const res = (await conn.request("remote/status", {})) as { status: HeadlessRemoteSummary };
        return res.status;
      } finally {
        conn.close();
        await conn.closed;
      }
    },
    async createPairingCode(ttlSeconds?: number) {
      const { conn } = await connectRawClient();
      try {
        return (await conn.request("remote/createPairingCode", ttlSeconds !== undefined ? { ttlSeconds } : {})) as {
          code: string;
          expiresAt: number;
          urls: readonly string[];
        };
      } finally {
        conn.close();
        await conn.closed;
      }
    },
    shutdown,
  };
}

function printHelp(): void {
  process.stdout.write(
    [
      "Sokami Headless Host Daemon",
      "",
      "Options:",
      "  --home <dir>           Data directory (default: $SOKAMI_HOME or ~/.sokami)",
      "  --enable-remote        Enable the remote WebSocket/HTTP server for this daemon run (in-memory override)",
      "  --host <addr>          Override remote.host in memory (e.g. 127.0.0.1 or 0.0.0.0)",
      "  --port <num>           Override remote.port in memory (1..65535)",
      "  --tls-cert <path>      PEM TLS certificate path (enables HTTPS/WSS with --tls-key, in-memory override)",
      "  --tls-key <path>       PEM TLS private key path (in-memory override)",
      "  --web-dir <dir>        Override built Web UI directory (apps/web/dist)",
      "  --no-web               Disable serving the static Web UI",
      "  --key-file <path>      Master key file for AES-256-GCM credential encryption",
      "  --init-key-file        Generate --key-file if missing (32-byte CSPRNG, owner-only ACL)",
      "  --print-pairing-code   Issue and print one single-use pairing code on startup",
      "  --disable-plugins      Start in safe mode without external plugins",
      "  --quiet                Suppress Host console log output",
      "  -h, --help             Show this help text",
      "",
      "Environment:",
      "  SOKAMI_MASTER_KEY      64-char hex, base64:<32-bytes>, or >=12-char passphrase",
      "                         (stripped from process.env before booting child tools;",
      "                         if unset and no --key-file, credential store fails closed)",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      home: { type: "string" },
      "enable-remote": { type: "boolean" },
      host: { type: "string" },
      port: { type: "string" },
      "tls-cert": { type: "string" },
      "tls-key": { type: "string" },
      "web-dir": { type: "string" },
      "no-web": { type: "boolean" },
      "key-file": { type: "string" },
      "init-key-file": { type: "boolean" },
      "print-pairing-code": { type: "boolean" },
      "disable-plugins": { type: "boolean" },
      quiet: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help === true) {
    printHelp();
    return;
  }

  if (
    values["init-key-file"] === true &&
    (values["key-file"] === undefined || values["key-file"].trim().length === 0)
  ) {
    throw new Error("--init-key-file requires --key-file <path>");
  }

  let remotePort: number | undefined;
  if (values.port !== undefined) {
    if (!/^\d+$/.test(values.port)) {
      throw new Error(`Invalid --port value: ${values.port}`);
    }
    remotePort = Number(values.port);
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65_535) {
      throw new Error(`--port must be between 1 and 65535 (got ${values.port})`);
    }
  }

  const rawHome = values.home !== undefined ? values.home : process.env.SOKAMI_HOME;
  if (rawHome !== undefined && rawHome.trim().length === 0) {
    throw new Error("--home / SOKAMI_HOME must not be empty");
  }
  const homeDir = rawHome !== undefined ? rawHome.trim() : join(homedir(), ".sokami");

  // Strip master key from process.env BEFORE booting Host so no agent shell/PTY/MCP/git subprocess inherits it.
  const masterKeyEnv = consumeMasterKeyEnv(process.env);

  let activeHandle: HeadlessHostHandle | undefined;
  let pendingSignal: string | undefined;
  let exiting = false;

  const beginShutdown = (signal: string, handle: HeadlessHostHandle): void => {
    if (exiting) {
      writeSync(2, `sokami-headless: received second ${signal}, forcing exit\n`);
      process.exit(130);
    }
    exiting = true;
    process.stdout.write(`sokami-headless: received ${signal}, shutting down...\n`);
    void handle
      .shutdown()
      .then((result) => {
        if (result.status !== "completed") {
          writeSync(2, `sokami-headless: ${shutdownFailure(result)}\n`);
          process.exit(1);
        }
        process.exit(0);
      })
      .catch((error: unknown) => {
        const detail = error instanceof Error ? (error.stack ?? error.message) : inspect(error);
        writeSync(2, `sokami-headless: shutdown error\n${redact(detail)}\n`);
        process.exit(1);
      });
  };

  const onSignal = (signal: string): void => {
    if (activeHandle !== undefined) {
      beginShutdown(signal, activeHandle);
    } else if (pendingSignal === undefined) {
      pendingSignal = signal;
      process.stdout.write(`sokami-headless: received ${signal} during startup, will shut down once ready...\n`);
    } else {
      writeSync(2, `sokami-headless: received second ${signal} during startup, forcing exit\n`);
      process.exit(130);
    }
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  if (process.platform === "win32") {
    process.on("SIGBREAK", () => onSignal("SIGBREAK"));
  } else {
    process.on("SIGHUP", () => onSignal("SIGHUP"));
  }

  const handle = await startHeadlessHost({
    homeDir,
    consoleLog: values.quiet !== true,
    onAssembled: (plugins) => process.stdout.write(`sokami-headless: host assembled (${plugins.length} plugins)\n`),
    disablePlugins: values["disable-plugins"] === true,
    ...(masterKeyEnv !== undefined ? { masterKeyEnv } : {}),
    ...(values["key-file"] !== undefined ? { keyFile: values["key-file"] } : {}),
    ...(values["init-key-file"] === true ? { initKeyFile: true } : {}),
    ...(values["enable-remote"] === true ? { enableRemote: true } : {}),
    ...(values.host !== undefined ? { remoteHost: values.host } : {}),
    ...(remotePort !== undefined ? { remotePort } : {}),
    ...(values["tls-cert"] !== undefined ? { tlsCertPath: values["tls-cert"] } : {}),
    ...(values["tls-key"] !== undefined ? { tlsKeyPath: values["tls-key"] } : {}),
    ...(values["web-dir"] !== undefined ? { webRoot: values["web-dir"] } : {}),
    ...(values["no-web"] === true ? { serveWeb: false } : {}),
  });
  activeHandle = handle;

  if (pendingSignal !== undefined) {
    beginShutdown(pendingSignal, handle);
    return;
  }

  try {
    if (!handle.encryptionAvailable) {
      process.stderr.write(
        "sokami-headless: warning: no SOKAMI_MASTER_KEY or --key-file set; encrypted credential store is disabled (fail-closed).\n",
      );
    }

    const status = await handle.getRemoteStatus();
    if (values["enable-remote"] || values["print-pairing-code"]) requireRemote(status);
    if (status !== null) {
      if (status.listening) {
        process.stdout.write(
          `sokami-headless: remote listening (${status.tls ? "TLS" : "plain"}): ${status.urls.join(", ")}\n`,
        );
        if (status.nonLoopbackWithoutTls) {
          process.stderr.write(
            "sokami-headless: WARNING: bound to a non-loopback address without TLS. Use Tailscale or pass --tls-cert/--tls-key.\n",
          );
        }
        if (values["print-pairing-code"] === true) {
          if (process.stdout.isTTY !== true) {
            process.stderr.write(
              "sokami-headless: warning: printing single-use pairing code to non-TTY stdout; protect redirected logs.\n",
            );
          }
          const pair = await handle.createPairingCode();
          process.stdout.write(
            `sokami-headless: pairing code ${pair.code} (single-use, expires ${new Date(pair.expiresAt).toISOString()})\n`,
          );
        }
      } else if (status.lastError !== null) {
        process.stderr.write(`sokami-headless: remote not listening: ${redact(status.lastError)}\n`);
      } else {
        process.stdout.write("sokami-headless: remote server is disabled (pass --enable-remote to start listening).\n");
      }
    }
    if (!exiting)
      process.stdout.write(
        `sokami-headless: ready (home=${handle.homeDir}, credentials=${handle.encryptionSource}, remote=${status?.listening ? "listening" : status?.lastError ? "unavailable" : "disabled"})\n`,
      );
  } catch (error) {
    const result = await handle.shutdown();
    if (result.status !== "completed") writeSync(2, `sokami-headless: ${shutdownFailure(result)}\n`);
    throw error;
  }
}

function isDirectEntrypoint(): boolean {
  if (process.argv[1] === undefined) return false;
  try {
    const argvReal = realpathSync.native(resolve(process.argv[1]));
    const selfReal = realpathSync.native(fileURLToPath(import.meta.url));
    return process.platform === "win32" ? argvReal.toLowerCase() === selfReal.toLowerCase() : argvReal === selfReal;
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  process.on("uncaughtException", (error) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : inspect(error);
    writeSync(2, `sokami-headless: uncaught exception\n${redact(detail)}\n`);
    process.exit(1);
  });
  process.on("unhandledRejection", (error) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : inspect(error);
    writeSync(2, `sokami-headless: unhandled rejection\n${redact(detail)}\n`);
    process.exit(1);
  });
  void main().catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : inspect(error);
    writeSync(2, `sokami-headless: ${redact(detail)}\n`);
    process.exit(1);
  });
}
