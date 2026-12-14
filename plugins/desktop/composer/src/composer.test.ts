// Tests for what the desktop plugin `composer` does without React: the send button's state, the flows of
// sending and stopping, drafts, moving between places, the wording of errors and the view store.

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { type ModelId, newId, type ProjectId, type SessionId, type TurnId } from "@sokami/contracts";
import type { ModelsStatus, ResolvedSelection } from "@sokami/desktop-models";
import type { CurrentState, Target, TurnView } from "@sokami/desktop-sessions";
import type { Model } from "@sokami/host-models/protocol";
import { CONNECTION_CLOSED, RPC_CODE, RpcError } from "@sokami/rpc";
import { createDrafts, DRAFT_DEBOUNCE_MS } from "./draft.ts";
import { INPUT_MAX_LENGTH } from "./entries.ts";
import { errorText, sendError, stopError } from "./errors.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { applyMentionReplacement, detectMentionAtCursor, formatPathMention, formatSessionMention } from "./mention.ts";
import { type ComposerFlowOptions, createComposerFlow } from "./send.ts";
import { canEnqueue, contentReady, runningTurn, type SendStateInput, sendState, textToSend } from "./send-state.ts";
import { sendKeyLabel, shouldSendOnKeyDown } from "./settings.ts";
import { createThumbnailQueue } from "./thumbnail-queue.ts";
import { type ComposerQuote, composedLength, composeMessageWithQuotes } from "./types.ts";
import { createComposerViewStore, placeKey, samePlace, submittedInput } from "./view-store.ts";

test("draft changes discard queued thumbnails, share active ones and ignore late replies", async () => {
  const requests: { id: string; signal: AbortSignal; finish: (url: string) => void }[] = [];
  const loaded: string[] = [];
  const queue = createThumbnailQueue(
    (id, signal) => new Promise((finish) => requests.push({ id, signal, finish })),
    (_, url) => loaded.push(url),
    (error) => assert.fail(String(error)),
  );
  const ids = Array.from({ length: 20 }, () => newId("res"));
  queue(ids);
  assert.equal(requests.length, 2);
  const fresh = newId("res");
  assert.ok(ids[1]);
  queue([ids[1], fresh]);
  assert.equal(requests[0]?.signal.aborted, true);
  assert.equal(requests[1]?.signal.aborted, false);
  requests[0]?.finish("stale");
  await new Promise((done) => setTimeout(done, 0));
  assert.equal(requests[2]?.id, fresh);
  requests[1]?.finish("shared");
  requests[2]?.finish("fresh");
  await new Promise((done) => setTimeout(done, 0));
  assert.deepEqual(loaded, ["shared", "fresh"]);
  assert.equal(requests.length, 3);
});

const MODEL_ID: ModelId = newId("mdl");
const MODEL: Model = {
  id: MODEL_ID,
  providerId: newId("mpr"),
  modelId: "upstream-1",
  name: "Model One",
  protocol: null,
  protocols: null,
  baseUrl: null,
  fullUrl: false,
  contextWindow: 100_000,
  maxOutputTokens: 4096,
  reasoningLevels: [],
  reasoningOffParam: null,
  input: ["text"],
  compat: null,
  authMode: null,
  cacheRetention: null,
  revision: "r1",
  createdAt: 1,
  updatedAt: 1,
};
const OK: ResolvedSelection = {
  state: "ok",
  model: MODEL,
  protocol: "openai-completions",
  supportedProtocols: ["openai-completions"],
  reasoning: "off",
};

test("a missing attachment identifies the original file even when metadata is gone", () => {
  for (const report of [sendError]) {
    for (const code of ["resource.not_found", "resource.read_failed"]) {
      const named = new RpcError(RPC_CODE.application, "cannot read", {
        code,
        details: { resourceId: "resource-id", filename: "修订稿.txt" },
      });
      assert.equal(report(named).message, "composer.error.attachmentUnavailable");
      assert.deepEqual(report(named).params, { name: "修订稿.txt" });
      const unknown = new RpcError(RPC_CODE.application, "cannot read", {
        code,
        details: { resourceId: "resource-id", filename: null },
      });
      assert.deepEqual(report(unknown).params, { name: "resource-id" });
      assert.equal(report(failure(code)).message, "composer.error.attachmentReadFailed");
    }
  }
});

function failure(code: string): RpcError {
  return new RpcError(RPC_CODE.application, `failed with ${code}`, { code });
}
const disconnected = (): RpcError => failure(CONNECTION_CLOSED);

function turn(status: TurnView["status"], id: TurnId = newId("trn")): TurnView {
  return { id, status, startedAt: 1, superseded: false, itemIds: [] };
}

function sessionState(sessionId: SessionId, turns: TurnView[] = [], status: "loading" | "ready" | "error" = "ready") {
  return {
    current: { kind: "session", sessionId },
    view: { sessionId, status, error: null, seq: 1, turns, forkedFrom: null, stats: null },
  } satisfies CurrentState;
}

function newState(projectId: ProjectId | null = null): CurrentState {
  return { current: { kind: "new", projectId }, view: null };
}

interface Pending {
  method: string;
  params: unknown;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

/** The flows over fakes of the Host, `ctx.sessions` and `ctx.models`. Requests wait until a test answers them. */
function withoutId(params: unknown) {
  const { operationId, ...rest } = params as Record<string, unknown>;
  assert.match(String(operationId), /^[0-9a-f-]{36}$/);
  return rest;
}

function setup(operationStorage?: ComposerFlowOptions["operationStorage"]) {
  const pending: Pending[] = [];
  const sent: { method: string; params: unknown }[] = [];
  const warnings: { message: string; fields: Record<string, unknown> }[] = [];
  const opened: SessionId[] = [];
  const timed: [SessionId, TurnId][] = [];
  const beginReply = mock.fn(() => ({
    confirm: (sessionId: SessionId, turnId: TurnId) => timed.push([sessionId, turnId]),
    cancel: () => {},
  }));
  const store = createComposerViewStore();
  const env = {
    current: newState() as CurrentState,
    connected: true,
    inWorkbench: true,
    modelsStatus: "ready" as ModelsStatus,
    selection: OK as ResolvedSelection,
    defaultSelection: { modelId: MODEL_ID, reasoning: "off" } as { modelId: ModelId; reasoning: "off" } | null,
    /** What `open()` does to the current place. */
    openMoves: true,
    midTurnSendMode: "steer" as "steer" | "queue",
  };
  const request = (method: string, params: unknown): Promise<never> => {
    sent.push({ method, params });
    if (method === "turn/queueList") {
      return Promise.resolve({ messages: [] } as never);
    }
    return new Promise((resolve, reject) => {
      pending.push({ method, params, resolve: resolve as (value: unknown) => void, reject });
    });
  };
  const drafts = createDrafts({
    request,
    store,
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (timer) => clearTimeout(timer),
    logWarn: (message, fields) => void warnings.push({ message, fields }),
  });
  let place: Target | null = null;
  const flow = createComposerFlow({
    ...(operationStorage && { operationStorage }),
    beginReply,
    request,
    store,
    drafts,
    current: () => env.current,
    open: (sessionId) => {
      opened.push(sessionId);
      if (env.openMoves) go(sessionState(sessionId));
    },
    connected: () => env.connected,
    inWorkbench: () => env.inWorkbench,
    modelsStatus: () => env.modelsStatus,
    selectionFor: () => env.selection,
    defaultSelection: () => env.defaultSelection,
    midTurnSendMode: () => env.midTurnSendMode,
  });
  /** Changes the current place the way `ctx.sessions` reports it. */
  function go(state: CurrentState): void {
    env.current = state;
    const from = place;
    place = state.current;
    flow.placeChanged(from, state.current);
  }
  /** Takes the oldest pending request of `method` out of the queue, for the test to answer. */
  const take = (method: string): Pending => {
    const index = pending.findIndex((request) => request.method === method);
    const [request] = index === -1 ? [] : pending.splice(index, 1);
    assert.ok(request !== undefined, `no pending ${method}; pending: ${pending.map((p) => p.method).join(", ")}`);
    return request;
  };
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  };
  /** Enters a place and answers its `draft/get`. */
  const enter = async (state: CurrentState, draft = ""): Promise<void> => {
    go(state);
    take("draft/get").resolve({ revision: 0, text: draft });
    await settle();
  };
  const placeOf = (target: Target) => store.getSnapshot().places[placeKey(target)];
  const type = (text: string): void => {
    assert.ok(env.current.current !== null);
    drafts.change(env.current.current, text, false);
  };
  return {
    store,
    drafts,
    flow,
    env,
    pending,
    sent,
    warnings,
    opened,
    go,
    take,
    settle,
    enter,
    placeOf,
    type,
    beginReply,
    timed,
  };
}

function input(change: Partial<SendStateInput> = {}): SendStateInput {
  return {
    place: { text: "hello", sending: false, stopping: null },
    connected: true,
    running: null,
    contentReady: true,
    modelsStatus: "ready",
    selection: OK,
    ...change,
  };
}

test("what is sent loses blank lines around it and trailing whitespace, nothing in between", () => {
  assert.equal(textToSend("\n  \n  first\n\n    indented  \n\n \n"), "  first\n\n    indented");
  assert.equal(textToSend("one line   "), "one line");
  assert.equal(textToSend("  leading spaces stay"), "  leading spaces stay");
  assert.equal(textToSend(" \n\t\n  "), "");
  assert.equal(textToSend(""), "");
});

test("quote fences, trimming and separators share the exact send and enqueue limit", async () => {
  const h = setup();
  const sessionId = newId("ses");
  await h.enter(sessionState(sessionId), "hello");
  const target = { kind: "session" as const, sessionId };
  const quote = { id: "quote", kind: "diff-comment" as const, label: "x", markdown: "中".repeat(INPUT_MAX_LENGTH - 6) };
  for (const text of ["", "hello", " \n  a\n\n\t", "🎈"]) {
    const quotes = [quote, { ...quote, id: "other", markdown: "  `\n  " }];
    assert.equal(composedLength(quotes, text), composeMessageWithQuotes(quotes, text).length);
  }
  h.store.actions.addQuote(placeKey(target), quote);
  assert.equal(h.flow.sendEnabled(), false);
  assert.equal(canEnqueue(input({ running: newId("trn"), overBudget: true })), false);
  assert.equal(sendState(input({ running: newId("trn"), overBudget: true })).kind, "stop");
  h.type("four");
  assert.equal(h.flow.sendEnabled(), true);
});

test("the send button: every row of the table", () => {
  const turnId: TurnId = newId("trn");
  assert.deepEqual(sendState(input({ connected: false })), {
    kind: "unavailable",
    reason: "composer.send.disconnected",
  });
  assert.deepEqual(sendState(input({ running: turnId, place: { text: "", sending: false, stopping: turnId } })), {
    kind: "stopping",
  });
  assert.deepEqual(sendState(input({ running: turnId })), { kind: "stop" });
  assert.deepEqual(sendState(input({ place: { text: "x", sending: true, stopping: null } })), { kind: "sending" });
  assert.deepEqual(sendState(input({ contentReady: false })), { kind: "unavailable", reason: null });
  assert.deepEqual(sendState(input({ modelsStatus: "loading" })), { kind: "unavailable", reason: null });
  assert.deepEqual(sendState(input({ modelsStatus: "error" })), {
    kind: "unavailable",
    reason: "composer.send.modelsFailed",
  });
  assert.deepEqual(sendState(input({ selection: { state: "none" } })), {
    kind: "unavailable",
    reason: "composer.send.noModel",
  });
  assert.deepEqual(sendState(input({ selection: { state: "model_missing", protocol: null, reasoning: "off" } })), {
    kind: "unavailable",
    reason: "composer.send.modelMissing",
  });
  assert.deepEqual(
    sendState(
      input({
        selection: {
          state: "protocol_unsupported",
          model: MODEL,
          protocol: "anthropic-messages",
          supportedProtocols: ["openai-completions"],
          reasoning: "off",
        },
      }),
    ),
    {
      kind: "unavailable",
      reason: "composer.send.protocolUnsupported",
    },
  );
  assert.deepEqual(
    sendState(
      input({
        selection: {
          state: "reasoning_unsupported",
          model: MODEL,
          protocol: "openai-completions",
          supportedProtocols: ["openai-completions"],
          reasoning: "high",
        },
      }),
    ),
    {
      kind: "unavailable",
      reason: "composer.send.reasoningUnsupported",
    },
  );
  assert.deepEqual(sendState(input({ place: { text: " \n ", sending: false, stopping: null } })), {
    kind: "unavailable",
    reason: null,
  });
  assert.deepEqual(sendState(input({ place: undefined })), { kind: "unavailable", reason: null });
  assert.deepEqual(sendState(input()), { kind: "send" });
  // Every reason has its words.
  for (const key of [
    "composer.send.disconnected",
    "composer.send.modelsFailed",
    "composer.send.noModel",
    "composer.send.modelMissing",
    "composer.send.protocolUnsupported",
    "composer.send.reasoningUnsupported",
  ] as const) {
    assert.ok(zhCN[key].length > 0);
  }
});

test("the send button: the earlier row wins when several apply", () => {
  const turnId: TurnId = newId("trn");
  const everything = input({
    connected: false,
    running: turnId,
    place: { text: "", sending: true, stopping: turnId },
    contentReady: false,
    modelsStatus: "error",
    selection: { state: "none" },
  });
  // The lost connection comes before everything else.
  assert.equal(sendState(everything).kind, "unavailable");
  assert.deepEqual(sendState(everything), { kind: "unavailable", reason: "composer.send.disconnected" });
  // Stopping before running.
  assert.equal(sendState({ ...everything, connected: true }).kind, "stopping");
  // Running before a send under way, an unusable model and an empty text area.
  assert.equal(
    sendState({ ...everything, connected: true, place: { text: "", sending: true, stopping: null } }).kind,
    "stop",
  );
  // A stale "stopping" of an earlier turn does not make the next turn look as if it were being stopped.
  assert.equal(
    sendState(input({ running: turnId, place: { text: "", sending: false, stopping: newId("trn") } })).kind,
    "stop",
  );
  // A send under way before the model and the text.
  assert.equal(
    sendState({ ...everything, connected: true, running: null, place: { text: "", sending: true, stopping: null } })
      .kind,
    "sending",
  );
});

test("whether a turn runs and whether the content is there are read from the current session", () => {
  const sessionId: SessionId = newId("ses");
  const other: SessionId = newId("ses");
  const target: Target = { kind: "session", sessionId };
  const live = turn("running");
  assert.equal(runningTurn(target, sessionState(sessionId, [turn("completed"), live])), live.id);
  assert.equal(runningTurn(target, sessionState(sessionId, [live, turn("completed")])), null);
  assert.equal(runningTurn(target, sessionState(sessionId, [])), null);
  // The content of another session says nothing about this one.
  assert.equal(runningTurn(target, sessionState(other, [live])), null);
  assert.equal(runningTurn({ kind: "new", projectId: null }, sessionState(sessionId, [live])), null);

  assert.equal(contentReady(target, sessionState(sessionId)), true);
  assert.equal(contentReady(target, sessionState(sessionId, [], "loading")), false);
  assert.equal(contentReady(target, sessionState(sessionId, [], "error")), false);
  assert.equal(contentReady(target, { current: target, view: null }), false);
  assert.equal(contentReady(target, sessionState(other)), false);
  assert.equal(contentReady({ kind: "new", projectId: null }, newState()), true);
});

test("dual-pane flow resolves inactive pane view and targets send/enqueue/stop explicitly", async () => {
  const sesPrimary: SessionId = newId("ses");
  const sesSecondary: SessionId = newId("ses");
  const targetPrimary: Target = { kind: "session", sessionId: sesPrimary };
  const targetSecondary: Target = { kind: "session", sessionId: sesSecondary };
  const liveTurn = turn("running");
  const primaryState = sessionState(sesPrimary, [liveTurn]);
  const secondaryState = sessionState(sesSecondary, []);
  const pending: Pending[] = [];
  const store = createComposerViewStore();
  const request = (method: string, params: unknown): Promise<never> =>
    new Promise((resolve, reject) => {
      pending.push({ method, params, resolve: resolve as (value: unknown) => void, reject });
    });
  const drafts = createDrafts({
    request,
    store,
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (timer) => clearTimeout(timer),
    logWarn: () => {},
  });
  const flow = createComposerFlow({
    request,
    store,
    drafts,
    // Secondary is active, primary is INACTIVE!
    current: () => secondaryState,
    panes: () => ({
      primary: { target: targetPrimary, view: primaryState.view },
      secondary: { target: targetSecondary, view: secondaryState.view },
      activePane: "secondary",
      aside: null,
    }),
    open: () => {},
    connected: () => true,
    inWorkbench: () => true,
    modelsStatus: () => "ready",
    selectionFor: () => OK,
    defaultSelection: () => ({ modelId: MODEL_ID, reasoning: "off" }),
  });

  // Inactive primary pane still shows "stop" while its turn is running and can be stopped directly.
  assert.equal(flow.stateOf(targetPrimary).kind, "stop");
  const stopping = flow.stop(targetPrimary);
  assert.equal(pending[0]?.method, "turn/interrupt");
  assert.deepEqual(pending[0]?.params, { sessionId: sesPrimary, turnId: liveTurn.id });
  pending.shift()?.resolve({});
  await stopping;

  // Inactive primary pane can also enqueue while running without stealing activePane.
  store.actions.ensure(targetPrimary);
  store.actions.reconcileDraft(placeKey(targetPrimary), { text: "", revision: 0 });
  store.actions.setText(placeKey(targetPrimary), "steer primary");
  const enq = flow.enqueue("steer", targetPrimary);
  assert.equal(pending[0]?.method, "turn/enqueue");
  assert.deepEqual(withoutId(pending[0]?.params), { sessionId: sesPrimary, text: "steer primary", mode: "steer" });
  pending.shift()?.resolve({ message: { id: newId("que"), sessionId: sesPrimary } });
  await enq;
});

test("the wording of failed sends and stops", () => {
  assert.deepEqual(sendError(failure("turn.already_running")), {
    message: "composer.error.alreadyRunning",
    details: null,
  });
  assert.deepEqual(sendError(failure("session.not_found")), {
    message: "composer.error.sessionNotFound",
    details: null,
  });
  assert.deepEqual(sendError(failure("project.not_found")), {
    message: "composer.error.projectNotFound",
    details: null,
  });
  assert.equal(sendError(failure("turn.model_unavailable")).message, "composer.error.modelUnavailable");
  assert.equal(sendError(failure("model.not_found")).message, "composer.error.modelUnavailable");
  assert.equal(sendError(failure("turn.protocol_unsupported")).message, "composer.error.protocolUnsupported");
  assert.equal(sendError(failure("turn.reasoning_unsupported")).message, "composer.error.reasoningUnsupported");

  const rejected = new RpcError(RPC_CODE.invalidParams, "Invalid params", {
    issues: [{ path: "input.text", message: "too long" }],
  });
  const invalid = sendError(rejected);
  assert.equal(invalid.message, "composer.error.invalid");
  assert.match(invalid.details ?? "", /input\.text: too long/);

  const other = sendError(failure("storage.failed"));
  assert.equal(other.message, "composer.error.failed");
  assert.equal(other.details, "storage.failed: failed with storage.failed");
  assert.equal(sendError(new Error("boom")).details, "boom");

  assert.deepEqual(stopError(failure("turn.not_found")), {
    message: "composer.error.stopFailed",
    details: "turn.not_found: failed with turn.not_found",
  });
  assert.equal(errorText("plain"), "plain");
});

test("the view store keeps each place apart and tells nobody when nothing changes", () => {
  const store = createComposerViewStore();
  const { actions } = store;
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });
  const sessionId: SessionId = newId("ses");
  const projectId: ProjectId = newId("prj");
  const a: Target = { kind: "session", sessionId };
  const b: Target = { kind: "new", projectId };
  const none: Target = { kind: "new", projectId: null };
  assert.notEqual(placeKey(b), placeKey(none));
  assert.equal(samePlace(a, { kind: "session", sessionId }), true);
  assert.equal(samePlace(a, b), false);
  assert.equal(samePlace(null, null), true);
  assert.equal(samePlace(a, null), false);

  // A place that was never entered is not written to.
  actions.setText(placeKey(a), "lost");
  assert.equal(notified, 0);
  actions.ensure(a);
  actions.ensure(a);
  actions.ensure(b);
  assert.equal(notified, 2);

  actions.setText(placeKey(a), "typed");
  actions.setText(placeKey(a), "typed");
  assert.equal(notified, 3);
  // An initial remote value never silently combines with a concurrent local edit.
  actions.reconcileDraft(placeKey(a), { text: "draft ", revision: 1 });
  assert.equal(notified, 4);
  const place = store.getSnapshot().places[placeKey(a)];
  assert.equal(place?.text, "typed");
  assert.equal(place?.conflict?.text, "draft ");
  assert.equal(place?.loaded, true);
  assert.equal(store.getSnapshot().places[placeKey(b)]?.text, "");

  const error = { message: "composer.error.failed", details: "x" } as const;
  actions.setError(placeKey(a), error);
  actions.setError(placeKey(a), { ...error });
  actions.setSending(placeKey(a), false);
  actions.setStopping(placeKey(a), null);
  actions.setSaving(placeKey(a), false);
  assert.equal(notified, 5);

  actions.setText(placeKey(b), "first message");
  actions.setSending(placeKey(b), true);
  actions.sent(placeKey(b), submittedInput(store.getSnapshot(), placeKey(b)));
  assert.equal(store.getSnapshot().places[placeKey(b)]?.text, "");
  assert.equal(store.getSnapshot().places[placeKey(b)]?.sending, false);

  const before = notified;
  actions.drop(placeKey(a));
  actions.drop(placeKey(a));
  assert.equal(notified, before + 1);
  assert.equal(store.getSnapshot().places[placeKey(a)], undefined);
  actions.requestFocus();
  assert.equal(store.getSnapshot().focusRequests, 1);
});

test("sending in a session: accepted, the text and the draft are cleared and the last error goes", async () => {
  const h = setup();
  const sessionId: SessionId = newId("ses");
  const target: Target = { kind: "session", sessionId };
  await h.enter(sessionState(sessionId), "saved draft");
  assert.equal(h.placeOf(target)?.text, "saved draft");
  h.store.actions.setError(placeKey(target), { message: "composer.error.failed", details: null });
  h.type("\n  the question  \n\n");
  assert.equal(h.flow.sendEnabled(), true);

  const sending = h.flow.send();
  assert.equal(h.placeOf(target)?.sending, true);
  assert.equal(h.placeOf(target)?.error, null);
  assert.equal(h.flow.sendEnabled(), false, "nothing is sent twice");
  await h.flow.send();
  const start = h.take("turn/start");
  assert.deepEqual(withoutId(start.params), { sessionId, input: { text: "  the question" } });
  assert.equal(h.pending.length, 0, "the scheduled draft save was cancelled");
  const turnId = newId("trn");
  start.resolve({ turnId });
  await sending;
  assert.deepEqual(h.timed, [[sessionId, turnId]]);

  assert.equal(h.placeOf(target)?.text, "");
  assert.equal(h.placeOf(target)?.sending, false);
  // The Host still has the old draft: it is emptied.
  assert.deepEqual(h.take("draft/set").params, { expectedRevision: 0, target, text: "" });
});

test("sending in a session: a failure keeps the text as the draft and shows the error; a lost connection shows unconfirmed delivery", async () => {
  const h = setup();
  const sessionId: SessionId = newId("ses");
  const target: Target = { kind: "session", sessionId };
  await h.enter(sessionState(sessionId));
  h.type("hello");

  let sending = h.flow.send();
  h.take("turn/start").reject(failure("turn.already_running"));
  await sending;
  assert.equal(h.placeOf(target)?.text, "hello");
  assert.equal(h.placeOf(target)?.sending, false);
  assert.deepEqual(h.placeOf(target)?.error, { message: "composer.error.alreadyRunning", details: null });
  const saved = h.take("draft/set");
  assert.deepEqual(saved.params, { expectedRevision: 0, target, text: "hello" });
  saved.resolve({ revision: 1 });
  await h.settle();

  // The next send of the place clears the error before it is known how it ends.
  sending = h.flow.send();
  assert.equal(h.placeOf(target)?.error, null);
  h.take("turn/start").reject(disconnected());
  await sending;
  assert.equal(h.placeOf(target)?.error?.message, "composer.error.unconfirmed");
  assert.equal(h.placeOf(target)?.text, "hello");
  assert.equal(h.placeOf(target)?.sending, false);
  assert.equal(h.pending.length, 0, "the draft is saved already");
});

test("sending from a new-session place creates the session with the default selection, opens it and starts the turn", async () => {
  const h = setup();
  const projectId: ProjectId = newId("prj");
  const origin: Target = { kind: "new", projectId };
  await h.enter(newState(projectId));
  h.type("first message");
  const sessionId: SessionId = newId("ses");
  const session: Target = { kind: "session", sessionId };

  const sending = h.flow.send();
  const first = h.take("session/start");
  assert.deepEqual(withoutId(first.params), {
    projectId,
    modelId: MODEL_ID,
    reasoning: "off",
    input: { text: "first message" },
  });
  assert.equal(h.placeOf(origin)?.text, "first message");
  assert.equal(h.placeOf(origin)?.sending, true);
  const turnId = newId("trn");
  first.resolve({ session: { id: sessionId }, turnId });
  await sending;
  assert.deepEqual(h.timed, [[sessionId, turnId]]);
  assert.deepEqual(h.opened, [sessionId]);
  assert.deepEqual(h.env.current.current, session);
  assert.equal(h.placeOf(origin)?.text, "");
  assert.equal(h.placeOf(origin)?.sending, false);
  assert.equal(h.sent.filter((r) => r.method === "turn/start").length, 0);
  assert.deepEqual(h.take("draft/get").params, { target: session });
});

test("a failed first send stays in its new-session draft and never deletes a session", async () => {
  const h = setup();
  const target: Target = { kind: "new", projectId: null };
  await h.enter(newState());
  h.type("recover");
  await saveTyped(h);
  const sending = h.flow.send();
  h.take("session/start").reject(failure("turn.model_unavailable"));
  await sending;
  assert.equal(h.placeOf(target)?.text, "recover");
  assert.equal(h.placeOf(target)?.error?.message, "composer.error.modelUnavailable");
  assert.equal(h.pending.length, 0);
  assert.deepEqual(h.opened, []);
});

test("a lost first reply is confirmed after reconnect without resending or clearing later input", async () => {
  const h = setup();
  const target: Target = { kind: "new", projectId: null };
  await h.enter(newState());
  h.type("lost reply");
  await saveTyped(h);
  const sending = h.flow.send();
  const first = h.take("session/start");
  first.reject(disconnected());
  await sending;
  assert.equal(h.placeOf(target)?.text, "lost reply");
  const reconnect = h.flow.reconnect();
  const check = h.take("session/getSendReceipt");
  const { operationId } = first.params as { operationId: string };
  assert.deepEqual(check.params, { operationId });
  h.type("new draft");
  const sessionId = newId("ses");
  check.resolve({ receipt: { operationId, sessionId, status: "succeeded", turnId: newId("trn") } });
  await reconnect;
  assert.deepEqual(h.timed, [], "receipt recovery is not a new timed send");
  assert.equal(h.placeOf(target)?.text, "new draft");
  assert.equal(h.sent.filter((r) => r.method === "session/start").length, 1);
  assert.deepEqual(h.opened, [sessionId]);
});

test("receipt recovery consumes only the original revision, regardless of the draft read order", async () => {
  for (const order of ["receipt-first", "draft-first"]) {
    for (const revision of [3, 5]) {
      const h = setup();
      const sessionId = newId("ses");
      const target = { kind: "session" as const, sessionId };
      const key = placeKey(target);
      const file = { resourceId: newId("res"), kind: "file", filename: "a", mimeType: "text/plain", sizeBytes: 1 };
      const quote = { id: "q1", kind: "diff-comment", label: "Review", markdown: "check this" };
      const input = { text: "same", attachments: [file], quotes: [quote] };
      h.go(sessionState(sessionId));
      h.take("draft/get").resolve({ revision: 3, ...input });
      await h.settle();
      const send = h.flow.send();
      const start = h.take("turn/start");
      const { operationId } = start.params as { operationId: string };
      start.reject(disconnected());
      await send;

      const reconnect = h.flow.reconnect();
      h.drafts.connected(target);
      const reload = h.take("draft/get");
      const check = h.take("session/getSendReceipt");
      const confirm = () =>
        check.resolve({ receipt: { operationId, sessionId, status: "succeeded", turnId: newId("trn") } });
      if (order === "receipt-first") {
        confirm();
        await reconnect;
        assert.deepEqual(submittedInput(h.store.getSnapshot(), key), input);
      }
      reload.resolve(structuredClone({ revision, ...input }));
      await h.settle();
      if (order === "draft-first") {
        confirm();
        await reconnect;
      }
      assert.equal(h.placeOf(target)?.conflict, null);
      if (revision === 3) {
        assert.deepEqual(h.take("draft/set").params, {
          target,
          expectedRevision: 3,
          text: "",
          attachments: [],
          quotes: [],
        });
        assert.equal(h.placeOf(target)?.error, null);
      } else {
        assert.deepEqual(submittedInput(h.store.getSnapshot(), key), input);
        assert.equal(h.placeOf(target)?.error?.message, "composer.error.previousDraftAccepted");
      }
      assert.equal(h.pending.length, 0);
      h.drafts.dispose();
    }
  }
});

test("a persistent receipt recognizes the original send without clearing newer or unversioned drafts", async () => {
  for (const legacy of [true, false]) {
    const sessionId = newId("ses");
    const target = { kind: "session" as const, sessionId };
    const storage = new Map<string, string>();
    const written = Promise.withResolvers<void>();
    const found = Promise.withResolvers<void>();
    const operations = {
      getItem(key: string) {
        if (storage.has(key)) found.resolve();
        return storage.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        storage.set(key, value);
        written.resolve();
      },
      removeItem: (key: string) => void storage.delete(key),
    };
    const first = setup(operations);
    first.go(sessionState(sessionId));
    first.take("draft/get").resolve({ text: "same", revision: 3 });
    await first.settle();
    const send = first.flow.send();
    await Promise.race([written.promise, send]);
    const start = first.take("turn/start");
    const { operationId } = start.params as { operationId: string };
    start.reject(disconnected());
    await send;
    first.drafts.dispose();
    assert.equal(storage.size, 1);
    if (legacy) for (const key of storage.keys()) storage.set(key, operationId);

    const h = setup(operations);
    h.go(sessionState(sessionId));
    h.take("draft/get").resolve({ text: "same", revision: legacy ? 3 : 5 });
    await h.settle();
    const retry = h.flow.send();
    await Promise.race([found.promise, retry]);
    const check = h.take("session/getSendReceipt");
    assert.deepEqual(check.params, { operationId });
    check.resolve({ receipt: { operationId, sessionId, status: "succeeded", turnId: newId("trn") } });
    await retry;
    assert.equal(storage.size, 0);
    assert.equal(h.placeOf(target)?.text, "same");
    assert.equal(h.placeOf(target)?.sending, false);
    assert.equal(h.pending.length, 0);
    h.drafts.dispose();
  }
});

test("an incomplete reply or a foreign receipt never consumes a desktop draft", async () => {
  const h = setup();
  const sessionId = newId("ses");
  const target = { kind: "session" as const, sessionId };
  await h.enter(sessionState(sessionId), "recover");
  const sending = h.flow.send();
  const start = h.take("turn/start");
  const { operationId } = start.params as { operationId: string };
  start.resolve({});
  await sending;
  assert.equal(h.placeOf(target)?.text, "recover");
  assert.equal(h.placeOf(target)?.error?.message, "composer.error.unconfirmed");
  for (const fields of [
    {},
    { turnId: newId("trn"), messageId: newId("que") },
    { sessionId: newId("ses"), turnId: newId("trn") },
  ]) {
    const check = h.flow.reconnect();
    h.take("session/getSendReceipt").resolve({ receipt: { operationId, sessionId, status: "succeeded", ...fields } });
    await check;
    assert.equal(h.placeOf(target)?.text, "recover");
  }
  const confirmed = h.flow.reconnect();
  h.take("session/getSendReceipt").resolve({
    receipt: { operationId, sessionId, status: "succeeded", turnId: newId("trn") },
  });
  await confirmed;
  assert.equal(h.placeOf(target)?.text, "");
  assert.equal(h.sent.filter((r) => r.method === "turn/start").length, 1);
});

test("a rejected retry cannot split a pending queue operation into a new turn", async () => {
  const h = setup();
  const sessionId = newId("ses");
  const target = { kind: "session" as const, sessionId };
  await h.enter(sessionState(sessionId, [turn("running")]), "keep");
  const first = h.flow.send();
  const queued = h.take("turn/enqueue");
  const { operationId } = queued.params as { operationId: string };
  queued.reject(disconnected());
  await first;
  const retry = h.flow.send();
  h.take("session/getSendReceipt").resolve({ receipt: null });
  await h.settle();
  const second = h.take("turn/enqueue");
  assert.deepEqual(second.params, queued.params);
  second.reject(failure("turn.not_running"));
  await h.settle();
  assert.equal(h.sent.filter((r) => r.method === "turn/start").length, 0);
  await retry;
  assert.equal(h.placeOf(target)?.text, "keep");
  const confirmed = h.flow.reconnect();
  h.take("session/getSendReceipt").resolve({
    receipt: { operationId, sessionId, status: "succeeded", messageId: newId("que") },
  });
  await confirmed;
  assert.equal(h.placeOf(target)?.text, "");
});

test("manual retry and reconnect resolving the same first send only open one session", async () => {
  const h = setup();
  await h.enter(newState(), "lost");
  const sending = h.flow.send();
  const first = h.take("session/start");
  const { operationId } = first.params as { operationId: string };
  first.reject(disconnected());
  await sending;
  const reconnect = h.flow.reconnect();
  const refreshing = h.take("session/getSendReceipt");
  const retry = h.flow.send();
  const checking = h.take("session/getSendReceipt");
  const sessionId = newId("ses");
  const receipt = { operationId, sessionId, status: "succeeded", turnId: newId("trn") };
  refreshing.resolve({ receipt });
  await reconnect;
  checking.resolve({ receipt });
  await retry;
  assert.deepEqual(h.opened, [sessionId]);
  assert.equal(h.sent.filter((r) => r.method === "session/start").length, 1);
});

test("a lost reply with no receipt retries the same operation", async () => {
  const h = setup();
  await h.enter(newState());
  h.type("first");
  let sending = h.flow.send();
  const first = h.take("session/start");
  first.reject(disconnected());
  await sending;
  sending = h.flow.send();
  h.take("session/getSendReceipt").resolve({ receipt: null });
  await h.settle();
  const retry = h.take("session/start");
  assert.deepEqual(retry.params, first.params);
  retry.resolve({ session: { id: newId("ses") }, turnId: newId("trn") });
  await sending;
  assert.deepEqual(h.timed, [], "resubmitting a lost operation cannot establish a fresh click time");
});

/** Lets the debounced save of what was typed go out and be accepted. */
async function saveTyped(h: ReturnType<typeof setup>): Promise<void> {
  const place = h.env.current.current;
  assert.ok(place !== null);
  h.drafts.save(place);
  h.take("draft/set").resolve({ revision: 1 });
  await h.settle();
}

test("leaving while a send is under way: the outcome is recorded where the send started", async () => {
  // A session: accepted after the user went elsewhere.
  let h = setup();
  const sessionId: SessionId = newId("ses");
  const target: Target = { kind: "session", sessionId };
  await h.enter(sessionState(sessionId));
  h.type("hello");
  let sending = h.flow.send();
  await h.enter(newState());
  h.take("turn/start").resolve({ turnId: newId("trn") });
  await sending;
  assert.equal(h.placeOf(target)?.text, "");
  assert.equal(h.placeOf(target)?.sending, false);

  // A session: failed after the user went elsewhere. The error waits there, and goes when the place is left again.
  h = setup();
  await h.enter(sessionState(sessionId));
  h.type("hello");
  sending = h.flow.send();
  await h.enter(newState());
  h.take("turn/start").reject(failure("session.not_found"));
  await sending;
  assert.equal(h.placeOf(target)?.text, "hello");
  assert.equal(h.placeOf(target)?.error?.message, "composer.error.sessionNotFound");
  assert.equal(h.placeOf({ kind: "new", projectId: null })?.error, null);
  h.pending.length = 0;
  h.go(sessionState(sessionId));
  assert.equal(h.placeOf(target)?.error?.message, "composer.error.sessionNotFound", "shown on coming back");
  h.go(newState());
  assert.equal(h.placeOf(target)?.error, null, "gone on leaving again");

  // A new-session place: the session is created after the user went elsewhere.
  h = setup();
  const origin: Target = { kind: "new", projectId: null };
  const elsewhere: SessionId = newId("ses");
  await h.enter(newState());
  h.type("first message");
  sending = h.flow.send();
  await h.enter(sessionState(elsewhere));
  const created: SessionId = newId("ses");
  h.take("session/start").resolve({ session: { id: created }, turnId: newId("trn") });
  await sending;
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.env.current.current, { kind: "session", sessionId: elsewhere });
  assert.equal(h.placeOf(origin)?.text, "");

  // A new-session place: creating fails after the user went elsewhere.
  h = setup();
  await h.enter(newState());
  h.type("first message");
  sending = h.flow.send();
  await h.enter(sessionState(elsewhere));
  h.take("session/start").reject(failure("model.not_found"));
  await sending;
  assert.equal(h.placeOf(origin)?.text, "first message");
  assert.equal(h.placeOf(origin)?.error?.message, "composer.error.modelUnavailable");
  assert.deepEqual(h.take("draft/set").params, { expectedRevision: 0, target: origin, text: "first message" });
});

test("an error is shown at its place until the next send, until it is closed, or until the place is left", async () => {
  const h = setup();
  const sessionId: SessionId = newId("ses");
  const target: Target = { kind: "session", sessionId };
  await h.enter(sessionState(sessionId));
  const error = { message: "composer.error.failed", details: "x" } as const;

  h.store.actions.setError(placeKey(target), error);
  h.flow.dismissError(target);
  assert.equal(h.placeOf(target)?.error, null);

  h.store.actions.setError(placeKey(target), error);
  h.go(newState());
  assert.equal(h.placeOf(target)?.error, null);
  // Staying where one is changes nothing.
  h.store.actions.setError(placeKey({ kind: "new", projectId: null }), error);
  h.go(newState());
  assert.deepEqual(h.placeOf({ kind: "new", projectId: null })?.error, error);
});

test("stopping: once per turn, over when the turn is, silent when the reply had ended by itself", async () => {
  const h = setup();
  const sessionId: SessionId = newId("ses");
  const target: Target = { kind: "session", sessionId };
  const live = turn("running");
  await h.enter(sessionState(sessionId, [live]));
  assert.equal(h.flow.stateOf(target).kind, "stop");
  assert.equal(h.flow.stopEnabled(), true);

  const stopping = h.flow.stop();
  assert.equal(h.flow.stateOf(target).kind, "stopping");
  assert.equal(h.flow.stopEnabled(), false);
  await h.flow.stop();
  assert.equal(h.sent.filter((request) => request.method === "turn/interrupt").length, 1);
  assert.deepEqual(h.pending[0]?.params, { sessionId, turnId: live.id });

  // The button follows `ctx.sessions`: the turn ends there before the request answers.
  h.env.current = sessionState(sessionId, [turn("interrupted", live.id)]);
  assert.equal(h.flow.stateOf(target).kind, "unavailable");
  h.take("turn/interrupt").resolve({});
  await stopping;
  assert.equal(h.placeOf(target)?.error, null);

  // The reply ended by itself: nothing is said.
  const next = turn("running");
  h.env.current = sessionState(sessionId, [next]);
  assert.equal(h.flow.stateOf(target).kind, "stop", "the earlier stop does not carry over");
  let again = h.flow.stop();
  h.take("turn/interrupt").reject(failure("turn.not_running"));
  await again;
  assert.equal(h.placeOf(target)?.error, null);

  // Any other failure: back to "stop", with the error.
  again = h.flow.stop();
  assert.equal(h.sent.filter((request) => request.method === "turn/interrupt").length, 2, "still stopping");
  await again;
  h.store.actions.setStopping(placeKey(target), null);
  again = h.flow.stop();
  h.take("turn/interrupt").reject(failure("storage.failed"));
  await again;
  assert.equal(h.flow.stateOf(target).kind, "stop");
  assert.equal(h.placeOf(target)?.error?.message, "composer.error.stopFailed");

  // A lost connection: back to "stop" without an error; the button says why it cannot be pressed.
  again = h.flow.stop();
  assert.equal(h.placeOf(target)?.error, null);
  h.take("turn/interrupt").reject(disconnected());
  await again;
  assert.equal(h.placeOf(target)?.error, null);
  assert.equal(h.placeOf(target)?.stopping, null);
});

test("the three commands: their conditions", async () => {
  const h = setup();
  const sessionId: SessionId = newId("ses");
  await h.enter(sessionState(sessionId, [turn("running")]));
  assert.equal(h.flow.stopEnabled(), true);
  assert.equal(h.flow.sendEnabled(), false, "empty input cannot enqueue while running");
  h.type("next");
  assert.equal(h.flow.sendEnabled(), true, "non-empty input can steer/queue while a turn is running");
  assert.equal(h.flow.focusEnabled(), true);

  // Without a connection neither sending nor stopping.
  h.env.connected = false;
  assert.equal(h.flow.stopEnabled(), false);
  assert.equal(h.flow.sendEnabled(), false);
  await h.flow.stop();
  await h.flow.send();
  assert.equal(
    h.sent.filter((request) => request.method !== "draft/get" && request.method !== "turn/queueList").length,
    0,
  );
  h.env.connected = true;

  // In the settings view Esc is not "stop" and there is no input area to focus.
  h.env.inWorkbench = false;
  assert.equal(h.flow.stopEnabled(), false);
  assert.equal(h.flow.focusEnabled(), false);
  h.env.inWorkbench = true;

  h.env.current = sessionState(sessionId, [turn("completed")]);
  assert.equal(h.flow.stopEnabled(), false);
  assert.equal(h.flow.sendEnabled(), true);
  h.env.selection = { state: "none" };
  assert.equal(h.flow.sendEnabled(), false);
  h.env.selection = OK;

  // A session that failed to load has no input area; before the restore there is no place at all.
  h.env.current = sessionState(sessionId, [], "error");
  assert.equal(h.flow.focusEnabled(), false);
  h.env.current = { current: null, view: null };
  assert.equal(h.flow.focusEnabled(), false);
  assert.equal(h.flow.sendEnabled(), false);
  assert.equal(h.flow.stopEnabled(), false);

  h.flow.focus();
  assert.equal(h.store.getSnapshot().focusRequests, 1);
});

test("a draft is read the first time a place is entered; a concurrent edit retains both copies", async () => {
  const h = setup();
  const sessionId: SessionId = newId("ses");
  const target: Target = { kind: "session", sessionId };
  h.go(sessionState(sessionId));
  assert.deepEqual(h.pending[0]?.params, { target });
  h.type("typed");
  h.take("draft/get").resolve({ revision: 4, text: "draft " });
  await h.settle();
  assert.equal(h.placeOf(target)?.text, "typed");
  assert.equal(h.placeOf(target)?.conflict?.text, "draft ");
  assert.equal(h.pending.length, 0);
  h.drafts.resolve(target, "local");
  const write = h.take("draft/set");
  assert.deepEqual(write.params, { expectedRevision: 4, target, text: "typed" });
  write.resolve({ revision: 5 });
  await h.settle();

  // Entering again reads nothing.
  h.go(newState());
  h.pending.length = 0;
  h.go(sessionState(sessionId));
  assert.equal(h.sent.filter((request) => request.method === "draft/get").length, 2, "one per place");

  // A failed read leaves the place unloaded, and says so in the log; a lost connection does not.
  const failing = setup();
  failing.go(sessionState(sessionId));
  failing.take("draft/get").reject(failure("storage.failed"));
  await failing.settle();
  assert.equal(failing.placeOf(target)?.loaded, false);
  assert.equal(failing.warnings[0]?.message, "draft load failed");
  failing.go(newState());
  failing.take("draft/get").reject(disconnected());
  await failing.settle();
  assert.equal(failing.warnings.length, 1);
});

test("a confirmed remote clear is distinct from a never-used draft, including when reconnecting", async () => {
  for (const revision of [0, 2]) {
    const h = setup();
    const sessionId = newId("ses");
    const target: Target = { kind: "session", sessionId };
    h.go(sessionState(sessionId));
    h.type("typed offline");
    h.take("draft/get").resolve({ text: "", revision });
    await h.settle();
    if (revision === 0) {
      assert.deepEqual(h.take("draft/set").params, { target, text: "typed offline", expectedRevision: 0 });
    } else {
      assert.equal(h.placeOf(target)?.text, "typed offline");
      assert.equal(h.placeOf(target)?.conflict?.revision, 2);
      h.drafts.connected(target);
      h.take("draft/get").resolve({ revision: 1, text: "stale" });
      await h.settle();
      assert.equal(h.placeOf(target)?.conflict?.revision, 2);
      h.drafts.resolve(target, "remote");
      assert.equal(h.placeOf(target)?.text, "");
      assert.equal(h.pending.length, 0);
    }
    h.drafts.dispose();
  }
});

test("a draft is saved after half a second of rest, at once on leaving, and one request at a time", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const h = setup();
    const sessionId: SessionId = newId("ses");
    const target: Target = { kind: "session", sessionId };
    await h.enter(sessionState(sessionId));

    h.type("a");
    mock.timers.tick(DRAFT_DEBOUNCE_MS - 1);
    h.type("ab");
    mock.timers.tick(DRAFT_DEBOUNCE_MS - 1);
    assert.equal(h.pending.length, 0);
    mock.timers.tick(1);
    assert.deepEqual(h.take("draft/set").params, { expectedRevision: 0, target, text: "ab" });

    // While that request is out, only the latest text is remembered; it goes out when the request returns.
    const first = h.pending.length;
    h.type("abc");
    mock.timers.tick(DRAFT_DEBOUNCE_MS);
    h.type("abcd");
    h.drafts.save(target);
    assert.equal(h.pending.length, first, "nothing while a save is under way");
    assert.equal(h.placeOf(target)?.saving, true);
    h.sent.length = 0;
    // The first request is the one taken above; answer it.
    h.store.actions.saved(placeKey(target), "ab");
    h.drafts.save(target);
    assert.deepEqual(h.take("draft/set").params, { expectedRevision: 0, target, text: "abcd" });

    // Leaving the place saves at once; unconfirmed input of an input method schedules nothing.
    h.store.actions.saved(placeKey(target), "abcd");
    h.drafts.change(target, "abcd拼", true);
    mock.timers.tick(DRAFT_DEBOUNCE_MS * 2);
    assert.equal(h.pending.length, 0);
    h.drafts.change(target, "abcd拼音", false);
    h.go(newState());
    assert.deepEqual(h.take("draft/set").params, { expectedRevision: 0, target, text: "abcd拼音" });
    h.store.actions.saved(placeKey(target), "abcd拼音");
    h.take("draft/get").resolve({ revision: 0, text: "" });
    await h.settle();

    // Emptied text is saved as empty; the window going away saves every place.
    h.go(sessionState(sessionId));
    h.type("");
    h.type("x");
    h.drafts.change({ kind: "new", projectId: null }, "y", false);
    h.drafts.saveAll();
    const saves = h.pending.map((request) => request.params);
    assert.deepEqual(saves, [
      { expectedRevision: 0, target, text: "x" },
      { expectedRevision: 0, target: { kind: "new", projectId: null }, text: "y" },
    ]);
    h.pending.length = 0;
    h.store.actions.saved(placeKey(target), "x");
    h.type("");
    mock.timers.tick(DRAFT_DEBOUNCE_MS);
    assert.deepEqual(h.take("draft/set").params, { expectedRevision: 0, target, text: "" });
  } finally {
    mock.timers.reset();
  }
});

test("a failed save is tried again with the next change; a place that is gone is forgotten", async () => {
  const h = setup();
  const sessionId: SessionId = newId("ses");
  const target: Target = { kind: "session", sessionId };
  await h.enter(sessionState(sessionId));
  h.type("a");
  h.drafts.save(target);
  h.take("draft/set").reject(failure("storage.failed"));
  await h.settle();
  assert.equal(h.warnings[0]?.message, "draft save failed");
  assert.equal(h.placeOf(target)?.text, "a");
  assert.equal(h.placeOf(target)?.saving, false);
  h.type("ab");
  h.drafts.save(target);
  assert.deepEqual(h.pending[0]?.params, { expectedRevision: 0, target, text: "ab" });

  // A lost connection is not logged; connecting again reconciles the unconfirmed write before retrying.
  h.take("draft/set").reject(disconnected());
  await h.settle();
  assert.equal(h.warnings.length, 1);
  h.drafts.connected(target);
  assert.equal(h.flow.sendEnabled(), false);
  h.take("draft/get").resolve({ revision: 0, text: "" });
  await h.settle();
  assert.deepEqual(h.pending[0]?.params, { expectedRevision: 0, target, text: "ab" });

  // The session is gone: no retry, the copy in memory is dropped.
  h.take("draft/set").reject(failure("session.not_found"));
  await h.settle();
  assert.equal(h.placeOf(target), undefined);
  assert.equal(h.warnings.length, 1);
  h.drafts.saveAll();
  assert.equal(h.pending.length, 0);

  // Told by `ctx.sessions` that a session was removed: the same.
  const other: SessionId = newId("ses");
  await h.enter(sessionState(other));
  h.type("x");
  h.drafts.sessionRemoved(other);
  assert.equal(h.placeOf({ kind: "session", sessionId: other }), undefined);
  h.drafts.saveAll();
  assert.equal(h.pending.length, 0);
});

test("connecting again reads the draft of the current place when it could not be read before", async () => {
  const h = setup();
  const sessionId: SessionId = newId("ses");
  const target: Target = { kind: "session", sessionId };
  h.go(sessionState(sessionId));
  h.take("draft/get").reject(disconnected());
  await h.settle();
  h.type("typed offline");
  h.drafts.save(target);
  assert.equal(h.pending.length, 0, "nothing is saved before the draft is known");

  h.drafts.connected(target);
  h.take("draft/get").resolve({ revision: 5, text: "old " });
  await h.settle();
  assert.equal(h.placeOf(target)?.text, "typed offline");
  assert.equal(h.placeOf(target)?.conflict?.text, "old ");
  h.drafts.resolve(target, "remote");
  assert.equal(h.placeOf(target)?.text, "old ");
  assert.equal(h.pending.length, 0);
  h.drafts.connected(target);
  h.take("draft/get").resolve({ text: "newer", revision: 6 });
  await h.settle();
  assert.equal(h.placeOf(target)?.text, "newer");
  h.drafts.updated(sessionId, 6);
  assert.equal(h.pending.length, 0);
});

test("reconnect invalidates a hidden session without reading every cached draft or sending stale text", async () => {
  const h = setup();
  const a = sessionState(newId("ses"));
  const b = sessionState(newId("ses"));
  const hidden = a.current;
  const shown = b.current;
  assert.ok(hidden && shown);
  await h.enter(a, "previous");
  await h.enter(b);
  h.drafts.connected(shown);
  assert.equal(h.pending.length, 1);
  const foreground = h.take("draft/get");
  assert.deepEqual(foreground.params, { target: shown });
  foreground.resolve({ revision: 0, text: "" });
  await h.settle();
  h.go(a);
  assert.equal(h.flow.sendEnabled(), false, "the previous connection's text is not ready for sending");
  const reload = h.take("draft/get");
  assert.deepEqual(reload.params, { target: hidden });
  const quote = { id: "q", kind: "diff-comment", label: "Review", markdown: "new note" };
  const file = { resourceId: newId("res"), kind: "file", filename: "app.ts", mimeType: "text/plain", sizeBytes: 6 };
  reload.resolve({ revision: 2, text: "on another device", attachments: [file], quotes: [quote] });
  await h.settle();
  assert.equal(h.placeOf(hidden)?.text, "on another device");
  assert.deepEqual(h.store.getSnapshot().attachmentsByPlace[placeKey(hidden)], [file]);
  assert.deepEqual(h.store.getSnapshot().quotesByPlace[placeKey(hidden)], [quote]);
  assert.equal(h.flow.sendEnabled(), true);
});

test("reconnect supersedes the pending initial read, including a late disconnect", async () => {
  const h = setup();
  const sessionId = newId("ses");
  const target: Target = { kind: "session", sessionId };
  h.go(sessionState(sessionId));
  const before = h.take("draft/get");
  h.drafts.connected(target);
  const current = h.take("draft/get");
  before.reject(disconnected());
  await h.settle();
  h.drafts.updated(sessionId, 7);
  assert.equal(h.pending.length, 0, "a late callback must not free the new read");
  current.resolve({ text: "server", revision: 7 });
  await h.settle();
  assert.equal(h.placeOf(target)?.text, "server");
});

test("a write from the old connection cannot undo a resolved conflict or drop a current draft", async () => {
  for (const late of ["accepted", "gone"]) {
    const h = setup();
    const sessionId = newId("ses");
    const target: Target = { kind: "session", sessionId };
    await h.enter(sessionState(sessionId));
    h.type("mine");
    h.drafts.save(target);
    const old = h.take("draft/set");
    h.drafts.connected(target);
    h.take("draft/get").resolve({ text: "new content", revision: 5 });
    await h.settle();
    assert.equal(h.placeOf(target)?.conflict?.revision, 5);
    h.drafts.resolve(target, "remote");
    if (late === "accepted") old.resolve({ revision: 1 });
    else old.reject(failure("session.not_found"));
    await h.settle();
    assert.equal(h.placeOf(target)?.text, "new content");
    assert.equal(h.placeOf(target)?.saved, "new content");
    assert.equal(h.placeOf(target)?.revision, 5);
    assert.equal(h.pending.length, 0);
  }
});

test("a lost write cannot replace the user's edit back to the last saved value", async () => {
  for (const disconnectedEarly of [true, false]) {
    const h = setup();
    const sessionId = newId("ses");
    const target: Target = { kind: "session", sessionId };
    h.go(sessionState(sessionId));
    h.take("draft/get").resolve({ revision: 3, text: "original" });
    await h.settle();
    h.type("transient");
    h.drafts.save(target);
    const write = h.take("draft/set");
    h.type("original");
    if (disconnectedEarly) {
      write.reject(disconnected());
      await h.settle();
    }
    h.drafts.connected(target);
    h.take("draft/get").resolve({ revision: 4, text: "transient" });
    await h.settle();
    assert.equal(h.placeOf(target)?.text, "original");
    assert.equal(h.placeOf(target)?.conflict?.text, "transient");
    h.drafts.resolve(target, "local");
    const retry = h.take("draft/set");
    assert.deepEqual(retry.params, { target, text: "original", expectedRevision: 4 });
    retry.resolve({ revision: 5 });
    await h.settle();
    h.drafts.dispose();
  }
});

test("a reconnect reads each visible draft once, and preserves an offline change at its confirmed revision", async () => {
  const h = setup();
  const a: Target = { kind: "session", sessionId: newId("ses") };
  const b: Target = { kind: "session", sessionId: newId("ses") };
  h.go(sessionState(a.sessionId));
  h.take("draft/get").resolve({ revision: 7, text: "base" });
  await h.settle();
  h.drafts.connected(a, b, a);
  assert.equal(h.pending.length, 2);
  h.type("new");
  h.take("draft/get").resolve({ revision: 7, text: "base" });
  h.take("draft/get").resolve({ revision: 5, text: "in another pane" });
  await h.settle();
  assert.equal(h.placeOf(a)?.conflict, null);
  assert.equal(h.placeOf(b)?.text, "in another pane");
  assert.deepEqual(h.take("draft/set").params, { target: a, text: "new", expectedRevision: 7 });
  h.drafts.dispose();
});

test("a second window's new-session project draft is read on reconnect only when visible", async () => {
  const h = setup();
  const projectId = newId("prj");
  const project: Target = { kind: "new", projectId };
  const foreground = sessionState(newId("ses"));
  assert.ok(foreground.current);
  await h.enter(newState(projectId));
  await h.enter(foreground);
  h.drafts.connected(foreground.current);
  assert.equal(h.pending.length, 1);
  h.take("draft/get").resolve({ revision: 0, text: "" });
  await h.settle();
  h.go(newState(projectId));
  assert.equal(h.flow.sendEnabled(), false);
  h.take("draft/get").resolve({ revision: 2, text: "other window" });
  await h.settle();
  assert.equal(h.placeOf(project)?.text, "other window");
  h.drafts.connected(project, project);
  assert.equal(h.pending.length, 1);
  h.take("draft/get").resolve({ revision: 3, text: "" });
  await h.settle();
  assert.equal(h.placeOf(project)?.text, "");
  h.drafts.dispose();
});

test("an unconfirmed write that disconnected before reconnect checks Host first and blocks send until reconciled", async () => {
  for (const outcome of ["uncommitted", "committed", "conflict"] as const) {
    const h = setup();
    const sid = newId("ses");
    const target: Target = { kind: "session", sessionId: sid };
    h.go(sessionState(sid));
    h.take("draft/get").resolve({ revision: 3, text: "A" });
    await h.settle();

    h.type("B");
    h.drafts.save(target);
    h.take("draft/set").reject(disconnected());
    await h.settle();

    h.drafts.connected(target);
    assert.equal(h.placeOf(target)?.loaded, false);
    assert.equal(h.flow.sendEnabled(), false);
    assert.equal(h.pending.length, 1);
    const check = h.take("draft/get");
    assert.deepEqual(check.params, { target });

    if (outcome === "uncommitted") {
      check.resolve({ revision: 3, text: "A" });
      await h.settle();
      assert.deepEqual(h.take("draft/set").params, { target, text: "B", expectedRevision: 3 });
      assert.equal(h.flow.sendEnabled(), true);
    } else if (outcome === "committed") {
      check.resolve({ revision: 4, text: "B" });
      await h.settle();
      assert.equal(h.pending.length, 0);
      assert.equal(h.placeOf(target)?.revision, 4);
      assert.equal(h.placeOf(target)?.writeUnconfirmed, false);
      assert.equal(h.flow.sendEnabled(), true);
    } else {
      check.resolve({ revision: 4, text: "remote" });
      await h.settle();
      assert.equal(h.pending.length, 0);
      assert.equal(h.placeOf(target)?.text, "B");
      assert.equal(h.placeOf(target)?.conflict?.text, "remote");
      assert.equal(h.flow.sendEnabled(), false);
    }
    h.drafts.dispose();
  }
});

test("a hidden session disconnected mid-send reloads on return and checks Host before clearing on late send completion", async () => {
  // Case 1: send fails after reconnect while hidden -> stays lazy, reloads when opened, blocks stale send.
  {
    const h = setup();
    const a = sessionState(newId("ses"));
    const b = sessionState(newId("ses"));
    const hidden = a.current;
    const shown = b.current;
    assert.ok(hidden && shown);
    h.go(a);
    h.take("draft/get").resolve({ revision: 3, text: "old" });
    await h.settle();

    const sending = h.flow.send(hidden);
    const start = h.take("turn/start");
    h.go(b);
    h.take("draft/get").resolve({ revision: 0, text: "" });
    await h.settle();

    h.drafts.connected(shown);
    assert.equal(h.pending.length, 1, "does not eagerly load hidden sending session");
    h.take("draft/get").resolve({ revision: 0, text: "" });
    await h.settle();

    start.reject(disconnected());
    await sending;
    assert.equal(h.pending.length, 0);

    h.go(a);
    assert.equal(h.flow.sendEnabled(), false);
    const reload = h.take("draft/get");
    assert.deepEqual(reload.params, { target: hidden });
    reload.resolve({ revision: 4, text: "from another device" });
    await h.settle();
    assert.equal(h.placeOf(hidden)?.text, "from another device");
    assert.equal(h.flow.sendEnabled(), true);
    h.drafts.dispose();
  }

  // Case 2: send succeeds after reconnect while hidden -> checks Host before clearing so newer revision is not wiped.
  for (const hostRev of [3, 4] as const) {
    const h = setup();
    const a = sessionState(newId("ses"));
    const b = sessionState(newId("ses"));
    const hidden = a.current;
    const shown = b.current;
    assert.ok(hidden && shown);
    h.go(a);
    h.take("draft/get").resolve({ revision: 3, text: "old" });
    await h.settle();

    const sending = h.flow.send(hidden);
    const start = h.take("turn/start");
    h.go(b);
    h.take("draft/get").resolve({ revision: 0, text: "" });
    await h.settle();

    h.drafts.connected(shown);
    h.take("draft/get").resolve({ revision: 0, text: "" });
    await h.settle();

    start.resolve({ turnId: newId("trn") });
    await sending;
    const check = h.take("draft/get");
    assert.deepEqual(check.params, { target: hidden });
    if (hostRev === 3) {
      check.resolve({ revision: 3, text: "old" });
      await h.settle();
      assert.deepEqual(h.take("draft/set").params, { target: hidden, text: "", expectedRevision: 3 });
    } else {
      check.resolve({ revision: 4, text: "newer on web" });
      await h.settle();
      assert.equal(h.pending.length, 0, "must not overwrite newer revision with empty draft");
      assert.equal(h.placeOf(hidden)?.revision, 4);
      assert.equal(h.placeOf(hidden)?.text, "newer on web");
      assert.equal(h.placeOf(hidden)?.conflict, null);
    }
    h.drafts.dispose();
  }
});

test("editing a hidden invalidated session loads once and reconciles, while a failed read never busy-loops", async () => {
  const h = setup();
  const a = sessionState(newId("ses"));
  const b = sessionState(newId("ses"));
  const hidden = a.current;
  const shown = b.current;
  assert.ok(hidden && shown);
  const quote = { id: "q1", kind: "diff-comment" as const, label: "a.ts:1", markdown: "> note" };
  h.go(a);
  h.take("draft/get").resolve({ revision: 3, text: "draft", quotes: [quote] });
  await h.settle();
  h.go(b);
  h.take("draft/get").resolve({ revision: 0, text: "" });
  await h.settle();

  h.drafts.connected(shown);
  h.take("draft/get").resolve({ revision: 0, text: "" });
  await h.settle();
  assert.equal(h.placeOf(hidden)?.loaded, false);

  // Hidden quote removal triggers one draft/get, reconciles, and saves removal to Host.
  h.store.actions.removeQuote(placeKey(hidden), quote.id);
  h.drafts.save(hidden);
  const check = h.take("draft/get");
  assert.deepEqual(check.params, { target: hidden });
  check.resolve({ revision: 3, text: "draft", quotes: [quote] });
  await h.settle();
  const write = h.take("draft/set");
  assert.deepEqual(write.params, { target: hidden, text: "draft", quotes: [], expectedRevision: 3 });
  write.resolve({ revision: 4 });
  await h.settle();

  // If that deferred load fails, repeated save/saveAll must NOT busy-loop!
  h.drafts.connected(shown);
  h.take("draft/get").resolve({ revision: 0, text: "" });
  await h.settle();
  h.drafts.change(hidden, "edited while hidden", false);
  h.drafts.saveAll();
  h.take("draft/get").reject(failure("storage.failed"));
  await h.settle();
  assert.equal(h.pending.length, 0);
  h.drafts.save(hidden);
  h.drafts.saveAll();
  assert.equal(h.pending.length, 0, "failed deferred read must not loop");
  h.drafts.dispose();
});

test("non-conflict save failure honors queued draft/updated, atomic save updates store once, and stale write tokens cannot touch recreated places", async () => {
  const h = setup();
  const sid = newId("ses");
  const target: Target = { kind: "session", sessionId: sid };
  h.go(sessionState(sid));
  h.take("draft/get").resolve({ revision: 3, text: "A" });
  await h.settle();

  // Save fails with non-conflict error after draft/updated(4) arrived -> must trigger draft/get!
  h.type("B");
  h.drafts.save(target);
  const failingWrite = h.take("draft/set");
  h.drafts.updated(sid, 4);
  assert.equal(h.pending.length, 0);
  failingWrite.reject(failure("storage.failed"));
  await h.settle();
  const refresh = h.take("draft/get");
  assert.deepEqual(refresh.params, { target });
  refresh.resolve({ revision: 4, text: "remote4" });
  await h.settle();
  assert.equal(h.placeOf(target)?.conflict?.revision, 4);

  // Atomic saved commit: saving text + attachment + quote never exposes saving=false with stale saved attachments/quotes.
  h.drafts.resolve(target, "remote");
  const att = {
    resourceId: newId("res"),
    kind: "file" as const,
    filename: "f.txt",
    mimeType: "text/plain",
    sizeBytes: 5,
  };
  const quote = { id: "q-atomic", kind: "code" as const, label: "x.ts", markdown: "`x`" };
  h.type("with meta");
  h.store.actions.addAttachment(placeKey(target), att);
  h.store.actions.addQuote(placeKey(target), quote);
  h.drafts.save(target);
  const metaWrite = h.take("draft/set");
  let sawInconsistent = false;
  const off = h.store.subscribe(() => {
    const snap = h.store.getSnapshot();
    const p = snap.places[placeKey(target)];
    if (p && !p.saving && p.revision === 5) {
      if (
        (snap.savedAttachmentsByPlace[placeKey(target)]?.length ?? 0) !== 1 ||
        (snap.savedQuotesByPlace[placeKey(target)]?.length ?? 0) !== 1
      ) {
        sawInconsistent = true;
      }
    }
  });
  metaWrite.resolve({ revision: 5 });
  await h.settle();
  off();
  assert.equal(sawInconsistent, false);

  // Same-connection drop + re-ensure invalidates old write token even while a new write is saving.
  const proj: Target = { kind: "new", projectId: newId("prj") };
  await h.enter(newState(proj.projectId));
  h.type("first");
  h.drafts.save(proj);
  const abandoned = h.take("draft/set");
  h.store.actions.drop(placeKey(proj));
  h.drafts.enter(proj, null);
  h.take("draft/get").resolve({ revision: 0, text: "fresh" });
  await h.settle();
  h.type("second");
  h.drafts.save(proj);
  const active = h.take("draft/set");
  abandoned.resolve({ revision: 9 });
  await h.settle();
  assert.equal(h.placeOf(proj)?.saving, true);
  assert.equal(h.placeOf(proj)?.saved, "fresh");
  assert.equal(h.placeOf(proj)?.revision, 0);
  active.resolve({ revision: 1 });
  await h.settle();
  assert.equal(h.placeOf(proj)?.text, "second");
  assert.equal(h.placeOf(proj)?.saved, "second");
  assert.equal(h.placeOf(proj)?.revision, 1);
  h.drafts.dispose();
});

test("active conflict ignores lower draft/updated, serializes resolve with in-flight load, and keeps rev-0 initialContent conflict across reconnect", async () => {
  const h = setup();
  const sid = newId("ses");
  const target: Target = { kind: "session", sessionId: sid };
  h.go(sessionState(sid));
  h.take("draft/get").resolve({ revision: 2, text: "base" });
  await h.settle();
  h.type("mine");
  h.drafts.updated(sid, 5);
  h.take("draft/get").resolve({ revision: 5, text: "remote5" });
  await h.settle();
  assert.equal(h.placeOf(target)?.conflict?.revision, 5);

  // Stale draft/updated <= conflict.revision must be ignored.
  h.drafts.updated(sid, 3);
  h.drafts.updated(sid, 4);
  h.drafts.updated(sid, 5);
  assert.equal(h.pending.length, 0);

  // Higher draft/updated(6) starts load; resolve("local") waits for in-flight load instead of racing rev 5 draft/set.
  h.drafts.updated(sid, 6);
  const rev6Read = h.take("draft/get");
  h.drafts.resolve(target, "local");
  assert.equal(h.pending.length, 0, "resolve waits for in-flight draft/get");
  rev6Read.resolve({ revision: 6, text: "remote6" });
  await h.settle();
  assert.equal(h.pending.length, 0);
  assert.equal(h.placeOf(target)?.conflict?.revision, 6);
  assert.equal(h.placeOf(target)?.text, "mine");

  // When an in-flight reconnect refresh returns the same conflict revision, resolve("local") saves once load finishes.
  h.drafts.connected(target);
  const sameRevRead = h.take("draft/get");
  h.drafts.resolve(target, "local");
  assert.equal(h.pending.length, 0);
  sameRevRead.resolve({ revision: 6, text: "remote6" });
  await h.settle();
  const resolvedWrite = h.take("draft/set");
  assert.deepEqual(resolvedWrite.params, { target, text: "mine", expectedRevision: 6 });
  resolvedWrite.resolve({ revision: 7 });
  await h.settle();
  assert.equal(h.placeOf(target)?.conflict, null);
  assert.equal(h.placeOf(target)?.revision, 7);
  h.drafts.dispose();

  // Defensive rev-0 initialContent conflict must not vanish on reconnect returning the same rev 0.
  const h0 = setup();
  const sid0 = newId("ses");
  const target0: Target = { kind: "session", sessionId: sid0 };
  h0.go(sessionState(sid0));
  h0.type("offline");
  h0.take("draft/get").resolve({ revision: 0, text: "remote0" });
  await h0.settle();
  assert.equal(h0.placeOf(target0)?.conflict?.text, "remote0");
  h0.drafts.connected(target0);
  const reread0 = h0.take("draft/get");
  assert.deepEqual(reread0.params, { target: target0 });
  reread0.resolve({ revision: 0, text: "remote0" });
  await h0.settle();
  assert.equal(h0.placeOf(target0)?.conflict?.text, "remote0");
  assert.equal(h0.pending.length, 0);
  h0.drafts.dispose();
});

test("new-session drafts stay within their projects", async () => {
  const a: ProjectId = newId("prj");
  const b: ProjectId = newId("prj");
  const placeA: Target = { kind: "new", projectId: a };
  const placeB: Target = { kind: "new", projectId: b };

  let h = setup();
  await h.enter(newState(a));
  h.type("words");
  h.go(newState(b));
  const write = h.take("draft/set");
  assert.deepEqual(write.params, { expectedRevision: 0, target: placeA, text: "words" });
  write.resolve({ revision: 1 });
  h.take("draft/get").resolve({ text: "", revision: 0 });
  await h.settle();
  assert.equal(h.placeOf(placeB)?.text, "");
  assert.equal(h.placeOf(placeA)?.text, "words");
  assert.equal(h.pending.length, 0);

  h = setup();
  await h.enter(newState(a));
  h.type("words");
  h.go(newState(b));
  h.take("draft/set").resolve({ revision: 1 });
  h.take("draft/get").resolve({ revision: 0, text: "kept" });
  await h.settle();
  assert.equal(h.placeOf(placeB)?.text, "kept");
  assert.equal(h.placeOf(placeA)?.text, "words");
  assert.equal(h.pending.length, 0);
  // Going back shows it again, without a request.
  h.go(newState(a));
  assert.equal(h.placeOf(placeA)?.text, "words");
  assert.equal(h.pending.length, 0);

  // No text: the place's draft shows.
  h = setup();
  await h.enter(newState(a));
  await h.enter(newState(b), "draft of b");
  assert.equal(h.placeOf(placeB)?.text, "draft of b");
  assert.equal(h.placeOf(placeA)?.text, "");

  // From a session nothing follows: the text is that session's draft.
  h = setup();
  const sessionId: SessionId = newId("ses");
  await h.enter(sessionState(sessionId));
  h.type("for the session");
  h.go(newState(a));
  h.take("draft/set").resolve({ revision: 1 });
  h.take("draft/get").resolve({ revision: 0, text: "" });
  await h.settle();
  assert.equal(h.placeOf(placeA)?.text, "");
  assert.equal(h.placeOf({ kind: "session", sessionId })?.text, "for the session");

  // A deleted project never writes into an unrelated new-session draft.
  h = setup();
  const none: Target = { kind: "new", projectId: null };
  await h.enter(newState(a));
  h.type("orphan");
  h.go(newState(null));
  h.take("draft/set").reject(failure("project.not_found"));
  h.take("draft/get").resolve({ revision: 0, text: "" });
  await h.settle();
  assert.equal(h.placeOf(none)?.text, "");
  assert.equal(h.placeOf(placeA), undefined);
  assert.equal(h.pending.length, 0);
});

test("pending uploads block both sending paths but never block stop", async () => {
  const h = setup();
  const sessionId = newId("ses");
  const target = { kind: "session" as const, sessionId };
  const key = placeKey(target);
  await h.enter(sessionState(sessionId), "hello");
  h.store.actions.beginStaging(key, [
    { id: "1", name: "a" },
    { id: "2", name: "b" },
  ]);
  await h.flow.send();
  assert.equal(h.pending.length, 0);
  h.store.actions.finishStaging(key, "1");
  const place = h.placeOf(target);
  assert.deepEqual(sendState(input({ place })), { kind: "unavailable", reason: "composer.attach.preparing" });
  const running = newId("trn");
  assert.deepEqual(sendState(input({ place, running })), { kind: "stop" });
  assert.equal(canEnqueue(input({ place, running })), false);
  h.store.actions.finishStaging(key, "2");
  assert.equal(h.flow.sendEnabled(), true);
});
test("a send receipt consumes only the submitted text, attachments and exact quote versions", async () => {
  const h = setup();
  const sessionId = newId("ses");
  const target = { kind: "session" as const, sessionId };
  const key = placeKey(target);
  await h.enter(sessionState(sessionId), "hello");
  const first = {
    kind: "file" as const,
    resourceId: newId("res"),
    filename: "a",
    mimeType: "text/plain",
    sizeBytes: 1,
  };
  const second = { ...first, resourceId: newId("res"), filename: "b" };
  const quote = { id: "q-1", kind: "diff-comment" as const, label: "x", markdown: "old" };
  const updated = { ...quote, markdown: "new" };
  const { actions } = h.store;
  actions.addQuote(key, quote);
  actions.addAttachment(key, first);
  const sending = h.flow.send();
  const start = h.take("turn/start");
  actions.addAttachment(key, second);
  actions.addQuote(key, updated);
  actions.setText(key, "replacement");
  start.resolve({ turnId: newId("trn") });
  await sending;
  assert.deepEqual(submittedInput(h.store.getSnapshot(), key), {
    text: "replacement",
    quotes: [updated],
    attachments: [second],
  });
  assert.deepEqual(withoutId(start.params), { sessionId, input: { text: "old\n\nhello", attachments: [first] } });
});
test("thumbnail budget evicts older entries and late reads cannot revive removed items", () => {
  const store = createComposerViewStore();
  const { actions } = store;
  const target = { kind: "session" as const, sessionId: newId("ses") };
  actions.ensure(target);
  const key = placeKey(target);
  const ids = [newId("res"), newId("res"), newId("res")];
  for (const resourceId of ids) {
    actions.addAttachment(key, { kind: "image", resourceId, filename: "a", mimeType: "image/png", sizeBytes: 10 });
    actions.setThumbnail(resourceId, "x".repeat(1500000));
  }
  assert.deepEqual(Object.keys(store.getSnapshot().thumbnails), ids.slice(1));
  const last = ids.at(-1);
  assert.ok(last);
  actions.removeAttachment(key, last);
  actions.trimThumbnails();
  actions.setThumbnail(last, "late");
  assert.deepEqual(Object.keys(store.getSnapshot().thumbnails), ids.slice(1, 2));
});

test("shouldSendOnKeyDown honors Enter vs Ctrl+Enter mode", () => {
  const key = (
    overrides: Partial<{ key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }> = {},
  ) => ({
    key: "Enter",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides,
  });
  assert.equal(sendKeyLabel("enter"), "Enter");
  assert.equal(sendKeyLabel("ctrl+enter"), "Ctrl+Enter");

  assert.equal(shouldSendOnKeyDown(key(), "enter"), true);
  assert.equal(shouldSendOnKeyDown(key({ shiftKey: true }), "enter"), false);
  assert.equal(shouldSendOnKeyDown(key({ ctrlKey: true }), "enter"), false);

  assert.equal(shouldSendOnKeyDown(key(), "ctrl+enter"), false);
  assert.equal(shouldSendOnKeyDown(key({ shiftKey: true }), "ctrl+enter"), false);
  assert.equal(shouldSendOnKeyDown(key({ ctrlKey: true }), "ctrl+enter"), true);
  assert.equal(shouldSendOnKeyDown(key({ metaKey: true }), "ctrl+enter", false), false);
  assert.equal(shouldSendOnKeyDown(key({ metaKey: true }), "ctrl+enter", true), true);
  assert.equal(shouldSendOnKeyDown(key({ ctrlKey: true }), "ctrl+enter", true), false);
  assert.equal(shouldSendOnKeyDown(key({ ctrlKey: true, shiftKey: true }), "ctrl+enter"), false);
  assert.equal(shouldSendOnKeyDown(key({ key: "a", ctrlKey: true }), "ctrl+enter"), false);
});

test("mid-turn send enqueues with Steer by default or Queue when toggled, and queue actions call Host RPCs", async () => {
  const h = setup();
  const sessionId: SessionId = newId("ses");
  const target: Target = { kind: "session", sessionId };
  await h.enter(sessionState(sessionId, [turn("running")]));
  h.type("switch to plan B");
  assert.equal(h.flow.sendEnabled(), true);

  const sending = h.flow.send();
  const enq = h.take("turn/enqueue");
  assert.equal(h.beginReply.mock.callCount(), 0);
  assert.deepEqual(withoutId(enq.params), { sessionId, text: "switch to plan B", mode: "steer" });
  const msgId = newId("que");
  enq.resolve({
    message: { id: msgId, sessionId, mode: "steer", text: "switch to plan B", position: 1, createdAt: 1, updatedAt: 1 },
  });
  await sending;
  assert.equal(h.placeOf(target)?.text, "");

  h.env.midTurnSendMode = "queue";
  h.type("next step after completion");
  const sending2 = h.flow.send();
  const enq2 = h.take("turn/enqueue");
  assert.deepEqual(withoutId(enq2.params), { sessionId, text: "next step after completion", mode: "queue" });
  enq2.resolve({
    message: {
      id: newId("que"),
      sessionId,
      mode: "queue",
      text: "next step after completion",
      position: 2,
      createdAt: 2,
      updatedAt: 2,
    },
  });
  await sending2;

  const updating = h.flow.updateQueued(sessionId, msgId, "updated steer");
  const upd = h.take("turn/queueUpdate");
  assert.deepEqual(upd.params, { sessionId, messageId: msgId, text: "updated steer" });
  upd.resolve({
    message: { id: msgId, sessionId, mode: "steer", text: "updated steer", position: 1, createdAt: 1, updatedAt: 3 },
  });
  assert.equal(await updating, true);
  const failed = h.flow.updateQueued(sessionId, msgId, "retry me");
  h.take("turn/queueUpdate").reject(disconnected());
  assert.equal(await failed, false);

  const promoting = h.flow.promoteQueued(sessionId, msgId, "steer");
  const prom = h.take("turn/queuePromote");
  assert.deepEqual(prom.params, { sessionId, messageId: msgId, mode: "steer" });
  prom.resolve({ messages: [] });
  await promoting;

  const removing = h.flow.removeQueued(sessionId, msgId);
  const rem = h.take("turn/queueRemove");
  assert.deepEqual(rem.params, { sessionId, messageId: msgId });
  rem.resolve({});
  await removing;
});

test("mention detection & formatting handles plain, quoted spaces, and session tokens", () => {
  assert.deepEqual(detectMentionAtCursor("check @src/app", 14), {
    start: 6,
    end: 14,
    query: "src/app",
    quoted: false,
  });
  assert.deepEqual(detectMentionAtCursor('open @"my folder/file', 21), {
    start: 5,
    end: 21,
    query: "my folder/file",
    quoted: true,
  });
  // Email address must not trigger `@` mention.
  assert.equal(detectMentionAtCursor("user@example.com", 16), null);
  assert.equal(formatPathMention("src/index.ts", false), "@src/index.ts ");
  assert.equal(formatPathMention("src/components", true), "@src/components/ ");
  assert.equal(formatPathMention("my docs/plan v1.md", false), '@"my docs/plan v1.md" ');
  assert.equal(formatSessionMention("ses_123", "Refactor [API]"), "@[Refactor API](sokami-session:ses_123) ");

  const active = detectMentionAtCursor("see @src/in now", 11);
  assert.ok(active !== null);
  assert.deepEqual(applyMentionReplacement("see @src/in now", active, "@src/index.ts "), {
    text: "see @src/index.ts  now",
    cursor: 18,
  });
});

test("non-vision model blocks image attachments in sendState while attachment-only text enables send", () => {
  assert.deepEqual(
    sendState(
      input({
        place: { text: "", sending: false, stopping: null },
        attachmentsCount: 1,
        hasImageAttachments: true,
      }),
    ),
    { kind: "unavailable", reason: "composer.send.imagesUnsupported" },
  );
  // Vision-capable model allows image-only send with empty text.
  const visionSelection: ResolvedSelection = {
    ...OK,
    model: { ...MODEL, input: ["text", "image"] },
  };
  assert.deepEqual(
    sendState(
      input({
        place: { text: "", sending: false, stopping: null },
        selection: visionSelection,
        attachmentsCount: 1,
        hasImageAttachments: true,
      }),
    ),
    { kind: "send" },
  );
  // Non-image attachment (file/paste) is allowed on text-only models even with empty text.
  assert.deepEqual(
    sendState(
      input({
        place: { text: "", sending: false, stopping: null },
        attachmentsCount: 1,
        hasImageAttachments: false,
      }),
    ),
    { kind: "send" },
  );
  assert.deepEqual(sendError(failure("turn.images_unsupported")), {
    message: "composer.error.imagesUnsupported",
    details: null,
  });
});

test("quote-only drafts persist and merge by revision, preserving remote attachments and later additions", async () => {
  const h = setup();
  const sid = newId("ses");
  const target: Target = { kind: "session", sessionId: sid };
  const key = placeKey(target);
  const quote: ComposerQuote = { kind: "diff-comment", id: "a", label: "x", markdown: "hello" };
  const source = {
    resourceId: newId("res"),
    kind: "file" as const,
    filename: "f",
    mimeType: "text/plain",
    sizeBytes: 10,
  };
  h.go(sessionState(sid));
  h.take("draft/get").resolve({ text: "", attachments: [source], quotes: [quote], revision: 6 });
  await h.settle();
  assert.equal(h.flow.sendEnabled(), true);
  assert.deepEqual(h.store.getSnapshot().quotesByPlace[key], [quote]);
  h.store.actions.addQuote(key, { ...quote, markdown: "new" });
  h.drafts.save(target);
  const save = h.take("draft/set");
  assert.deepEqual(save.params, {
    target,
    text: "",
    attachments: [source],
    quotes: [{ ...quote, markdown: "new" }],
    expectedRevision: 6,
  });
  h.store.actions.removeQuote(key, "a");
  save.resolve({ revision: 7 });
  await h.settle();
  const clear = h.take("draft/set");
  assert.deepEqual(clear.params, { target, text: "", attachments: [source], quotes: [], expectedRevision: 7 });
  clear.reject(failure("draft.conflict"));
  await h.settle();
  h.take("draft/get").resolve({
    text: "",
    quotes: [{ ...quote, markdown: "remote" }],
    attachments: [source],
    revision: 8,
  });
  await h.settle();
  assert.equal(h.placeOf(target)?.conflict?.quotes?.[0]?.markdown, "remote");
  h.drafts.resolve(target, "remote");
  const sending = h.flow.send();
  const start = h.take("turn/start");
  assert.deepEqual(withoutId(start.params), { sessionId: sid, input: { text: "remote", attachments: [source] } });
  h.store.actions.addQuote(key, { ...quote, id: "other" });
  start.resolve({ turnId: newId("trn") });
  await sending;
  assert.deepEqual(h.take("draft/set").params, {
    target,
    text: "",
    attachments: [],
    quotes: [{ ...quote, id: "other" }],
    expectedRevision: 8,
  });
});

test("staged quotes enable send/enqueue, serialize verbatim into user.message, and clear on sent", async () => {
  const quote: ComposerQuote = {
    id: "q-1",
    kind: "diff-comment",
    label: "src/app.ts:10-12",
    detail: "rename variable",
    markdown: "> 批注 `src/app.ts:10-12`\n\n请重命名这个变量",
  };
  assert.equal(composeMessageWithQuotes([], "  hello  "), "  hello");
  assert.equal(composeMessageWithQuotes([quote], ""), quote.markdown);
  assert.equal(composeMessageWithQuotes([quote], "顺便补个测试"), `${quote.markdown}\n\n顺便补个测试`);

  assert.deepEqual(
    sendState(
      input({
        place: { text: "", sending: false, stopping: null },
        quotesCount: 1,
      }),
    ),
    { kind: "send" },
  );

  const h = setup();
  const sessionId: SessionId = newId("ses");
  const target: Target = { kind: "session", sessionId };
  await h.enter(sessionState(sessionId));
  h.store.actions.addQuote(placeKey(target), quote);
  assert.equal(h.flow.sendEnabled(), true);

  const sending = h.flow.send();
  const start = h.take("turn/start");
  assert.deepEqual(withoutId(start.params), { sessionId, input: { text: quote.markdown } });
  start.resolve({ turnId: newId("trn") });
  await sending;
  assert.equal(h.store.getSnapshot().quotesByPlace[placeKey(target)], undefined);
});
