// Single MCP server connection lifecycle: Stdio (with Win32 Job Object + env scrubbing) & Streamable HTTP (+ OAuth 2.1).

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { resolve as resolvePath } from "node:path";
import { Client, type FetchLike, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { type CredentialId, isId, type JsonObject } from "@sokami/contracts";
import type { CredentialsService } from "@sokami/host-credentials";
import type { ModelContentPart } from "@sokami/host-models/protocol";
import type { ToolBehavioralAnnotations } from "@sokami/host-tools/protocol";
import { attachProcessTreeGuard, type ProcessTreeGuard, scrubbedChildEnv } from "@sokami/process-tree";
import type { SokamiMcpOAuthProvider } from "./oauth.ts";
import type {
  McpConnectionStatus,
  McpPromptInfo,
  McpPromptMessage,
  McpResourceInfo,
  McpServerConfig,
  McpToolInfo,
} from "./protocol.ts";

const DEFAULT_STARTUP_TIMEOUT_MS = 25_000;
const DEFAULT_TOOL_TIMEOUT_MS = 60_000;
const LIST_CHANGED_COOLDOWN_MS = 5_000;
const SECRET_REF_RE = /\$\{secret:([a-zA-Z0-9_-]+)\}/g;

export interface RawMcpTool {
  readonly originalName: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
  readonly annotations?: ToolBehavioralAnnotations;
}

export interface McpConnectionCallbacks {
  readonly getCredentials: () => Pick<CredentialsService, "get"> | undefined;
  readonly isSecretAuthorized: (serverKey: string, credentialId: CredentialId) => boolean;
  readonly onCatalogChanged: () => void;
  readonly warn: (message: string, fields: Record<string, unknown>) => void;
}

const MAX_SCOPED_REDIRECTS = 5;
const MAX_MCP_RESPONSE_BYTES = 32 * 1024 * 1024;
const OAUTH_FINISH_TIMEOUT_MS = 30_000;
const FOLLOWABLE_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function stripIpBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function classifyIpAddress(raw: string): "public" | "loopback" | "private" | "metadata" {
  const ip = stripIpBrackets(raw).split("%")[0]?.toLowerCase() ?? "";
  if (ip === "::1") return "loopback";
  if (ip === "::" || ip === "0:0:0:0:0:0:0:0") return "private";
  if (ip.startsWith("::ffff:")) {
    const tail = ip.slice(7);
    if (isIP(tail) === 4) return classifyIpAddress(tail);
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hexMatch !== null) {
      const hi = Number.parseInt(hexMatch[1] ?? "0", 16);
      const lo = Number.parseInt(hexMatch[2] ?? "0", 16);
      return classifyIpAddress(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
    }
    return "private";
  }
  if (ip.startsWith("fe80:") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) return "metadata";
  if (ip.startsWith("fd00:ec2:")) return "metadata";
  if (
    ip.startsWith("fc") ||
    ip.startsWith("fd") ||
    ip.startsWith("64:ff9b:") ||
    ip.startsWith("2002:") ||
    ip.startsWith("2001:0:")
  ) {
    return "private";
  }
  const parts = ip.split(".");
  if (parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p))) {
    const a = Number(parts[0]);
    const b = Number(parts[1]);
    const c = Number(parts[2]);
    const d = Number(parts[3]);
    if (a === 169 && b === 254) return "metadata";
    if (a === 100 && b === 100 && c === 100 && d === 200) return "metadata";
    if (a === 192 && b === 0 && c === 0 && d === 192) return "metadata";
    if (a === 168 && b === 63 && c === 129 && d === 16) return "metadata";
    if (a === 127) return "loopback";
    if (a === 0 || a === 10) return "private";
    if (a === 172 && b >= 16 && b <= 31) return "private";
    if (a === 192 && b === 168) return "private";
    if (a === 100 && b >= 64 && b <= 127) return "private";
    if (a >= 224) return "private";
  }
  return "public";
}

function isLocalhostName(hostname: string): boolean {
  const lower = stripIpBrackets(hostname).toLowerCase().replace(/\.+$/, "");
  return lower === "localhost" || lower.endsWith(".localhost") || classifyIpAddress(lower) === "loopback";
}

async function assertSafeMcpTargetUrl(
  targetUrl: URL,
  configuredServerUrl: URL,
  isRedirectHop: boolean,
  prevProtocol?: string,
): Promise<void> {
  if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
    throw new Error(`Blocked MCP request with disallowed protocol "${targetUrl.protocol}"`);
  }
  if (targetUrl.username !== "" || targetUrl.password !== "") {
    throw new Error("Blocked MCP request containing embedded URL credentials");
  }
  if (isRedirectHop && prevProtocol === "https:" && targetUrl.protocol !== "https:") {
    throw new Error("Blocked MCP HTTPS-to-HTTP redirect downgrade");
  }
  const host = stripIpBrackets(targetUrl.hostname).toLowerCase();
  const configuredHost = stripIpBrackets(configuredServerUrl.hostname).toLowerCase();
  const sameConfiguredHost = host === configuredHost;
  const configuredIsLoopback = isLocalhostName(configuredHost);
  const ipKind = isIP(host) !== 0 ? classifyIpAddress(host) : null;

  const checkKind = (kind: "public" | "loopback" | "private" | "metadata", label: string): void => {
    if (kind === "metadata") {
      throw new Error(`Blocked MCP request to link-local/metadata address (${label})`);
    }
    if (kind === "loopback") {
      if (sameConfiguredHost || configuredIsLoopback) return;
      throw new Error(`Blocked MCP SSRF request to loopback address (${label})`);
    }
    if (kind === "private") {
      if (sameConfiguredHost && !isRedirectHop) return;
      throw new Error(`Blocked MCP SSRF request to private network address (${label})`);
    }
  };

  if (ipKind !== null) {
    checkKind(ipKind, host);
    return;
  }
  if (host === "metadata.google.internal" || host === "metadata.goog" || host === "instance-data") {
    throw new Error(`Blocked MCP request to metadata host "${host}"`);
  }
  if (isLocalhostName(host)) {
    checkKind("loopback", host);
    return;
  }
  // Resolve DNS to block public hostnames or redirects pointing at loopback / private / metadata IPs.
  let records: Array<{ address: string }>;
  try {
    records = await dnsLookup(host, { all: true, verbatim: true });
  } catch {
    return; // Let fetch report DNS failure cleanly.
  }
  for (const rec of records) {
    checkKind(classifyIpAddress(rec.address), rec.address);
  }
}

function isStaticHeaderAllowedTarget(serverUrl: URL, targetUrl: URL): boolean {
  if (targetUrl.origin !== serverUrl.origin) return false;
  if (targetUrl.pathname.split("/").includes(".well-known")) return false;
  const basePath = serverUrl.pathname.replace(/\/+$/, "") || "/";
  const targetPath = targetUrl.pathname.replace(/\/+$/, "") || "/";
  return targetPath === basePath;
}

/**
 * Wraps `fetch` so static MCP headers (including resolved `${secret:...}` tokens & `Authorization`) are sent
 * ONLY to the exact configured MCP endpoint origin & path — never to third-party, `/.well-known/*`, `/register`,
 * or `/token` endpoints — and stripped immediately on any redirect leaving that scope.
 */
function createOriginScopedFetch(
  serverUrl: URL,
  staticHeaders: Readonly<Record<string, string>>,
  flowSignal?: AbortSignal,
): FetchLike {
  const staticEntries = Object.entries(staticHeaders);
  return async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input.toString();
    let currentUrl = new URL(rawUrl, serverUrl);
    const {
      body: initialBody,
      redirect: callerRedirect,
      headers: baseHeaders,
      signal: rawCallerSignal,
      method: initialMethod,
      ...restInit
    } = init ?? {};
    const callerSignal = rawCallerSignal ?? undefined;
    const combinedSignal =
      flowSignal !== undefined && callerSignal !== undefined
        ? AbortSignal.any([flowSignal, callerSignal])
        : (flowSignal ?? callerSignal);

    const applyScopedHeaders = (allowStatic: boolean, crossedOrigin: boolean): Headers => {
      const merged = new Headers(baseHeaders);
      if (crossedOrigin) {
        merged.delete("authorization");
        merged.delete("proxy-authorization");
        merged.delete("cookie");
      }
      if (allowStatic) {
        for (const [key, value] of staticEntries) {
          if (!merged.has(key)) merged.set(key, value);
        }
      }
      return merged;
    };

    const callerControlsRedirect = callerRedirect === "manual" || callerRedirect === "error";
    const interceptRedirects = !callerControlsRedirect;
    let method = initialMethod ?? "GET";
    let body = initialBody;
    let crossedOrigin = false;
    let prevProtocol: string | undefined;

    for (let hop = 0; hop <= MAX_SCOPED_REDIRECTS; hop += 1) {
      await assertSafeMcpTargetUrl(currentUrl, serverUrl, hop > 0, prevProtocol);
      const allowStatic = staticEntries.length > 0 && isStaticHeaderAllowedTarget(serverUrl, currentUrl);
      const nextInit: RequestInit = {
        ...restInit,
        method,
        ...(body === undefined ? {} : { body }),
        headers: applyScopedHeaders(allowStatic, crossedOrigin),
        ...(combinedSignal === undefined ? {} : { signal: combinedSignal }),
        ...(interceptRedirects
          ? { redirect: "manual" }
          : callerRedirect === undefined
            ? {}
            : { redirect: callerRedirect }),
      };
      const res = await fetch(currentUrl, nextInit);
      const declaredLen = res.headers.get("content-length");
      if (declaredLen !== null && /^\d+$/.test(declaredLen.trim())) {
        if (Number(declaredLen.trim()) > MAX_MCP_RESPONSE_BYTES) {
          await res.body?.cancel().catch(() => {});
          throw new Error(`MCP server response exceeded ${MAX_MCP_RESPONSE_BYTES} byte limit`);
        }
      }
      if (!interceptRedirects || !FOLLOWABLE_REDIRECT_STATUSES.has(res.status)) {
        return res;
      }
      const location = res.headers.get("location");
      if (location === null || location === "" || hop === MAX_SCOPED_REDIRECTS) {
        return res;
      }
      await res.body?.cancel().catch(() => {});
      const nextUrl = new URL(location, currentUrl);
      prevProtocol = currentUrl.protocol;
      if (nextUrl.origin !== currentUrl.origin) {
        crossedOrigin = true;
      }
      currentUrl = nextUrl;
      const upperMethod = method.toUpperCase();
      if (
        (res.status === 303 && upperMethod !== "GET" && upperMethod !== "HEAD") ||
        ((res.status === 301 || res.status === 302) && upperMethod === "POST")
      ) {
        method = "GET";
        body = undefined;
      }
    }
    throw new Error(`Too many redirects contacting MCP server "${serverUrl.toString()}"`);
  };
}

export async function resolveSecretTemplate(
  raw: string,
  serverKey: string,
  getCredentials: () => Pick<CredentialsService, "get"> | undefined,
  isSecretAuthorized: (serverKey: string, credentialId: CredentialId) => boolean,
): Promise<string> {
  if (!raw.includes("${secret:")) return raw;
  const matches = [...raw.matchAll(SECRET_REF_RE)];
  if (matches.length === 0) return raw;
  const creds = getCredentials();
  if (creds === undefined) {
    throw new Error(`Credential vault is unavailable to resolve secret reference for MCP server "${serverKey}"`);
  }
  let out = raw;
  for (const m of matches) {
    const full = m[0];
    const credId = m[1];
    if (credId === undefined || !isId("crd", credId)) {
      throw new Error(`Invalid credential reference "${full}" in MCP server "${serverKey}"`);
    }
    if (!isSecretAuthorized(serverKey, credId)) {
      throw new Error(`Credential "${credId}" is not authorized for MCP server "${serverKey}"`);
    }
    const secret = await creds.get(credId);
    // Callback replacement prevents `$&`, `$$`, `` $` ``, `$'` corruption inside secrets.
    out = out.replaceAll(full, () => secret);
  }
  return out;
}

async function resolveRecordSecrets(
  rec: Readonly<Record<string, string>> | undefined,
  serverKey: string,
  getCredentials: () => Pick<CredentialsService, "get"> | undefined,
  isSecretAuthorized: (serverKey: string, credentialId: CredentialId) => boolean,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (rec === undefined) return out;
  for (const [k, v] of Object.entries(rec)) {
    out[k] = await resolveSecretTemplate(v, serverKey, getCredentials, isSecretAuthorized);
  }
  return out;
}

function normalizeInputSchema(raw: unknown): JsonObject {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    return raw as JsonObject;
  }
  return { type: "object", properties: {} };
}

function normalizeAnnotations(raw: unknown): ToolBehavioralAnnotations | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: ToolBehavioralAnnotations = {};
  if (typeof obj.readOnlyHint === "boolean") out.readOnlyHint = obj.readOnlyHint;
  if (typeof obj.destructiveHint === "boolean") out.destructiveHint = obj.destructiveHint;
  if (typeof obj.idempotentHint === "boolean") out.idempotentHint = obj.idempotentHint;
  if (typeof obj.openWorldHint === "boolean") out.openWorldHint = obj.openWorldHint;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Manages one active MCP client transport + cached tools/resources/prompts + 5s cooldown list_changed refreshes. */
export class McpConnection {
  readonly serverKey: string;
  readonly config: McpServerConfig;
  readonly oauthProvider: SokamiMcpOAuthProvider | undefined;
  private readonly callbacks: McpConnectionCallbacks;

  status: McpConnectionStatus = "disconnected";
  error: string | undefined;
  rawTools: RawMcpTool[] = [];
  resources: McpResourceInfo[] = [];
  prompts: McpPromptInfo[] = [];
  lastUpdatedAt = Date.now();

  private client: Client | undefined;
  private transport: StdioClientTransport | StreamableHTTPClientTransport | undefined;
  private processGuard: ProcessTreeGuard | undefined;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(options: {
    serverKey: string;
    config: McpServerConfig;
    oauthProvider?: SokamiMcpOAuthProvider;
    callbacks: McpConnectionCallbacks;
  }) {
    this.serverKey = options.serverKey;
    this.config = options.config;
    this.oauthProvider = options.oauthProvider;
    this.callbacks = options.callbacks;
  }

  private scheduleRefresh(): void {
    if (this.closed) return;
    if (this.refreshTimer !== undefined) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      if (this.closed || this.status !== "connected") return;
      void this.refreshCatalog()
        .then(() => {
          this.callbacks.onCatalogChanged();
        })
        .catch((error) => {
          this.callbacks.warn("MCP catalog refresh after list_changed failed", {
            serverKey: this.serverKey,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }, LIST_CHANGED_COOLDOWN_MS);
    this.refreshTimer.unref?.();
  }

  async connect(defaultCwd?: string): Promise<void> {
    await this.disconnect();
    this.closed = false;
    this.status = "connecting";
    this.error = undefined;
    this.lastUpdatedAt = Date.now();
    this.callbacks.onCatalogChanged();

    const startupTimeoutMs =
      this.config.startupTimeoutSec !== undefined ? this.config.startupTimeoutSec * 1000 : DEFAULT_STARTUP_TIMEOUT_MS;

    const stderrChunks: string[] = [];
    try {
      const client = new Client(
        { name: "sokami", version: "0.1.0" },
        {
          listChanged: {
            tools: {
              debounceMs: LIST_CHANGED_COOLDOWN_MS,
              onChanged: () => this.scheduleRefresh(),
            },
            resources: {
              debounceMs: LIST_CHANGED_COOLDOWN_MS,
              onChanged: () => this.scheduleRefresh(),
            },
            prompts: {
              debounceMs: LIST_CHANGED_COOLDOWN_MS,
              onChanged: () => this.scheduleRefresh(),
            },
          },
        },
      );

      let transport: StdioClientTransport | StreamableHTTPClientTransport;
      if (this.config.transport === "stdio") {
        const command = this.config.command ?? "";
        if (command === "") throw new Error("Stdio MCP server missing command");
        const resolvedEnv = await resolveRecordSecrets(
          this.config.env,
          this.serverKey,
          this.callbacks.getCredentials,
          this.callbacks.isSecretAuthorized,
        );
        const env = scrubbedChildEnv(resolvedEnv);
        const cwd =
          this.config.cwd !== undefined
            ? defaultCwd !== undefined
              ? resolvePath(defaultCwd, this.config.cwd)
              : resolvePath(this.config.cwd)
            : defaultCwd;
        const stdioTransport = new StdioClientTransport({
          command,
          ...(this.config.args === undefined ? {} : { args: this.config.args }),
          env,
          ...(cwd === undefined ? {} : { cwd }),
          stderr: "pipe",
        });

        // Attach Win32 Job Object immediately on child spawn (BEFORE `initialize` handshake) so `.cmd` launchers
        // (`npx`/`pnpm`/`uvx`) propagate job membership to grandchildren and startup timeouts never leak orphans.
        const origStart = stdioTransport.start.bind(stdioTransport);
        stdioTransport.start = async () => {
          await origStart();
          const pid = stdioTransport.pid;
          if (pid !== null && pid > 0) {
            this.processGuard = attachProcessTreeGuard(pid, { warn: this.callbacks.warn });
          }
        };

        transport = stdioTransport;
        this.transport = stdioTransport;
        this.client = client;

        stdioTransport.stderr?.on("data", (chunk: Buffer | string) => {
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          if (stderrChunks.length < 20) stderrChunks.push(text.slice(0, 512));
        });

        await client.connect(stdioTransport, { timeout: startupTimeoutMs });
      } else {
        const urlStr = this.config.url ?? "";
        if (urlStr === "") throw new Error("HTTP MCP server missing URL");
        const resolvedHeaders = await resolveRecordSecrets(
          this.config.headers,
          this.serverKey,
          this.callbacks.getCredentials,
          this.callbacks.isSecretAuthorized,
        );
        const serverUrl = new URL(urlStr);
        const scopedFetch = createOriginScopedFetch(serverUrl, resolvedHeaders);
        const httpTransport = new StreamableHTTPClientTransport(serverUrl, {
          fetch: scopedFetch,
          ...(this.oauthProvider !== undefined ? { authProvider: this.oauthProvider.createPassiveAuthProvider() } : {}),
        });
        transport = httpTransport;
        this.transport = httpTransport;
        this.client = client;
        await client.connect(httpTransport, { timeout: startupTimeoutMs });
      }

      transport.onclose = () => {
        if (this.closed) return;
        if (this.refreshTimer !== undefined) {
          clearTimeout(this.refreshTimer);
          this.refreshTimer = undefined;
        }
        const guard = this.processGuard;
        this.processGuard = undefined;
        guard?.terminate();
        this.client = undefined;
        this.transport = undefined;
        this.status = "disconnected";
        this.lastUpdatedAt = Date.now();
        this.callbacks.onCatalogChanged();
      };

      await this.refreshCatalog();
      this.status = "connected";
      this.error = undefined;
      this.lastUpdatedAt = Date.now();
      this.callbacks.onCatalogChanged();
    } catch (err) {
      const errStatus =
        typeof err === "object" && err !== null
          ? ((err as { status?: unknown; code?: unknown }).status ?? (err as { code?: unknown }).code)
          : undefined;
      const isAuthErr =
        err instanceof UnauthorizedError ||
        errStatus === 401 ||
        (err instanceof Error && /unauthorized|401|oauth|authentication required/i.test(err.message));
      this.status = isAuthErr ? "auth_required" : "error";
      const baseErr = err instanceof Error ? err.message : String(err);
      const stderrTail = stderrChunks.length > 0 ? stderrChunks.join("").trim().slice(-600) : "";
      this.error = stderrTail !== "" && !baseErr.includes(stderrTail) ? `${baseErr}\nstderr: ${stderrTail}` : baseErr;
      this.lastUpdatedAt = Date.now();
      await this.cleanupTransportOnly();
      this.callbacks.onCatalogChanged();
      throw err;
    }
  }

  /** Initiates OAuth 2.1 authorization flow on a Streamable HTTP server and returns the browser auth URL. */
  async startOAuthFlow(
    onAuthorized: () => Promise<void>,
    onOAuthError?: (message: string) => void,
    isStillCurrent?: () => boolean,
  ): Promise<string> {
    const provider = this.oauthProvider;
    if (this.config.transport !== "http" || this.config.url === undefined || provider === undefined) {
      throw new Error("OAuth is only supported for Streamable HTTP MCP servers");
    }
    const resolvedHeaders = await resolveRecordSecrets(
      this.config.headers,
      this.serverKey,
      this.callbacks.getCredentials,
      this.callbacks.isSecretAuthorized,
    );
    const serverUrl = new URL(this.config.url);
    const { waitForCallback, flowId, signal } = await provider.openLoopbackCallback();
    const finishTimeoutController = new AbortController();
    const transportSignal = AbortSignal.any([signal, finishTimeoutController.signal]);
    const scopedFetch = createOriginScopedFetch(serverUrl, resolvedHeaders, transportSignal);
    const transport = new StreamableHTTPClientTransport(serverUrl, {
      fetch: scopedFetch,
      authProvider: provider,
    });
    const probeClient = new Client({ name: "sokami", version: "0.1.0" });
    try {
      await probeClient.connect(transport, { timeout: 15_000 });
      // Already authorized without redirect!
      await probeClient.close().catch(() => {});
      provider.finishFlow(flowId);
      if (provider.isCurrentFlow(flowId) && isStillCurrent?.() !== false) {
        await onAuthorized();
      }
      return "";
    } catch (err) {
      await probeClient.close().catch(() => {});
      const authUrl = provider.consumeCapturedAuthUrl();
      if (authUrl === undefined) {
        provider.finishFlow(flowId);
        throw err;
      }
      // Wait for browser callback in the background, redeem code (while keeping `redirectUrl` alive), and reconnect.
      void waitForCallback
        .then(async (params: URLSearchParams) => {
          if (!provider.isCurrentFlow(flowId) || isStillCurrent?.() === false) return;
          const finishTimer = setTimeout(() => {
            finishTimeoutController.abort(new Error("OAuth token exchange timed out"));
          }, OAUTH_FINISH_TIMEOUT_MS);
          finishTimer.unref?.();
          try {
            await transport.finishAuth(params);
            await transport.close().catch(() => {});
          } finally {
            clearTimeout(finishTimer);
            provider.finishFlow(flowId);
          }
          if (!provider.isCurrentFlow(flowId) || isStillCurrent?.() === false) return;
          await onAuthorized();
        })
        .catch((cbErr: unknown) => {
          provider.finishFlow(flowId);
          if (!provider.isCurrentFlow(flowId) || isStillCurrent?.() === false || signal.aborted) {
            return;
          }
          const message = cbErr instanceof Error ? cbErr.message : String(cbErr);
          this.callbacks.warn("MCP OAuth callback failed", {
            serverKey: this.serverKey,
            error: message,
          });
          this.status = "auth_required";
          this.error = message;
          onOAuthError?.(message);
          this.callbacks.onCatalogChanged();
        });
      return authUrl;
    }
  }

  async refreshCatalog(): Promise<void> {
    const client = this.client;
    if (client === undefined) return;
    const caps = client.getServerCapabilities();

    if (caps?.tools !== undefined) {
      try {
        const res = await client.listTools(undefined, { cacheMode: "refresh" });
        this.rawTools = res.tools.map((t) => {
          const annotations = normalizeAnnotations(t.annotations);
          return {
            originalName: t.name,
            description: (t.description ?? "").trim() || `MCP tool "${t.name}" from server "${this.config.name}"`,
            inputSchema: normalizeInputSchema(t.inputSchema),
            ...(annotations === undefined ? {} : { annotations }),
          };
        });
      } catch {
        this.rawTools = [];
      }
    } else {
      this.rawTools = [];
    }

    if (caps?.resources !== undefined) {
      try {
        const res = await client.listResources(undefined, { cacheMode: "refresh" });
        this.resources = res.resources.map((r) => ({
          serverName: this.config.name,
          uri: r.uri,
          name: r.name,
          ...(r.description === undefined ? {} : { description: r.description }),
          ...(r.mimeType === undefined ? {} : { mimeType: r.mimeType }),
        }));
      } catch {
        this.resources = [];
      }
    } else {
      this.resources = [];
    }

    if (caps?.prompts !== undefined) {
      try {
        const res = await client.listPrompts(undefined, { cacheMode: "refresh" });
        this.prompts = res.prompts.map((p) => ({
          serverName: this.config.name,
          name: p.name,
          ...(p.description === undefined ? {} : { description: p.description }),
          ...(p.arguments === undefined
            ? {}
            : {
                arguments: p.arguments.map((a) => ({
                  name: a.name,
                  ...(a.description === undefined ? {} : { description: a.description }),
                  ...(a.required === undefined ? {} : { required: a.required }),
                })),
              }),
        }));
      } catch {
        this.prompts = [];
      }
    } else {
      this.prompts = [];
    }

    this.lastUpdatedAt = Date.now();
  }

  async callTool(
    originalName: string,
    args: JsonObject,
    signal: AbortSignal,
  ): Promise<{ content: ModelContentPart[]; isError: boolean }> {
    const client = this.client;
    if (client === undefined || this.status !== "connected") {
      throw new Error(`MCP server "${this.config.name}" is not connected`);
    }
    const timeoutMs =
      this.config.toolTimeoutSec !== undefined ? this.config.toolTimeoutSec * 1000 : DEFAULT_TOOL_TIMEOUT_MS;
    const raw = await client.callTool(
      { name: originalName, arguments: args },
      {
        signal,
        timeout: timeoutMs,
      },
    );
    const parts: ModelContentPart[] = [];
    const contentList = Array.isArray(raw.content) ? raw.content : [];
    for (const block of contentList) {
      if (typeof block !== "object" || block === null) continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") {
        parts.push({ type: "text", text: b.text });
      } else if (b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
        parts.push({ type: "image", data: b.data, mimeType: b.mimeType });
      } else if (b.type === "resource" && typeof b.resource === "object" && b.resource !== null) {
        const res = b.resource as Record<string, unknown>;
        const uri = typeof res.uri === "string" ? res.uri : "";
        if (typeof res.text === "string") {
          parts.push({ type: "text", text: `[Resource ${uri}]\n${res.text}` });
        } else {
          parts.push({ type: "text", text: `[Binary Resource ${uri}]` });
        }
      } else {
        parts.push({ type: "text", text: JSON.stringify(b) });
      }
    }
    if (parts.length === 0) {
      const structured =
        "structuredContent" in raw && raw.structuredContent !== undefined
          ? JSON.stringify(raw.structuredContent, null, 2)
          : "(empty MCP tool output)";
      parts.push({ type: "text", text: structured });
    }
    return { content: parts, isError: raw.isError === true };
  }

  async readResource(
    uri: string,
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<Array<{ uri: string; mimeType?: string; text?: string; blobBase64?: string }>> {
    const client = this.client;
    if (client === undefined || this.status !== "connected") {
      throw new Error(`MCP server "${this.config.name}" is not connected`);
    }
    const MAX_RESOURCE_ITEMS = 32;
    const MAX_BLOB_BASE64_CHARS = 2 * 1024 * 1024;
    const timeoutMs = options?.timeoutMs ?? Math.min(30_000, (this.config.toolTimeoutSec ?? 30) * 1000);
    const reqOpts = {
      timeout: timeoutMs,
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    };
    const res = await client.readResource({ uri }, reqOpts);
    return res.contents.slice(0, MAX_RESOURCE_ITEMS).map((item) => {
      const rec = item as { uri: string; mimeType?: string; text?: string; blob?: string };
      const boundedBlob =
        rec.blob !== undefined && rec.blob.length > MAX_BLOB_BASE64_CHARS
          ? rec.blob.slice(0, MAX_BLOB_BASE64_CHARS)
          : rec.blob;
      return {
        uri: rec.uri,
        ...(rec.mimeType === undefined ? {} : { mimeType: rec.mimeType }),
        ...(rec.text === undefined ? {} : { text: rec.text }),
        ...(boundedBlob === undefined ? {} : { blobBase64: boundedBlob }),
      };
    });
  }

  async getPrompt(
    promptName: string,
    args?: Record<string, string>,
  ): Promise<{ description?: string; messages: McpPromptMessage[] }> {
    const client = this.client;
    if (client === undefined || this.status !== "connected") {
      throw new Error(`MCP server "${this.config.name}" is not connected`);
    }
    const res = await client.getPrompt({ name: promptName, ...(args === undefined ? {} : { arguments: args }) });
    const messages: McpPromptMessage[] = res.messages.map((m) => {
      const role = m.role === "assistant" ? "assistant" : "user";
      const content = m.content as { type?: string; text?: string; resource?: { uri?: string; text?: string } };
      let text = "";
      if (content.type === "text" && typeof content.text === "string") {
        text = content.text;
      } else if (content.type === "resource" && content.resource !== undefined) {
        text = content.resource.text ?? `[Resource ${content.resource.uri ?? ""}]`;
      } else {
        text = JSON.stringify(content);
      }
      return { role, text };
    });
    return {
      ...(res.description === undefined ? {} : { description: res.description }),
      messages,
    };
  }

  buildToolInfos(
    disabledTools: ReadonlySet<string>,
    nameAllocator: (serverName: string, originalName: string) => string,
  ): McpToolInfo[] {
    return this.rawTools.map((raw) => ({
      exposedName: nameAllocator(this.config.name, raw.originalName),
      originalName: raw.originalName,
      serverName: this.config.name,
      description: raw.description,
      inputSchema: raw.inputSchema,
      ...(raw.annotations === undefined ? {} : { annotations: raw.annotations }),
      enabled: !disabledTools.has(raw.originalName),
    }));
  }

  private async cleanupTransportOnly(): Promise<void> {
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    const client = this.client;
    const transport = this.transport;
    const guard = this.processGuard;
    this.client = undefined;
    this.transport = undefined;
    this.processGuard = undefined;
    try {
      await client?.close();
    } catch {
      // Ignore close failures.
    }
    try {
      await transport?.close();
    } catch {
      // Ignore transport close failures.
    }
    guard?.terminate();
  }

  async disconnect(): Promise<void> {
    this.closed = true;
    await this.cleanupTransportOnly();
    this.rawTools = [];
    this.resources = [];
    this.prompts = [];
    if (this.status === "connected" || this.status === "connecting") {
      this.status = "disconnected";
      this.lastUpdatedAt = Date.now();
    }
  }
}
