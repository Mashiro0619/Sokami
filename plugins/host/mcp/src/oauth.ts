// OAuth 2.1 + PKCE loopback provider for Streamable HTTP MCP servers, persisting secrets encrypted in `@sokami/host-credentials`.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type OAuthClientInformationContext,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { type CredentialId, isId, newId } from "@sokami/contracts";
import type { CredentialsService } from "@sokami/host-credentials";
import type { StorageService } from "@sokami/host-storage";

interface PersistedOAuthBlob {
  endpoint?: string;
  clientInfo?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  discoveryState?: OAuthDiscoveryState;
}

export interface McpOAuthKeyOptions {
  readonly clientId?: string;
  readonly scopes?: readonly string[];
}

/** Normalizes an HTTP MCP server URL to a canonical endpoint string (scheme + host + port + path + query, no hash). */
export function normalizeMcpOAuthEndpoint(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed === "") return "";
  try {
    const parsed = new URL(trimmed);
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

/**
 * Builds an endpoint- and OAuth-config-bound storage key as a JSON tuple `[serverKey, configHash]` so tokens and
 * client registrations for one URL / `clientId` / `scopes` tuple can never be read by another configuration, while
 * owner matching stays strictly case-sensitive and immune to arbitrary characters inside server names.
 */
export function mcpOAuthStorageKey(serverKey: string, endpointUrl: string, options?: McpOAuthKeyOptions): string {
  const normalized = normalizeMcpOAuthEndpoint(endpointUrl);
  const clientId = options?.clientId?.trim() || null;
  const scopes = options?.scopes !== undefined ? [...options.scopes].sort() : [];
  const payload =
    clientId === null && scopes.length === 0 ? normalized : JSON.stringify({ endpoint: normalized, clientId, scopes });
  const hash = createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 24);
  return JSON.stringify([serverKey, hash]);
}

/** Extracts the exact owning `serverKey` from an endpoint-bound storage key (or legacy unbound key). */
export function parseMcpOAuthOwnerKey(storageKey: string): string {
  if (storageKey.startsWith("[")) {
    try {
      const parsed = JSON.parse(storageKey) as unknown;
      if (
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        typeof parsed[0] === "string" &&
        typeof parsed[1] === "string"
      ) {
        return parsed[0];
      }
    } catch {
      // Fall through to legacy exact key.
    }
  }
  return storageKey;
}

export interface McpOAuthStore {
  getCredentialId(storageKey: string): CredentialId | null;
  setCredentialId(storageKey: string, credentialId: CredentialId, now: number): void;
  deleteCredentialId(storageKey: string): void;
  deleteCredentialIdIfMatches(storageKey: string, credentialId: CredentialId): void;
  listCredentialIdsForServer(serverKey: string): Array<{ storageKey: string; credentialId: CredentialId }>;
  listCredentialIdsByOwnerPrefix(ownerPrefix: string): Array<{ storageKey: string; credentialId: CredentialId }>;
}

export function createMcpOAuthStore(storage: StorageService): McpOAuthStore {
  const stmtGet = storage.prepare("SELECT credential_id FROM mcp_oauth_state WHERE server_key = ?");
  const stmtUpsert = storage.prepare(
    "INSERT INTO mcp_oauth_state (server_key, credential_id, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(server_key) DO UPDATE SET credential_id = excluded.credential_id, updated_at = excluded.updated_at",
  );
  const stmtDelete = storage.prepare("DELETE FROM mcp_oauth_state WHERE server_key = ?");
  const stmtDeleteIfMatches = storage.prepare("DELETE FROM mcp_oauth_state WHERE server_key = ? AND credential_id = ?");
  const stmtListAll = storage.prepare("SELECT server_key, credential_id FROM mcp_oauth_state");

  const listAll = (): Array<{ storageKey: string; credentialId: CredentialId }> => {
    const rows = stmtListAll.all() as Array<{ server_key?: unknown; credential_id?: unknown }>;
    const out: Array<{ storageKey: string; credentialId: CredentialId }> = [];
    for (const row of rows) {
      if (
        typeof row.server_key === "string" &&
        typeof row.credential_id === "string" &&
        isId("crd", row.credential_id)
      ) {
        out.push({ storageKey: row.server_key, credentialId: row.credential_id });
      }
    }
    return out;
  };

  return {
    getCredentialId(storageKey) {
      const row = stmtGet.get(storageKey) as { credential_id?: unknown } | undefined;
      return typeof row?.credential_id === "string" && isId("crd", row.credential_id) ? row.credential_id : null;
    },
    setCredentialId(storageKey, credentialId, now) {
      stmtUpsert.run(storageKey, credentialId, now);
    },
    deleteCredentialId(storageKey) {
      stmtDelete.run(storageKey);
    },
    deleteCredentialIdIfMatches(storageKey, credentialId) {
      stmtDeleteIfMatches.run(storageKey, credentialId);
    },
    listCredentialIdsForServer(serverKey) {
      return listAll().filter((row) => parseMcpOAuthOwnerKey(row.storageKey) === serverKey);
    },
    listCredentialIdsByOwnerPrefix(ownerPrefix) {
      return listAll().filter((row) => parseMcpOAuthOwnerKey(row.storageKey).startsWith(ownerPrefix));
    },
  };
}

function isAllowedAuthUrl(url: URL): boolean {
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") {
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  }
  return false;
}

function issuersMatch(a: string, b: string): boolean {
  return a === b || a.replace(/\/$/, "") === b.replace(/\/$/, "");
}

function constantTimeStringEqual(a: string, b: string): boolean {
  if (a === "" || b === "") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

export class SokamiMcpOAuthProvider implements OAuthClientProvider {
  readonly serverKey: string;
  readonly endpoint: string;
  readonly storageKey: string;
  readonly scopesKey: string;
  readonly staticClientId: string | undefined;
  private readonly serverName: string;
  private readonly oauthStore: McpOAuthStore;
  private readonly getCredentials: () => Pick<CredentialsService, "get" | "set" | "delete"> | undefined;
  private readonly scopes: readonly string[] | undefined;
  private callbackServer: Server | undefined;
  private callbackUrl: string | undefined;
  private verifier = "";
  private expectedState = "";
  private capturedAuthUrl: string | undefined;
  private pendingDiscoveryState: OAuthDiscoveryState | undefined;
  private activeAbort: AbortController | undefined;
  private flowId = 0;
  private invalidated = false;
  private pendingCallback:
    | {
        resolve(params: URLSearchParams): void;
        reject(error: Error): void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;

  constructor(options: {
    serverKey: string;
    serverName: string;
    endpointUrl: string;
    oauthStore: McpOAuthStore;
    getCredentials: () => Pick<CredentialsService, "get" | "set" | "delete"> | undefined;
    scopes?: readonly string[];
    staticClientId?: string;
  }) {
    this.serverKey = options.serverKey;
    this.serverName = options.serverName;
    this.endpoint = normalizeMcpOAuthEndpoint(options.endpointUrl);
    this.oauthStore = options.oauthStore;
    this.getCredentials = options.getCredentials;
    this.scopes = options.scopes;
    this.scopesKey = options.scopes !== undefined ? [...options.scopes].sort().join(" ") : "";
    this.staticClientId = options.staticClientId?.trim() || undefined;
    this.storageKey = mcpOAuthStorageKey(options.serverKey, this.endpoint, {
      ...(this.staticClientId === undefined ? {} : { clientId: this.staticClientId }),
      ...(this.scopes === undefined ? {} : { scopes: this.scopes }),
    });
  }

  isInvalidated(): boolean {
    return this.invalidated;
  }

  isCurrentFlow(flowId: number): boolean {
    return !this.invalidated && this.flowId === flowId;
  }

  matchesConfig(options: { endpointUrl: string; scopes?: readonly string[]; staticClientId?: string }): boolean {
    if (this.invalidated) return false;
    const nextEndpoint = normalizeMcpOAuthEndpoint(options.endpointUrl);
    const nextScopesKey = options.scopes !== undefined ? [...options.scopes].sort().join(" ") : "";
    const nextClientId = options.staticClientId?.trim() || undefined;
    return this.endpoint === nextEndpoint && this.scopesKey === nextScopesKey && this.staticClientId === nextClientId;
  }

  get redirectUrl(): string | undefined {
    return this.callbackUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    const scope = this.scopes !== undefined && this.scopes.length > 0 ? this.scopes.join(" ") : undefined;
    return {
      client_name: `Sokami (${this.serverName})`,
      redirect_uris: this.callbackUrl !== undefined ? [this.callbackUrl] : ["http://127.0.0.1/oauth/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(scope === undefined ? {} : { scope }),
    };
  }

  state(): string {
    this.expectedState = randomBytes(16).toString("hex");
    return this.expectedState;
  }

  private async readBlob(): Promise<PersistedOAuthBlob> {
    if (this.endpoint === "") return {};
    const creds = this.getCredentials();
    const credId = this.oauthStore.getCredentialId(this.storageKey);
    if (creds === undefined || credId === null) return {};
    try {
      const raw = await creds.get(credId);
      const parsed = JSON.parse(raw) as PersistedOAuthBlob;
      if (typeof parsed !== "object" || parsed === null) return {};
      // Fail closed if persisted blob is missing or bound to a different endpoint URL.
      if (parsed.endpoint !== this.endpoint) return {};
      return parsed;
    } catch {
      return {};
    }
  }

  private async writeBlob(blob: PersistedOAuthBlob): Promise<void> {
    if (this.invalidated) {
      throw new Error(`OAuth session invalidated for MCP server "${this.serverKey}"`);
    }
    if (this.endpoint === "") return;
    const creds = this.getCredentials();
    if (creds === undefined) return;
    let credId = this.oauthStore.getCredentialId(this.storageKey);
    if (credId === null) {
      credId = newId("crd", Date.now());
      if (this.invalidated) {
        throw new Error(`OAuth session invalidated for MCP server "${this.serverKey}"`);
      }
      this.oauthStore.setCredentialId(this.storageKey, credId, Date.now());
    }
    const boundBlob: PersistedOAuthBlob = { ...blob, endpoint: this.endpoint };
    await creds.set(credId, JSON.stringify(boundBlob));
    // Re-check after async vault write: if invalidated concurrently, remove ONLY this flow's credential mapping & secret
    // so a newer flow that replaced `storageKey` is never clobbered.
    if (this.invalidated) {
      this.oauthStore.deleteCredentialIdIfMatches(this.storageKey, credId);
      await creds.delete(credId).catch(() => {});
      throw new Error(`OAuth session invalidated for MCP server "${this.serverKey}"`);
    }
  }

  /**
   * Returns a passive `OAuthClientProvider` adapter for background `connect()` / tool calls outside `startOAuthFlow`:
   * - Exposes a truthy `redirectUrl` so MCP SDK v2 enters `refreshAuthorization` when a `refresh_token` is stored.
   * - Rejects with `UnauthorizedError` (without running unprompted DCR) when interactive login is required.
   */
  createPassiveAuthProvider(): OAuthClientProvider {
    const self = this;
    return {
      redirectUrl: "http://127.0.0.1/oauth/callback",
      get clientMetadata(): OAuthClientMetadata {
        return {
          client_name: `Sokami (${self.serverName})`,
          redirect_uris: ["http://127.0.0.1/oauth/callback"],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          ...(self.scopes !== undefined && self.scopes.length > 0 ? { scope: self.scopes.join(" ") } : {}),
        };
      },
      clientInformation: async (ctx?: OAuthClientInformationContext) => {
        const tok = await this.tokens(ctx);
        if (tok?.refresh_token === undefined || tok.refresh_token === "") {
          throw new UnauthorizedError("OAuth authorization required");
        }
        const info = await this.clientInformation(ctx);
        if (info === undefined) {
          throw new UnauthorizedError("OAuth authorization required");
        }
        return info;
      },
      tokens: (ctx?: OAuthClientInformationContext) => this.tokens(ctx),
      saveTokens: (tokens: StoredOAuthTokens, ctx?: OAuthClientInformationContext) => this.saveTokens(tokens, ctx),
      discoveryState: () => this.discoveryState(),
      saveDiscoveryState: (state: OAuthDiscoveryState) => this.saveDiscoveryState(state),
      redirectToAuthorization: () => {
        throw new UnauthorizedError("OAuth authorization required");
      },
      saveCodeVerifier: (verifier: string) => this.saveCodeVerifier(verifier),
      codeVerifier: () => this.codeVerifier(),
      invalidateCredentials: (scope) => this.invalidateCredentials(scope),
    };
  }

  async hasStoredTokens(): Promise<boolean> {
    if (this.invalidated) return false;
    const blob = await this.readBlob();
    return blob.tokens !== undefined && typeof blob.tokens.access_token === "string" && blob.tokens.access_token !== "";
  }

  async clientInformation(ctx?: OAuthClientInformationContext): Promise<StoredOAuthClientInformation | undefined> {
    if (this.invalidated) return undefined;
    const blob = await this.readBlob();
    if (blob.clientInfo !== undefined) {
      if (
        ctx?.issuer !== undefined &&
        blob.clientInfo.issuer !== undefined &&
        !issuersMatch(blob.clientInfo.issuer, ctx.issuer)
      ) {
        return undefined;
      }
      return blob.clientInfo;
    }
    if (this.staticClientId !== undefined) {
      return {
        client_id: this.staticClientId,
        ...(ctx?.issuer === undefined ? {} : { issuer: ctx.issuer }),
      } as StoredOAuthClientInformation;
    }
    return undefined;
  }

  async saveClientInformation(
    clientInformation: StoredOAuthClientInformation,
    ctx?: OAuthClientInformationContext,
  ): Promise<void> {
    const blob = await this.readBlob();
    blob.clientInfo =
      ctx?.issuer !== undefined && clientInformation.issuer === undefined
        ? { ...clientInformation, issuer: ctx.issuer }
        : clientInformation;
    await this.writeBlob(blob);
  }

  async tokens(ctx?: OAuthClientInformationContext): Promise<StoredOAuthTokens | undefined> {
    if (this.invalidated) return undefined;
    const blob = await this.readBlob();
    if (blob.tokens === undefined) return undefined;
    if (
      ctx?.issuer !== undefined &&
      blob.tokens.issuer !== undefined &&
      !issuersMatch(blob.tokens.issuer, ctx.issuer)
    ) {
      return undefined;
    }
    return blob.tokens;
  }

  async saveTokens(tokens: StoredOAuthTokens, ctx?: OAuthClientInformationContext): Promise<void> {
    const blob = await this.readBlob();
    blob.tokens = ctx?.issuer !== undefined && tokens.issuer === undefined ? { ...tokens, issuer: ctx.issuer } : tokens;
    await this.writeBlob(blob);
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    if (this.invalidated) {
      throw new Error(`OAuth session invalidated for MCP server "${this.serverKey}"`);
    }
    this.pendingDiscoveryState = state;
    const blob = await this.readBlob();
    blob.discoveryState = state;
    await this.writeBlob(blob);
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    if (this.invalidated) return undefined;
    if (this.pendingDiscoveryState !== undefined) return this.pendingDiscoveryState;
    const blob = await this.readBlob();
    return blob.discoveryState;
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    if (!isAllowedAuthUrl(authorizationUrl)) {
      throw new Error(`Refusing unsafe OAuth authorization URL protocol "${authorizationUrl.protocol}"`);
    }
    this.capturedAuthUrl = authorizationUrl.toString();
  }

  consumeCapturedAuthUrl(): string | undefined {
    const url = this.capturedAuthUrl;
    this.capturedAuthUrl = undefined;
    return url;
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.verifier = codeVerifier;
  }

  codeVerifier(): string {
    return this.verifier;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "verifier") {
      this.verifier = "";
      return;
    }
    if (scope === "discovery") {
      this.pendingDiscoveryState = undefined;
      if (this.oauthStore.getCredentialId(this.storageKey) !== null) {
        const blob = await this.readBlob();
        if (blob.discoveryState !== undefined) {
          delete blob.discoveryState;
          await this.writeBlob(blob);
        }
      }
      return;
    }
    if (scope === "all") {
      this.pendingDiscoveryState = undefined;
      this.verifier = "";
      await this.revokeAll();
      return;
    }
    const blob = await this.readBlob();
    if (scope === "tokens") delete blob.tokens;
    if (scope === "client") delete blob.clientInfo;
    await this.writeBlob(blob);
  }

  async revokeAll(): Promise<void> {
    this.pendingDiscoveryState = undefined;
    this.verifier = "";
    const creds = this.getCredentials();
    const credId = this.oauthStore.getCredentialId(this.storageKey);
    this.oauthStore.deleteCredentialId(this.storageKey);
    if (creds !== undefined && credId !== null) {
      await creds.delete(credId).catch(() => {});
    }
  }

  /** Stops the listening HTTP socket without clearing `callbackUrl`, keeping `redirectUrl` valid for `finishAuth`. */
  private stopCallbackServerOnly(): void {
    this.expectedState = "";
    if (this.callbackServer !== undefined) {
      try {
        this.callbackServer.close();
        this.callbackServer.closeAllConnections?.();
      } catch {
        // Ignore close errors.
      }
      this.callbackServer = undefined;
    }
  }

  /** Starts an ephemeral `127.0.0.1` loopback HTTP callback server and returns a handle awaiting callback params. */
  async openLoopbackCallback(
    timeoutMs = 180_000,
  ): Promise<{ waitForCallback: Promise<URLSearchParams>; flowId: number; signal: AbortSignal }> {
    if (this.invalidated) {
      throw new Error(`OAuth session invalidated for MCP server "${this.serverKey}"`);
    }
    this.closeLoopbackCallback();
    this.flowId += 1;
    const myFlowId = this.flowId;
    const controller = new AbortController();
    this.activeAbort = controller;
    // Always clear stale flow state before opening loopback callback; fail closed until `state()` mints a fresh token!
    this.expectedState = "";
    this.capturedAuthUrl = undefined;
    this.verifier = "";
    this.pendingDiscoveryState = undefined;

    // Clear stale persisted discovery state when explicitly starting a fresh authorization flow so AS rotations take
    // effect while preserving SEP-2352 pinning across redirect -> `finishAuth` within this flow.
    await this.invalidateCredentials("discovery").catch(() => {});
    if (this.invalidated || this.flowId !== myFlowId) {
      throw new Error(`OAuth session invalidated for MCP server "${this.serverKey}"`);
    }

    const server = createServer((req, res) => {
      let reqUrl: URL;
      try {
        reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      } catch {
        res.writeHead(400);
        res.end("Bad request");
        return;
      }
      if (reqUrl.pathname !== "/oauth/callback") {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const receivedState = reqUrl.searchParams.get("state") ?? "";
      // Fail closed: reject if expectedState has not been minted yet OR does not match in constant time.
      if (!constantTimeStringEqual(this.expectedState, receivedState)) {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
        res.end("<html><body><h3>Sokami MCP OAuth state mismatch</h3><p>You may close this window.</p></body></html>");
        return;
      }
      // Consume state immediately so replays cannot succeed.
      this.expectedState = "";

      const oauthError = reqUrl.searchParams.get("error");
      if (oauthError !== null && oauthError !== "") {
        const desc = reqUrl.searchParams.get("error_description") ?? oauthError;
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
        res.end(
          "<html><body><h3>Sokami MCP authorization failed</h3><p>You may close this tab and return to Sokami.</p></body></html>",
        );
        const waiter = this.pendingCallback;
        this.pendingCallback = undefined;
        // Stop loopback listener WITHOUT aborting `activeAbort`, so callers surface denial instead of treating it as cancellation.
        this.stopCallbackServerOnly();
        this.callbackUrl = undefined;
        this.capturedAuthUrl = undefined;
        this.verifier = "";
        this.activeAbort = undefined;
        if (waiter !== undefined) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error(`OAuth authorization denied: ${desc}`));
        }
        return;
      }

      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<html><body><h3>Sokami MCP authorization complete</h3><p>You may close this tab and return to Sokami.</p></body></html>",
      );
      const waiter = this.pendingCallback;
      this.pendingCallback = undefined;
      // Stop accepting further loopback requests immediately, while keeping `this.callbackUrl` intact until `finishFlow`
      // runs after `transport.finishAuth(params)` reads `provider.redirectUrl`!
      this.stopCallbackServerOnly();
      if (waiter !== undefined) {
        clearTimeout(waiter.timer);
        waiter.resolve(reqUrl.searchParams);
      }
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    if (this.invalidated || this.flowId !== myFlowId) {
      try {
        server.close();
        server.closeAllConnections?.();
      } catch {
        // Ignore close errors.
      }
      throw new Error(`OAuth session invalidated for MCP server "${this.serverKey}"`);
    }
    const { port } = server.address() as AddressInfo;
    this.callbackServer = server;
    this.callbackUrl = `http://127.0.0.1:${port}/oauth/callback`;

    const waitForCallback = new Promise<URLSearchParams>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.flowId !== myFlowId) return;
        this.pendingCallback = undefined;
        // Do NOT abort `activeAbort` on timeout so callers record & display the timeout error.
        this.stopCallbackServerOnly();
        this.callbackUrl = undefined;
        this.capturedAuthUrl = undefined;
        this.verifier = "";
        this.activeAbort = undefined;
        reject(new Error("OAuth authorization timed out waiting for browser callback"));
      }, timeoutMs);
      timer.unref?.();
      this.pendingCallback = { resolve, reject, timer };
    });
    // Prevent Node `UnhandledPromiseRejection` if flow ends or is cancelled before caller attaches `.catch()`.
    waitForCallback.catch(() => {});
    return { waitForCallback, flowId: myFlowId, signal: controller.signal };
  }

  /** Releases per-flow `callbackUrl`, pending timer, and PKCE verifier once flow exits, only if `flowId` is current. */
  finishFlow(flowId: number): void {
    if (this.flowId !== flowId) return;
    if (this.pendingCallback !== undefined) {
      clearTimeout(this.pendingCallback.timer);
      this.pendingCallback = undefined;
    }
    this.stopCallbackServerOnly();
    this.callbackUrl = undefined;
    this.verifier = "";
    this.capturedAuthUrl = undefined;
    this.activeAbort = undefined;
  }

  /** Permanently invalidates this provider instance and aborts any in-flight loopback wait or token exchange. */
  invalidateAndAbort(): void {
    this.invalidated = true;
    this.flowId += 1;
    this.closeLoopbackCallback();
  }

  closeLoopbackCallback(): void {
    this.expectedState = "";
    this.capturedAuthUrl = undefined;
    this.verifier = "";
    this.pendingDiscoveryState = undefined;
    if (this.activeAbort !== undefined) {
      this.activeAbort.abort();
      this.activeAbort = undefined;
    }
    if (this.pendingCallback !== undefined) {
      clearTimeout(this.pendingCallback.timer);
      this.pendingCallback.reject(new Error("OAuth flow cancelled"));
      this.pendingCallback = undefined;
    }
    this.stopCallbackServerOnly();
    this.callbackUrl = undefined;
  }
}
