// SQLite owns admission, burst grouping and dispatch. Timers only wake the durable queue.
import { createHash } from "node:crypto";
import { newId, SokamiError } from "@sokami/contracts";
import type { SokamiHostContext } from "@sokami/plugin-sdk/host";
import type { ChannelConfigRecord, NormalizedInboundMessage } from "./drivers.ts";

export const INBOX_MIGRATION = {
  version: 4,
  sql: `
    CREATE TABLE ext_channels__inbox (
      seq INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      channel_id TEXT NOT NULL REFERENCES ext_channels__config(id) ON DELETE CASCADE,
      generation INTEGER NOT NULL,
      peer_id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      is_group INTEGER NOT NULL,
      scope TEXT NOT NULL,
      message_id TEXT,
      context_ref TEXT,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      ready_at INTEGER NOT NULL,
      retry_at INTEGER NOT NULL DEFAULT 0,
      session_id TEXT,
      turn_id TEXT,
      state TEXT NOT NULL CHECK(state IN ('queued','starting','running','waiting','completed','failed','unconfirmed','cancelled')),
      reply TEXT NOT NULL DEFAULT 'none' CHECK(reply IN ('none','sending','sent','failed','unconfirmed','cancelled'))
    ) STRICT;
    CREATE INDEX idx_ext_channels_queue ON ext_channels__inbox(channel_id,peer_id,generation,seq);
    CREATE INDEX idx_ext_channels_pending ON ext_channels__inbox(state,ready_at);
    CREATE INDEX idx_ext_channels_outstanding ON ext_channels__inbox(channel_id,peer_id,generation,seq)
      WHERE state IN ('queued','starting','running','waiting') OR reply='sending';
    CREATE INDEX idx_ext_channels_recent ON ext_channels__inbox(channel_id,seq DESC);
    CREATE INDEX idx_ext_channels_turn ON ext_channels__inbox(session_id,turn_id);
    CREATE INDEX idx_ext_channels_reply ON ext_channels__inbox(channel_id, reply);
    CREATE INDEX idx_ext_channels_state ON ext_channels__inbox(channel_id,state);

    CREATE TABLE ext_channels__receipt (
      source_key TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES ext_channels__config(id) ON DELETE CASCADE,
      receipt_id TEXT,
      reason TEXT NOT NULL,
      accepted INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX idx_ext_channels_receipt_reason ON ext_channels__receipt(channel_id,reason);
  `,
};

type State = "queued" | "starting" | "running" | "waiting" | "completed" | "failed" | "unconfirmed" | "cancelled";
interface Batch {
  id: string;
  channel_id: string;
  generation: number;
  peer_id: string;
  sender_id: string;
  is_group: number;
  scope: string;
  message_id: string | null;
  context_ref: string | null;
  text: string;
  created_at: number;
  ready_at: number;
  session_id: string | null;
  turn_id: string | null;
  state: State;
  reply: "none" | "sending" | "sent" | "failed" | "unconfirmed" | "cancelled";
}

export interface ChannelReceipt {
  readonly senderId: string;
  readonly peerId: string;
  readonly id: string;
  readonly receivedAt: number;
  readonly sessionId: string | null;
  readonly turnId: string | null;
  readonly state: State;
  readonly reply: Batch["reply"];
}

interface InboxDeps {
  delay: number;
  timeout: number;
  notify(): void;
  config(channelId: string): ChannelConfigRecord | undefined;
  bind(config: ChannelConfigRecord, peerId: string, senderId: string, isGroup: boolean): string | undefined;
  reply(config: ChannelConfigRecord, batch: Batch, contextToken?: string): Promise<boolean>;
}

export interface InboundResult {
  readonly accepted: boolean;
  readonly reason: string;
  readonly receiptId?: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly pairingCode?: string;
  readonly approvalResolved?: boolean;
}

function digest(parts: readonly unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function sourceKey(config: ChannelConfigRecord, msg: NormalizedInboundMessage): string | undefined {
  const identity = msg.messageId ?? msg.sourceId;
  if (!identity) return undefined;
  return digest([config.id, config.platform, config.appId, config.credentialId, msg.peerId, identity]);
}

export function createChannelInbox(ctx: SokamiHostContext, deps: InboxDeps) {
  const prepare = ctx.storage.prepare.bind(ctx.storage);
  if (!ctx.storage.transaction)
    throw new SokamiError("channels.no_transaction", "Inbound channels require SQLite transactions.");
  const transaction = ctx.storage.transaction.bind(ctx.storage);
  const load = prepare("SELECT * FROM ext_channels__inbox WHERE id=?");
  const last = prepare(
    `SELECT * FROM ext_channels__inbox WHERE channel_id=? AND peer_id=? AND generation=? ORDER BY seq DESC LIMIT 1`,
  );
  const insert = prepare(`INSERT INTO ext_channels__inbox
    (id,channel_id,generation,peer_id,sender_id,is_group,scope,message_id,context_ref,text,created_at,ready_at,state)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'queued')`);
  const merge = prepare(`UPDATE ext_channels__inbox SET text=text||char(10)||?, message_id=?, ready_at=? WHERE id=?`);
  const find = prepare("SELECT * FROM ext_channels__receipt WHERE source_key=?");
  const record = prepare(
    "INSERT INTO ext_channels__receipt(source_key,channel_id,receipt_id,reason,accepted) VALUES (?,?,?,?,?) ON CONFLICT(source_key) DO NOTHING",
  );
  const pending = prepare(`SELECT * FROM ext_channels__inbox a
    WHERE a.state='queued' AND a.ready_at<=? AND a.retry_at<=?
    AND NOT EXISTS (SELECT 1 FROM ext_channels__inbox b WHERE b.channel_id=a.channel_id AND b.peer_id=a.peer_id
      AND b.generation=a.generation AND b.seq<a.seq AND (b.state IN ('queued','starting','running','waiting') OR b.reply='sending'))
    ORDER BY a.seq LIMIT 32`);
  const mark = prepare(`UPDATE ext_channels__inbox SET state=?,reply=?,text='' WHERE id=?`);
  const begin = prepare(`UPDATE ext_channels__inbox SET state='starting',session_id=? WHERE id=? AND state='queued'`);
  const launched = prepare(
    `UPDATE ext_channels__inbox SET state='running',turn_id=?,text='',ready_at=? WHERE id=? AND state='starting'`,
  );
  const retry = prepare(
    `UPDATE ext_channels__inbox SET state='queued',retry_at=? WHERE id=? AND state IN ('queued','starting')`,
  );
  const active = prepare(
    `SELECT * FROM ext_channels__inbox WHERE session_id=? AND turn_id=? AND state IN ('running','waiting')`,
  );
  const unfinished = prepare(
    `SELECT * FROM ext_channels__inbox WHERE state IN ('starting','running','waiting') OR reply='sending'`,
  );
  const expired = prepare(`UPDATE ext_channels__inbox SET state='waiting' WHERE state='running' AND ready_at<=?`);
  const wakeSession =
    prepare(`UPDATE ext_channels__inbox SET retry_at=0 WHERE state='queued' AND retry_at>0 AND channel_id IN
    (SELECT channel_id FROM ext_channels__binding WHERE session_id=?)`);
  const totals = prepare(`SELECT
    (SELECT count(*) FROM ext_channels__inbox WHERE channel_id=? AND state='queued') queued,
    (SELECT count(*) FROM ext_channels__inbox WHERE channel_id=? AND state='waiting') waiting,
    (SELECT count(*) FROM ext_channels__inbox WHERE channel_id=? AND state='failed') failed,
    (SELECT count(*) FROM ext_channels__inbox WHERE channel_id=? AND reply='failed') unsent,
    (SELECT count(*) FROM ext_channels__inbox WHERE channel_id=? AND state='unconfirmed') +
      (SELECT count(*) FROM ext_channels__inbox WHERE channel_id=? AND reply='unconfirmed') unconfirmed,
    (SELECT count(*) FROM ext_channels__receipt WHERE channel_id=? AND reason IN ('oversized','malformed')) rejected`);
  const recent =
    prepare(`SELECT id,sender_id AS senderId,peer_id AS peerId,session_id AS sessionId,turn_id AS turnId,state,reply,created_at AS receivedAt
    FROM ext_channels__inbox WHERE channel_id=? ORDER BY seq DESC LIMIT 30`);
  const unsettledBySession = prepare(
    "SELECT * FROM ext_channels__inbox WHERE session_id=? AND state IN ('starting','running','waiting')",
  );
  const clearRef = prepare("UPDATE ext_channels__inbox SET context_ref=NULL WHERE id=? AND context_ref=?");
  const read = (id: string) => load.get(id) as unknown as Batch | undefined;
  const starting = new Map<string, { early?: { id: string; status: string } }>();
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wakeAt = 0;
  function wake(delay = 0) {
    const at = Date.now() + delay;
    if (disposed || (timer && wakeAt <= at)) return;
    clearTimeout(timer);
    wakeAt = at;
    timer = setTimeout(() => {
      timer = undefined;
      pump();
    }, delay);
    timer.unref?.();
  }
  function current(batch: Batch) {
    if (disposed) return undefined;
    const cfg = deps.config(batch.channel_id);
    return cfg?.enabled && cfg.updatedAt === batch.generation ? cfg : undefined;
  }
  function duplicate(key: string | undefined): InboundResult | undefined {
    if (!key) return undefined;
    const prior = find.get(key);
    if (!prior) return undefined;
    return {
      accepted: prior.accepted === 1,
      reason: "duplicate",
      ...(typeof prior.receipt_id === "string" ? { receiptId: prior.receipt_id } : {}),
    };
  }
  function remember(key: string | undefined, channelId: string, result: InboundResult) {
    if (key) record.run(key, channelId, result.receiptId ?? null, result.reason, result.accepted ? 1 : 0);
    return result;
  }
  async function release(ref: string | null, id?: string) {
    if (!ref || !ctx.credentials) return;
    try {
      await ctx.credentials.delete(ref);
      if (id && !disposed) clearRef.run(id, ref);
    } catch {
      ctx.logger.warn("Could not release channel response credentials", { receiptId: id });
    }
  }
  function finish(batch: Batch, state: "completed" | "failed" | "unconfirmed" | "cancelled", send = true) {
    if (disposed) return;
    const config = current(batch);
    const canReply = send && !!config;
    mark.run(state, canReply ? "sending" : "cancelled", batch.id);
    deps.notify();
    if (!canReply || !config) {
      void release(batch.context_ref, batch.id);
      wake();
      return;
    }
    const deliver = async () => {
      const context = batch.context_ref ? await ctx.credentials?.get(batch.context_ref) : undefined;
      if (!current(batch)) return false;
      return deps.reply(config, { ...batch, state }, context);
    };
    void deliver()
      .catch(() => {
        ctx.logger.warn("Could not prepare channel reply", { receiptId: batch.id });
        return false;
      })
      .then((ok) => {
        if (disposed) return;
        mark.run(state, current(batch) ? (ok ? "sent" : "failed") : "cancelled", batch.id);
        void release(batch.context_ref, batch.id);
        deps.notify();
        wake();
      })
      .catch((error: unknown) =>
        ctx.logger.warn("Could not store channel delivery result", { receiptId: batch.id, error }),
      );
  }

  function complete(sessionId: string, turnId: string, status: string) {
    const batch = active.get(sessionId, turnId) as unknown as Batch | undefined;
    if (batch) {
      if (status === "completed") finish(batch, "completed");
      else if (status === "failed" || status === "interrupted") finish(batch, "failed");
      else finish(batch, "unconfirmed", false);
    } else {
      const launch = starting.get(sessionId);
      if (launch) launch.early = { id: turnId, status };
    }
    wakeSession.run(sessionId);
    wake();
  }

  async function dispatch(batch: Batch) {
    const cfg = current(batch);
    if (!cfg) {
      finish(batch, "cancelled", false);
      return;
    }
    let sessionId: string | undefined;
    try {
      sessionId = deps.bind(cfg, batch.peer_id, batch.sender_id, batch.is_group === 1);
      if (!sessionId || ctx.sessions.isRunning?.(sessionId) || starting.has(sessionId)) {
        retry.run(Date.now() + 2000, batch.id);
        wake(2000);
        return;
      }
      if (!Number(begin.run(sessionId, batch.id).changes)) return;
      const launch: { early?: { id: string; status: string } } = {};
      starting.set(sessionId, launch);
      try {
        const input = {
          text: batch.text,
          actor: "channel" as const,
          ...(batch.is_group
            ? {
                extraContexts: [
                  {
                    source: "channel-sender",
                    text: JSON.stringify({ platform: cfg.platform, senderId: batch.sender_id }),
                  },
                ],
              }
            : {}),
        };
        if (!ctx.sessions.startTurn) throw new SokamiError("channels.sessions_unavailable", "No session turn API.");
        const turnId =
          ctx.sessions.hasBeforeUserMessageHooks?.() && ctx.sessions.startTurnAsync
            ? await ctx.sessions.startTurnAsync(sessionId, input)
            : ctx.sessions.startTurn(sessionId, input);
        if (disposed) return;
        if (!Number(launched.run(turnId, Date.now() + deps.timeout, batch.id).changes)) return;
        if (launch.early?.id === turnId) complete(sessionId, turnId, launch.early.status);
        else wake(deps.timeout);
      } finally {
        starting.delete(sessionId);
      }
    } catch (error) {
      if (disposed) return;
      if (error instanceof SokamiError && error.code === "turn.already_running") {
        retry.run(Date.now() + 2000, batch.id);
        wake(2000);
        return;
      }
      const live = read(batch.id);
      if (!live || !(live.state === "queued" || live.state === "starting")) return;
      ctx.logger.warn("Could not dispatch inbound message", { receiptId: batch.id, sessionId });
      if (sessionId && ctx.sessions.isRunning?.(sessionId)) finish(live, "unconfirmed", false);
      else finish(live, "failed");
    } finally {
      if (!disposed) deps.notify();
    }
  }

  function pump() {
    if (disposed) return;
    try {
      if (Number(expired.run(Date.now()).changes)) deps.notify();
      const now = Date.now();
      const rows = pending.all(now, now) as unknown as Batch[];
      for (const row of rows)
        void dispatch(row).catch((error) => ctx.logger.warn("Channel inbox dispatch failed", { error }));
      if (rows.length === 32) wake();
      const next = upcoming.get(now, now)?.next_at;
      if (typeof next === "number") wake(next - now);
    } catch (error) {
      ctx.logger.warn("Could not read channel inbox", { error });
      wake(2000);
    }
  }

  async function accept(
    cfg: ChannelConfigRecord,
    msg: NormalizedInboundMessage,
    key: string | undefined,
    immediate: boolean,
  ): Promise<InboundResult> {
    let contextRef: string | null = null;
    if (msg.contextToken) {
      if (!ctx.credentials)
        throw new SokamiError("channels.credentials_unavailable", "Cannot persist channel reply metadata.");
      contextRef = newId("crd");
      await ctx.credentials.set(contextRef, msg.contextToken);
    }
    const delay = immediate ? 0 : Math.max(0, Math.min(deps.delay, 5000));
    const scope = digest([msg.senderId, msg.isGroup, msg.groupId, msg.replyToMessageId, msg.contextToken]);
    const id = newId("itm");
    let result: InboundResult;
    try {
      result = transaction(() => {
        const existing = duplicate(key);
        if (existing) return existing;
        if (disposed || deps.config(cfg.id)?.updatedAt !== cfg.updatedAt)
          throw new SokamiError("channels.changed", "Channel configuration changed before receipt.");
        const now = Date.now();
        const previous =
          delay > 0 ? (last.get(cfg.id, msg.peerId, cfg.updatedAt) as unknown as Batch | undefined) : undefined;
        let receiptId: string;
        if (
          previous &&
          previous.scope === scope &&
          previous.state === "queued" &&
          previous.ready_at > now &&
          previous.text.length + 1 + msg.text.length <= 16_000
        ) {
          receiptId = previous.id;
          merge.run(msg.text, msg.messageId ?? null, Math.min(now + delay, previous.created_at + 5000), receiptId);
        } else {
          receiptId = id;
          insert.run(
            id,
            cfg.id,
            cfg.updatedAt,
            msg.peerId,
            msg.senderId,
            msg.isGroup ? 1 : 0,
            scope,
            msg.messageId ?? null,
            contextRef,
            msg.text,
            now,
            now + delay,
          );
        }
        return remember(key, cfg.id, { accepted: true, reason: "queued", receiptId });
      });
    } catch (error) {
      void release(contextRef);
      throw error;
    }
    if (result.receiptId !== id) void release(contextRef);
    if (result.reason === "duplicate") return result;
    deps.notify();
    if (delay > 0) {
      wake(delay);
      return result;
    }
    pump();
    const batch = read(id);
    return {
      ...result,
      reason: batch?.state ?? "queued",
      ...(batch?.session_id ? { sessionId: batch.session_id } : {}),
      ...(batch?.turn_id ? { turnId: batch.turn_id } : {}),
    };
  }
  const upcoming = prepare(`SELECT MIN(next_at) AS next_at FROM (
    SELECT MIN(ready_at) AS next_at FROM ext_channels__inbox WHERE state IN ('queued','running') AND ready_at>?
    UNION ALL SELECT MIN(retry_at) FROM ext_channels__inbox WHERE state='queued' AND retry_at>?
  )`);
  const cancelled = prepare(
    "SELECT id,context_ref FROM ext_channels__inbox WHERE channel_id=? AND context_ref IS NOT NULL",
  );
  const cancelQueued = prepare(
    "UPDATE ext_channels__inbox SET state='cancelled',reply='cancelled',text='' WHERE channel_id=? AND state='queued'",
  );

  return {
    duplicate,
    remember,
    accept,
    complete,
    stats(id: string) {
      return totals.get(id, id, id, id, id, id, id) as unknown as NonNullable<ChannelConfigRecord["inbox"]>;
    },
    list(id: string) {
      return recent.all(id) as unknown as ChannelReceipt[];
    },
    skipped(cfg: ChannelConfigRecord, offset: number, reason: "oversized" | "malformed") {
      remember(digest([cfg.id, cfg.platform, cfg.credentialId, "skipped", offset]), cfg.id, {
        accepted: false,
        reason,
      });
      deps.notify();
    },
    cancel(channelId: string) {
      const refs = cancelled.all(channelId);
      cancelQueued.run(channelId);
      return () => {
        for (const row of refs) void release(String(row.context_ref), String(row.id));
      };
    },
    deleted(sessionId: string) {
      for (const row of unsettledBySession.all(sessionId) as unknown as Batch[]) finish(row, "cancelled", false);
      wake();
    },
    recover() {
      for (const row of unfinished.all() as unknown as Batch[]) {
        if (row.reply === "sending") {
          mark.run(row.state, "unconfirmed", row.id);
          void release(row.context_ref, row.id);
          continue;
        }
        const lastTurn = row.session_id ? ctx.sessions.getSummary(row.session_id)?.lastTurn : undefined;
        if (
          !row.turn_id ||
          !row.session_id ||
          !lastTurn ||
          lastTurn.id !== row.turn_id ||
          lastTurn.interruptReason === "host_restarted"
        ) {
          finish(row, "unconfirmed", false);
        } else if (lastTurn.status !== "running") {
          complete(row.session_id, row.turn_id, lastTurn.status);
        }
      }
      wake();
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      starting.clear();
    },
  };
}
