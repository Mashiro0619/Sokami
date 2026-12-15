import assert from "node:assert/strict";
import test from "node:test";
import { newId } from "@sokami/contracts";
import { RpcError } from "@sokami/rpc";
import type { WebDraft } from "./drafts.ts";
import { createTranslator } from "./i18n.ts";
import type { SokamiRemoteClient } from "./rpc-client.ts";
import { createWebSends, PreviousDraftAccepted, type SendCommand, SendUnconfirmed, sendErrorText } from "./sends.ts";

function setup() {
  const db = new Map<string, string>();
  const storage = () => ({
    getItem: (k: string) => db.get(k) ?? null,
    setItem: (k: string, v: string) => {
      db.set(k, v);
    },
    removeItem: (k: string) => {
      db.delete(k);
    },
  });
  const waits: number[] = [];
  const journal = (origin = "http://example.test") =>
    createWebSends(origin, storage, async (ms) => {
      waits.push(ms);
    });
  const sent: string[] = [];
  const sessionId = newId("ses");
  const draft: WebDraft = { text: "private message", attachments: [], quotes: [], dirty: true, revision: null };
  const start: SendCommand = {
    method: "session/start",
    params: { projectId: null, modelId: newId("mdl"), reasoning: "off", mode: "ask", input: { text: draft.text } },
  };
  const peer = (status: string | null = null, error: Error = new Error("lost")) =>
    ({
      request: async (method: string, p: { operationId: string }) => {
        assert.match(p.operationId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        if (method === "session/getSendReceipt")
          return {
            receipt: status
              ? {
                  sessionId,
                  status,
                  operationId: p.operationId,
                  ...(status === "succeeded" && { turnId: newId("trn") }),
                }
              : null,
          };
        sent.push(p.operationId);
        throw error;
      },
    }) as Pick<SokamiRemoteClient, "request">;
  return { db, waits, journal, sent, sessionId, draft, start, peer };
}

test("lost first send: retry survives a reload, matches the original payload, never persists message text", async () => {
  const { db, waits, journal, sent, draft, start, peer, sessionId } = setup();
  await assert.rejects(journal().send(peer(), "new:", draft, start, assert.fail), SendUnconfirmed);
  assert.ok(!JSON.stringify([...db]).includes(draft.text));
  await assert.rejects(journal().send(peer(), "new:", draft, start, assert.fail), SendUnconfirmed);
  assert.equal(sent[0], sent[1]);
  await assert.rejects(journal().send(peer("pending"), "new:", draft, start, assert.fail), SendUnconfirmed);
  assert.deepEqual(waits, [120, 350, 850]);
  assert.equal(sent.length, 2);
  let confirmations = 0;
  await journal().recover(peer("succeeded"), "new:", draft, (result) => {
    assert.equal(sessionId, result.sessionId);
    confirmations++;
  });
  await journal().recover(peer("succeeded"), "new:", draft, assert.fail);
  assert.equal(confirmations, 1);
  assert.equal(db.size, 0);
});
test("queued and existing sends retain unconfirmed commands, isolate targets and retire rejected identities", async () => {
  const { journal, sent, sessionId, draft, peer, start } = setup();
  const command: SendCommand = { method: "turn/enqueue", params: { sessionId, text: draft.text, mode: "steer" } };
  const stored = { ...draft, revision: 7 };
  await assert.rejects(journal().send(peer(), sessionId, stored, command, assert.fail), SendUnconfirmed);
  await assert.rejects(
    journal("https://elsewhere.test").send(peer(), sessionId, stored, command, assert.fail),
    SendUnconfirmed,
  );
  await assert.rejects(journal().send(peer("interrupted"), sessionId, stored, command, assert.fail));
  await assert.rejects(
    journal().send(
      peer("failed", new RpcError(-32000, "blocked", { code: "permission.forbidden" })),
      sessionId,
      stored,
      command,
      assert.fail,
    ),
    /blocked/,
  );
  await assert.rejects(journal().send(peer(), "new:", draft, start, assert.fail));
  await assert.rejects(journal().send(peer(), "new:other", draft, start, assert.fail));
  assert.equal(new Set(sent).size, 6);
  await journal().recover(peer("succeeded"), "new:", { ...draft, text: "newer" }, assert.fail);
});
test("resource rejections identify the file or resource without confirming the draft", async () => {
  const { db, journal, draft, start, peer, sessionId } = setup();
  const zh = createTranslator("zh-CN");
  const en = createTranslator("en-US");
  const resourceId = newId("res");
  const input = { text: draft.text };
  const commands: SendCommand[] = [
    start,
    { method: "turn/start", params: { sessionId, input } },
    { method: "turn/enqueue", params: { sessionId, ...input, mode: "queue" } },
  ];
  for (const command of commands) {
    const key = command.method === "session/start" ? "new:" : sessionId;
    const error = new RpcError(-32000, "internal", {
      code: "resource.read_failed",
      details: { resourceId, filename: "文档.txt" },
    });
    await assert.rejects(journal().send(peer(null, error), key, draft, command, assert.fail), (caught) => {
      assert.match(sendErrorText(caught, zh), /无法读取资源“文档.txt”/);
      assert.match(sendErrorText(caught, en), /Could not read resource “文档.txt”/);
      return true;
    });
    assert.equal(db.size, 0);
  }
  const missing = new RpcError(-32000, "internal", {
    code: "resource.not_found",
    details: { resourceId, filename: null },
  });
  assert.equal(sendErrorText(missing, zh), zh("chat.resourceNotFound", { name: resourceId }));
  assert.equal(sendErrorText(missing, en), en("chat.resourceNotFound", { name: resourceId }));
  assert.equal(sendErrorText(new SendUnconfirmed(), en), en("chat.sendUnconfirmed"));
  assert.equal(sendErrorText(new Error("other"), zh), "other");
});

test("Web waits for a matching turn or queue identity before clearing a draft", async () => {
  const { journal, db, sessionId, draft, peer, start } = setup();
  const command: SendCommand = { method: "turn/enqueue", params: { sessionId, mode: "steer", text: draft.text } };
  for (const [key, send, bad] of [
    ["new:", start, { session: { id: sessionId } }],
    [sessionId, command, { message: { id: newId("que"), sessionId: newId("ses") } }],
    [sessionId, { method: "turn/start", params: { sessionId, input: { text: draft.text } } }, {}],
  ] as const) {
    let confirmations = 0;
    const confirm = () => {
      confirmations++;
    };
    const broken = {
      request: async (method: string, params: { operationId: string }) =>
        method === "session/getSendReceipt"
          ? { receipt: { operationId: params.operationId, sessionId, status: "succeeded" } }
          : bad,
    } as Pick<SokamiRemoteClient, "request">;
    await assert.rejects(journal().send(broken, key, draft, send, confirm), SendUnconfirmed);
    assert.equal(confirmations, 0);
    assert.equal(db.size, 1);
    await journal().recover(peer("succeeded"), key, draft, confirm);
    assert.equal(confirmations, 1);
    assert.equal(db.size, 0);
  }
});

test("a retry rejected without a receipt does not forget the original Web operation", async () => {
  const { journal, draft, start, peer, sent, db } = setup();
  await assert.rejects(journal().send(peer(), "new:", draft, start, assert.fail), SendUnconfirmed);
  const blocked = new RpcError(-32000, "blocked", { code: "permission.forbidden" });
  await assert.rejects(journal().send(peer(null, blocked), "new:", draft, start, assert.fail), SendUnconfirmed);
  assert.equal(sent[0], sent[1]);
  assert.equal(db.size, 1);
  let delivered = 0;
  await journal().recover(peer("succeeded"), "new:", draft, () => {
    delivered++;
  });
  assert.equal(delivered, 1);
  assert.equal(db.size, 0);
});

test("a late retry success cannot consume another device's newer revision with the same text", async () => {
  const { journal, peer, sessionId, draft, db } = setup();
  const command: SendCommand = { method: "turn/start", params: { sessionId, input: { text: draft.text } } };
  await assert.rejects(
    journal().send(peer(), sessionId, { ...draft, revision: 4 }, command, assert.fail),
    SendUnconfirmed,
  );
  const late = {
    request: async (method: string) =>
      method === "session/getSendReceipt" ? { receipt: null } : { turnId: newId("trn") },
  } as Pick<SokamiRemoteClient, "request">;
  let cleared = false;
  await assert.rejects(
    journal().send(late, sessionId, { ...draft, revision: 5 }, command, () => {
      cleared = true;
    }),
    PreviousDraftAccepted,
  );
  assert.match(sendErrorText(new PreviousDraftAccepted(), createTranslator("zh-CN")), /上一版消息已发送/);
  assert.match(sendErrorText(new PreviousDraftAccepted(), createTranslator("en-US")), /previous version was sent/);
  assert.equal(cleared, false);
  assert.equal(db.size, 0);
});

test("a successful receipt on timeout confirms the message only once", async () => {
  const { journal, sent, sessionId, draft, peer, db } = setup();
  let delivered = 0;
  await journal().send(
    peer("succeeded"),
    sessionId,
    { ...draft, revision: 3 },
    { method: "turn/start", params: { sessionId, input: { text: draft.text } } },
    () => {
      delivered++;
    },
  );
  assert.deepEqual([delivered, sent.length, db.size], [1, 1, 0]);
});

test("a silent live socket times out, then a successful receipt confirms without a second send", async () => {
  const { sessionId, draft, start, db } = setup();
  const journal = createWebSends(
    "http://test",
    () => ({ getItem: (k) => db.get(k) ?? null, setItem: (k, v) => db.set(k, v), removeItem: (k) => db.delete(k) }),
    undefined,
    8,
  );
  let count = 0;
  const peer = {
    request: async (method: string, p: { operationId: string }) => {
      if (method === "session/getSendReceipt")
        return { receipt: { operationId: p.operationId, status: "succeeded", sessionId, turnId: newId("trn") } };
      count++;
      return new Promise(() => {});
    },
  } as Pick<SokamiRemoteClient, "request">;
  await journal.send(peer, "new:", draft, start, (result) => assert.equal(result.sessionId, sessionId));
  assert.equal(count, 1);
  assert.equal(db.size, 0);
});

test("a missing receipt must not split an uncertain send when a turn starts or the selected model changes", async () => {
  const { journal, sent, sessionId, draft, peer, start } = setup();
  const conflict = new RpcError(-32000, "raced", { code: "session.operation_conflict" });
  const input = { text: draft.text };
  const normal: SendCommand = { method: "turn/start", params: { sessionId, input } };
  const queued: SendCommand = { method: "turn/enqueue", params: { sessionId, ...input, mode: "queue" } };
  await assert.rejects(journal().send(peer(), sessionId, draft, normal, assert.fail), SendUnconfirmed);
  await assert.rejects(journal().send(peer(null, conflict), sessionId, draft, queued, assert.fail), SendUnconfirmed);
  await assert.rejects(journal().send(peer(), sessionId, draft, normal, assert.fail), SendUnconfirmed);
  assert.equal(new Set(sent).size, 1);
  assert.ok(start.method === "session/start");
  const changed: SendCommand = { method: start.method, params: { ...start.params, modelId: newId("mdl") } };
  await assert.rejects(journal().send(peer(), "new:", draft, start, assert.fail), SendUnconfirmed);
  await assert.rejects(journal().send(peer(), "new:", draft, changed, assert.fail), SendUnconfirmed);
  assert.equal(sent[3], sent[4]);
});

test("F-P2-07: corrupt localStorage send records self-heal instead of bricking sends and remove() clears session entries", async () => {
  const { journal, sessionId, draft, peer, db } = setup();
  const storageKey = `sokami.web.sends:http://example.test:${sessionId}`;
  db.set(storageKey, "{corrupt-json");
  let delivered = 0;
  await journal().send(
    peer("succeeded"),
    sessionId,
    draft,
    { method: "turn/start", params: { sessionId, input: { text: draft.text } } },
    () => {
      delivered++;
    },
  );
  assert.equal(delivered, 1);
  assert.equal(db.has(storageKey), false);

  db.set(storageKey, JSON.stringify([{ operationId: "op_1", source: "x", revision: 1 }]));
  journal().remove(sessionId);
  assert.equal(db.has(storageKey), false);
});
