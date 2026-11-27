// OAuth 2.1 + PKCE loopback provider for Streamable HTTP MCP servers, persisting secrets encrypted in `@sokami/host-credentials`.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  OAuthClientInformationFull,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthTokens,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { type CredentialId, isId, newId } from "@sokami/contracts";
import type { CredentialsService } from "@sokami/host-credentials";
import type { StorageService } from "@sokami/host-storage";

interface PersistedOAuthBlob {
  clientInfo?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
}

export interface McpOAuthStore {
  getCredentialId(serverKey: string): CredentialId | null;
  setCredentialId(serverKey: string, credentialId: CredentialId, now: number): void;
  deleteCredentialId(serverKey: string): void;
  listCredentialIdsByPrefix(prefix: string): Array<{ serverKey: string; credentialId: CredentialId }>;
  deleteByPrefix(prefix: string): void;
}

export function createMcpOAuthStore(storage: StorageService): McpOAuthStore {
  const stmtGet = storage.prepare("SELECT credential_id FROM mcp_oauth_state WHERE server_key = ?");
  const stmtUpsert = storage.prepare(
    "INSERT INTO mcp_oauth_state (server_key, credential_id, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(server_key) DO UPDATE SET credential_id = excluded.credential_id, updated_at = excluded.updated_at",
  );
  const stmtDelete = storage.prepare("DELETE FROM mcp_oauth_state WHERE server_key = ?");
  const stmtListPrefix = storage.prepare(
    "SELECT server_key, credential_id FROM mcp_oauth_state WHERE server_key LIKE ?",
  );
  const stmtDeletePrefix = storage.prepare("DELETE FROM mcp_oauth_state WHERE server_key LIKE ?");

  return {
    getCredentialId(serverKey) {
      const row = stmtGet.get(serverKey) as { credential_id?: unknown } | undefined;
      return typeof row?.credential_id === "string" && isId("crd", row.credential_id) ? row.credential_id : null;
    },
    setCredentialId(serverKey, credentialId, now) {
      stmtUpsert.run(serverKey, credentialId, now);
    },
    deleteCredentialId(serverKey) {
      stmtDelete.run(serverKey);
    },
    listCredentialIdsByPrefix(prefix) {
      const rows = stmtListPrefix.all(`${prefix}%`) as Array<{ server_key?: unknown; credential_id?: unknown }>;
      const out: Array<{ serverKey: string; credentialId: CredentialId }> = [];
      for (const row of rows) {
        if (
          typeof row.server_key === "string" &&
          typeof row.credential_id === "string" &&
          isId("crd", row.credential_id)
        ) {
          out.push({ serverKey: row.server_key, credentialId: row.credential_id });
        }
      }
      return out;
    },
    deleteByPrefix(prefix) {
      stmtDeletePrefix.run(`${prefix}%`);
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

function constantTimeStringEqual(a: string, b: string): boolean {
  if (a === "" || b === "") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

export class SokamiMcpOAuthProvider implements OAuthClientProvider {
  private readonly serverKey: string;
  private readonly serverName: string;
  private readonly oauthStore: McpOAuthStore;
  private readonly getCredentials: () => Pick<CredentialsService, "get" | "set" | "delete"> | undefined;
  private readonly scopes: readonly string[] | undefined;
  private readonly staticClientId: string | undefined;
  private callbackServer: Server | undefined;
  private callbackUrl: string | undefined;
  private verifier = "";
  private expectedState = "";
  private capturedAuthUrl: string | undefined;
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
    oauthStore: McpOAuthStore;
    getCredentials: () => Pick<CredentialsService, "get" | "set" | "delete"> | undefined;
    scopes?: readonly string[];
    staticClientId?: string;
  }) {
    this.serverKey = options.serverKey;
    this.serverName = options.serverName;
    this.oauthStore = options.oauthStore;
    this.getCredentials = options.getCredentials;
    this.scopes = options.scopes;
    this.staticClientId = options.staticClientId;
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
    const creds = this.getCredentials();
    const credId = this.oauthStore.getCredentialId(this.serverKey);
    if (creds === undefined || credId === null) return {};
    try {
      const raw = await creds.get(credId);
      const parsed = JSON.parse(raw) as PersistedOAuthBlob;
      return typeof parsed === "object" && parsed !== null ? parsed : {};
    } catch {
      return {};
    }
  }

  private async writeBlob(blob: PersistedOAuthBlob): Promise<void> {
    const creds = this.getCredentials();
    if (creds === undefined) return;
    let credId = this.oauthStore.getCredentialId(this.serverKey);
    if (credId === null) {
      credId = newId("crd", Date.now());
      this.oauthStore.setCredentialId(this.serverKey, credId, Date.now());
    }
    await creds.set(credId, JSON.stringify(blob));
  }

  async hasStoredTokens(): Promise<boolean> {
    const blob = await this.readBlob();
    return blob.tokens !== undefined && typeof blob.tokens.access_token === "string" && blob.tokens.access_token !== "";
  }

  async clientInformation(): Promise<StoredOAuthClientInformation | undefined> {
    const blob = await this.readBlob();
    if (blob.clientInfo !== undefined) return blob.clientInfo;
    if (this.staticClientId !== undefined) {
      return { client_id: this.staticClientId } as OAuthClientInformationFull;
    }
    return undefined;
  }

  async saveClientInformation(clientInformation: StoredOAuthClientInformation): Promise<void> {
    const blob = await this.readBlob();
    blob.clientInfo = clientInformation;
    await this.writeBlob(blob);
  }

  async tokens(): Promise<StoredOAuthTokens | undefined> {
    const blob = await this.readBlob();
    return blob.tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    const blob = await this.readBlob();
    blob.tokens = tokens as StoredOAuthTokens;
    await this.writeBlob(blob);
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
    if (scope === "discovery") return;
    const blob = await this.readBlob();
    if (scope === "all") {
      await this.revokeAll();
      return;
    }
    if (scope === "tokens") delete blob.tokens;
    if (scope === "client") delete blob.clientInfo;
    await this.writeBlob(blob);
  }

  async revokeAll(): Promise<void> {
    const creds = this.getCredentials();
    const credId = this.oauthStore.getCredentialId(this.serverKey);
    this.oauthStore.deleteCredentialId(this.serverKey);
    if (creds !== undefined && credId !== null) {
      await creds.delete(credId).catch(() => {});
    }
  }

  /** Starts an ephemeral `127.0.0.1` loopback HTTP callback server and returns a handle awaiting callback params. */
  async openLoopbackCallback(timeoutMs = 180_000): Promise<{ waitForCallback: Promise<URLSearchParams> }> {
    this.closeLoopbackCallback();
    // Always clear stale state before opening loopback callback; fail closed until `state()` mints a fresh token!
    this.expectedState = "";

    const server = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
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
        if (waiter !== undefined) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error(`OAuth authorization denied: ${desc}`));
        }
        this.closeLoopbackCallback();
        return;
      }

      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<html><body><h3>Sokami MCP authorization complete</h3><p>You may close this tab and return to Sokami.</p></body></html>",
      );
      const waiter = this.pendingCallback;
      this.pendingCallback = undefined;
      if (waiter !== undefined) {
        clearTimeout(waiter.timer);
        waiter.resolve(reqUrl.searchParams);
      }
      this.closeLoopbackCallback();
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    this.callbackServer = server;
    this.callbackUrl = `http://127.0.0.1:${port}/oauth/callback`;

    const waitForCallback = new Promise<URLSearchParams>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCallback = undefined;
        this.closeLoopbackCallback();
        reject(new Error("OAuth authorization timed out waiting for browser callback"));
      }, timeoutMs);
      timer.unref?.();
      this.pendingCallback = { resolve, reject, timer };
    });
    return { waitForCallback };
  }

  closeLoopbackCallback(): void {
    this.expectedState = "";
    if (this.pendingCallback !== undefined) {
      clearTimeout(this.pendingCallback.timer);
      this.pendingCallback.reject(new Error("OAuth flow cancelled"));
      this.pendingCallback = undefined;
    }
    if (this.callbackServer !== undefined) {
      try {
        this.callbackServer.close();
        this.callbackServer.closeAllConnections?.();
      } catch {
        // Ignore close errors.
      }
      this.callbackServer = undefined;
    }
    this.callbackUrl = undefined;
  }
}
