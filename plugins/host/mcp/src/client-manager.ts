// Single MCP server connection lifecycle: Stdio (with Win32 Job Object + env scrubbing) & Streamable HTTP (+ OAuth 2.1).

import { resolve as resolvePath } from "node:path";
import { Client, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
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

        const stderrChunks: string[] = [];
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
        const httpTransport = new StreamableHTTPClientTransport(new URL(urlStr), {
          ...(Object.keys(resolvedHeaders).length > 0 ? { requestInit: { headers: resolvedHeaders } } : {}),
          ...(this.oauthProvider !== undefined ? { authProvider: this.oauthProvider } : {}),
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
      const isAuthErr =
        err instanceof UnauthorizedError ||
        (err instanceof Error && /unauthorized|401|oauth|authentication required/i.test(err.message));
      this.status = isAuthErr ? "auth_required" : "error";
      this.error = err instanceof Error ? err.message : String(err);
      this.lastUpdatedAt = Date.now();
      await this.cleanupTransportOnly();
      this.callbacks.onCatalogChanged();
      throw err;
    }
  }

  /** Initiates OAuth 2.1 authorization flow on a Streamable HTTP server and returns the browser auth URL. */
  async startOAuthFlow(onAuthorized: () => Promise<void>, onOAuthError?: (message: string) => void): Promise<string> {
    if (this.config.transport !== "http" || this.config.url === undefined || this.oauthProvider === undefined) {
      throw new Error("OAuth is only supported for Streamable HTTP MCP servers");
    }
    const { waitForCallback } = await this.oauthProvider.openLoopbackCallback();
    const resolvedHeaders = await resolveRecordSecrets(
      this.config.headers,
      this.serverKey,
      this.callbacks.getCredentials,
      this.callbacks.isSecretAuthorized,
    );
    const transport = new StreamableHTTPClientTransport(new URL(this.config.url), {
      ...(Object.keys(resolvedHeaders).length > 0 ? { requestInit: { headers: resolvedHeaders } } : {}),
      authProvider: this.oauthProvider,
    });
    const probeClient = new Client({ name: "sokami", version: "0.1.0" });
    try {
      await probeClient.connect(transport, { timeout: 15_000 });
      // Already authorized without redirect!
      await probeClient.close().catch(() => {});
      this.oauthProvider.closeLoopbackCallback();
      await onAuthorized();
      return "";
    } catch (err) {
      await probeClient.close().catch(() => {});
      const authUrl = this.oauthProvider.consumeCapturedAuthUrl();
      if (authUrl === undefined) {
        this.oauthProvider.closeLoopbackCallback();
        throw err;
      }
      // Wait for browser callback in the background, redeem code, and reconnect.
      void waitForCallback
        .then(async (params: URLSearchParams) => {
          await transport.finishAuth(params);
          await transport.close().catch(() => {});
          await onAuthorized();
        })
        .catch((cbErr: unknown) => {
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
  ): Promise<Array<{ uri: string; mimeType?: string; text?: string; blobBase64?: string }>> {
    const client = this.client;
    if (client === undefined || this.status !== "connected") {
      throw new Error(`MCP server "${this.config.name}" is not connected`);
    }
    const res = await client.readResource({ uri });
    return res.contents.map((item) => {
      const rec = item as { uri: string; mimeType?: string; text?: string; blob?: string };
      return {
        uri: rec.uri,
        ...(rec.mimeType === undefined ? {} : { mimeType: rec.mimeType }),
        ...(rec.text === undefined ? {} : { text: rec.text }),
        ...(rec.blob === undefined ? {} : { blobBase64: rec.blob }),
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
