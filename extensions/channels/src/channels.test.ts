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
  scrubChannelSecret,
  sendImMessage,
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
  MediaCoalescer,
} from "./policy.ts";

function createTestHostContext(db: DatabaseSync): {
  ctx: SokamiHostContext;
  rpcMethods: Map<string, (params: unknown) => unknown>;
  emitEvent: (event: string, ...args: unknown[]) => void;
  createdSessions: Array<{ id: string; projectId: string | null; modelId: string }>;
  pinnedModes: Array<{ sessionId: string; mode: string }>;
  startedTurns: Array<{ sessionId: string; turnId: string; text: string }>;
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
  const startedTurns: Array<{ sessionId: string; turnId: string; text: string }> = [];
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
        startedTurns.push({ sessionId, turnId, text: input.text });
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

  it("runs real end-to-end inbound routing -> session turn -> reply, bidirectional approval relay, Telegram polling, and clean ext.channels migration purge", async () => {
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
      assert.equal(migRow?.version, 3);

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

      // 4. Test MediaCoalescer burst merging
      const flushed: Array<{ key: string; text: string; att: readonly string[] }> = [];
      const coalescer = new MediaCoalescer({
        delayMs: 20,
        maxWaitMs: 60,
        onFlush: (key, text, att) => flushed.push({ key, text, att }),
      });
      coalescer.push("c1:u1", { text: "Part 1", attachments: ["a.png"], receivedAt: Date.now() });
      coalescer.push("c1:u1", { text: "Part 2", attachments: ["b.png"], receivedAt: Date.now() + 5 });
      await new Promise((r) => setTimeout(r, 50));
      coalescer.dispose();
      assert.equal(flushed.length, 1);
      assert.equal(flushed[0]?.text, "Part 1\nPart 2");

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
      db.exec("DROP TABLE ext_channels__pairing; DROP TABLE ext_channels__binding; DROP TABLE ext_channels__config;");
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
});
