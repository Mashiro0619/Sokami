import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId, type ProjectId } from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import * as toolsPlugin from "@sokami/host-tools";
import { resolveSecretTemplate } from "./client-manager.ts";
import { computeServerTrustDigest, sanitizeMcpToolName } from "./config.ts";
import { initial } from "./migrations/0001-initial.ts";
import { secretAcl } from "./migrations/0002-secret-acl.ts";
import { createMcpOAuthStore, SokamiMcpOAuthProvider } from "./oauth.ts";
import { McpSettingsKey } from "./protocol.ts";
import { McpService } from "./service.ts";

/** Minimal in-memory StorageService backed by `node:sqlite`. */
function createInMemoryStorage(): { storage: StorageService; close: () => void } {
  const db = new DatabaseSync(":memory:");
  db.exec(initial.sql);
  db.exec(secretAcl.sql);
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
});
