import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { newId } from "@sokami/contracts";
import { initial } from "./migrations/0001-initial.ts";
import { eventOutline } from "./migrations/0016-event-outline.ts";
import { createSearchReader } from "./store.ts";
import { addTurn, createLog, endTurn, type Log, MODEL_ID, textOutput } from "./testing.ts";

// An upgraded database can have no materialized history yet. No projection tables or writable handle are available here.
function readerFor(t: TestContext, ...logs: Log[]) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(initial.sql);
  db.exec(eventOutline.sql);
  const summary = db.prepare(
    "INSERT INTO sessions_summary(session_id,title,model_id,reasoning,created_at,last_activity_at) VALUES(?,'',?,'off',1,1)",
  );
  const insert = db.prepare("INSERT INTO sessions_event VALUES(?,?,?,?,?,?)");
  for (const { sessionId, events } of logs) {
    summary.run(sessionId, MODEL_ID);
    for (const e of events) insert.run(sessionId, e.seq, e.type, e.turnId, e.createdAt, JSON.stringify(e.body));
  }
  db.exec("PRAGMA query_only=ON");
  return createSearchReader(db);
}

test("search pins event bounds across sequence gaps, keeping fork, rewind and retry controls", (t) => {
  const log = createLog(),
    empty = createLog();
  const first = addTurn(log, { text: "alpha" });
  endTurn(log, first, textOutput("one"));
  const retry = addTurn(log, { text: "beta", retryOf: first.turnId });
  log.add({
    type: "tool.result",
    turnId: retry.turnId,
    body: {
      itemId: newId("itm"),
      stepId: retry.stepId,
      callId: "c",
      toolName: "read",
      content: [{ type: "text", text: "sample" }],
      isError: false,
      durationMs: 3,
      outcome: "completed",
    },
  });
  log.add({ type: "session.rewound", turnId: null, body: { fromTurnId: first.turnId, keepThroughSeq: 6 } });
  log.add({
    type: "session.forked",
    turnId: null,
    body: { from: { sessionId: empty.sessionId, turnId: first.turnId, cut: "after" } },
  });
  log.add({ type: "session.renamed", turnId: null, body: { title: "Updated", source: "user" } });
  // Forked logs retain original sequence numbers after excision.
  log.events = log.events.filter((event) => event.seq !== 4);
  const reader = readerFor(t, log, empty);
  const id = log.sessionId;
  assert.deepEqual(
    reader.listSearchHeads(),
    new Map([
      [id, 13],
      [empty.sessionId, 1],
    ]),
  );
  assert.deepEqual(reader.readSearchPage(empty.sessionId, 0, 1, 10), []);
  // Read controls from the covering index, retaining the boundary and fork source, not merely their sequence.
  assert.deepEqual(
    reader.readSearchPage(id, 0, 13, 20, true),
    log.events.filter((event) => [7, 11, 12].includes(event.seq)),
  );
  assert.deepEqual(
    reader.readSearchPage(id, 7, 13, 1, true).map((e) => e.seq),
    [11],
  );
  assert.deepEqual(
    reader.readSearchPage(id, 0, 13, 3).map((e) => e.seq),
    [3, 5, 7],
  );
  assert.deepEqual(
    reader.readSearchPage(id, 7, 11, 5).map((e) => e.seq),
    [8, 10, 11],
  );
  assert.deepEqual(reader.readSearchPage(id, 12, 13, 10), []);
  assert.throws(() => reader.readSearchPage(id, 0, 13, 0), RangeError);
});

test("search pages budget UTF-8 bytes, not characters, and always make progress over an oversized first record", (t) => {
  const log = createLog();
  const body = "汉".repeat(100000);
  const event = (text: string) =>
    log.add({ type: "user.message", turnId: newId("trn"), body: { itemId: newId("itm"), text } });
  const a = event(body),
    b = event(body),
    big = event(body.repeat(2)),
    last = event("after");
  const reader = readerFor(t, log);
  const page = (after: number) => reader.readSearchPage(log.sessionId, after, last.seq, 100);
  assert.deepEqual(page(0), [a]);
  assert.deepEqual(page(a.seq), [b]);
  assert.deepEqual(page(b.seq), [big]);
  assert.deepEqual(page(big.seq), [last]);
  assert.deepEqual(page(last.seq), []);
});
