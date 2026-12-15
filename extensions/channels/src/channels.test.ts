import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import type { SokamiHostContext, SokamiPreparedStatement } from "@sokami/plugin-sdk/host";
import {
  assertPublicChannelUrl,
  buildOutboundRequest,
  type ChannelConfigRecord,
  type ChannelPlatform,
  ChannelTokenCache,
  ImApprovalRelay,
  PLATFORM_MAX_MESSAGE_CHARS,
  scrubChannelSecret,
  sendImMessage,
  splitPlatformMessage,
  TelegramPoller,
  validateChannelBaseUrl,
  verifyDingTalkSignature,
} from "./drivers.ts";
import { mountChannelsRuntime } from "./host.ts";
import {
  DEFAULT_ACCESS_POLICY,
  evaluateAccessPolicy,
  extractSafeMediaDirectives,
  generatePairingCode,
  isSensitiveMediaPath,
} from "./policy.ts";

async function eventually(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(check(), "expected channel state was not reached");
}

function createTestHostContext(db: DatabaseSync): {
  ctx: SokamiHostContext;
  rpcMethods: Map<string, (params: unknown) => unknown>;
  emitEvent: (event: string, ...args: unknown[]) => void;
  createdSessions: Array<{ id: string; projectId: string | null; modelId: string }>;
  pinnedModes: Array<{ sessionId: string; mode: string }>;
  startedTurns: Array<{ sessionId: string; turnId: string; text: string; actor?: string }>;
  approvalResponses: Array<{ approvalId: string; decision: string; origin?: string }>;
  setTranscript: (
    sessionId: string,
    entries: Array<{ turnId: string; role: "user" | "assistant"; text: string }>,
  ) => void;
  workspaceDir: string;
} {
  db.exec(`
    CREATE TABLE IF NOT EXISTS storage_migration (
      plugin TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      applied_at INTEGER NOT NULL
    ) STRICT;
  `);

  const rpcMethods = new Map<string, (params: unknown) => unknown>();
  const listeners = new Map<string, Set<(...args: unknown[]) => unknown>>();
  const credentials = new Map<string, string>();
  const sessions = new Map<string, { id: string; projectId: string | null; modelId: string }>();
  const transcripts = new Map<
    string,
    Array<{ turnId: string; role: "user" | "assistant"; text: string; createdAt: number }>
  >();
  const createdSessions: Array<{ id: string; projectId: string | null; modelId: string }> = [];
  const pinnedModes: Array<{ sessionId: string; mode: string }> = [];
  const startedTurns: Array<{ sessionId: string; turnId: string; text: string; actor?: string }> = [];
  const approvalResponses: Array<{ approvalId: string; decision: string; origin?: string }> = [];
  let seq = 0;
  const workspaceDir = mkdtempSync(join(tmpdir(), "sokami-ch-ws-"));

  const ctx: SokamiHostContext = {
    logger: {
      info() {},
      warn() {},
      error() {},
    },
    storage: {
      migrate(plugin, migrations) {
        const row = db.prepare("SELECT version FROM storage_migration WHERE plugin = ?").get(plugin) as
          | { version: number }
          | undefined;
        const cur = row?.version ?? 0;
        for (const m of migrations.slice(cur)) {
          db.exec(m.sql);
        }
        if (cur < migrations.length) {
          db.prepare(
            "INSERT INTO storage_migration (plugin, version, applied_at) VALUES (?, ?, ?) ON CONFLICT(plugin) DO UPDATE SET version = excluded.version",
          ).run(plugin, migrations.length, Date.now());
        }
      },
      transaction(fn) {
        db.exec("BEGIN IMMEDIATE");
        try {
          const result = fn();
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      prepare(sql) {
        return db.prepare(sql) as unknown as SokamiPreparedStatement;
      },
    },
    rpc: {
      method(name, def) {
        rpcMethods.set(name, (raw) => {
          const parsed = def.params.safeParse(raw);
          if (!parsed.success) throw new Error(`Invalid params for ${name}`);
          return def.handler(parsed.data, { connection: "test", signal: new AbortController().signal });
        });
        return () => rpcMethods.delete(name);
      },
      notify() {},
    },
    settings: {
      declare: () => undefined,
      get(key) {
        if (key === "models.defaultModel") return "mdl_test_1";
        if (key === "models.defaultReasoning") return "off";
        return null;
      },
    },
    credentials: {
      async set(id, secret) {
        credentials.set(id, secret);
      },
      async get(id) {
        const hit = credentials.get(id);
        if (hit === undefined) throw new Error(`Missing credential ${id}`);
        return hit;
      },
      async delete(id) {
        credentials.delete(id);
      },
    },
    models: {
      listProviders: () => [{ id: "prv_1", name: "Test", models: [{ id: "mdl_test_1", name: "TestModel" }] }],
      getModel: (id) => (id === "mdl_test_1" ? { id, name: "TestModel", providerId: "prv_1" } : undefined),
    },
    sessions: {
      registerTurnExecutor: () => () => {},
      getSummary: (sessionId) => sessions.get(sessionId),
      create(input) {
        seq += 1;
        const summary = { id: `ses_test_${seq}`, projectId: input.projectId, modelId: input.modelId };
        sessions.set(summary.id, summary);
        createdSessions.push(summary);
        return summary;
      },
      startTurn(sessionId, input) {
        seq += 1;
        const turnId = `trn_test_${seq}`;
        startedTurns.push({
          sessionId,
          turnId,
          text: input.text,
          ...(input.actor === undefined ? {} : { actor: input.actor }),
        });
        return turnId;
      },
      resolveCwd: () => workspaceDir,
      transcript: (sessionId) => transcripts.get(sessionId) ?? [],
    },
    permissions: {
      initSessionMode(sessionId, mode) {
        const eff = mode ?? "workspace_auto";
        pinnedModes.push({ sessionId, mode: eff });
        return eff;
      },
      respondApproval(input, opts) {
        approvalResponses.push({
          approvalId: input.approvalId,
          decision: input.decision,
          ...(opts?.origin !== undefined ? { origin: opts.origin } : {}),
        });
      },
      askExternal: async () => ({ outcome: "cancelled" }),
    },
    platform: {
      paths: () => ({ data: workspaceDir, credentials: workspaceDir, logs: workspaceDir, plugins: workspaceDir }),
    },
    effect: () => () => {},
    on(event, listener) {
      let set = listeners.get(event);
      if (set === undefined) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
      return () => set.delete(listener);
    },
  };

  return {
    ctx,
    rpcMethods,
    emitEvent(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    },
    createdSessions,
    pinnedModes,
    startedTurns,
    approvalResponses,
    setTranscript(sessionId, entries) {
      transcripts.set(
        sessionId,
        entries.map((e) => ({ ...e, createdAt: Date.now() })),
      );
    },
    workspaceDir,
  };
}

function makeConfig(platform: ChannelPlatform, overrides: Partial<ChannelConfigRecord> = {}): ChannelConfigRecord {
  return {
    id: `c_${platform}`,
    name: platform,
    platform,
    enabled: true,
    credentialId: "cred_1",
    appId: "app_1",
    baseUrl: "",
    accessPolicy: DEFAULT_ACCESS_POLICY,
    permissionMode: "workspace_auto",
    projectId: null,
    updatedAt: 0,
    ...overrides,
  };
}

describe("@sokami/ext-channels", () => {
  it("enforces fail-closed DM allowlist, pairing mode, and group mention_only policies", () => {
    assert.equal(evaluateAccessPolicy(DEFAULT_ACCESS_POLICY, { isGroup: false, senderId: "u1" }).allowed, false);
    assert.equal(
      evaluateAccessPolicy({ ...DEFAULT_ACCESS_POLICY, allowFrom: ["u1"] }, { isGroup: false, senderId: "u1" }).allowed,
      true,
    );
    const pair = evaluateAccessPolicy(
      { ...DEFAULT_ACCESS_POLICY, dmPolicy: "pairing" },
      { isGroup: false, senderId: "u2" },
    );
    assert.equal(pair.allowed, false);
    assert.equal(pair.requiresPairing, true);
    assert.match(generatePairingCode(), /^\d{6}$/);

    const grpPolicy = { ...DEFAULT_ACCESS_POLICY, groupPolicy: "mention_only" as const, groupAllowFrom: ["g1"] };
    assert.equal(
      evaluateAccessPolicy(grpPolicy, { isGroup: true, senderId: "u9", groupId: "g1", mentionedBot: false }).allowed,
      false,
    );
    assert.equal(
      evaluateAccessPolicy(grpPolicy, { isGroup: true, senderId: "u9", groupId: "g1", mentionedBot: true }).allowed,
      true,
    );
    assert.equal(
      evaluateAccessPolicy(grpPolicy, { isGroup: true, senderId: "u9", groupId: "g2", mentionedBot: true }).allowed,
      false,
    );
  });

  it("blocks SSRF baseUrls (HTTP, RFC1918, IMDS, IPv6-mapped IPv4, fe90::/10, DNS rebinding, and redirects)", async () => {
    assert.equal(validateChannelBaseUrl("https://api.telegram.org").ok, true);
    assert.equal(validateChannelBaseUrl("http://api.telegram.org").ok, false);
    assert.equal(validateChannelBaseUrl("https://127.0.0.1").ok, false);
    assert.equal(validateChannelBaseUrl("https://169.254.169.254").ok, false);
    assert.equal(validateChannelBaseUrl("https://[::1]").ok, false);
    assert.equal(validateChannelBaseUrl("https://[::ffff:127.0.0.1]").ok, false);
    assert.equal(validateChannelBaseUrl("https://[::ffff:169.254.169.254]").ok, false);
    assert.equal(validateChannelBaseUrl("https://[fe90::1]").ok, false);
    assert.equal(validateChannelBaseUrl("https://[fc00::1]").ok, false);
    assert.equal(validateChannelBaseUrl("https://user:pass@api.telegram.org").ok, false);

    await assert.rejects(
      () =>
        assertPublicChannelUrl("https://rebind.example.com", {
          lookupFn: async () => [{ address: "::ffff:127.0.0.1", family: 6 }],
        }),
      /blocked IP/i,
    );

    const cfg = makeConfig("telegram");
    const redirectRes = await sendImMessage(
      cfg,
      "123456:SECRET_TOKEN",
      { peerId: "100", text: "hi" },
      {
        skipDnsCheck: true,
        fetchFn: async () => new Response("", { status: 302, headers: { location: "https://evil.example" } }),
      },
    );
    assert.equal(redirectRes.ok, false);
    assert.match(redirectRes.error ?? "", /redirect/i);
    assert.equal((redirectRes.error ?? "").includes("SECRET_TOKEN"), false);
  });

  it("implements authentic wire protocols for all 6 IM platforms (WeChat iLink, OAuth2, Discord DM, business errors, token scrub)", async () => {
    // 1. WeChat iLink exact endpoint, headers & envelope
    const wechatReq = buildOutboundRequest(makeConfig("wechat"), "ilink_tok", {
      peerId: "wx_user_1",
      text: "Hello WeChat",
      contextToken: "ctx_abc",
    });
    assert.equal(wechatReq.url, "https://ilinkai.weixin.qq.com/ilink/bot/sendmessage");
    assert.equal(wechatReq.headers.AuthorizationType, "ilink_bot_token");
    assert.equal(wechatReq.headers["iLink-App-Id"], "bot");
    const wxBody = JSON.parse(wechatReq.body ?? "{}") as {
      msg: {
        to_user_id: string;
        context_token: string;
        item_list: Array<{ type: number; text_item: { text: string } }>;
      };
    };
    assert.equal(wxBody.msg.to_user_id, "wx_user_1");
    assert.equal(wxBody.msg.context_token, "ctx_abc");
    assert.equal(wxBody.msg.item_list[0]?.text_item.text, "Hello WeChat");

    // 2. Feishu 2-hour OAuth2 token exchange + HTTP 200 business error check
    const feishuCalls: string[] = [];
    const tokenCache = new ChannelTokenCache();
    const feishuCfg = makeConfig("feishu");
    const feishuOk = await sendImMessage(
      feishuCfg,
      "app_secret_123",
      { peerId: "ou_123", text: "Hi Feishu" },
      {
        skipDnsCheck: true,
        tokenCache,
        fetchFn: async (input, init) => {
          const url = String(input);
          feishuCalls.push(url);
          if (url.includes("/auth/v3/tenant_access_token/internal")) {
            return new Response(JSON.stringify({ code: 0, tenant_access_token: "t_feishu_999", expire: 7200 }));
          }
          assert.equal(((init?.headers ?? {}) as Record<string, string>).Authorization, "Bearer t_feishu_999");
          return new Response(JSON.stringify({ code: 0, data: { message_id: "om_1" } }));
        },
      },
    );
    assert.equal(feishuOk.ok, true);
    assert.equal(feishuOk.externalMessageId, "om_1");
    assert.equal(feishuCalls.length, 2);

    // Cached OAuth2 token reused on second call; business error on HTTP 200 must fail!
    const feishuBizErr = await sendImMessage(
      feishuCfg,
      "app_secret_123",
      { peerId: "ou_123", text: "Again" },
      {
        skipDnsCheck: true,
        tokenCache,
        fetchFn: async (input) => {
          feishuCalls.push(String(input));
          return new Response(JSON.stringify({ code: 99991663, msg: "token invalid" }));
        },
      },
    );
    assert.equal(feishuCalls.length, 3); // no extra auth call
    assert.equal(feishuBizErr.ok, false);
    assert.match(feishuBizErr.error ?? "", /99991663/);

    // 3. DingTalk OAuth2 exchange + HMAC check
    const dtCalls: string[] = [];
    const dtRes = await sendImMessage(
      makeConfig("dingtalk"),
      "dt_secret",
      { peerId: "staff_1", text: "Hi DT" },
      {
        skipDnsCheck: true,
        tokenCache: new ChannelTokenCache(),
        fetchFn: async (input) => {
          const url = String(input);
          dtCalls.push(url);
          if (url.includes("/oauth2/accessToken")) {
            return new Response(JSON.stringify({ accessToken: "dt_tok_1", expireIn: 7200 }));
          }
          return new Response(JSON.stringify({ processQueryKey: "pqk_1" }));
        },
      },
    );
    assert.equal(dtRes.ok, true);
    assert.equal(dtRes.externalMessageId, "pqk_1");
    assert.equal(dtCalls.length, 2);

    const ts = String(Date.now());
    const secret = "SEC_test_secret";
    const sig = createHmac("sha256", secret).update(`${ts}\n${secret}`, "utf8").digest("base64");
    assert.equal(verifyDingTalkSignature(ts, secret, sig), true);
    assert.equal(verifyDingTalkSignature(ts, secret, "bad-sig"), false);
    // Stale (>1 hour) timestamp must be rejected for replay protection
    const staleTs = String(Date.now() - 2 * 60 * 60_000);
    const staleSig = createHmac("sha256", secret).update(`${staleTs}\n${secret}`, "utf8").digest("base64");
    assert.equal(verifyDingTalkSignature(staleTs, secret, staleSig), false);

    // 4. QQ OAuth2 exchange (`bots.qq.com/app/getAppAccessToken`)
    const qqCalls: string[] = [];
    const qqRes = await sendImMessage(
      makeConfig("qq"),
      "qq_secret",
      { peerId: "openid_1", text: "Hi QQ" },
      {
        skipDnsCheck: true,
        tokenCache: new ChannelTokenCache(),
        fetchFn: async (input) => {
          const url = String(input);
          qqCalls.push(url);
          if (url.includes("bots.qq.com/app/getAppAccessToken")) {
            return new Response(JSON.stringify({ access_token: "qq_tok_1", expires_in: 7200 }));
          }
          return new Response(JSON.stringify({ id: "qq_msg_1" }));
        },
      },
    );
    assert.equal(qqRes.ok, true);
    assert.equal(qqCalls.length, 2);

    // 5. Discord DM user target opens `/users/@me/channels` first
    const dcCalls: string[] = [];
    const dcRes = await sendImMessage(
      makeConfig("discord"),
      "dc_bot_tok",
      { peerId: "user:998877", text: "Hi DC" },
      {
        skipDnsCheck: true,
        tokenCache: new ChannelTokenCache(),
        fetchFn: async (input) => {
          const url = String(input);
          dcCalls.push(url);
          if (url.endsWith("/users/@me/channels")) {
            return new Response(JSON.stringify({ id: "dm_chan_42" }));
          }
          assert.ok(url.endsWith("/channels/dm_chan_42/messages"));
          return new Response(JSON.stringify({ id: "dc_msg_1" }));
        },
      },
    );
    assert.equal(dcRes.ok, true);
    assert.equal(dcCalls.length, 2);

    // 6. Telegram bot token scrubbing
    const scrubbed = scrubChannelSecret(
      "Fetch failed for https://api.telegram.org/bot12345:AASECRET/sendMessage (12345:AASECRET)",
      "12345:AASECRET",
    );
    assert.equal(scrubbed.includes("AASECRET"), false);
    assert.ok(scrubbed.includes("[REDACTED]"));
  });

  it("blocks .git/config, .ssh/config, .aws/credentials, .env, and traversal in MEDIA: directives", async () => {
    assert.equal(isSensitiveMediaPath(".git/config"), true);
    assert.equal(isSensitiveMediaPath("sub/.git/HEAD"), true);
    assert.equal(isSensitiveMediaPath(".ssh/config"), true);
    assert.equal(isSensitiveMediaPath(".aws/credentials"), true);
    assert.equal(isSensitiveMediaPath(".env.production"), true);
    assert.equal(isSensitiveMediaPath("reports/chart.png"), false);

    const ws = mkdtempSync(join(tmpdir(), "sokami-ch-media-"));
    try {
      mkdirSync(join(ws, ".git"), { recursive: true });
      mkdirSync(join(ws, ".ssh"), { recursive: true });
      writeFileSync(join(ws, ".git", "config"), "[core]");
      writeFileSync(join(ws, ".ssh", "config"), "Host *");
      writeFileSync(join(ws, "report.png"), Buffer.from("pngdata"));
      writeFileSync(join(ws, ".env"), "SECRET=1");
      const res = await extractSafeMediaDirectives(
        "Done!\nMEDIA: report.png\nMEDIA: .env\nMEDIA: .git/config\nMEDIA: .ssh/config\nMEDIA: ../escape.txt",
        ws,
      );
      assert.equal(res.cleanedText, "Done!");
      assert.equal(res.media.length, 1);
      assert.equal(res.rejected.length, 4);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("commits the receipt before the Telegram cursor, retries failed storage and suppresses replay", async () => {
    const db = new DatabaseSync(":memory:");
    const env = createTestHostContext(db);
    const runtime = mountChannelsRuntime(env.ctx, { disableAutoPoll: true, coalesceDelayMs: 100 });
    const order: string[] = [];
    let poller: TelegramPoller | undefined;
    try {
      const save = env.rpcMethods.get("ext/channels/upsert");
      assert.ok(save);
      const { channel } = (await save({
        platform: "telegram",
        name: "test",
        enabled: true,
        secretToken: "local",
        accessPolicy: { dmPolicy: "allowlist", allowFrom: ["42"] },
      })) as { channel: ChannelConfigRecord };
      let rejected = false;
      let offsetFailed = false;
      const cursor: number[] = [];
      db.exec(
        "CREATE TRIGGER fail_receipt BEFORE INSERT ON ext_channels__receipt BEGIN SELECT RAISE(ABORT,'disk full'); END",
      );
      poller = new TelegramPoller(
        channel,
        "local",
        async (message) => {
          order.push("receive");
          assert.equal(message.replyToMessageId, "9");
          try {
            const result = await runtime.handleInbound(message);
            order.push(result.reason);
          } catch (error) {
            if (!rejected) {
              rejected = true;
              db.exec("DROP TRIGGER fail_receipt");
              assert.equal(db.prepare("SELECT count(*) AS n FROM ext_channels__inbox").get()?.n, 0);
            }
            throw error;
          }
        },
        {
          baseBackoffMs: 5,
          maxBackoffMs: 10,
          onOffsetChange(offset) {
            assert.equal(offset, 501);
            assert.equal(db.prepare("SELECT count(*) AS n FROM ext_channels__receipt").get()?.n, 1);
            if (!offsetFailed) {
              offsetFailed = true;
              throw new Error("offset storage failure");
            }
            order.push("committed");
          },
          network: {
            skipDnsCheck: true,
            fetchFn: async (input, init) => {
              if (String(input).endsWith("/getMe"))
                return new Response(JSON.stringify({ ok: true, result: { id: 99, username: "fixture" } }));
              const offset = (JSON.parse(String(init?.body)) as { offset: number }).offset;
              cursor.push(offset);
              if (offset === 501 || cursor.length > 6) poller?.stop();
              return new Response(
                JSON.stringify({
                  ok: true,
                  result: [
                    {
                      update_id: 500,
                      message: {
                        message_id: 10,
                        from: { id: 42 },
                        chat: { id: 42, type: "private" },
                        text: "one",
                        reply_to_message: { message_id: 9 },
                      },
                    },
                  ],
                }),
              );
            },
          },
        },
      );
      poller.start();
      await eventually(() => cursor.length >= 4);
      await poller.waitStopped();
      assert.deepEqual(cursor, [0, 0, 0, 501]);
      assert.deepEqual(order, ["receive", "receive", "queued", "receive", "duplicate", "committed"]);
      await eventually(() => env.startedTurns.length === 1);
      assert.equal(env.startedTurns[0]?.text, "one");
    } finally {
      poller?.stop();
      runtime.dispose();
      db.close();
      rmSync(env.workspaceDir, { recursive: true, force: true });
    }
  });

  it("retains ordered groups across reload and distinguishes wait timeout, Agent failure and reply failure", async () => {
    const db = new DatabaseSync(":memory:");
    const env = createTestHostContext(db);
    const posted: string[] = [];
    const options = {
      disableAutoPoll: true,
      coalesceDelayMs: 80,
      turnTimeoutMs: 35,
      network: {
        skipDnsCheck: true,
        fetchFn: async (_: unknown, init?: RequestInit) => {
          posted.push(String(init?.body));
          return new Response(
            JSON.stringify({ ok: posted.length !== 1, result: { message_id: 1 }, description: "test" }),
          );
        },
      },
    };
    let runtime = mountChannelsRuntime(env.ctx, options);
    try {
      const save = env.rpcMethods.get("ext/channels/upsert");
      assert.ok(save);
      const { channel } = (await save({
        name: "group",
        platform: "telegram",
        enabled: true,
        secretToken: "local",
        accessPolicy: { groupPolicy: "allowlist", groupAllowFrom: ["-100"], allowFrom: ["a", "b"] },
      })) as { channel: ChannelConfigRecord };
      const inbound = (senderId: string, id: string, replyToMessageId: string) =>
        runtime.handleInbound({
          channelId: channel.id,
          peerId: "-100",
          groupId: "-100",
          senderId,
          messageId: id,
          replyToMessageId,
          isGroup: true,
          text: `part ${id}`,
        });
      const first = await inbound("a", "1", "r1");
      const second = await inbound("a", "2", "r1");
      const other = await inbound("b", "3", "r1");
      const thread = await inbound("b", "4", "r2");
      assert.equal(first.receiptId, second.receiptId);
      assert.notEqual(first.receiptId, other.receiptId);
      assert.notEqual(other.receiptId, thread.receiptId);
      runtime.dispose();
      runtime = mountChannelsRuntime(env.ctx, options);
      const state = (id?: string) =>
        db.prepare("SELECT state,reply FROM ext_channels__inbox WHERE id=?").get(String(id));
      await eventually(() => state(first.receiptId)?.state === "waiting");
      assert.equal(posted.length, 0);
      assert.equal(env.startedTurns.length, 1);
      assert.equal(env.startedTurns[0]?.text, "part 1\npart 2");
      const complete = (index: number, status: string) => {
        const turn = env.startedTurns[index];
        assert.ok(turn);
        env.setTranscript(turn.sessionId, [{ turnId: turn.turnId, role: "assistant", text: `answer ${index}` }]);
        env.emitEvent("sessions/turnCompleted", { ...turn, status });
      };
      complete(0, "completed");
      await eventually(() => env.startedTurns.length === 2);
      assert.equal(env.startedTurns[1]?.text, "part 3");
      assert.equal(state(first.receiptId)?.reply, "failed");
      assert.equal(state(first.receiptId)?.state, "completed");
      complete(1, "failed");
      await eventually(() => env.startedTurns.length === 3);
      assert.equal(state(other.receiptId)?.state, "failed");
      assert.equal(state(other.receiptId)?.reply, "sent");
      assert.equal(env.startedTurns[2]?.text, "part 4");
      complete(2, "completed");
      await eventually(() => state(thread.receiptId)?.reply === "sent");
      assert.equal(env.createdSessions.length, 1);
      assert.equal((await inbound("a", "1", "r1")).reason, "duplicate");
      assert.equal(env.startedTurns.length, 3);
    } finally {
      runtime.dispose();
      db.close();
      rmSync(env.workspaceDir, { recursive: true, force: true });
    }
  });

  it("queues behind desktop turns, rebinds the changed workspace and drops queued input when disabled", async () => {
    const db = new DatabaseSync(":memory:");
    const env = createTestHostContext(db);
    let busy = false;
    env.ctx.sessions.isRunning = () => busy;
    const runtime = mountChannelsRuntime(env.ctx, {
      disableAutoPoll: true,
      coalesceDelayMs: 60,
      network: {
        skipDnsCheck: true,
        fetchFn: async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } })),
      },
    });
    try {
      const save = env.rpcMethods.get("ext/channels/upsert");
      assert.ok(save);
      const initial = {
        name: "bot",
        platform: "telegram",
        enabled: true,
        permissionMode: "ask",
        projectId: "first",
        accessPolicy: { dmPolicy: "allowlist", allowFrom: ["a"] },
      };
      const { channel } = (await save({ ...initial, secretToken: "first-token" })) as { channel: ChannelConfigRecord };
      const message = (messageId: string, immediate = true) =>
        runtime.handleInbound(
          { messageId, channelId: channel.id, senderId: "a", peerId: "a", isGroup: false, text: `review ${messageId}` },
          { immediate },
        );
      const first = await message("1");
      assert.ok(first.sessionId);
      env.emitEvent("sessions/turnCompleted", { ...env.startedTurns[0], status: "completed" });
      await eventually(() => db.prepare("SELECT reply FROM ext_channels__inbox").get()?.reply === "sent");
      busy = true;
      const queued = await message("2");
      assert.equal(queued.reason, "queued");
      assert.equal(env.startedTurns.length, 1);
      busy = false;
      env.emitEvent("sessions/turnCompleted", { sessionId: first.sessionId, turnId: "desktop", status: "completed" });
      await eventually(() => env.startedTurns.length === 2);
      assert.equal(env.startedTurns[1]?.text, "review 2");
      env.emitEvent("sessions/turnCompleted", { ...env.startedTurns[1], status: "completed" });
      await eventually(
        () => db.prepare("SELECT count(*) AS n FROM ext_channels__inbox WHERE reply='sent'").get()?.n === 2,
      );
      const config = { ...initial, id: channel.id, projectId: "second", permissionMode: "plan" };
      await save(config);
      const next = await message("3");
      assert.notEqual(next.sessionId, first.sessionId);
      assert.equal(env.createdSessions.at(-1)?.projectId, "second");
      assert.equal(env.pinnedModes.at(-1)?.mode, "plan");
      const dropped = await message("4", false);
      await save({ ...config, enabled: false });
      env.emitEvent("sessions/turnCompleted", { ...env.startedTurns[2], status: "completed" });
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(env.startedTurns.length, 3);
      assert.equal(
        db.prepare("SELECT state FROM ext_channels__inbox WHERE id=?").get(String(dropped.receiptId))?.state,
        "cancelled",
      );
    } finally {
      runtime.dispose();
      db.close();
      rmSync(env.workspaceDir, { recursive: true, force: true });
    }
  });

  it("runs end-to-end inbound routing -> session turn -> reply, bidirectional approval relay, Telegram polling, and clean ext.channels migration purge", async () => {
    const db = new DatabaseSync(":memory:");
    const sentMessages: Array<{ url: string; body: string }> = [];
    const env = createTestHostContext(db);
    try {
      const runtime = mountChannelsRuntime(env.ctx, {
        disableAutoPoll: true,
        coalesceDelayMs: 0,
        network: {
          skipDnsCheck: true,
          fetchFn: async (input, init) => {
            sentMessages.push({ url: String(input), body: String(init?.body ?? "") });
            return new Response(JSON.stringify({ ok: true, result: { message_id: 777 } }));
          },
        },
      });

      // Verify migration namespace is strictly `ext.channels` (not `ext_channels`!)
      const migRow = db.prepare("SELECT plugin, version FROM storage_migration WHERE plugin = ?").get("ext.channels") as
        | { plugin: string; version: number }
        | undefined;
      assert.equal(migRow?.plugin, "ext.channels");
      assert.equal(migRow?.version, 4);

      // Upsert enabled Telegram channel with allowlisted owner
      const upsert = env.rpcMethods.get("ext/channels/upsert");
      assert.ok(upsert !== undefined);
      const saved = (await upsert({
        name: "Ops Bot",
        platform: "telegram",
        enabled: true,
        secretToken: "111:TG_SECRET",
        permissionMode: "ask",
        accessPolicy: { dmPolicy: "allowlist", allowFrom: ["owner_42"], groupPolicy: "disabled", groupAllowFrom: [] },
      })) as { channel: ChannelConfigRecord };

      // 1. Unauthorized sender rejected fail-closed
      const blocked = await runtime.handleInbound(
        { channelId: saved.channel.id, peerId: "chat_1", senderId: "intruder", isGroup: false, text: "hi" },
        { immediate: true },
      );
      assert.equal(blocked.accepted, false);
      assert.equal(env.createdSessions.length, 0);

      // 2. Authorized sender starts real session + pins explicit permissionMode + delivers assistant reply (stripping unsafe MEDIA)
      mkdirSync(join(env.workspaceDir, ".git"), { recursive: true });
      writeFileSync(join(env.workspaceDir, ".git", "config"), "[core]");
      const turnPromise = runtime.handleInbound(
        { channelId: saved.channel.id, peerId: "chat_owner", senderId: "owner_42", isGroup: false, text: "Check repo" },
        { immediate: true },
      );
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(env.createdSessions.length, 1);
      assert.equal(env.pinnedModes[0]?.mode, "ask");
      assert.equal(env.startedTurns[0]?.actor, "channel");
      const boundSessionId = env.createdSessions[0]?.id ?? "";
      const activeTurnId = env.startedTurns[0]?.turnId ?? "";

      // While turn is running, Host emits `permissions/approvalRequested` -> ImApprovalRelay sends prompt to chat!
      env.emitEvent("permissions/approvalRequested", {
        id: "apr_live_1",
        sessionId: boundSessionId,
        turnId: activeTurnId,
        toolName: "shell",
        summary: "Run pnpm test",
        command: "pnpm test",
        riskLevel: "medium",
        reason: "Ask mode",
        canAllowSession: true,
        canAlwaysAllow: true,
        createdAt: Date.now(),
      });
      await new Promise((r) => setTimeout(r, 15));
      const pendingRelay = runtime.relay.listPending();
      assert.equal(pendingRelay.length, 1);
      const shortCode = pendingRelay[0]?.shortCode ?? "";
      assert.match(
        shortCode,
        /^[0-9A-HJKMNP-TV-Z]{8}$/,
        "expected 40-bit CSPRNG 8-char Crockford Base32 approval code",
      );
      const approvalPrompt = sentMessages.find((m) => m.body.includes(`/approve ${shortCode}`));
      assert.ok(approvalPrompt !== undefined, "expected approval prompt sent to IM chat");

      // Intruder cannot approve and gets ZERO reply (no existence oracle leakage)
      const sentBeforeIntruder = sentMessages.length;
      const badApprove = await runtime.handleInbound(
        {
          channelId: saved.channel.id,
          peerId: "chat_owner",
          senderId: "intruder",
          isGroup: false,
          text: `/approve ${shortCode}`,
        },
        { immediate: true },
      );
      assert.equal(badApprove.accepted, false);
      assert.equal(env.approvalResponses.length, 0);
      assert.equal(sentMessages.length, sentBeforeIntruder, "unauthorized approval attempt must not send oracle reply");

      // Even allowlisted owner cannot approve from a DIFFERENT peerId conversation!
      const crossPeerApprove = await runtime.handleInbound(
        {
          channelId: saved.channel.id,
          peerId: "chat_other_peer",
          senderId: "owner_42",
          isGroup: false,
          text: `/approve ${shortCode}`,
        },
        { immediate: true },
      );
      assert.equal(crossPeerApprove.accepted, false);
      assert.equal(env.approvalResponses.length, 0);

      // Authorized owner in the exact bound peer approves -> calls `ctx.permissions.respondApproval(..., { origin: "remote" })`!
      const goodApprove = await runtime.handleInbound(
        {
          channelId: saved.channel.id,
          peerId: "chat_owner",
          senderId: "owner_42",
          isGroup: false,
          text: `/approve ${shortCode}`,
        },
        { immediate: true },
      );
      assert.equal(goodApprove.accepted, true);
      assert.equal(goodApprove.approvalResolved, true);
      assert.equal(env.approvalResponses.length, 1);
      assert.equal(env.approvalResponses[0]?.approvalId, "apr_live_1");
      assert.equal(env.approvalResponses[0]?.decision, "allow_once");
      assert.equal(env.approvalResponses[0]?.origin, "remote");

      // Now complete the turn with an assistant message containing an unsafe MEDIA directive
      env.setTranscript(boundSessionId, [
        { turnId: activeTurnId, role: "assistant", text: "All green!\nMEDIA: .git/config" },
      ]);
      env.emitEvent("sessions/turnCompleted", { sessionId: boundSessionId, turnId: activeTurnId, status: "completed" });
      const inboundRes = await turnPromise;
      assert.equal(inboundRes.accepted, true);
      assert.equal(inboundRes.sessionId, boundSessionId);

      await eventually(() => sentMessages.some((entry) => entry.body.includes("All green!")));
      const finalMsg = sentMessages[sentMessages.length - 1];
      assert.ok(finalMsg?.body.includes("All green!"));
      assert.equal(finalMsg?.body.includes(".git/config"), false);

      // 3. Test live TelegramPoller parsing & routing
      let pollCount = 0;
      const polled: Array<{ peerId: string; senderId: string; text: string }> = [];
      let resolvePolled!: () => void;
      const polledReady = new Promise<void>((resolve) => {
        resolvePolled = resolve;
      });
      const poller = new TelegramPoller(
        saved.channel,
        "111:TG_SECRET",
        (msg) => {
          polled.push({ peerId: msg.peerId, senderId: msg.senderId, text: msg.text });
          poller.stop();
          resolvePolled();
        },
        {
          pollTimeoutSec: 1,
          network: {
            skipDnsCheck: true,
            fetchFn: async (input) => {
              const url = String(input);
              if (url.endsWith("/getMe")) {
                return new Response(JSON.stringify({ ok: true, result: { id: 999, username: "sokami_bot" } }));
              }
              pollCount += 1;
              return new Response(
                JSON.stringify({
                  ok: true,
                  result:
                    pollCount === 1
                      ? [
                          {
                            update_id: 500,
                            message: {
                              message_id: 12,
                              from: { id: 42, is_bot: false },
                              chat: { id: 42, type: "private" },
                              text: "Ping from TG",
                            },
                          },
                        ]
                      : [],
                }),
              );
            },
          },
        },
      );
      poller.start();
      await polledReady;
      await poller.waitStopped();
      assert.deepEqual(polled, [{ peerId: "42", senderId: "42", text: "Ping from TG" }]);

      // 4b. DingTalk handleInbound RPC MUST reject missing signature headers unconditionally!
      const dtSaved = (await upsert({
        name: "DT Bot",
        platform: "dingtalk",
        enabled: true,
        secretToken: "SEC_dt_secret",
        permissionMode: "ask",
        accessPolicy: { dmPolicy: "allowlist", allowFrom: ["u1"], groupPolicy: "disabled", groupAllowFrom: [] },
      })) as { channel: ChannelConfigRecord };
      const handleInboundRpc = env.rpcMethods.get("ext/channels/handleInbound");
      assert.ok(handleInboundRpc !== undefined);
      await assert.rejects(
        () =>
          Promise.resolve(
            handleInboundRpc({
              channelId: dtSaved.channel.id,
              peerId: "p1",
              senderId: "u1",
              text: "unsigned",
              messageId: "msg_unsigned",
            }),
          ),
        /Invalid or missing DingTalk/i,
      );

      // 4c. Group approval routing uses `groupAllowFrom` cleanly (no TypeError) and blocks revoked DM users!
      const grpSaved = (await upsert({
        name: "TG Group Approval",
        platform: "telegram",
        enabled: true,
        secretToken: "123456:GRP_TOKEN",
        permissionMode: "ask",
        accessPolicy: {
          dmPolicy: "allowlist",
          allowFrom: ["u_admin"],
          groupPolicy: "allowlist",
          groupAllowFrom: ["-100999"],
        },
      })) as { channel: ChannelConfigRecord };
      const grpTurnPromise = runtime.handleInbound(
        {
          channelId: grpSaved.channel.id,
          peerId: "-100999",
          senderId: "u_admin",
          isGroup: true,
          groupId: "-100999",
          mentionedBot: true,
          text: "hello group",
        },
        { immediate: true },
      );
      await new Promise((r) => setTimeout(r, 20));
      const grpTurn = env.startedTurns[env.startedTurns.length - 1];
      assert.ok(grpTurn !== undefined);
      const sentCountBeforeGrp = sentMessages.length;
      env.emitEvent("permissions/approvalRequested", {
        id: "apr_grp_allow",
        sessionId: grpTurn.sessionId,
        toolName: "shell",
        summary: "Run group check",
        riskLevel: "medium",
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(sentMessages.length, sentCountBeforeGrp + 1, "allowed group must receive approval prompt");

      // Shrink groupAllowFrom -> disallowed group must NOT throw and must NOT receive approval prompt!
      await upsert({
        id: grpSaved.channel.id,
        name: "TG Group Approval",
        platform: "telegram",
        enabled: true,
        permissionMode: "ask",
        accessPolicy: {
          dmPolicy: "allowlist",
          allowFrom: ["u_admin"],
          groupPolicy: "allowlist",
          groupAllowFrom: ["-100888"],
        },
      });
      const sentCountBeforeBlockedGrp = sentMessages.length;
      env.emitEvent("permissions/approvalRequested", {
        id: "apr_grp_block",
        sessionId: grpTurn.sessionId,
        toolName: "shell",
        summary: "Should not reach removed group",
        riskLevel: "high",
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(sentMessages.length, sentCountBeforeBlockedGrp, "removed group must not receive approval prompt");
      env.emitEvent("sessions/turnCompleted", {
        sessionId: grpTurn.sessionId,
        turnId: grpTurn.turnId,
        status: "completed",
      });
      const grpInbound = await grpTurnPromise;
      assert.equal(grpInbound.accepted, true);

      // DM user later removed from allowFrom must NOT receive approval prompts on their old DM binding!
      const dmTurnPromise = runtime.handleInbound(
        {
          channelId: grpSaved.channel.id,
          peerId: "dm_chat_u_admin",
          senderId: "u_admin",
          isGroup: false,
          text: "hello dm",
        },
        { immediate: true },
      );
      await new Promise((r) => setTimeout(r, 20));
      const dmTurn = env.startedTurns[env.startedTurns.length - 1];
      assert.ok(dmTurn !== undefined);
      env.emitEvent("sessions/turnCompleted", {
        sessionId: dmTurn.sessionId,
        turnId: dmTurn.turnId,
        status: "completed",
      });
      const dmInbound = await dmTurnPromise;
      assert.equal(dmInbound.accepted, true);
      await upsert({
        id: grpSaved.channel.id,
        name: "TG Group Approval",
        platform: "telegram",
        enabled: true,
        permissionMode: "ask",
        accessPolicy: {
          dmPolicy: "allowlist",
          allowFrom: ["other_admin"],
          groupPolicy: "allowlist",
          groupAllowFrom: ["-100888"],
        },
      });
      const sentCountBeforeRevokedDm = sentMessages.length;
      env.emitEvent("permissions/approvalRequested", {
        id: "apr_dm_revoked",
        sessionId: dmTurn.sessionId,
        toolName: "shell",
        summary: "Secret command",
        command: "cat .env",
        riskLevel: "high",
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(sentMessages.length, sentCountBeforeRevokedDm, "revoked DM user must not receive approval details");

      // 5. Simulate uninstall purge (`DROP TABLE ext_channels__*` + `DELETE FROM storage_migration WHERE plugin='ext.channels'`) & clean re-mount!
      runtime.dispose();
      db.exec(
        "DROP TABLE ext_channels__receipt; DROP TABLE ext_channels__inbox; DROP TABLE ext_channels__pairing; DROP TABLE ext_channels__binding; DROP TABLE ext_channels__config;",
      );
      db.prepare("DELETE FROM storage_migration WHERE plugin = ?").run("ext.channels");
      const remounted = mountChannelsRuntime(env.ctx, { disableAutoPoll: true });
      remounted.dispose();

      // Also verify `ImApprovalRelay` supports Chinese verbs (`允许`/`拒绝`), rejects `open` DM policy without allowlist,
      // and rejects unmentioned group approvals!
      const relay = new ImApprovalRelay();
      const pending = relay.register({ approvalId: "apr_zh", channelId: "c1", peerId: "u1", title: "Run build" });
      const openRejected = relay.consumeReply({
        channelId: "c1",
        peerId: "u1",
        senderId: "stranger",
        isGroup: false,
        text: `允许 ${pending.shortCode}`,
        policy: { ...DEFAULT_ACCESS_POLICY, dmPolicy: "open", allowFrom: [] },
      });
      assert.equal(openRejected.matched && !openRejected.authorized && openRejected.silent, true);

      const unmentionedGroupRejected = relay.consumeReply({
        channelId: "c1",
        peerId: "u1",
        senderId: "owner",
        isGroup: true,
        groupId: "g1",
        mentionedBot: false,
        text: `允许 ${pending.shortCode}`,
        policy: { dmPolicy: "allowlist", allowFrom: ["owner"], groupPolicy: "mention_only", groupAllowFrom: ["g1"] },
      });
      assert.equal(unmentionedGroupRejected.matched && !unmentionedGroupRejected.authorized, true);

      const zhOk = relay.consumeReply({
        channelId: "c1",
        peerId: "u1",
        senderId: "owner",
        isGroup: false,
        text: `允许 ${pending.shortCode}`,
        policy: { ...DEFAULT_ACCESS_POLICY, allowFrom: ["owner"] },
      });
      assert.equal(zhOk.matched && zhOk.authorized && zhOk.decision === "allow", true);
    } finally {
      db.close();
      rmSync(env.workspaceDir, { recursive: true, force: true });
    }
  });

  it("F-P1-57: surrogate-safe chunking across platforms, 429/5xx Retry-After backoff, and WeChat iLink control-plane contextToken", async () => {
    // 1. Surrogate-safe chunking never splits UTF-16 surrogate pairs on Telegram(4096)/Discord(2000) and all 6 platforms.
    const emojiStr = `${"a".repeat(1999)}🚀${"b".repeat(500)}`;
    const discordReq = buildOutboundRequest(
      {
        id: "ch_d",
        name: "Discord",
        platform: "discord",
        enabled: true,
        credentialId: "crd_1",
        appId: "",
        baseUrl: "https://discord.com/api/v10",
        accessPolicy: DEFAULT_ACCESS_POLICY,
        permissionMode: "workspace_auto",
        projectId: null,
        updatedAt: 1,
      },
      "tok",
      { peerId: "123", text: emojiStr },
    );
    const discordPayload = JSON.parse(discordReq.body ?? "{}") as { content: string };
    assert.equal(discordPayload.content.isWellFormed(), true, "Discord boundary must never tear surrogate pair");
    assert.ok(discordPayload.content.length <= PLATFORM_MAX_MESSAGE_CHARS.discord);

    const tgEmojiStr = `${"a".repeat(4095)}🚀${"b".repeat(500)}`;
    const tgReq = buildOutboundRequest(
      {
        id: "ch_t",
        name: "Telegram",
        platform: "telegram",
        enabled: true,
        credentialId: "crd_1",
        appId: "",
        baseUrl: "https://api.telegram.org",
        accessPolicy: DEFAULT_ACCESS_POLICY,
        permissionMode: "workspace_auto",
        projectId: null,
        updatedAt: 1,
      },
      "tok",
      { peerId: "123", text: tgEmojiStr },
    );
    const tgPayload = JSON.parse(tgReq.body ?? "{}") as { text: string };
    assert.equal(tgPayload.text.isWellFormed(), true, "Telegram boundary must never tear surrogate pair");
    assert.ok(tgPayload.text.length <= PLATFORM_MAX_MESSAGE_CHARS.telegram);

    for (const platform of ["feishu", "wechat", "dingtalk", "telegram", "discord", "qq"] as const) {
      const limit = PLATFORM_MAX_MESSAGE_CHARS[platform];
      const longText = `${"x".repeat(limit - 1)}🚀${"y".repeat(limit + 20)}`;
      const chunks = splitPlatformMessage(platform, longText);
      assert.ok(chunks.length >= 2, `expected multi-chunk split for ${platform}`);
      assert.equal(chunks.join(""), longText, `chunks must reconstruct original text losslessly for ${platform}`);
      for (const ch of chunks) {
        assert.equal(ch.isWellFormed(), true, `chunk must be UTF-16 well-formed for ${platform}`);
        assert.ok(ch.length <= limit, `chunk exceeded ${limit} for ${platform}`);
      }
    }

    // 2. sendImMessage retries 429 (honoring Retry-After) & 503 and delivers multi-chunk replies in order!
    const sentTexts: string[] = [];
    let attempt = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      attempt += 1;
      if (attempt === 1) {
        return new Response(JSON.stringify({ ok: false, parameters: { retry_after: 0.01 } }), {
          status: 429,
          headers: { "Retry-After": "0" },
        });
      }
      if (attempt === 2) {
        return new Response("Service Unavailable", { status: 503 });
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
      sentTexts.push(parsed.text ?? "");
      return new Response(JSON.stringify({ ok: true, result: { message_id: attempt } }), { status: 200 });
    };
    const sendRes = await sendImMessage(
      {
        id: "ch_tg",
        name: "TG",
        platform: "telegram",
        enabled: true,
        credentialId: "crd_1",
        appId: "",
        baseUrl: "https://api.telegram.org",
        accessPolicy: DEFAULT_ACCESS_POLICY,
        permissionMode: "workspace_auto",
        projectId: null,
        updatedAt: 1,
      },
      "123:secret",
      { peerId: "42", text: tgEmojiStr },
      { fetchFn: mockFetch, skipDnsCheck: true, retryBaseDelayMs: 5, maxSendRetries: 3 },
    );
    assert.equal(sendRes.ok, true);
    assert.equal(sentTexts.length, 2, "expected 2 chunks delivered after 429 + 503 retries");
    assert.equal(sentTexts.join(""), tgEmojiStr);

    // 3. WeChat iLink control-plane calls (pairing, approval broadcast, approval confirmation, unauthorized rejection)
    //    ALL forward `context_token` in outbound JSON!
    const db = new DatabaseSync(":memory:");
    const env = createTestHostContext(db);
    const wechatBodies: Array<Record<string, unknown>> = [];
    try {
      const runtime = mountChannelsRuntime(env.ctx, {
        disableAutoPoll: true,
        coalesceDelayMs: 0,
        network: {
          skipDnsCheck: true,
          retryBaseDelayMs: 1,
          fetchFn: async (_url, init) => {
            wechatBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
            return new Response(JSON.stringify({ ret: 0, errcode: 0, message_id: "wx_1" }), { status: 200 });
          },
        },
      });
      const upsert = env.rpcMethods.get("ext/channels/upsert");
      assert.ok(upsert !== undefined);
      const created = (await upsert({
        name: "WeChat iLink",
        platform: "wechat",
        enabled: true,
        secretToken: "wx_bot_secret_token",
        accessPolicy: { dmPolicy: "pairing", allowFrom: ["owner_wx"], groupPolicy: "disabled", groupAllowFrom: [] },
        permissionMode: "workspace_auto",
      })) as { channel: ChannelConfigRecord };

      // 3a. Pairing reply forwards contextToken!
      const pairRes = await runtime.handleInbound({
        channelId: created.channel.id,
        peerId: "stranger_wx",
        senderId: "stranger_wx",
        isGroup: false,
        text: "hello",
        contextToken: "ctx_tok_pairing_1",
      });
      assert.equal(pairRes.accepted, false);
      assert.equal((wechatBodies.at(-1)?.msg as { context_token?: string })?.context_token, "ctx_tok_pairing_1");

      // 3b. Owner inbound message creates bound session & caches contextToken; approval broadcast uses it!
      const ownerIn = await runtime.handleInbound(
        {
          channelId: created.channel.id,
          peerId: "owner_wx",
          senderId: "owner_wx",
          isGroup: false,
          text: "run deploy",
          contextToken: "ctx_tok_owner_2",
        },
        { immediate: true },
      );
      assert.equal(ownerIn.accepted, true);
      assert.ok(ownerIn.sessionId !== undefined);

      env.emitEvent("permissions/approvalRequested", {
        id: "apr_wx_1",
        sessionId: ownerIn.sessionId,
        turnId: "trn_1",
        toolName: "shell",
        summary: "Run deploy",
        riskLevel: "high",
        reason: "Needs approval",
      });
      await eventually(() => wechatBodies.length >= 2);
      assert.equal((wechatBodies.at(-1)?.msg as { context_token?: string })?.context_token, "ctx_tok_owner_2");

      // 3c. Invalid approval code rejection reply forwards contextToken!
      await runtime.handleInbound({
        channelId: created.channel.id,
        peerId: "owner_wx",
        senderId: "owner_wx",
        isGroup: false,
        text: "/approve BADCODE1",
        contextToken: "ctx_tok_reject_3",
      });
      assert.equal((wechatBodies.at(-1)?.msg as { context_token?: string })?.context_token, "ctx_tok_reject_3");

      // 3d. Valid approval confirmation reply forwards contextToken!
      const pendingCode = runtime.relay.listPending()[0]?.shortCode;
      assert.ok(pendingCode !== undefined);
      await runtime.handleInbound({
        channelId: created.channel.id,
        peerId: "owner_wx",
        senderId: "owner_wx",
        isGroup: false,
        text: `/approve ${pendingCode}`,
        contextToken: "ctx_tok_approve_4",
      });
      assert.equal((wechatBodies.at(-1)?.msg as { context_token?: string })?.context_token, "ctx_tok_approve_4");
      runtime.dispose();
    } finally {
      db.close();
      rmSync(env.workspaceDir, { recursive: true, force: true });
    }
  });
});
