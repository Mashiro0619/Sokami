// Host entry of `@sokami/ext-channels`: SQLite persistence, encrypted credential storage,
// live Telegram long-polling + inbound RPC routing to `ctx.sessions`, and bidirectional `ImApprovalRelay`.

import { newId, SokamiError } from "@sokami/contracts";
import { defineHostPlugin, type SokamiHostContext, type SokamiPendingApproval } from "@sokami/plugin-sdk/host";
import { resolveGlobalProxyFromSettings } from "@sokami/safe-net";
import { z } from "zod";
import {
  type ChannelConfigRecord,
  type ChannelPermissionMode,
  type ChannelPlatform,
  ChannelTokenCache,
  type DriverNetworkOptions,
  defaultBaseUrlForPlatform,
  ImApprovalRelay,
  type NormalizedInboundMessage,
  scrubChannelSecret,
  sendImMessage,
  TelegramPoller,
  validateChannelBaseUrl,
  verifyDingTalkSignature,
} from "./drivers.ts";
import { createChannelInbox, INBOX_MIGRATION, type InboundResult, sourceKey } from "./inbox.ts";
import {
  type ChannelAccessPolicy,
  DEFAULT_ACCESS_POLICY,
  evaluateAccessPolicy,
  extractSafeMediaDirectives,
  generatePairingCode,
} from "./policy.ts";

export const CHANNELS_MIGRATIONS = [
  {
    version: 1,
    sql: `
      CREATE TABLE ext_channels__config (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        platform TEXT NOT NULL CHECK (platform IN ('feishu', 'wechat', 'dingtalk', 'telegram', 'discord', 'qq')),
        enabled INTEGER NOT NULL DEFAULT 0,
        credential_id TEXT,
        app_id TEXT NOT NULL DEFAULT '',
        base_url TEXT NOT NULL DEFAULT '',
        access_policy_json TEXT NOT NULL,
        permission_mode TEXT NOT NULL DEFAULT 'workspace_auto' CHECK (permission_mode IN ('plan', 'ask', 'workspace_auto', 'auto_review')),
        project_id TEXT,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE ext_channels__binding (
        channel_id TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        is_group INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (channel_id, peer_id),
        FOREIGN KEY (channel_id) REFERENCES ext_channels__config(id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX idx_ext_channels_binding_session ON ext_channels__binding (session_id);

      CREATE TABLE ext_channels__pairing (
        code TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        FOREIGN KEY (channel_id) REFERENCES ext_channels__config(id) ON DELETE CASCADE
      ) STRICT;
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE ext_channels__config ADD COLUMN telegram_offset INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 3,
    sql: `
      ALTER TABLE ext_channels__binding ADD COLUMN last_sender_id TEXT NOT NULL DEFAULT '';
    `,
  },
  INBOX_MIGRATION,
];

const platformSchema = z.enum(["feishu", "wechat", "dingtalk", "telegram", "discord", "qq"]);
const permissionModeSchema = z.enum(["plan", "ask", "workspace_auto", "auto_review"]);
const accessPolicySchema = z.strictObject({
  dmPolicy: z.enum(["allowlist", "pairing", "open"]).default("allowlist"),
  allowFrom: z.array(z.string().min(1).max(160)).max(200).default([]),
  groupPolicy: z.enum(["disabled", "mention_only", "allowlist"]).default("disabled"),
  groupAllowFrom: z.array(z.string().min(1).max(160)).max(200).default([]),
});

interface ConfigRow {
  id: string;
  name: string;
  platform: ChannelPlatform;
  enabled: number;
  credential_id: string | null;
  app_id: string;
  base_url: string;
  access_policy_json: string;
  permission_mode: ChannelPermissionMode;
  project_id: string | null;
  updated_at: number;
}

interface BindingRow {
  channel_id: string;
  peer_id: string;
  session_id: string;
  is_group: number;
  last_sender_id: string;
  updated_at: number;
}

function rowToConfig(row: ConfigRow): ChannelConfigRecord {
  let accessPolicy = DEFAULT_ACCESS_POLICY;
  try {
    const parsed = accessPolicySchema.safeParse(JSON.parse(row.access_policy_json));
    if (parsed.success) accessPolicy = parsed.data;
  } catch {
    // fallback to fail-closed default
  }
  const permissionMode: ChannelPermissionMode =
    row.permission_mode === "plan" ||
    row.permission_mode === "ask" ||
    row.permission_mode === "workspace_auto" ||
    row.permission_mode === "auto_review"
      ? row.permission_mode
      : "workspace_auto";
  return {
    id: row.id,
    name: row.name,
    platform: row.platform,
    enabled: row.enabled === 1,
    credentialId: row.credential_id,
    appId: row.app_id,
    baseUrl: row.base_url || defaultBaseUrlForPlatform(row.platform),
    accessPolicy,
    permissionMode,
    projectId: row.project_id,
    updatedAt: row.updated_at,
  };
}

function resolveDefaultModelConfig(ctx: SokamiHostContext): {
  readonly modelId: string;
  readonly protocol: string | null;
  readonly reasoning: string;
} {
  const configured = ctx.settings.get("models.defaultModel");
  const protocolRaw = ctx.settings.get("models.defaultProtocol");
  const reasoningRaw = ctx.settings.get("models.defaultReasoning");
  const protocol = typeof protocolRaw === "string" && protocolRaw !== "" ? protocolRaw : null;
  const reasoning = typeof reasoningRaw === "string" && reasoningRaw !== "" ? reasoningRaw : "off";

  if (typeof configured === "string" && configured !== "") {
    if (ctx.models === undefined || ctx.models.getModel(configured) !== undefined) {
      return { modelId: configured, protocol, reasoning };
    }
  }
  if (ctx.models !== undefined) {
    for (const provider of ctx.models.listProviders()) {
      const first = provider.models[0];
      if (first !== undefined) {
        return { modelId: first.id, protocol: null, reasoning };
      }
    }
  }
  throw new SokamiError("channels.no_model", "No model is configured in Sokami to handle IM channel messages.");
}

export interface ChannelRuntimeOptions {
  readonly network?: DriverNetworkOptions;
  readonly coalesceDelayMs?: number;
  readonly turnTimeoutMs?: number;
  readonly disableAutoPoll?: boolean;
}

const DEFAULT_TURN_TIMEOUT_MS = 10 * 60_000;

/** Mounts the complete `@sokami/ext-channels` Host runtime onto `ctx` (exported for end-to-end integration tests). */
export function mountChannelsRuntime(
  ctx: SokamiHostContext,
  options: ChannelRuntimeOptions = {},
): {
  readonly handleInbound: (
    msg: NormalizedInboundMessage,
    opts?: { readonly immediate?: boolean },
  ) => Promise<InboundResult>;
  readonly relay: ImApprovalRelay;
  readonly dispose: () => void;
} {
  // Always use the `ext.<id>` migration namespace so `storage.purgeExternalPlugin("channels")` removes it cleanly!
  ctx.storage.migrate("ext.channels", CHANNELS_MIGRATIONS);
  const transaction = ctx.storage.transaction?.bind(ctx.storage);
  if (!transaction)
    throw new SokamiError("channels.no_transaction", "Channel configuration requires SQLite transactions.");

  const stmtList = ctx.storage.prepare("SELECT * FROM ext_channels__config ORDER BY updated_at DESC");
  const stmtGet = ctx.storage.prepare("SELECT * FROM ext_channels__config WHERE id = ?");
  const stmtUpsert = ctx.storage.prepare(
    `INSERT INTO ext_channels__config
      (id, name, platform, enabled, credential_id, app_id, base_url, access_policy_json, permission_mode, project_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       platform = excluded.platform,
       enabled = excluded.enabled,
       credential_id = excluded.credential_id,
       app_id = excluded.app_id,
       base_url = excluded.base_url,
       access_policy_json = excluded.access_policy_json,
       permission_mode = excluded.permission_mode,
       project_id = excluded.project_id,
       updated_at = excluded.updated_at`,
  );
  const stmtDelete = ctx.storage.prepare("DELETE FROM ext_channels__config WHERE id = ?");
  const stmtGetBinding = ctx.storage.prepare(
    "SELECT * FROM ext_channels__binding WHERE channel_id = ? AND peer_id = ?",
  );
  const stmtGetBindingBySession = ctx.storage.prepare(
    "SELECT * FROM ext_channels__binding WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1",
  );
  const stmtUpsertBinding = ctx.storage.prepare(
    `INSERT INTO ext_channels__binding (channel_id, peer_id, session_id, is_group, last_sender_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel_id, peer_id) DO UPDATE SET
       session_id = excluded.session_id,
       is_group = excluded.is_group,
       last_sender_id = excluded.last_sender_id,
       updated_at = excluded.updated_at`,
  );
  const stmtDeleteBindingBySession = ctx.storage.prepare("DELETE FROM ext_channels__binding WHERE session_id = ?");
  const stmtListBindings = ctx.storage.prepare("SELECT * FROM ext_channels__binding ORDER BY updated_at DESC");
  const stmtInsertPairing = ctx.storage.prepare(
    `INSERT OR REPLACE INTO ext_channels__pairing (code, channel_id, sender_id, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const stmtGetPairing = ctx.storage.prepare("SELECT * FROM ext_channels__pairing WHERE code = ?");
  const stmtDeletePairing = ctx.storage.prepare("DELETE FROM ext_channels__pairing WHERE code = ?");
  const stmtGetTelegramOffset = ctx.storage.prepare("SELECT telegram_offset FROM ext_channels__config WHERE id = ?");
  const stmtSetTelegramOffset = ctx.storage.prepare("UPDATE ext_channels__config SET telegram_offset = ? WHERE id = ?");

  const tokenCache = options.network?.tokenCache ?? new ChannelTokenCache();
  const netOpts: DriverNetworkOptions = {
    getProxy: () => resolveGlobalProxyFromSettings(ctx.settings),
    ...options.network,
    tokenCache,
  };
  const relay = new ImApprovalRelay();
  const pollers = new Map<string, TelegramPoller>();
  let disposed = false;
  const readConfig = (id: string) => {
    const row = stmtGet.get(id) as unknown as ConfigRow | undefined;
    return row ? rowToConfig(row) : undefined;
  };
  const listAll = (): ChannelConfigRecord[] =>
    (stmtList.all() as unknown as ConfigRow[]).map((row) => ({ ...rowToConfig(row), inbox: inbox.stats(row.id) }));
  let queued = false;
  const notify = () => {
    if (disposed || queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!disposed) ctx.rpc.notify("ext/channels/updated", { channels: listAll() });
    });
  };

  const getTokenForChannel = async (cfg: ChannelConfigRecord): Promise<string> => {
    if (cfg.credentialId === null || ctx.credentials === undefined) {
      throw new SokamiError("channels.missing_secret", "Channel token is not configured.");
    }
    return ctx.credentials.get(cfg.credentialId);
  };

  const sendReplySafe = async (
    cfg: ChannelConfigRecord,
    peerId: string,
    text: string,
    extras?: { readonly isGroup?: boolean; readonly replyToMessageId?: string; readonly contextToken?: string },
  ): Promise<boolean> => {
    if (text.trim() === "" || disposed || !cfg.enabled) return false;
    try {
      const token = await getTokenForChannel(cfg);
      if (disposed || readConfig(cfg.id)?.updatedAt !== cfg.updatedAt) return false;
      const res = await sendImMessage(
        cfg,
        token,
        {
          peerId,
          text,
          ...(extras?.isGroup !== undefined ? { isGroup: extras.isGroup } : {}),
          ...(extras?.replyToMessageId !== undefined ? { replyToMessageId: extras.replyToMessageId } : {}),
          ...(extras?.contextToken !== undefined ? { contextToken: extras.contextToken } : {}),
        },
        netOpts,
      );
      if (!res.ok) {
        ctx.logger.warn("ext-channels outbound delivery failed", {
          channelId: cfg.id,
          platform: cfg.platform,
          error: res.error,
        });
      }
      return res.ok;
    } catch (error) {
      ctx.logger.warn("ext-channels outbound delivery error", {
        channelId: cfg.id,
        platform: cfg.platform,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };

  const resolveOrCreateBoundSession = (
    cfg: ChannelConfigRecord,
    peerId: string,
    senderId: string,
    isGroup: boolean,
  ): string | undefined => {
    const existing = stmtGetBinding.get(cfg.id, peerId) as unknown as BindingRow | undefined;
    const bound = existing ? ctx.sessions.getSummary(existing.session_id) : undefined;
    if (
      existing &&
      bound &&
      existing.is_group === Number(isGroup) &&
      (bound.projectId ?? null) === cfg.projectId &&
      (!ctx.permissions.getMode || ctx.permissions.getMode(existing.session_id) === cfg.permissionMode)
    ) {
      if (ctx.sessions.isRunning?.(existing.session_id)) return undefined;
      stmtUpsertBinding.run(cfg.id, peerId, existing.session_id, isGroup ? 1 : 0, senderId, Date.now());
      return existing.session_id;
    }
    if (ctx.sessions.create === undefined || !ctx.permissions.initSessionMode) {
      throw new SokamiError("channels.sessions_unavailable", "Host sessions.create API is unavailable.");
    }
    const { modelId, protocol, reasoning } = resolveDefaultModelConfig(ctx);
    const created = ctx.sessions.create({
      projectId: cfg.projectId,
      modelId,
      protocol,
      reasoning,
    });
    // Explicitly enforce the channel's configured permission mode (never implicit full_access).
    ctx.permissions.initSessionMode(created.id, cfg.permissionMode, { override: true });
    stmtUpsertBinding.run(cfg.id, peerId, created.id, isGroup ? 1 : 0, senderId, Date.now());
    return created.id;
  };

  const inbox = createChannelInbox(ctx, {
    delay: options.coalesceDelayMs ?? 1500,
    timeout: options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
    config: readConfig,
    notify,
    bind: resolveOrCreateBoundSession,
    reply: async (cfg, batch, contextToken) => {
      const { session_id: sessionId, turn_id: turnId } = batch;
      const extras = {
        isGroup: batch.is_group === 1,
        ...(batch.message_id !== null ? { replyToMessageId: batch.message_id } : {}),
        ...(contextToken !== undefined ? { contextToken } : {}),
      };
      if (!sessionId || !turnId)
        return sendReplySafe(
          cfg,
          batch.peer_id,
          "Sokami could not start the task. Check the channel configuration.",
          extras,
        );
      const transcript = ctx.sessions.transcript?.(sessionId) ?? [];
      const assistant = transcript.findLast((entry) => entry.turnId === turnId && entry.role === "assistant");
      const replyText =
        batch.state === "failed"
          ? "Sokami could not complete the task. Check the session for details."
          : assistant?.text || "(Completed with no text output.)";

      const workspaceRoot = ctx.sessions.resolveCwd?.(sessionId) ?? "";
      const filtered =
        workspaceRoot !== ""
          ? await extractSafeMediaDirectives(replyText, workspaceRoot)
          : { cleanedText: replyText, media: [], rejected: [] };
      if (filtered.rejected.length > 0) {
        ctx.logger.warn("ext-channels stripped unsafe MEDIA directives", {
          channelId: cfg.id,
          sessionId,
          rejectedCount: filtered.rejected.length,
        });
      }
      const finalReply =
        filtered.cleanedText !== ""
          ? filtered.cleanedText
          : filtered.media.length > 0
            ? `Prepared ${filtered.media.length} file(s) inside workspace.`
            : "(No output)";

      return sendReplySafe(cfg, batch.peer_id, finalReply, extras);
    },
  });

  const latestContextTokens = new Map<string, string>();
  const rememberContextToken = (channelId: string, peerId: string, contextToken?: string): void => {
    const trimmed = contextToken?.trim();
    if (trimmed === undefined || trimmed === "") return;
    const mapKey = `${channelId}:${peerId}`;
    latestContextTokens.delete(mapKey);
    latestContextTokens.set(mapKey, trimmed);
    if (latestContextTokens.size > 2048) {
      const oldest = latestContextTokens.keys().next().value;
      if (oldest !== undefined) latestContextTokens.delete(oldest);
    }
  };
  const clearContextTokensForChannel = (channelId: string): void => {
    const prefix = `${channelId}:`;
    for (const key of latestContextTokens.keys()) {
      if (key.startsWith(prefix)) latestContextTokens.delete(key);
    }
  };

  const handleInbound = async (
    msg: NormalizedInboundMessage,
    opts?: { readonly immediate?: boolean },
  ): Promise<InboundResult> => {
    const cfgRow = stmtGet.get(msg.channelId) as unknown as ConfigRow | undefined;
    if (cfgRow === undefined) {
      throw new SokamiError("channels.not_found", `Channel "${msg.channelId}" not found.`);
    }
    const cfg = rowToConfig(cfgRow);
    if (!cfg.enabled) {
      return { accepted: false, reason: "Channel is disabled." };
    }
    rememberContextToken(cfg.id, msg.peerId, msg.contextToken);

    const key = sourceKey(cfg, msg);
    const duplicate = inbox.duplicate(key);
    if (duplicate) return duplicate;
    const control = (result: InboundResult) => inbox.remember(key, cfg.id, result);

    // 1. Check whether this inbound message is a mobile approval reply (`/approve <code>`, `允许 <code>`, etc.).
    const approvalMatch = relay.consumeReply({
      channelId: cfg.id,
      peerId: msg.peerId,
      senderId: msg.senderId,
      isGroup: msg.isGroup,
      ...(msg.groupId !== undefined ? { groupId: msg.groupId } : {}),
      ...(msg.mentionedBot !== undefined ? { mentionedBot: msg.mentionedBot } : {}),
      text: msg.text,
      policy: cfg.accessPolicy,
    });
    if (approvalMatch.matched) {
      if (!approvalMatch.authorized) {
        if (!approvalMatch.silent) {
          await sendReplySafe(cfg, msg.peerId, `Approval rejected: ${approvalMatch.reason}`, {
            isGroup: msg.isGroup,
            ...(msg.messageId !== undefined ? { replyToMessageId: msg.messageId } : {}),
            ...(msg.contextToken !== undefined ? { contextToken: msg.contextToken } : {}),
          });
        }
        return control({ accepted: false, reason: approvalMatch.reason });
      }
      if (ctx.permissions.respondApproval === undefined) {
        return control({ accepted: false, reason: "Host permissions.respondApproval API is unavailable." });
      }
      try {
        ctx.permissions.respondApproval(
          {
            approvalId: approvalMatch.approvalId,
            decision: approvalMatch.decision === "allow" ? "allow_once" : "deny",
            reason: `Resolved via ${cfg.platform} channel "${cfg.name}" by ${msg.senderId}`,
          },
          { origin: "remote" },
        );
      } catch (err) {
        const msgText = err instanceof Error ? err.message : String(err);
        ctx.logger.warn("failed to submit channel approval decision", {
          channelId: cfg.id,
          approvalId: approvalMatch.approvalId,
          error: msgText,
        });
        await sendReplySafe(cfg, msg.peerId, `Approval ${approvalMatch.shortCode} could not be applied: ${msgText}`, {
          isGroup: msg.isGroup,
          ...(msg.messageId !== undefined ? { replyToMessageId: msg.messageId } : {}),
          ...(msg.contextToken !== undefined ? { contextToken: msg.contextToken } : {}),
        });
        return control({ accepted: false, reason: msgText });
      }
      const resolved = control({ accepted: true, reason: "approval_resolved", approvalResolved: true });
      await sendReplySafe(
        cfg,
        msg.peerId,
        approvalMatch.decision === "allow"
          ? `Approved ${approvalMatch.shortCode} (once).`
          : `Denied ${approvalMatch.shortCode}.`,
        {
          isGroup: msg.isGroup,
          ...(msg.messageId !== undefined ? { replyToMessageId: msg.messageId } : {}),
          ...(msg.contextToken !== undefined ? { contextToken: msg.contextToken } : {}),
        },
      );
      return resolved;
    }

    // 2. Enforce strict fail-closed access policy (allowlist / 6-digit pairing / group mention).
    const access = evaluateAccessPolicy(cfg.accessPolicy, {
      isGroup: msg.isGroup,
      senderId: msg.senderId,
      ...(msg.groupId !== undefined ? { groupId: msg.groupId } : {}),
      ...(msg.mentionedBot !== undefined ? { mentionedBot: msg.mentionedBot } : {}),
    });
    if (!access.allowed) {
      if (access.requiresPairing === true) {
        const code = generatePairingCode();
        const now = Date.now();
        const receipt = transaction(() => {
          stmtInsertPairing.run(code, cfg.id, msg.senderId, now, now + 10 * 60_000);
          return control({ accepted: false, reason: access.reason, pairingCode: code });
        });
        await sendReplySafe(
          cfg,
          msg.peerId,
          `Sokami pairing required. Approve code ${code} in Sokami Desktop within 10 minutes.`,
          {
            isGroup: msg.isGroup,
            ...(msg.messageId !== undefined ? { replyToMessageId: msg.messageId } : {}),
            ...(msg.contextToken !== undefined ? { contextToken: msg.contextToken } : {}),
          },
        );
        return receipt;
      }
      return control({ accepted: false, reason: access.reason });
    }

    return inbox.accept(cfg, msg, key, opts?.immediate === true);
  };

  // Manage live Telegram long-polling loops per enabled channel.
  const pollerEpochs = new Map<string, number>();
  const bumpPollerEpoch = (channelId: string): number => {
    const next = (pollerEpochs.get(channelId) ?? 0) + 1;
    pollerEpochs.set(channelId, next);
    return next;
  };

  const stopPoller = (channelId: string): void => {
    bumpPollerEpoch(channelId);
    clearContextTokensForChannel(channelId);
    const existing = pollers.get(channelId);
    if (existing !== undefined) {
      existing.stop();
      pollers.delete(channelId);
    }
  };

  const syncPollerForChannel = async (cfg: ChannelConfigRecord): Promise<void> => {
    stopPoller(cfg.id);
    const epoch = pollerEpochs.get(cfg.id) ?? 0;
    if (disposed || options.disableAutoPoll === true || !cfg.enabled || cfg.platform !== "telegram") {
      return;
    }
    if (cfg.credentialId === null || ctx.credentials === undefined) return;
    let token: string;
    try {
      token = await ctx.credentials.get(cfg.credentialId);
    } catch {
      return;
    }
    if (disposed || token.trim() === "" || pollerEpochs.get(cfg.id) !== epoch) return;
    // Re-read current DB row after async credential lookup so a concurrent disable/delete never starts a zombie poller.
    const liveRow = stmtGet.get(cfg.id) as unknown as ConfigRow | undefined;
    if (liveRow === undefined) return;
    const liveCfg = rowToConfig(liveRow);
    if (!liveCfg.enabled || liveCfg.platform !== "telegram") return;
    const offsetRow = stmtGetTelegramOffset.get(cfg.id) as { telegram_offset?: number } | undefined;
    const initialOffset = typeof offsetRow?.telegram_offset === "number" ? offsetRow.telegram_offset : 0;
    const poller = new TelegramPoller(
      liveCfg,
      token.trim(),
      async (inbound) => {
        if (disposed || pollerEpochs.get(cfg.id) !== epoch) return;
        await handleInbound(inbound);
      },
      {
        initialOffset,
        onOffsetChange: (nextOffset, skipped) => {
          if (disposed || pollerEpochs.get(cfg.id) !== epoch) return;
          transaction(() => {
            if (skipped) inbox.skipped(liveCfg, nextOffset, skipped);
            stmtSetTelegramOffset.run(nextOffset, cfg.id);
          });
        },
        network: netOpts,
        onError: (err) => {
          ctx.logger.warn("ext-channels telegram poll error", {
            channelId: cfg.id,
            error: scrubChannelSecret(err, token),
          });
        },
      },
    );
    pollers.set(cfg.id, poller);
    poller.start();
  };

  // Subscribe to real Host turn completion & permission approval events!
  const unsubTurnCompleted = ctx.on?.("sessions/turnCompleted", (rawInfo: unknown) => {
    const info = rawInfo as { sessionId?: string; turnId?: string; status?: string } | undefined;
    if (info?.sessionId === undefined || info.turnId === undefined) return;
    inbox.complete(info.sessionId, info.turnId, info.status ?? "unknown");
  });

  const unsubSessionDeleted = ctx.on?.("sessions/deleted", (session: unknown) => {
    if (typeof session !== "string") return;
    stmtDeleteBindingBySession.run(session);
    relay.pruneForSession(session, new Set());
    inbox.deleted(session);
  });

  const unsubApprovalRequested = ctx.on?.("permissions/approvalRequested", (rawApproval: unknown) => {
    const approval = rawApproval as SokamiPendingApproval | undefined;
    if (approval?.id === undefined || approval.sessionId === undefined) return;
    const binding = stmtGetBindingBySession.get(approval.sessionId) as unknown as BindingRow | undefined;
    if (binding === undefined) return;
    const cfgRow = stmtGet.get(binding.channel_id) as unknown as ConfigRow | undefined;
    if (cfgRow === undefined) return;
    const cfg = rowToConfig(cfgRow);
    if (!cfg.enabled) return;
    // Fail closed: NEVER broadcast tool commands, file paths, or approval codes to untrusted `open` DMs,
    // `mention_only`/`disabled` groups, or channels with an empty `allowFrom` approver list.
    if (cfg.accessPolicy.allowFrom.length === 0) return;
    if (binding.is_group === 0) {
      if (cfg.accessPolicy.dmPolicy === "open") return;
      const dmSenderId = binding.last_sender_id || binding.peer_id;
      if (!cfg.accessPolicy.allowFrom.includes(dmSenderId)) return;
    } else {
      if (cfg.accessPolicy.groupPolicy !== "allowlist") return;
      const baseGroupId = binding.peer_id.split(":topic:")[0] ?? binding.peer_id;
      if (
        cfg.accessPolicy.groupAllowFrom.length === 0 ||
        (!cfg.accessPolicy.groupAllowFrom.includes(binding.peer_id) &&
          !cfg.accessPolicy.groupAllowFrom.includes(baseGroupId))
      ) {
        return;
      }
    }

    const record = relay.register({
      approvalId: approval.id,
      sessionId: approval.sessionId,
      channelId: cfg.id,
      peerId: binding.peer_id,
      title: approval.summary,
    });
    const detailLines = [
      `[Sokami Approval ${record.shortCode}] (${approval.riskLevel.toUpperCase()})`,
      `Tool: ${approval.toolName}`,
      `Summary: ${approval.summary}`,
      ...(approval.command !== undefined && approval.command !== ""
        ? [`Command: ${approval.command.slice(0, 240)}`]
        : []),
      ...(approval.paths !== undefined && approval.paths.length > 0
        ? [`Paths: ${approval.paths.slice(0, 4).join(", ")}`]
        : []),
      `Reply "/approve ${record.shortCode}" or "/deny ${record.shortCode}" to decide.`,
    ];
    const contextToken = latestContextTokens.get(`${cfg.id}:${binding.peer_id}`);
    void sendReplySafe(cfg, binding.peer_id, detailLines.join("\n"), {
      isGroup: binding.is_group === 1,
      ...(contextToken !== undefined ? { contextToken } : {}),
    });
  });

  const unsubPendingChanged = ctx.on?.("permissions/pendingChanged", (rawSessionId: unknown) => {
    if (typeof rawSessionId !== "string") return;
    const pending = ctx.permissions.listPending?.(rawSessionId);
    const activeIds = new Set((pending?.approvals ?? []).map((a) => a.id));
    relay.pruneForSession(rawSessionId, activeIds);
  });

  inbox.recover();
  // Start pollers for all already-enabled Telegram channels at boot.
  if (options.disableAutoPoll !== true) {
    for (const cfg of listAll()) {
      if (cfg.enabled && cfg.platform === "telegram") {
        void syncPollerForChannel(cfg);
      }
    }
  }

  const disposeList = ctx.rpc.method("ext/channels/list", {
    params: z.strictObject({}),
    handler: () => ({
      channels: listAll(),
      pollingIds: [...pollers.keys()],
    }),
  });

  const disposeInbox = ctx.rpc.method("ext/channels/inbox", {
    params: z.strictObject({ channelId: z.string().min(1).max(64) }),
    handler: ({ channelId }) => ({ receipts: inbox.list(channelId) }),
  });

  const deleteCredential = async (id: string) => {
    try {
      await ctx.credentials?.delete(id);
    } catch {
      ctx.logger.warn("Unused channel credential could not be removed", { id });
    }
  };

  const disposeUpsert = ctx.rpc.method("ext/channels/upsert", {
    params: z.strictObject({
      id: z.string().min(1).max(64).optional(),
      name: z.string().min(1).max(120),
      platform: platformSchema,
      enabled: z.boolean().default(false),
      appId: z.string().max(160).default(""),
      baseUrl: z.string().max(512).default(""),
      secretToken: z.string().max(2048).optional(),
      accessPolicy: accessPolicySchema.optional(),
      permissionMode: permissionModeSchema.optional(),
      projectId: z.string().nullable().optional(),
    }),
    handler: async (params) => {
      const normalizedBaseUrl = params.baseUrl.trim() || defaultBaseUrlForPlatform(params.platform);
      const urlCheck = validateChannelBaseUrl(normalizedBaseUrl);
      if (!urlCheck.ok) {
        throw new SokamiError("channels.invalid_base_url", urlCheck.reason ?? "Blocked channel base URL.");
      }

      const id = params.id ?? `chn_${newId("itm")}`;
      const existingRow = stmtGet.get(id) as unknown as ConfigRow | undefined;
      const existingCfg = existingRow !== undefined ? rowToConfig(existingRow) : undefined;
      let credentialId = existingRow?.credential_id ?? null;

      if (params.secretToken !== undefined && params.secretToken.trim() !== "") {
        if (ctx.credentials === undefined) {
          throw new SokamiError("channels.credentials_unavailable", "Encrypted credential store is unavailable.");
        }
        const credId = newId("crd");
        await ctx.credentials.set(credId, params.secretToken.trim());
        credentialId = credId;
      }

      const policy: ChannelAccessPolicy = params.accessPolicy ?? existingCfg?.accessPolicy ?? DEFAULT_ACCESS_POLICY;
      const permissionMode: ChannelPermissionMode =
        params.permissionMode ?? existingCfg?.permissionMode ?? "workspace_auto";
      const projectId = params.projectId !== undefined ? params.projectId : (existingCfg?.projectId ?? null);
      const generation = Math.max(Date.now(), (existingCfg?.updatedAt ?? 0) + 1);
      const rotated = credentialId !== existingCfg?.credentialId;
      const rebind =
        existingCfg &&
        (existingCfg.projectId !== projectId ||
          existingCfg.permissionMode !== permissionMode ||
          existingCfg.platform !== params.platform ||
          existingCfg.appId !== params.appId.trim() ||
          existingCfg.baseUrl !== normalizedBaseUrl ||
          rotated);
      let cleanup: () => void;
      try {
        cleanup = transaction(() => {
          if (readConfig(id)?.updatedAt !== existingCfg?.updatedAt)
            throw new SokamiError("channels.changed", "Channel was edited during save.");
          stmtUpsert.run(
            id,
            params.name.trim(),
            params.platform,
            params.enabled ? 1 : 0,
            credentialId,
            params.appId.trim(),
            normalizedBaseUrl,
            JSON.stringify(policy),
            permissionMode,
            projectId,
            generation,
          );
          if (rebind) {
            ctx.storage.prepare("DELETE FROM ext_channels__binding WHERE channel_id=?").run(id);
          }
          if (rebind || !params.enabled)
            ctx.storage.prepare("DELETE FROM ext_channels__pairing WHERE channel_id=?").run(id);
          if (params.platform === "telegram" && (existingCfg?.platform !== "telegram" || rotated))
            stmtSetTelegramOffset.run(0, id);
          return inbox.cancel(id);
        });
      } catch (error) {
        if (rotated && credentialId) await deleteCredential(credentialId);
        throw error;
      }
      cleanup();
      for (const pending of relay.listPending())
        if (pending.channelId === id) relay.pruneForSession(pending.sessionId, new Set());
      tokenCache.invalidateChannel(id);
      const saved = rowToConfig(stmtGet.get(id) as unknown as ConfigRow);
      notify();
      await syncPollerForChannel(saved);
      if (rotated && existingCfg?.credentialId) await deleteCredential(existingCfg.credentialId);
      return { channel: saved };
    },
  });

  const disposeDelete = ctx.rpc.method("ext/channels/delete", {
    params: z.strictObject({ id: z.string().min(1).max(64) }),
    handler: async ({ id }) => {
      const existing = readConfig(id);
      const cleanup = transaction(() => {
        const release = inbox.cancel(id);
        stmtDelete.run(id);
        return release;
      });
      stopPoller(id);
      cleanup();
      tokenCache.invalidateChannel(id);
      for (const pending of relay.listPending())
        if (pending.channelId === id) relay.pruneForSession(pending.sessionId, new Set());
      if (existing?.credentialId) await deleteCredential(existing.credentialId);
      notify();
      return { deleted: true };
    },
  });

  const disposeTest = ctx.rpc.method("ext/channels/test", {
    params: z.strictObject({
      id: z.string().min(1).max(64),
      peerId: z.string().min(1).max(160),
      text: z.string().min(1).max(1000).default("Sokami Channel Gateway connectivity test"),
      isGroup: z.boolean().optional(),
    }),
    handler: async ({ id, peerId, text, isGroup }) => {
      const row = stmtGet.get(id) as unknown as ConfigRow | undefined;
      if (row === undefined) throw new SokamiError("channels.not_found", `Channel "${id}" not found.`);
      const cfg = rowToConfig(row);
      const token = await getTokenForChannel(cfg);
      return sendImMessage(cfg, token, { peerId, text, ...(isGroup !== undefined ? { isGroup } : {}) }, netOpts);
    },
  });

  const disposeHandleInbound = ctx.rpc.method("ext/channels/handleInbound", {
    params: z.strictObject({
      channelId: z.string().min(1).max(64),
      peerId: z.string().min(1).max(160),
      senderId: z.string().min(1).max(160),
      isGroup: z.boolean().default(false),
      groupId: z.string().min(1).max(160).optional(),
      mentionedBot: z.boolean().optional(),
      text: z.string().min(1).max(16_000),
      messageId: z.string().trim().min(1).max(160),
      replyToMessageId: z.string().min(1).max(160).optional(),
      contextToken: z.string().max(512).optional(),
      immediate: z.boolean().default(false),
      dingtalkTimestamp: z.string().max(32).optional(),
      dingtalkSignature: z.string().max(256).optional(),
    }),
    handler: async (params) => {
      const cfgRow = stmtGet.get(params.channelId) as unknown as ConfigRow | undefined;
      if (cfgRow === undefined) {
        throw new SokamiError("channels.not_found", `Channel "${params.channelId}" not found.`);
      }
      const cfg = rowToConfig(cfgRow);
      if (cfg.platform === "dingtalk") {
        const secret = await getTokenForChannel(cfg);
        if (
          params.dingtalkTimestamp === undefined ||
          params.dingtalkSignature === undefined ||
          !verifyDingTalkSignature(params.dingtalkTimestamp, secret, params.dingtalkSignature)
        ) {
          throw new SokamiError("channels.invalid_signature", "Invalid or missing DingTalk webhook HMAC signature.");
        }
      }
      if (readConfig(cfg.id)?.updatedAt !== cfg.updatedAt)
        throw new SokamiError("channels.changed", "Channel configuration changed.");
      return handleInbound(
        {
          channelId: params.channelId,
          peerId: params.peerId,
          senderId: params.senderId,
          isGroup: params.isGroup,
          ...(params.groupId !== undefined ? { groupId: params.groupId } : {}),
          ...(params.mentionedBot !== undefined ? { mentionedBot: params.mentionedBot } : {}),
          text: params.text,
          messageId: params.messageId,
          ...(params.replyToMessageId !== undefined ? { replyToMessageId: params.replyToMessageId } : {}),
          ...(params.contextToken !== undefined ? { contextToken: params.contextToken } : {}),
        },
        { immediate: params.immediate },
      );
    },
  });

  const disposeBindings = ctx.rpc.method("ext/channels/bindings", {
    params: z.strictObject({}),
    handler: () => ({
      bindings: (stmtListBindings.all() as unknown as BindingRow[]).map((r) => ({
        channelId: r.channel_id,
        peerId: r.peer_id,
        sessionId: r.session_id,
        isGroup: r.is_group === 1,
        updatedAt: r.updated_at,
      })),
      pendingApprovals: relay.listPending(),
    }),
  });

  const disposeIssuePairing = ctx.rpc.method("ext/channels/issuePairing", {
    params: z.strictObject({
      channelId: z.string().min(1).max(64),
      senderId: z.string().min(1).max(160),
    }),
    handler: ({ channelId, senderId }) => {
      const code = generatePairingCode();
      const now = Date.now();
      stmtInsertPairing.run(code, channelId, senderId, now, now + 10 * 60_000);
      return { code, expiresAt: now + 10 * 60_000 };
    },
  });

  const disposeApprovePairing = ctx.rpc.method("ext/channels/approvePairing", {
    params: z.strictObject({ code: z.string().regex(/^\d{6}$/) }),
    handler: ({ code }) => {
      const pRow = stmtGetPairing.get(code) as
        | { code: string; channel_id: string; sender_id: string; expires_at: number }
        | undefined;
      if (pRow === undefined || Date.now() > pRow.expires_at) {
        stmtDeletePairing.run(code);
        throw new SokamiError("channels.pairing_expired", "Pairing code not found or expired.");
      }
      const cfgRow = stmtGet.get(pRow.channel_id) as unknown as ConfigRow | undefined;
      if (cfgRow === undefined) {
        stmtDeletePairing.run(code);
        throw new SokamiError("channels.not_found", "Target channel no longer exists.");
      }
      const cfg = rowToConfig(cfgRow);
      const allowFrom = Array.from(new Set([...cfg.accessPolicy.allowFrom, pRow.sender_id]));
      const nextPolicy: ChannelAccessPolicy = { ...cfg.accessPolicy, allowFrom };
      transaction(() => {
        ctx.storage
          .prepare("UPDATE ext_channels__config SET access_policy_json=? WHERE id=?")
          .run(JSON.stringify(nextPolicy), cfg.id);
        stmtDeletePairing.run(code);
      });
      notify();
      return { ok: true, channelId: cfg.id, senderId: pRow.sender_id };
    },
  });

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const poller of pollers.values()) poller.stop();
    pollers.clear();
    latestContextTokens.clear();
    inbox.dispose();
    disposeInbox?.();
    unsubTurnCompleted?.();
    unsubSessionDeleted?.();
    unsubApprovalRequested?.();
    unsubPendingChanged?.();
    disposeList?.();
    disposeUpsert?.();
    disposeDelete?.();
    disposeTest?.();
    disposeHandleInbound?.();
    disposeBindings?.();
    disposeIssuePairing?.();
    disposeApprovePairing?.();
  };

  ctx.effect(() => dispose);
  return { handleInbound, relay, dispose };
}

export const plugin = defineHostPlugin({
  name: "ext-channels",
  inject: ["storage", "rpc", "sessions", "permissions", "credentials", "models", "settings"],
  apply(ctx: SokamiHostContext) {
    mountChannelsRuntime(ctx);
  },
});

export const name = plugin.name;
export const inject = plugin.inject;
export const apply = plugin.apply;
