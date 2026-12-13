import assert from "node:assert/strict";
import test from "node:test";
import { newId } from "@sokami/contracts";
import { createReplyTiming } from "./reply-timing.ts";

test("the first visible text can precede the receipt; only its exact turn and window count", () => {
  const sessionId = newId("ses");
  const turnId = newId("trn");
  const target = { kind: "session" as const, sessionId };
  const samples: number[] = [];
  let now = 100;
  const timing = createReplyTiming(
    () => true,
    (session, turn, ms) => {
      assert.equal(session, sessionId);
      assert.equal(turn, turnId);
      samples.push(ms);
    },
    () => now,
  );
  const early = timing.begin(target);
  assert.equal(timing.observe(newId("ses"), turnId), undefined);
  now = 225;
  const sight = timing.observe(sessionId, turnId);
  sight?.visible();
  now = 650;
  timing.observe(sessionId, turnId)?.visible();
  assert.equal(samples.length, 0);
  early?.confirm(sessionId, turnId);
  assert.equal(sight?.signal.aborted, true);
  assert.deepEqual(samples, [125]);
  const next = timing.begin(target);
  timing.observe(sessionId, newId("trn"))?.visible();
  next?.confirm(sessionId, turnId);
  now += 73;
  timing.observe(sessionId, turnId)?.visible();
  assert.deepEqual(samples, [125, 73]);
  const parent = newId("ses");
  const edit = timing.begin({ kind: "session", sessionId: parent });
  const oldRow = timing.observe(parent, turnId);
  edit?.confirm(sessionId, turnId);
  oldRow?.visible();
  now += 210;
  timing.observe(sessionId, turnId)?.visible();
  assert.deepEqual(samples, [125, 73, 210]);
});

test("new session, navigation, cancellation and superseded waits never lend their time to another reply", () => {
  const sessionId = newId("ses");
  const turnId = newId("trn");
  const target = { kind: "session" as const, sessionId };
  let visible = true;
  const timing = createReplyTiming(() => visible, assert.fail);
  const wait = timing.begin({ kind: "new", projectId: null });
  wait?.confirm(sessionId, turnId);
  const observation = timing.observe(sessionId, turnId);
  assert.ok(observation);
  visible = false;
  timing.prune();
  assert.equal(timing.begin(target), undefined);
  visible = true;
  observation.visible();
  assert.equal(observation.signal.aborted, true);
  const replaced = timing.begin(target);
  const current = timing.begin(target);
  replaced?.confirm(sessionId, turnId);
  timing.observe(sessionId, turnId)?.visible();
  current?.cancel();
  current?.confirm(sessionId, turnId);
  assert.equal(timing.observe(sessionId, turnId), undefined);
});
