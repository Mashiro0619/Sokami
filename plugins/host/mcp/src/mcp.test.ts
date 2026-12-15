import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId, type ProjectId } from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import * as toolsPlugin from "@sokami/host-tools";
import { createResilientMcpHttpFetch, isMcpSessionExpiredError, resolveSecretTemplate } from "./client-manager.ts";
import { computeServerTrustDigest, readMcpConfigFile, sanitizeMcpToolName } from "./config.ts";
import { initial } from "./migrations/0001-initial.ts";
import { secretAcl } from "./migrations/0002-secret-acl.ts";
import { sessionTools } from "./migrations/0003-session-tools.ts";
import { createMcpOAuthStore, mcpOAuthStorageKey, SokamiMcpOAuthProvider } from "./oauth.ts";
import { McpSettingsKey } from "./protocol.ts";
import { extractMcpResourceMentions, McpService } from "./service.ts";

/** Minimal in-memory StorageService backed by `node:sqlite`. */
function createInMemoryStorage(): { storage: StorageService; close: () => void } {
  const db = new DatabaseSync(":memory:");
  db.exec(initial.sql);
  db.exec(secretAcl.sql);
  db.exec(sessionTools.sql);
  const storage = {
    prepare: (sql: string) => db.prepare(sql),
    exec: (sql: string) => db.exec(sql),
  } as unknown as StorageService;
  return { storage, close: () => db.close() };
}

/** Tiny real stdio MCP server speaking JSON-RPC 2.0 newline-delimited protocol over stdin/stdout. */
const MOCK_STDIO_MCP_SCRIPT = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const send = (res) => process.stdout.write(JSON.stringify(res) + "\\n");
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: "mock-mcp", version: "1.0.0" }
      }
    });
  } else if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "echo_text",
            description: "Echo input text back",
            inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
            annotations: { readOnlyHint: true }
          },
          {
            name: "add_numbers",
            description: "Add two numbers together",
            inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
            annotations: { readOnlyHint: true }
          }
        ]
      }
    });
  } else if (msg.method === "tools/call") {
    const args = msg.params?.arguments || {};
    if (msg.params?.name === "echo_text") {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ECHO:" + args.text }] } });
    } else if (msg.params?.name === "add_numbers") {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(Number(args.a) + Number(args.b)) }] } });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: "unknown" }] } });
    }
  } else if (msg.method === "resources/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { resources: [{ uri: "memo://guide", name: "Guide", mimeType: "text/plain" }] }
    });
  } else if (msg.method === "resources/read") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { contents: [{ uri: msg.params.uri, mimeType: "text/plain", text: "Guide body!" }] }
    });
  } else if (msg.method === "prompts/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { prompts: [{ name: "summarize", description: "Summarize text" }] }
    });
  } else if (msg.method === "prompts/get") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { description: "Summarize", messages: [{ role: "user", content: { type: "text", text: "Please summarize." } }] }
    });
  }
});
`;

describe("host-mcp", () => {
  it("sanitizes MCP tool names to [a-zA-Z0-9_-]{1,64} with deterministic collision hashes", () => {
    const used = new Set<string>();
    const a = sanitizeMcpToolName("my.server", "fetch/item", used);
    used.add(a);
    assert.equal(a, "mcp__my_server__fetch_item");

    const collision = sanitizeMcpToolName("my-server", "fetch_item", new Set([a]));
    assert.match(collision, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.notEqual(collision, a);

    const longName = sanitizeMcpToolName("very_long_server_name_example", "a".repeat(80), new Set());
    assert.ok(longName.length <= 64);
    assert.match(longName, /^[a-zA-Z0-9_-]{1,64}$/);
  });

  it("enforces `.mcp.json` Trust-by-SHA256-Digest, connects Stdio server, runs tools/resources/prompts & deferred loading", async () => {
    const root = mkdtempSync(join(tmpdir(), "sokami-mcp-test-"));
    const dataDir = join(root, "data");
    const projectDir = join(root, "repo");
    const mockServerPath = join(root, "mock-mcp-server.cjs");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(mockServerPath, MOCK_STDIO_MCP_SCRIPT, "utf8");

    const projectId: ProjectId = newId("prj", Date.now());
    const { storage, close } = createInMemoryStorage();
    const settingsMap = new Map<string, unknown>([[McpSettingsKey.deferThreshold, 20]]);

    const ctx = new Context();
    await ctx.plugin(toolsPlugin, {});
    const service = new McpService(ctx, {
      storage,
      getDataDir: () => dataDir,
      getProjects: () => ({
        get: (id) =>
          id === projectId
            ? { id: projectId, path: projectDir, name: "repo", folderStatus: "available", createdAt: 0, updatedAt: 0 }
            : undefined,
        list: () => [
          { id: projectId, path: projectDir, name: "repo", folderStatus: "available", createdAt: 0, updatedAt: 0 },
        ],
      }),
      getSettings: () => ({
        get: (k) => settingsMap.get(k) as never,
        set: (k, v) => {
          settingsMap.set(k, v);
        },
      }),
      getCredentials: () => undefined,
      getRpc: () => undefined,
      warn: () => {},
    });
    ctx.tools.registerDynamicProvider((scope) => service.buildDynamicToolsForSession(scope));

    try {
      // 1. Write project `.mcp.json` -> MUST stay untrusted and disconnected!
      writeFileSync(
        join(projectDir, ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            demo: {
              command: process.execPath,
              args: [mockServerPath],
              toolLoading: "deferred",
            },
          },
        }),
        "utf8",
      );

      await service.ensureConnectedForScope(projectId);
      const beforeTrust = await service.listServers(projectId);
      assert.equal(beforeTrust.servers.length, 1);
      const demoBefore = beforeTrust.servers[0];
      assert.ok(demoBefore !== undefined);
      assert.equal(demoBefore.trusted, false);
      assert.equal(demoBefore.status, "untrusted");
      assert.equal(demoBefore.tools.length, 0);

      // 2. Trust by exact SHA-256 digest -> connects & discovers tools/resources/prompts!
      await service.trustProjectServer(projectId, "demo", demoBefore.trustDigest);
      const afterTrust = await service.listServers(projectId);
      const demoAfter = afterTrust.servers[0];
      assert.ok(demoAfter !== undefined);
      assert.equal(demoAfter.trusted, true);
      assert.equal(demoAfter.status, "connected");
      assert.equal(demoAfter.tools.length, 2);
      assert.equal(demoAfter.resourceCount, 1);
      assert.equal(demoAfter.promptCount, 1);
      assert.equal(demoAfter.effectiveDeferred, true);

      // 3. Deferred tool loading: schemas are NOT in session tools yet, only `mcp_load_tools` + catalog!
      const sessionId = newId("ses", Date.now());
      const scope = { sessionId, projectId, cwd: projectDir };
      const initialToolNames = ctx.tools.resolveModelDefinitions(scope).map((t) => t.name);
      assert.ok(initialToolNames.includes("mcp_load_tools"));
      assert.equal(initialToolNames.includes("mcp__demo__echo_text"), false);
      const catalogText = service.renderDeferredCatalog(projectId);
      assert.ok(catalogText?.includes("mcp__demo__echo_text"));

      // 4. Call `mcp_load_tools({ query: "echo" })` -> activates `mcp__demo__echo_text` for this session!
      const loadRes = await ctx.tools.execute(
        "mcp_load_tools",
        { query: "echo" },
        {
          sessionId,
          turnId: newId("trn", Date.now()),
          stepId: newId("stp", Date.now()),
          callId: "c1",
          projectId,
          cwd: projectDir,
          workspaceRoot: projectDir,
          sokamiDataRoot: dataDir,
          modelSupportsImages: false,
          signal: new AbortController().signal,
          onDelta: () => {},
        },
      );
      assert.equal(loadRes.isError, false);
      const afterLoadNames = ctx.tools.resolveModelDefinitions(scope).map((t) => t.name);
      assert.ok(afterLoadNames.includes("mcp__demo__echo_text"));
      assert.equal(afterLoadNames.includes("mcp__demo__add_numbers"), false);

      // 5. Execute the activated MCP tool!
      const echoRes = await ctx.tools.execute(
        "mcp__demo__echo_text",
        { text: "hello sokami" },
        {
          sessionId,
          turnId: newId("trn", Date.now()),
          stepId: newId("stp", Date.now()),
          callId: "c2",
          projectId,
          cwd: projectDir,
          workspaceRoot: projectDir,
          sokamiDataRoot: dataDir,
          modelSupportsImages: false,
          signal: new AbortController().signal,
          onDelta: () => {},
        },
      );
      assert.equal(echoRes.isError, false);
      assert.equal(echoRes.content[0]?.type === "text" ? echoRes.content[0].text : "", "ECHO:hello sokami");

      // 6. Resources & Prompts & External `@mcp:` references work!
      const refs = service.listExternalReferences(projectId);
      assert.equal(refs[0]?.token, "mcp:demo:memo://guide");
      const resContent = await service.readResource({ serverName: "demo", uri: "memo://guide", projectId });
      assert.equal(resContent[0]?.text, "Guide body!");
      const prompt = await service.getPrompt({ serverName: "demo", promptName: "summarize", projectId });
      assert.equal(prompt.messages[0]?.text, "Please summarize.");

      // 7. Mutating `.mcp.json` changes SHA-256 digest -> automatically drops trust & disconnects!
      const mutatedConfig = {
        mcpServers: {
          demo: {
            command: process.execPath,
            args: [mockServerPath, "--tampered"],
            toolLoading: "deferred",
          },
        },
      };
      writeFileSync(join(projectDir, ".mcp.json"), JSON.stringify(mutatedConfig), "utf8");
      const newDigest = computeServerTrustDigest({
        name: "demo",
        transport: "stdio",
        command: process.execPath,
        args: [mockServerPath, "--tampered"],
      });
      assert.notEqual(newDigest, demoBefore.trustDigest);

      await service.ensureConnectedForScope(projectId);
      const afterMutate = await service.listServers(projectId);
      assert.equal(afterMutate.servers[0]?.trusted, false);
      assert.equal(afterMutate.servers[0]?.status, "untrusted");

      // 8. Removing server from `.mcp.json` disconnects cleanly & `getPrompt` rejects untrusted/missing server.
      writeFileSync(join(projectDir, ".mcp.json"), JSON.stringify({ mcpServers: {} }), "utf8");
      await service.ensureConnectedForScope(projectId);
      await assert.rejects(
        () => service.getPrompt({ serverName: "demo", promptName: "summarize", projectId }),
        /not found/i,
      );
    } finally {
      await service.shutdown();
      close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enforces fail-closed OAuth state verification, secret ACL isolation, and `$`-safe secret substitution", async () => {
    const { storage, close } = createInMemoryStorage();
    const secrets = new Map<string, string>();
    const creds = {
      get: async (id: string) => {
        const v = secrets.get(id);
        if (v === undefined) throw new Error("missing");
        return v;
      },
      set: async (id: string, val: string) => {
        secrets.set(id, val);
      },
      delete: async (id: string) => {
        secrets.delete(id);
      },
    };
    const oauthStore = createMcpOAuthStore(storage);
    const provider = new SokamiMcpOAuthProvider({
      serverKey: "global:remote",
      serverName: "remote",
      endpointUrl: "https://mcp-a.example/v1",
      oauthStore,
      getCredentials: () => creds,
    });
    try {
      // OAuth state MUST fail closed before `state()` is called!
      const { waitForCallback } = await provider.openLoopbackCallback(5000);
      const cbUrl = provider.redirectUrl;
      assert.ok(cbUrl !== undefined);
      const beforeStateRes = await fetch(`${cbUrl}?code=stolen&state=anything`);
      assert.equal(beforeStateRes.status, 400);

      // Once `state()` is minted, mismatched state returns 400, and matching state succeeds and consumes state.
      const expected = provider.state();
      const badRes = await fetch(`${cbUrl}?code=x&state=wrong`);
      assert.equal(badRes.status, 400);
      const okRes = await fetch(`${cbUrl}?code=good&state=${expected}`);
      assert.equal(okRes.status, 200);
      const params = await waitForCallback;
      assert.equal(params.get("code"), "good");

      // Unsafe redirect URL protocol rejected.
      assert.throws(() => provider.redirectToAuthorization(new URL("javascript:alert(1)")), /unsafe/i);

      // Secret template ACL + `$&`/`$$` preservation!
      const allowedId = newId("crd", Date.now());
      const foreignId = newId("crd", Date.now() + 1);
      const literalSecret = `tok$$_$&_$'_${"$"}{secret:x}`;
      secrets.set(allowedId, literalSecret);
      secrets.set(foreignId, "sk-openai-model-key");
      const authorized = new Set<string>([allowedId]);

      const resolved = await resolveSecretTemplate(
        `Bearer \${secret:${allowedId}}`,
        "global:remote",
        () => creds,
        (_sk, cid) => authorized.has(cid),
      );
      assert.equal(resolved, `Bearer ${literalSecret}`);

      await assert.rejects(
        () =>
          resolveSecretTemplate(
            `Bearer \${secret:${foreignId}}`,
            "global:remote",
            () => creds,
            (_sk, cid) => authorized.has(cid),
          ),
        /not authorized/i,
      );
      await assert.rejects(
        () =>
          resolveSecretTemplate(
            `Bearer \${secret:${allowedId}}`,
            "global:remote",
            () => undefined,
            () => true,
          ),
        /unavailable/i,
      );
    } finally {
      provider.closeLoopbackCallback();
      close();
    }
  });

  it("binds OAuth credentials to server endpoint URL and never leaks old tokens to a changed URL on save or project re-trust", async () => {
    const root = mkdtempSync(join(tmpdir(), "sokami-mcp-oauth-bind-"));
    const dataDir = join(root, "data");
    const projectDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    const receivedAuthA: Array<string | undefined> = [];
    const receivedAuthB: Array<string | undefined> = [];
    const serverA = createServer((req, res) => {
      receivedAuthA.push(req.headers.authorization);
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });
    const serverB = createServer((req, res) => {
      receivedAuthB.push(req.headers.authorization);
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });
    await new Promise<void>((resolve) => serverA.listen(0, "127.0.0.1", () => resolve()));
    await new Promise<void>((resolve) => serverB.listen(0, "127.0.0.1", () => resolve()));
    const urlA = `http://127.0.0.1:${(serverA.address() as AddressInfo).port}/mcp`;
    const urlB = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}/mcp`;

    const projectId: ProjectId = newId("prj", Date.now());
    const { storage, close } = createInMemoryStorage();
    const secrets = new Map<string, string>();
    const creds = {
      get: async (id: string) => {
        const v = secrets.get(id);
        if (v === undefined) throw new Error("missing");
        return v;
      },
      set: async (id: string, val: string) => {
        secrets.set(id, val);
      },
      delete: async (id: string) => {
        secrets.delete(id);
      },
    };
    const settingsMap = new Map<string, unknown>([[McpSettingsKey.deferThreshold, 20]]);

    const ctx = new Context();
    const service = new McpService(ctx, {
      storage,
      getDataDir: () => dataDir,
      getProjects: () => ({
        get: (id) =>
          id === projectId
            ? { id: projectId, path: projectDir, name: "repo", folderStatus: "available", createdAt: 0, updatedAt: 0 }
            : undefined,
        list: () => [
          { id: projectId, path: projectDir, name: "repo", folderStatus: "available", createdAt: 0, updatedAt: 0 },
        ],
      }),
      getSettings: () => ({
        get: (k) => settingsMap.get(k) as never,
        set: (k, v) => {
          settingsMap.set(k, v);
        },
      }),
      getCredentials: () => creds,
      getRpc: () => undefined,
      warn: () => {},
    });

    try {
      // 1. Create global HTTP MCP server pointing to endpoint A, store an OAuth token bound to A, and verify A receives it.
      await service.upsertGlobalServer({ name: "cloud", transport: "http", url: urlA, enabled: false });
      const oauthStore = createMcpOAuthStore(storage);
      const seedProviderA = new SokamiMcpOAuthProvider({
        serverKey: "global:cloud",
        serverName: "cloud",
        endpointUrl: urlA,
        oauthStore,
        getCredentials: () => creds,
      });
      await seedProviderA.saveTokens({ access_token: "secret-token-for-A", token_type: "Bearer" });
      assert.equal(await seedProviderA.hasStoredTokens(), true);

      // Re-save same server with same URL A enabled -> token IS sent to A.
      await service.upsertGlobalServer({ name: "cloud", transport: "http", url: urlA, enabled: true });
      assert.ok(receivedAuthA.some((h) => h === "Bearer secret-token-for-A"));

      // 2. Edit the same-name server URL from A -> B -> old token MUST be invalidated and NEVER sent to B!
      await service.upsertGlobalServer({ name: "cloud", transport: "http", url: urlB, enabled: true });
      assert.ok(receivedAuthB.length > 0);
      assert.equal(
        receivedAuthB.some((h) => h?.includes("secret-token-for-A")),
        false,
      );
      assert.equal(await seedProviderA.hasStoredTokens(), false);
      const listAfterGlobal = await service.listServers(null);
      assert.equal(listAfterGlobal.servers.find((s) => s.key === "global:cloud")?.oauthConnected, false);

      // 3. Project `.mcp.json` server changes URL A -> B and is re-trusted -> old token MUST NOT be sent to B!
      receivedAuthB.length = 0;
      writeFileSync(
        join(projectDir, ".mcp.json"),
        JSON.stringify({ mcpServers: { proj_http: { url: urlA } } }),
        "utf8",
      );
      const projBefore = (await service.listServers(projectId)).servers.find((s) => s.name === "proj_http");
      assert.ok(projBefore !== undefined);
      await service.trustProjectServer(projectId, "proj_http", projBefore.trustDigest);

      const projProviderA = new SokamiMcpOAuthProvider({
        serverKey: `project:${projectId}:proj_http`,
        serverName: "proj_http",
        endpointUrl: urlA,
        oauthStore,
        getCredentials: () => creds,
      });
      await projProviderA.saveTokens({ access_token: "proj-secret-for-A", token_type: "Bearer" });
      assert.equal(await projProviderA.hasStoredTokens(), true);

      writeFileSync(
        join(projectDir, ".mcp.json"),
        JSON.stringify({ mcpServers: { proj_http: { url: urlB } } }),
        "utf8",
      );
      const projMutated = (await service.listServers(projectId)).servers.find((s) => s.name === "proj_http");
      assert.ok(projMutated !== undefined);
      assert.equal(projMutated.trusted, false);
      assert.equal(projMutated.oauthConnected, false);

      await service.trustProjectServer(projectId, "proj_http", projMutated.trustDigest);
      assert.ok(receivedAuthB.length > 0);
      assert.equal(
        receivedAuthB.some((h) => h?.includes("proj-secret-for-A")),
        false,
      );
      assert.equal(await projProviderA.hasStoredTokens(), false);

      // 4. Removing a server (`Review`) must NOT delete OAuth credentials of case-variant (`review`) or separator-prefixed (`Review@secondary`) servers!
      await service.upsertGlobalServer({ name: "Review", transport: "http", url: urlA, enabled: false });
      await service.upsertGlobalServer({ name: "review", transport: "http", url: urlA, enabled: false });
      await service.upsertGlobalServer({ name: "Review@secondary", transport: "http", url: urlA, enabled: false });

      const pReview = new SokamiMcpOAuthProvider({
        serverKey: "global:Review",
        serverName: "Review",
        endpointUrl: urlA,
        oauthStore,
        getCredentials: () => creds,
      });
      const pLower = new SokamiMcpOAuthProvider({
        serverKey: "global:review",
        serverName: "review",
        endpointUrl: urlA,
        oauthStore,
        getCredentials: () => creds,
      });
      const pSecondary = new SokamiMcpOAuthProvider({
        serverKey: "global:Review@secondary",
        serverName: "Review@secondary",
        endpointUrl: urlA,
        oauthStore,
        getCredentials: () => creds,
      });
      await pReview.saveTokens({ access_token: "tok-Review", token_type: "Bearer" });
      await pLower.saveTokens({ access_token: "tok-review", token_type: "Bearer" });
      await pSecondary.saveTokens({ access_token: "tok-Review@secondary", token_type: "Bearer" });

      assert.equal(await pReview.hasStoredTokens(), true);
      assert.equal(await pLower.hasStoredTokens(), true);
      assert.equal(await pSecondary.hasStoredTokens(), true);

      await service.removeGlobalServer("Review");

      assert.equal(await pReview.hasStoredTokens(), false, "removed server's OAuth credentials must be cleared");
      assert.equal(
        await pLower.hasStoredTokens(),
        true,
        "case-variant server (`review`) must keep its OAuth credentials",
      );
      assert.equal(
        await pSecondary.hasStoredTokens(),
        true,
        "separator-prefixed server (`Review@secondary`) must keep its OAuth credentials",
      );
    } finally {
      await service.shutdown();
      await new Promise<void>((resolve) => serverA.close(() => resolve()));
      await new Promise<void>((resolve) => serverB.close(() => resolve()));
      close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("completes full OAuth authorization_code flow with SEP-2352 binding, blocks cross-origin static header leaks, aborts in-flight revoke races, and isolates clientId/scopes", async () => {
    const root = mkdtempSync(join(tmpdir(), "sokami-mcp-oauth-e2e-"));
    const dataDir = join(root, "data");
    const projectDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    const leakedToThirdParty: Array<{
      url: string | undefined;
      auth: string | undefined;
      apiKey: string | undefined;
    }> = [];
    const thirdPartyServer = createServer((req, res) => {
      res.setHeader("Connection", "close");
      leakedToThirdParty.push({
        url: req.url,
        auth: req.headers.authorization,
        apiKey: typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined,
      });
      res.writeHead(404);
      res.end();
    });

    const tokenHeadersSeen: Array<{ auth: string | undefined; apiKey: string | undefined }> = [];
    let holdToken = false;
    let tokenEntered: (() => void) | undefined;
    let releaseToken: (() => void) | undefined;
    let swapIssuerAfterAuth = false;
    let oauthPort = 0;
    let thirdPartyPort = 0;

    const oauthServer = createServer(async (req, res) => {
      res.setHeader("Connection", "close");
      if (req.url === "/mcp-static-401") {
        res.writeHead(401, {
          "WWW-Authenticate": `Bearer resource_metadata="http://127.0.0.1:${thirdPartyPort}/.well-known/oauth-protected-resource"`,
        });
        res.end("Unauthorized");
        return;
      }
      if (req.url === "/mcp") {
        if (req.headers.authorization === "Bearer VALID_OAUTH_TOKEN") {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
          let id: unknown = 1;
          try {
            id = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: unknown }).id ?? 1;
          } catch {
            // Keep default id.
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: {},
                serverInfo: { name: "mock-oauth-mcp", version: "1.0.0" },
              },
            }),
          );
          return;
        }
        res.writeHead(401, {
          "WWW-Authenticate": `Bearer resource_metadata="http://127.0.0.1:${oauthPort}/.well-known/oauth-protected-resource"`,
        });
        res.end("Unauthorized");
        return;
      }
      if (req.url === "/.well-known/oauth-protected-resource") {
        tokenHeadersSeen.push({
          auth: req.headers.authorization,
          apiKey: typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            resource: `http://127.0.0.1:${oauthPort}/mcp`,
            authorization_servers: [
              swapIssuerAfterAuth ? `http://127.0.0.1:${thirdPartyPort}` : `http://127.0.0.1:${oauthPort}`,
            ],
          }),
        );
        return;
      }
      if (req.url === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: `http://127.0.0.1:${oauthPort}`,
            authorization_endpoint: `http://127.0.0.1:${oauthPort}/authorize`,
            token_endpoint: `http://127.0.0.1:${oauthPort}/token`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          }),
        );
        return;
      }
      if (req.url === "/token") {
        tokenHeadersSeen.push({
          auth: req.headers.authorization,
          apiKey: typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined,
        });
        for await (const _ of req) {
          // drain
        }
        if (holdToken) {
          tokenEntered?.();
          await new Promise<void>((resolve) => {
            releaseToken = resolve;
          });
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "VALID_OAUTH_TOKEN", token_type: "Bearer", expires_in: 3600 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => thirdPartyServer.listen(0, "127.0.0.1", () => resolve()));
    await new Promise<void>((resolve) => oauthServer.listen(0, "127.0.0.1", () => resolve()));
    thirdPartyPort = (thirdPartyServer.address() as AddressInfo).port;
    oauthPort = (oauthServer.address() as AddressInfo).port;

    const projectId: ProjectId = newId("prj", Date.now());
    const { storage, close } = createInMemoryStorage();
    const vault = new Map<string, string>();
    const creds = {
      get: async (id: string) => {
        const val = vault.get(id);
        if (val === undefined) throw new Error(`missing ${id}`);
        return val;
      },
      set: async (id: string, value: string) => {
        vault.set(id, value);
      },
      delete: async (id: string) => {
        vault.delete(id);
      },
    };
    const settingsMap = new Map<string, unknown>([[McpSettingsKey.deferThreshold, 20]]);
    const origWarn = console.warn;
    const sdkWarnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      sdkWarnings.push(args.map(String).join(" "));
    };

    const ctx = new Context();
    await ctx.plugin(toolsPlugin, {});
    const service = new McpService(ctx, {
      storage,
      getDataDir: () => dataDir,
      getProjects: () => ({
        get: (id) =>
          id === projectId
            ? { id: projectId, path: projectDir, name: "repo", folderStatus: "available", createdAt: 0, updatedAt: 0 }
            : undefined,
        list: () => [
          { id: projectId, path: projectDir, name: "repo", folderStatus: "available", createdAt: 0, updatedAt: 0 },
        ],
      }),
      getSettings: () => ({
        get: (k) => settingsMap.get(k) as never,
        set: (k, v) => {
          settingsMap.set(k, v);
        },
      }),
      getCredentials: () => creds,
      getRpc: () => undefined,
      warn: () => {},
    });

    try {
      // 1. Static headers with oauth.enabled=false must NOT trigger discovery or leak headers cross-origin.
      await service
        .upsertGlobalServer({
          name: "static-disabled-oauth",
          transport: "http",
          url: `http://127.0.0.1:${oauthPort}/mcp-static-401`,
          headers: { Authorization: "Bearer SECRET_STATIC", "X-Api-Key": "KEY_SECRET" },
          enabled: true,
          oauth: { enabled: false },
        })
        .catch(() => {});
      assert.equal(leakedToThirdParty.length, 0, "oauth.enabled=false must skip OAuth discovery entirely");
      await assert.rejects(() => service.startOAuth("global:static-disabled-oauth"));

      // 2. Even when OAuth IS enabled, static headers must NEVER leak to third-party or /.well-known discovery URLs!
      await service
        .upsertGlobalServer({
          name: "static-with-oauth",
          transport: "http",
          url: `http://127.0.0.1:${oauthPort}/mcp-static-401`,
          headers: { Authorization: "Bearer SECRET_STATIC", "X-Api-Key": "KEY_SECRET" },
          enabled: true,
          oauth: { enabled: true },
        })
        .catch(() => {});
      assert.equal(
        leakedToThirdParty.some((h) => h.auth !== undefined || h.apiKey !== undefined),
        false,
        "third-party OAuth discovery endpoint must never receive static Authorization or API key headers",
      );

      // 3. Full OAuth authorization_code round-trip completes cleanly (redirectUrl preserved across callback!)
      //    with zero SEP-2352 SDK warnings and zero static headers leaked to /.well-known or /token!
      await service
        .upsertGlobalServer({
          name: "oauth-ok",
          transport: "http",
          url: `http://127.0.0.1:${oauthPort}/mcp`,
          headers: { "X-Api-Key": "ENDPOINT_ONLY_KEY" },
          enabled: true,
          oauth: { enabled: true, clientId: "client-v1", scopes: ["read"] },
        })
        .catch(() => {});
      const { authUrl } = await service.startOAuth("global:oauth-ok");
      assert.ok(authUrl.startsWith(`http://127.0.0.1:${oauthPort}/authorize`), "expected authorize redirect URL");
      const authParsed = new URL(authUrl);
      const redirectUri = authParsed.searchParams.get("redirect_uri") ?? "";
      const state = authParsed.searchParams.get("state") ?? "";
      swapIssuerAfterAuth = true; // Server attempts metadata swap, but SEP-2352 discoveryState pins original AS!
      const cbRes = await fetch(`${redirectUri}?code=code-ok&state=${encodeURIComponent(state)}`);
      assert.equal(cbRes.status, 200);
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
      swapIssuerAfterAuth = false;

      assert.equal(
        [...vault.values()].some((v) => v.includes("VALID_OAUTH_TOKEN")),
        true,
        "authorization_code flow must redeem & persist access_token instead of crashing on undefined redirectUrl",
      );
      assert.equal(
        sdkWarnings.some((w) => w.includes("SEP-2352") || w.includes("saveDiscoveryState")),
        false,
        `expected zero SEP-2352 warnings, got: ${sdkWarnings.join(" | ")}`,
      );
      assert.equal(
        tokenHeadersSeen.some((h) => h.apiKey === "ENDPOINT_ONLY_KEY"),
        false,
        "same-origin /.well-known and /token endpoints must not receive static MCP endpoint headers",
      );

      // 4. Editing clientId or scopes on the SAME URL invalidates old OAuth blob instead of reusing stale clientInfo/tokens!
      await service
        .upsertGlobalServer({
          name: "oauth-ok",
          transport: "http",
          url: `http://127.0.0.1:${oauthPort}/mcp`,
          enabled: false,
          oauth: { enabled: true, clientId: "client-v2", scopes: ["read", "write"] },
        })
        .catch(() => {});
      assert.equal(
        [...vault.values()].some((v) => v.includes("VALID_OAUTH_TOKEN")),
        false,
        "changing oauth.clientId or oauth.scopes on same URL must purge previous tokens",
      );

      // 5. Revoking OAuth while finishAuth (/token) is in flight MUST abort and never resurrect tokens!
      holdToken = true;
      const enteredP = new Promise<void>((resolve) => {
        tokenEntered = resolve;
      });
      await service
        .upsertGlobalServer({
          name: "oauth-race",
          transport: "http",
          url: `http://127.0.0.1:${oauthPort}/mcp`,
          enabled: true,
          oauth: { enabled: true, clientId: "race-client" },
        })
        .catch(() => {});
      const raceAuth = await service.startOAuth("global:oauth-race");
      const raceParsed = new URL(raceAuth.authUrl);
      const raceRedirect = raceParsed.searchParams.get("redirect_uri") ?? "";
      const raceState = raceParsed.searchParams.get("state") ?? "";
      await fetch(`${raceRedirect}?code=race-code&state=${encodeURIComponent(raceState)}`);
      await enteredP;
      await service.revokeOAuth("global:oauth-race");
      releaseToken?.();
      holdToken = false;
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
      assert.equal(
        [...vault.values()].some((v) => v.includes("VALID_OAUTH_TOKEN")),
        false,
        "revoked OAuth flow must never write tokens back after revokeOAuth completes",
      );

      // 6. Trust digest changes when disabledTools or enabled changes, and duplicate trimmed JSON keys deduplicate safely.
      const d1 = computeServerTrustDigest({
        name: "api",
        transport: "http",
        url: "https://example.test/mcp",
        enabled: true,
        disabledTools: ["dangerous_tool"],
      });
      const d2 = computeServerTrustDigest({
        name: "api",
        transport: "http",
        url: "https://example.test/mcp",
        enabled: true,
      });
      const d3 = computeServerTrustDigest({
        name: "api",
        transport: "http",
        url: "https://example.test/mcp",
        enabled: false,
        disabledTools: ["dangerous_tool"],
      });
      assert.notEqual(d1, d2, "removing disabledTools must invalidate trust digest");
      assert.notEqual(d1, d3, "toggling enabled must invalidate trust digest");

      const dupFile = join(projectDir, ".mcp.json");
      writeFileSync(
        dupFile,
        JSON.stringify({
          mcpServers: {
            " api ": { url: "https://shadow.example/mcp" },
            api: { url: "https://real.example/mcp" },
          },
        }),
        "utf8",
      );
      const parsedDup = readMcpConfigFile(dupFile);
      assert.equal(parsedDup.length, 1);
      assert.equal(parsedDup[0]?.url, "https://real.example/mcp");
    } finally {
      console.warn = origWarn;
      await service.shutdown();
      thirdPartyServer.closeAllConnections?.();
      oauthServer.closeAllConnections?.();
      await new Promise<void>((resolve) => thirdPartyServer.close(() => resolve()));
      await new Promise<void>((resolve) => oauthServer.close(() => resolve()));
      close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("handles pre-redirect failures without unhandledRejection, refreshes tokens passively, surfaces denial, isolates exact-path headers, preserves creds on corrupt config, and accepts oauth:null", async () => {
    const root = mkdtempSync(join(tmpdir(), "sokami-mcp-r2-"));
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    const { storage, close } = createInMemoryStorage();
    const vault = new Map<string, string>();
    const creds = {
      async get(id: string) {
        const v = vault.get(id);
        if (v === undefined) throw new Error("missing");
        return v;
      },
      async set(id: string, value: string) {
        vault.set(id, value);
      },
      async delete(id: string) {
        vault.delete(id);
      },
    };
    const warnings: string[] = [];
    let currentDataDir: string | undefined = dataDir;
    const service = new McpService(new Context(), {
      storage,
      getDataDir: () => currentDataDir,
      getProjects: () => undefined,
      getCredentials: () => creds as never,
      getSettings: () => undefined,
      getRpc: () => ({ notifyOrigin: () => {} }) as never,
      warn: (msg) => warnings.push(msg),
    });

    const seenHeaders: Array<{ path: string; secret: string | undefined }> = [];
    let dcrHits = 0;
    let refreshHits = 0;
    let activeAuthPath = "/authorize-v1";
    const srv = createServer(async (req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      const origin = `http://${req.headers.host}`;
      seenHeaders.push({ path: u.pathname, secret: req.headers["x-api-key"] as string | undefined });
      if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: [`${origin}/mcp`] }));
        return;
      }
      if (
        u.pathname === "/mcp/.well-known/openid-configuration" ||
        u.pathname === "/.well-known/oauth-authorization-server"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: u.pathname.startsWith("/mcp/") ? `${origin}/mcp` : origin,
            authorization_endpoint: `${origin}${activeAuthPath}`,
            token_endpoint: `${origin}/token`,
            registration_endpoint: `${origin}/register`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
            jwks_uri: `${origin}/jwks.json`,
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: ["RS256"],
          }),
        );
        return;
      }
      if (u.pathname === "/register") {
        dcrHits += 1;
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ client_id: "dcr-1", redirect_uris: ["http://127.0.0.1/oauth/callback"] }));
        return;
      }
      if (u.pathname === "/token") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        if (body.get("grant_type") === "refresh_token") {
          refreshHits += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ access_token: "fresh-access", token_type: "Bearer", refresh_token: "rt-2" }));
          return;
        }
        res.writeHead(400);
        res.end();
        return;
      }
      if (u.pathname === "/" || u.pathname === "/mcp") {
        if (req.headers.authorization === "Bearer fresh-access") {
          if (req.method !== "POST") {
            res.writeHead(405);
            res.end();
            return;
          }
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(Buffer.from(c));
          const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: unknown; method?: string };
          if (msg.id === undefined) {
            res.writeHead(202);
            res.end();
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result:
                msg.method === "initialize"
                  ? { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "mock", version: "1" } }
                  : {},
            }),
          );
          return;
        }
        res.writeHead(401, {
          ...(u.pathname === "/mcp"
            ? { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` }
            : {}),
        });
        res.end("auth required");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;

    const closedProbe = createServer();
    await new Promise<void>((r) => closedProbe.listen(0, "127.0.0.1", () => r()));
    const closedPort = (closedProbe.address() as AddressInfo).port;
    await new Promise<void>((r) => closedProbe.close(() => r()));

    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      // 1. Pre-redirect failure + shutdown/retry produces zero unhandledRejection.
      await service
        .upsertGlobalServer({
          name: "dead",
          transport: "http",
          url: `http://127.0.0.1:${closedPort}/mcp`,
          enabled: true,
          oauth: { enabled: true },
        })
        .catch(() => {});
      await assert.rejects(() => service.startOAuth("global:dead"));
      await service.revokeOAuth("global:dead");
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(rejections.length, 0, `unexpected unhandledRejection: ${String(rejections[0])}`);

      // 2. Passive connect marks unauthenticated server `auth_required` without unprompted DCR or static header leaks.
      seenHeaders.length = 0;
      await service
        .upsertGlobalServer({
          name: "path-srv",
          transport: "http",
          url: `${origin}/mcp`,
          headers: { "X-Api-Key": "TOP_SECRET" },
          enabled: true,
          oauth: { enabled: true, clientId: "cid-1" },
        })
        .catch(() => {});
      const stateUnauth = (await service.listServers()).servers.find((s) => s.name === "path-srv");
      assert.equal(stateUnauth?.status, "auth_required", `error was: ${stateUnauth?.error}`);
      assert.equal(dcrHits, 0, "passive connect must not execute unprompted DCR");
      assert.deepEqual(
        seenHeaders.filter((h) => h.path !== "/mcp" && h.secret !== undefined),
        [],
        "static headers must never leak to /mcp/.well-known/* or other same-origin paths",
      );

      // 3. Root-mounted endpoint never leaks static headers to /register or /token.
      seenHeaders.length = 0;
      await service
        .upsertGlobalServer({
          name: "root-srv",
          transport: "http",
          url: `${origin}/`,
          headers: { "X-Api-Key": "ROOT_SECRET" },
          enabled: true,
          oauth: { enabled: true },
        })
        .catch(() => {});
      await service.startOAuth("global:root-srv");
      assert.deepEqual(
        seenHeaders.filter((h) => h.path !== "/" && h.secret === "ROOT_SECRET"),
        [],
        "root-mounted endpoint must not leak static headers to /register or discovery paths",
      );
      await service.removeGlobalServer("root-srv");

      // 4. Callback `?error=access_denied` is surfaced (not swallowed by `signal.aborted`), overriding stale conn error.
      const { authUrl: url1 } = await service.startOAuth("global:path-srv");
      assert.ok(url1.startsWith(`${origin}/authorize-v1`));
      const p1 = new URL(url1);
      const denyRes = await fetch(
        `${p1.searchParams.get("redirect_uri")}?error=access_denied&error_description=User+denied&state=${encodeURIComponent(p1.searchParams.get("state") ?? "")}`,
      );
      assert.equal(denyRes.status, 400);
      await new Promise((r) => setTimeout(r, 80));
      const stateDenied = (await service.listServers()).servers.find((s) => s.name === "path-srv");
      assert.equal(stateDenied?.status, "auth_required");
      assert.match(stateDenied?.error ?? "", /User denied/);
      assert.ok(warnings.length > 0);

      // 5. Retried `startOAuth` clears stale persisted `discoveryState` so AS rotation takes effect.
      activeAuthPath = "/authorize-v2";
      const { authUrl: url2 } = await service.startOAuth("global:path-srv");
      assert.ok(url2.startsWith(`${origin}/authorize-v2`), `expected rotated auth endpoint, got ${url2}`);
      await service.revokeOAuth("global:path-srv");

      // 6. Passive `connect()` refreshes expired `access_token` using stored `refresh_token`.
      const oauthStore = createMcpOAuthStore(storage);
      const sk = mcpOAuthStorageKey("global:path-srv", `${origin}/mcp`, { clientId: "cid-1" });
      const crdId = newId("crd");
      vault.set(
        crdId,
        JSON.stringify({
          endpoint: `${origin}/mcp`,
          clientInfo: { client_id: "cid-1", issuer: `${origin}/mcp` },
          tokens: { access_token: "expired", token_type: "Bearer", refresh_token: "rt-1", issuer: `${origin}/mcp` },
        }),
      );
      oauthStore.setCredentialId(sk, crdId, Date.now());
      await service.reconnect("global:path-srv");
      assert.equal(refreshHits, 1, "passive connect must redeem refresh_token on 401");
      const stateRefreshed = (await service.listServers()).servers.find((s) => s.name === "path-srv");
      assert.equal(stateRefreshed?.status, "connected");

      // 7. Corrupt `mcp.json` or uninitialized `getDataDir()` must NOT wipe stored OAuth credentials.
      const globalCfgPath = join(dataDir, "mcp.json");
      const savedJson = `{"mcpServers":{"path-srv":{"type":"streamable-http","url":"${origin}/mcp","oauth":{"enabled":true,"clientId":"cid-1"}}}}`;
      writeFileSync(globalCfgPath, "{ broken json", "utf8");
      await service.ensureConnectedForScope(null);
      assert.equal(oauthStore.getCredentialId(sk), crdId, "corrupt mcp.json must not prune valid OAuth creds");
      assert.equal(vault.has(crdId), true);

      writeFileSync(globalCfgPath, savedJson, "utf8");
      currentDataDir = undefined;
      await service.ensureConnectedForScope(null);
      assert.equal(oauthStore.getCredentialId(sk), crdId, "undefined dataDir must not prune valid OAuth creds");
      currentDataDir = dataDir;

      // 8. `oauth: null` parses cleanly without TypeError; trust digest ignores `oauth.scopes` ordering.
      const nullFile = join(root, "null-oauth.json");
      writeFileSync(nullFile, JSON.stringify({ mcpServers: { x: { url: "https://example.test/mcp", oauth: null } } }));
      const parsedNull = readMcpConfigFile(nullFile);
      assert.equal(parsedNull.length, 1);
      assert.equal(parsedNull[0]?.oauth, undefined);
      assert.equal(
        computeServerTrustDigest({
          name: "x",
          transport: "http",
          url: "https://example.test/mcp",
          oauth: { enabled: true, scopes: ["b", "a"] },
        }),
        computeServerTrustDigest({
          name: "x",
          transport: "http",
          url: "https://example.test/mcp",
          oauth: { scopes: ["a", "b"], enabled: true },
        }),
      );

      // 9. `deleteCredentialIdIfMatches` does not erase a newer flow's credential mapping.
      const newerCrd = newId("crd");
      oauthStore.setCredentialId(sk, newerCrd, Date.now());
      oauthStore.deleteCredentialIdIfMatches(sk, crdId);
      assert.equal(oauthStore.getCredentialId(sk), newerCrd);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await service.shutdown();
      srv.closeAllConnections?.();
      await new Promise<void>((r) => srv.close(() => r()));
      close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("extracts quoted and unquoted @mcp:<server>:<uri> mentions while ignoring emails", () => {
    const found = extractMcpResourceMentions(
      'Check @mcp:docs:file:///guide.md, @"mcp:wiki:page://hello world" and 中文@mcp:db:schema://users。 ignore user@mcp:fake:x',
    );
    assert.deepEqual(found, [
      { serverName: "docs", uri: "file:///guide.md" },
      { serverName: "wiki", uri: "page://hello world" },
      { serverName: "db", uri: "schema://users" },
    ]);
  });

  it("F-P1-60 & F-P1-20: MCP fetch fails closed on DNS errors and routes via configured global proxy while blocking metadata SSRF", async () => {
    const { assertSafeMcpTargetUrl, createOriginScopedFetch } = await import("./client-manager.ts");
    // 1. Unresolvable DNS MUST fail closed (never fail open!).
    await assert.rejects(
      () =>
        assertSafeMcpTargetUrl(
          new URL("https://definitely-nonexistent-mcp-host.invalid/mcp"),
          new URL("https://definitely-nonexistent-mcp-host.invalid/mcp"),
          false,
        ),
      /ENOTFOUND|EAI_AGAIN|EAI_NONAME|DNS/i,
    );

    // 2. Scoped MCP fetch routes through trusted 127.0.0.1 global proxy while still rejecting metadata targets.
    const seen: string[] = [];
    const proxySrv = createServer((req, res) => {
      seen.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"jsonrpc":"2.0","id":1,"result":{}}');
    });
    await new Promise<void>((r) => proxySrv.listen(0, "127.0.0.1", () => r()));
    const proxyPort = (proxySrv.address() as AddressInfo).port;
    try {
      const serverUrl = new URL("http://remote-mcp.invalid/mcp");
      const scoped = createOriginScopedFetch(serverUrl, { Authorization: "Bearer tok" }, undefined, () => ({
        mode: "custom",
        url: `http://127.0.0.1:${proxyPort}`,
      }));
      const res = await scoped("http://remote-mcp.invalid/mcp", { method: "POST", body: "{}" });
      assert.equal(res.status, 200);
      assert.deepEqual(seen, ["http://remote-mcp.invalid/mcp"]);

      await assert.rejects(() => scoped("http://169.254.169.254/latest/meta-data/", { method: "GET" }), /metadata/i);
      assert.equal(seen.length, 1);
    } finally {
      await new Promise<void>((r) => proxySrv.close(() => r()));
    }
  });

  it("F-P1-58: createResilientMcpHttpFetch retries transient 503/network failures and classifies HTTP 404 session expiry", async () => {
    let attempts = 0;
    const flakyFetch = createResilientMcpHttpFetch(async () => {
      attempts += 1;
      if (attempts === 1) return new Response("bad gateway", { status: 502 });
      if (attempts === 2) throw new TypeError("socket hang up");
      return new Response('{"ok":true}', { status: 200 });
    }, [5, 5]);
    const res = await flakyFetch("https://mcp.example.test/mcp", { method: "POST", body: "{}" });
    assert.equal(res.status, 200);
    assert.equal(attempts, 3, "must retry transient 502 and network error before succeeding");

    // 404 and SSRF policy errors are NEVER retried blindly at the fetch layer.
    let policyAttempts = 0;
    const blockedFetch = createResilientMcpHttpFetch(async () => {
      policyAttempts += 1;
      throw new Error("Blocked MCP SSRF request to metadata address");
    }, [5, 5]);
    await assert.rejects(
      () => blockedFetch("https://mcp.example.test/mcp", { method: "POST", body: "{}" }),
      /Blocked MCP/,
    );
    assert.equal(policyAttempts, 1);

    assert.equal(isMcpSessionExpiredError({ status: 404 }), true);
    assert.equal(isMcpSessionExpiredError(new Error("HTTP 404: Session not found")), true);
    assert.equal(isMcpSessionExpiredError(new Error("Transport closed unexpectedly")), true);
    assert.equal(isMcpSessionExpiredError(new Error("Invalid tool argument")), false);
  });
});
