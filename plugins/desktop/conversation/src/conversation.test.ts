// Tests for what the desktop plugin `conversation` works out without React: the main view, the turn footers,
// retry chains, the wording of errors, the project location, the view store, the operations, the links
// the conversation opens and the source of a turn's items.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type ItemId, type ModelId, newId, type ProjectId, type SessionId, type TurnId } from "@sokami/contracts";
import type { CurrentState, SessionView, TurnView } from "@sokami/desktop-sessions";
import type { ModelErrorCode } from "@sokami/host-models/protocol";
import type { AssistantMessageItem, Item, UserMessageItem } from "@sokami/host-sessions/protocol";
import { CONNECTION_CLOSED, RPC_CODE, RpcError } from "@sokami/rpc";
import { createStore, type Source } from "@sokami/store";
import { createConversationActions } from "./actions.ts";
import { addProjectError, failureNotice, hostOf, loadFailure, renameError, retryError } from "./errors.ts";
import { createItemsSource } from "./items-source.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { composerLayout, mainView } from "./main-view.ts";
import { type HastNode, isInPageLink, isWebUrl, plainLinks } from "./plain-links.ts";
import { projectLocation, splitPath } from "./project-location.ts";
import {
  inputTokens,
  lastReplyText,
  replyText,
  thinkingInProgress,
  thinkingLabel,
  turnEntries,
  turnFooter,
  WAITING_COUNT_AFTER_MS,
} from "./turn-view.ts";
import { createConversationViewStore, EMPTY_SESSION } from "./view-store.ts";

const MODEL_ID: ModelId = newId("mdl");
let clock = 1000;

function userItem(text: string): UserMessageItem {
  clock += 1;
  return { type: "userMessage", id: newId("itm", clock), startedAt: clock, completedAt: clock, text };
}

function assistantItem(change: Partial<AssistantMessageItem> = {}): AssistantMessageItem {
  clock += 1;
  return {
    type: "assistantMessage",
    id: newId("itm", clock),
    stepId: newId("stp", clock),
    startedAt: clock,
    request: {
      provider: { id: newId("mpr", clock), name: "Gateway", baseUrl: "https://gw.example.com/v1" },
      model: { id: MODEL_ID, modelId: "upstream-1", name: "Model One" },
      reasoning: "off",
    },
    blocks: [],
    ...change,
  };
}

function turnView(change: Partial<TurnView> = {}): TurnView {
  clock += 1;
  return {
    id: newId("trn", clock),
    status: "completed",
    startedAt: 10_000,
    completedAt: 22_000,
    superseded: false,
    itemIds: [],
    ...change,
  };
}

function running(change: Partial<TurnView> = {}): TurnView {
  const turn = turnView({ status: "running", ...change });
  const { completedAt: _dropped, ...rest } = turn;
  return rest;
}

function failure(code: string): RpcError {
  return new RpcError(RPC_CODE.application, `failed with ${code}`, { code });
}

function sessionView(sessionId: SessionId, change: Partial<SessionView> = {}): SessionView {
  return { sessionId, status: "ready", error: null, seq: 1, turns: [], ...change };
}

test("the main area follows the current place: the five rows", () => {
  const sessionId = newId("ses");
  const projectId = newId("prj");
  const place = { kind: "session", sessionId } as const;
  const none = mainView({ current: null, view: null });
  assert.deepEqual(none, { kind: "none" });
  assert.equal(composerLayout(none), null);

  const fresh = mainView({ current: { kind: "new", projectId }, view: null });
  assert.deepEqual(fresh, { kind: "new", projectId });
  assert.equal(composerLayout(fresh), "hero");

  const ready = mainView({ current: place, view: sessionView(sessionId) });
  assert.deepEqual(ready, { kind: "session", sessionId, content: "ready" });
  assert.equal(composerLayout(ready), "docked");

  const loading = mainView({ current: place, view: sessionView(sessionId, { status: "loading" }) });
  assert.deepEqual(loading, { kind: "session", sessionId, content: "loading" });
  assert.equal(composerLayout(loading), "docked");
  // The view of another session, or none yet: still to come.
  assert.equal(mainView({ current: place, view: null }).kind === "session" && "loading", "loading");
  assert.deepEqual(mainView({ current: place, view: sessionView(newId("ses")) }), loading);

  const failed = mainView({ current: place, view: sessionView(sessionId, { status: "error" }) });
  assert.deepEqual(failed, { kind: "session", sessionId, content: "error" });
  // Without the content there is nothing to answer to.
  assert.equal(composerLayout(failed), null);
});

test("a running turn: waiting, thinking, text, and the connection being down", () => {
  const question = userItem("q");
  const turn = running();
  const at = (now: number, items: (Item | undefined)[], connected = true) =>
    turnFooter({ turn, items, last: true, connected, now });
  const hidden = { line: { kind: "hidden" }, truncated: false, copy: false, retry: "hidden", info: null };

  // No block yet, also before the assistant item exists at all.
  assert.deepEqual(at(10_500, [question]).line, { kind: "waiting", seconds: null });
  assert.deepEqual(at(10_500, [question, assistantItem()]).line, { kind: "waiting", seconds: null });
  assert.deepEqual(at(10_500, [question, undefined]).line, { kind: "waiting", seconds: null });
  assert.deepEqual(at(10_000 + WAITING_COUNT_AFTER_MS, [question]).line, { kind: "waiting", seconds: null });
  assert.deepEqual(at(10_000 + WAITING_COUNT_AFTER_MS + 1500, [question]).line, { kind: "waiting", seconds: 11 });

  // A thinking block being received says so itself.
  const thinking = assistantItem({ blocks: [{ type: "thinking", text: "hm" }] });
  assert.deepEqual(at(30_000, [question, thinking]), hidden);
  // Thinking is over and the text has not started: waiting again, without the count.
  const thought = assistantItem({ blocks: [{ type: "thinking", text: "hm", durationMs: 4000 }] });
  assert.deepEqual(at(30_000, [question, thought]).line, { kind: "waiting", seconds: null });
  const hiddenThought = assistantItem({ blocks: [{ type: "thinking", text: "", redacted: true }] });
  assert.deepEqual(at(30_000, [question, hiddenThought]).line, { kind: "waiting", seconds: null });
  // Text has its caret.
  const writing = assistantItem({
    blocks: [thought.blocks[0] ?? { type: "text", text: "" }, { type: "text", text: "Hel" }],
  });
  assert.deepEqual(at(30_000, [question, writing]), hidden);

  // Without a connection nothing pretends to be going on, and there is nothing to retry or copy yet.
  assert.deepEqual(at(30_000, [question, writing], false), { ...hidden, line: { kind: "disconnected" } });
  assert.deepEqual(at(10_500, [question], false).line, { kind: "disconnected" });
});

test("a thinking block is in progress until it ends, its item completes, or it is redacted", () => {
  const open = assistantItem();
  assert.equal(thinkingInProgress(open, { type: "thinking", text: "a" }), true);
  assert.equal(thinkingInProgress(open, { type: "thinking", text: "a", durationMs: 0 }), false);
  assert.equal(thinkingInProgress(open, { type: "thinking", text: "", redacted: true }), false);
  assert.equal(thinkingInProgress(open, { type: "text", text: "a" }), false);
  // Stopped half way: the block never ended, but nothing is being received.
  assert.equal(thinkingInProgress({ ...open, completedAt: 5 }, { type: "thinking", text: "a" }), false);
});

test("the row of a thinking block: being received, ended without a duration, under a second, longer", () => {
  assert.deepEqual(thinkingLabel({ type: "thinking", text: "a" }, true), { kind: "inProgress" });
  assert.deepEqual(thinkingLabel({ type: "thinking", text: "a" }, false), { kind: "done" });
  assert.deepEqual(thinkingLabel({ type: "thinking", text: "a", durationMs: 0 }, false), { kind: "underSecond" });
  assert.deepEqual(thinkingLabel({ type: "thinking", text: "a", durationMs: 999 }, false), { kind: "underSecond" });
  assert.deepEqual(thinkingLabel({ type: "thinking", text: "a", durationMs: 1000 }, false), {
    kind: "took",
    durationMs: 1000,
  });
});

test("an ended turn: its line, copy, retry and the model with the time taken", () => {
  const question = userItem("q");
  const answer = assistantItem({ blocks: [{ type: "text", text: "A" }], outcome: "completed", completedAt: 22_000 });
  const done = turnFooter({ turn: turnView(), items: [question, answer], last: true, connected: true, now: 0 });
  assert.deepEqual(done, {
    line: { kind: "completed" },
    truncated: false,
    copy: true,
    retry: "enabled",
    info: { item: answer, durationMs: 12_000 },
  });
  // Retry is only on the last turn, and needs the connection.
  const earlier = turnFooter({ turn: turnView(), items: [question, answer], last: false, connected: true, now: 0 });
  assert.equal(earlier.retry, "hidden");
  assert.equal(earlier.copy, true);
  const offline = turnFooter({ turn: turnView(), items: [question, answer], last: true, connected: false, now: 0 });
  assert.equal(offline.retry, "disabled");
  assert.deepEqual(offline.line, { kind: "completed" });

  const cut = { ...answer, outcome: "truncated" } as const;
  assert.equal(
    turnFooter({ turn: turnView(), items: [question, cut], last: true, connected: true, now: 0 }).truncated,
    true,
  );

  const partial = assistantItem({ blocks: [{ type: "text", text: "half" }], outcome: "interrupted", completedAt: 1 });
  const stopped = turnView({ status: "interrupted", interruptReason: "user" });
  assert.deepEqual(turnFooter({ turn: stopped, items: [question, partial], last: true, connected: true, now: 0 }), {
    line: { kind: "stopped" },
    truncated: false,
    copy: true,
    retry: "enabled",
    info: null,
  });
  for (const interruptReason of ["host_shutdown", "host_restarted"] as const) {
    const turn = turnView({ status: "interrupted", interruptReason });
    // Recovered after a crash: no content, so nothing to copy.
    const footer = turnFooter({ turn, items: [question], last: true, connected: true, now: 0 });
    assert.deepEqual(footer, {
      line: { kind: "interrupted" },
      truncated: false,
      copy: false,
      retry: "enabled",
      info: null,
    });
  }

  const broken = assistantItem({
    outcome: "failed",
    completedAt: 1,
    error: { code: "model.network", message: "x" },
  });
  const failed = turnFooter({
    turn: turnView({ status: "failed" }),
    items: [question, broken],
    last: true,
    connected: true,
    now: 0,
  });
  assert.deepEqual(failed, { line: { kind: "failed" }, truncated: false, copy: false, retry: "enabled", info: null });

  // A superseded turn keeps "copy" and never offers "retry".
  const old = turnFooter({
    turn: turnView({ status: "failed", superseded: true }),
    items: [question, partial],
    last: false,
    connected: true,
    now: 0,
  });
  assert.equal(old.retry, "hidden");
  assert.equal(old.copy, true);
});

test("copy takes the text blocks of the assistant messages, a blank line between them, no thinking", () => {
  const first = assistantItem({
    blocks: [
      { type: "thinking", text: "secret" },
      { type: "text", text: "One" },
      { type: "text", text: "  " },
      { type: "text", text: "Two\nlines" },
    ],
  });
  const second = assistantItem({ blocks: [{ type: "text", text: "Three" }] });
  assert.equal(replyText([userItem("q"), first, undefined, second]), "One\n\nTwo\nlines\n\nThree");
  assert.equal(replyText([userItem("q"), assistantItem({ blocks: [{ type: "thinking", text: "only" }] })]), null);
  assert.equal(replyText([]), null);
});

test("the last reply is the last assistant message with text that is not superseded", () => {
  const items = new Map<ItemId, Item>();
  const put = <T extends Item>(item: T): T => {
    items.set(item.id, item);
    return item;
  };
  const answered = put(assistantItem({ blocks: [{ type: "text", text: "kept" }] }));
  const retried = put(assistantItem({ blocks: [{ type: "text", text: "old" }] }));
  const empty = put(assistantItem({ blocks: [{ type: "thinking", text: "hm" }] }));
  const turns = [
    turnView({ itemIds: [put(userItem("a")).id, answered.id] }),
    turnView({ superseded: true, itemIds: [put(userItem("b")).id, retried.id] }),
    turnView({ status: "running", itemIds: [put(userItem("b")).id, empty.id] }),
  ];
  const getItem = (id: ItemId) => items.get(id);
  assert.equal(lastReplyText(turns, getItem), "kept");
  // While it is being written, what has arrived so far.
  items.set(empty.id, { ...empty, blocks: [...empty.blocks, { type: "text", text: "so far" }] });
  assert.equal(lastReplyText(turns, getItem), "so far");
  assert.equal(lastReplyText([], getItem), null);
  assert.equal(lastReplyText(turns.slice(1, 2), getItem), null);
});

test("retried turns are listed above the turn that replaced them", () => {
  const first = turnView();
  const failedOnce = turnView({ status: "failed", superseded: true });
  const failedTwice = turnView({ status: "failed", superseded: true, retryOf: failedOnce.id });
  const final = turnView({ retryOf: failedTwice.id });
  const next = turnView();
  assert.deepEqual(turnEntries([first, failedOnce, failedTwice, final, next]), [
    { turn: first, replaced: [], last: false },
    { turn: final, replaced: [failedOnce, failedTwice], last: false },
    { turn: next, replaced: [], last: true },
  ]);
  assert.deepEqual(turnEntries([first, failedOnce, final]), [
    { turn: first, replaced: [], last: false },
    { turn: final, replaced: [failedOnce], last: true },
  ]);
  assert.deepEqual(turnEntries([first]), [{ turn: first, replaced: [], last: true }]);
  assert.deepEqual(turnEntries([]), []);
});

test("every classification of a failed turn has its sentence, action and details", () => {
  const expected: Record<ModelErrorCode, [string, "openModelSettings" | "newSession" | null, boolean]> = {
    "model.unauthorized": ["conversation.error.unauthorized", "openModelSettings", false],
    "model.credential_unavailable": ["conversation.error.credentialUnavailable", "openModelSettings", false],
    "model.not_found": ["conversation.error.notFound", "openModelSettings", false],
    "model.rate_limited": ["conversation.error.rateLimited", null, false],
    "model.quota_exceeded": ["conversation.error.quotaExceeded", null, false],
    "model.context_overflow": ["conversation.error.contextOverflow", "newSession", false],
    "model.invalid_request": ["conversation.error.invalidRequest", null, true],
    "model.refused": ["conversation.error.refused", null, false],
    "model.network": ["conversation.error.network", "openModelSettings", false],
    "model.timeout": ["conversation.error.timeout", null, false],
    "model.server_error": ["conversation.error.serverError", null, false],
    "model.empty_response": ["conversation.error.emptyResponse", null, false],
    "model.unavailable": ["conversation.error.unavailable", null, false],
    "model.unknown": ["conversation.error.unknown", null, true],
  };
  for (const [code, [message, action, detailsOpen]] of Object.entries(expected)) {
    const item = assistantItem({ error: { code: code as ModelErrorCode, message: "fixed", rawMessage: "raw text" } });
    assert.deepEqual(failureNotice(item), {
      message,
      params: { modelId: "upstream-1", host: "gw.example.com" },
      action,
      details: "raw text",
      detailsOpen,
    });
    assert.ok(message in zhCN, message);
  }
  // No original text: no details. A message that did not fail: no alert.
  assert.equal(failureNotice(assistantItem({ error: { code: "model.timeout", message: "x" } }))?.details, null);
  assert.equal(failureNotice(assistantItem()), null);
  // A classification saved by a later build.
  const later = assistantItem({ error: { code: "model.brand_new" as ModelErrorCode, message: "x", rawMessage: "r" } });
  assert.deepEqual(failureNotice(later), {
    message: "conversation.error.unknown",
    params: { modelId: "upstream-1", host: "gw.example.com" },
    action: null,
    details: "r",
    detailsOpen: true,
  });
  assert.equal(hostOf("http://127.0.0.1:8080/v1"), "127.0.0.1");
  assert.equal(hostOf("not a url"), "not a url");
});

test("the wording of failed retries, renames and added projects", () => {
  const retry = (code: string) => retryError(failure(code));
  assert.deepEqual(retry("turn.model_unavailable"), { message: "conversation.retry.modelUnavailable", details: null });
  assert.deepEqual(retry("turn.reasoning_unsupported"), {
    message: "conversation.retry.reasoningUnsupported",
    details: null,
  });
  assert.deepEqual(retry("turn.already_running"), { message: "conversation.retry.alreadyRunning", details: null });
  assert.deepEqual(retry("turn.not_last"), { message: "conversation.retry.notLast", details: null });
  assert.deepEqual(retry("session.not_found"), { message: "conversation.retry.sessionNotFound", details: null });
  // What is on screen is out of date: the general sentence, with the reason.
  assert.deepEqual(retry("turn.not_found"), {
    message: "conversation.retry.failed",
    details: "turn.not_found: failed with turn.not_found",
  });

  assert.deepEqual(renameError(failure("session.not_found")), {
    message: "conversation.header.notFound",
    details: null,
  });
  assert.deepEqual(renameError(new Error("boom")), { message: "conversation.header.renameFailed", details: "boom" });

  assert.deepEqual(addProjectError(failure("project.path_not_found")), {
    message: "conversation.new.addNotFound",
    details: null,
  });
  assert.equal(addProjectError(failure("project.path_not_directory")).message, "conversation.new.addNotFound");
  assert.equal(addProjectError(failure("project.path_inaccessible")).message, "conversation.new.addInaccessible");
  assert.equal(addProjectError(failure("storage.busy")).message, "conversation.new.addFailed");
});

test("the seven reasoning levels have their words; the input is the sum of its three parts", () => {
  for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    assert.ok(`conversation.reasoning.${level}` in zhCN, level);
  }
  assert.equal(inputTokens({ inputTokens: 10, outputTokens: 99, cacheReadTokens: 200, cacheWriteTokens: 3000 }), 3210);
});

test("the project location: a registered project, a removed one, none", () => {
  const projectId: ProjectId = newId("prj");
  const projects = new Map([[projectId, { name: "sokami", path: "D:\\Project\\Sokami" }]]);
  const get = (id: ProjectId) => projects.get(id);
  assert.deepEqual(projectLocation({ projectId, removedProject: null }, get), {
    kind: "project",
    name: "sokami",
    path: "D:\\Project\\Sokami",
  });
  // The list is still loading, or does not have it yet: nothing, not the id.
  assert.deepEqual(projectLocation({ projectId: newId("prj"), removedProject: null }, get), { kind: "none" });
  assert.deepEqual(
    projectLocation(
      { projectId: null, removedProject: { id: newId("prj"), name: "old", path: "D:\\Work\\Old Project" } },
      get,
    ),
    { kind: "removed", path: "D:\\Work\\Old Project", head: "D:\\Work", tail: "\\Old Project" },
  );
  assert.deepEqual(projectLocation({ projectId: null, removedProject: null }, get), { kind: "none" });

  assert.deepEqual(splitPath("/home/user/proj/"), { head: "/home/user", tail: "/proj" });
  assert.deepEqual(splitPath("D:\\"), { head: "", tail: "D:" });
  assert.deepEqual(splitPath("name"), { head: "", tail: "name" });
});

test("the view store keeps what is expanded per session and tells nobody when nothing changes", () => {
  const store = createConversationViewStore();
  const { actions } = store;
  const sessionId = newId("ses");
  const other = newId("ses");
  const itemId = newId("itm");
  const turnId = newId("trn");
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });
  const session = () => store.getSnapshot().sessions[sessionId] ?? EMPTY_SESSION;

  actions.setScroll(sessionId, { top: 120, following: false });
  actions.setScroll(sessionId, { top: 120, following: false });
  assert.deepEqual(session().scroll, { top: 120, following: false });
  assert.equal(notified, 1);

  actions.setThinkingOpen(sessionId, itemId, 0, true);
  actions.setThinkingOpen(sessionId, itemId, 0, true);
  actions.setThinkingOpen(sessionId, itemId, 2, true);
  actions.setThinkingOpen(sessionId, itemId, 0, false);
  actions.setThinkingOpen(sessionId, itemId, 0, false);
  assert.deepEqual(session().thinking, [`${itemId}:2`]);
  assert.equal(notified, 4);

  actions.setUserMessageOpen(sessionId, itemId, true);
  actions.setUserMessageOpen(sessionId, itemId, true);
  actions.setSupersededOpen(sessionId, turnId, true);
  actions.setSupersededOpen(sessionId, turnId, true);
  // Closing what is closed creates nothing.
  actions.setSupersededOpen(other, turnId, false);
  assert.equal(other in store.getSnapshot().sessions, false);
  assert.deepEqual(session().userMessages, [itemId]);
  assert.deepEqual(session().superseded, [turnId]);
  assert.equal(notified, 6);

  // The user's choice about details stands in both directions.
  actions.setDetailsOpen(sessionId, itemId, false);
  actions.setDetailsOpen(sessionId, itemId, false);
  assert.deepEqual(session().details, { [itemId]: false });
  assert.equal(notified, 7);

  const error = { message: "conversation.retry.failed", details: "x" } as const;
  actions.setRetry(sessionId, { turnId, phase: "pending" });
  actions.setRetry(sessionId, { turnId, phase: "pending" });
  actions.setRetry(sessionId, { turnId, phase: "failed", error });
  actions.setRetry(sessionId, { turnId, phase: "failed", error: { ...error } });
  assert.deepEqual(session().retry, { turnId, phase: "failed", error });
  assert.equal(notified, 9);

  actions.setAddProjectError(error);
  actions.setAddProjectError({ ...error });
  actions.setAddProjectError(null);
  actions.setAddProjectError(null);
  assert.equal(notified, 11);

  // A deleted session takes everything under its name.
  actions.setScroll(other, { top: 1, following: true });
  actions.dropSession(sessionId);
  actions.dropSession(sessionId);
  assert.deepEqual(Object.keys(store.getSnapshot().sessions), [other]);
  assert.equal(notified, 13);
});

interface Pending {
  method: string;
  params: unknown;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

function setup() {
  const pending: Pending[] = [];
  const store = createConversationViewStore();
  const items = new Map<ItemId, Item>();
  const notices: string[] = [];
  const calls: string[] = [];
  const env = {
    current: { current: null, view: null } as CurrentState,
    inWorkbench: true,
    clipboard: [] as string[],
    clipboardFails: false,
    renameFails: undefined as unknown,
    picked: undefined as { project: { id: ProjectId } } | null | undefined,
    pickFails: undefined as unknown,
    opened: [] as string[],
    openFails: false,
  };
  const warnings: string[] = [];
  const actions = createConversationActions({
    request: (method, params) =>
      new Promise((resolve, reject) => {
        pending.push({ method, params, resolve: resolve as (value: unknown) => void, reject });
      }),
    store,
    current: () => env.current,
    getItem: (id) => items.get(id),
    rename: (sessionId, title) => {
      calls.push(`rename ${sessionId} ${title}`);
      return env.renameFails === undefined ? Promise.resolve() : Promise.reject(env.renameFails);
    },
    openNew: (projectId) => void calls.push(`openNew ${projectId}`),
    pickAndAddProject: () =>
      env.pickFails === undefined ? Promise.resolve(env.picked ?? null) : Promise.reject(env.pickFails),
    inWorkbench: () => env.inWorkbench,
    writeClipboard: (text) => {
      if (env.clipboardFails) return Promise.reject(new Error("denied"));
      env.clipboard.push(text);
      return Promise.resolve();
    },
    notify: (message) => void notices.push(message),
    openExternal: (url) => {
      if (env.openFails) return Promise.reject(new Error("no browser"));
      env.opened.push(url);
      return Promise.resolve();
    },
    logWarn: (message) => void warnings.push(message),
  });
  const take = (): Pending => {
    const request = pending.shift();
    assert.ok(request !== undefined, "no pending request");
    return request;
  };
  return { actions, store, items, notices, calls, env, pending, take, warnings };
}

test("a retry is pending until the Host answers; a failure stays until the next retry or a new turn", async () => {
  const h = setup();
  const sessionId = newId("ses");
  const turnId: TurnId = newId("trn");
  const retry = () => h.store.getSnapshot().sessions[sessionId]?.retry ?? null;

  const first = h.actions.retry(sessionId, turnId);
  assert.deepEqual(retry(), { turnId, phase: "pending" });
  // A second click while it runs sends nothing.
  await h.actions.retry(sessionId, turnId);
  assert.equal(h.pending.length, 1);
  assert.deepEqual(h.pending[0]?.params, { sessionId, turnId });
  h.take().resolve({ turnId: newId("trn") });
  await first;
  assert.equal(retry(), null);

  const failed = h.actions.retry(sessionId, turnId);
  h.take().reject(failure("turn.not_last"));
  await failed;
  assert.deepEqual(retry(), {
    turnId,
    phase: "failed",
    error: { message: "conversation.retry.notLast", details: null },
  });
  // The turn it is about is still the last: the error stays.
  h.env.current = {
    current: { kind: "session", sessionId },
    view: sessionView(sessionId, { turns: [turnView({ id: turnId, status: "failed" })] }),
  };
  h.actions.turnsChanged();
  assert.equal(retry()?.phase, "failed");
  // A new turn started: nothing left to say.
  h.env.current = {
    current: { kind: "session", sessionId },
    view: sessionView(sessionId, { turns: [turnView({ id: turnId, status: "failed" }), turnView()] }),
  };
  h.actions.turnsChanged();
  assert.equal(retry(), null);

  // Clicking again replaces the error at once.
  const again = h.actions.retry(sessionId, turnId);
  h.take().reject(failure("turn.not_found"));
  await again;
  assert.equal(retry()?.phase, "failed");
  const third = h.actions.retry(sessionId, turnId);
  assert.deepEqual(retry(), { turnId, phase: "pending" });
  // The connection ended: the button comes back and no error is shown.
  h.take().reject(failure(CONNECTION_CLOSED));
  await third;
  assert.equal(retry(), null);
});

test("a rename from the title bar ends as success, as the error to show, or as a lost connection", async () => {
  const h = setup();
  const sessionId = newId("ses");
  assert.equal(await h.actions.submitRename(sessionId, "new"), null);
  assert.deepEqual(h.calls, [`rename ${sessionId} new`]);
  h.env.renameFails = failure("session.not_found");
  assert.deepEqual(await h.actions.submitRename(sessionId, "x"), {
    message: "conversation.header.notFound",
    details: null,
  });
  h.env.renameFails = failure(CONNECTION_CLOSED);
  assert.equal(await h.actions.submitRename(sessionId, "x"), "disconnected");
});

test("adding a project from the picker chooses it; a failure is shown below the picker", async () => {
  const h = setup();
  const projectId = newId("prj");
  h.env.current = { current: { kind: "new", projectId: null }, view: null };

  // Cancelled: nothing changes.
  h.env.picked = null;
  await h.actions.addProject();
  assert.deepEqual(h.calls, []);

  h.env.picked = { project: { id: projectId } };
  await h.actions.addProject();
  assert.deepEqual(h.calls, [`openNew ${projectId}`]);

  h.env.pickFails = failure("project.path_inaccessible");
  await h.actions.addProject();
  assert.equal(h.store.getSnapshot().addProjectError?.message, "conversation.new.addInaccessible");
  // The connection ended on the way: the banner says so, nothing here.
  h.env.pickFails = failure(CONNECTION_CLOSED);
  await h.actions.addProject();
  assert.equal(h.store.getSnapshot().addProjectError, null);

  // The user opened a session while the folder dialog was up: they are not pulled back.
  h.calls.length = 0;
  h.env.pickFails = undefined;
  h.env.current = { current: { kind: "session", sessionId: newId("ses") }, view: null };
  await h.actions.addProject();
  assert.deepEqual(h.calls, []);
});

test("copying the last reply needs the workbench and a reply; the outcome is told by a toast", async () => {
  const h = setup();
  const sessionId = newId("ses");
  const answer = assistantItem({ blocks: [{ type: "text", text: "the answer" }] });
  h.items.set(answer.id, answer);
  assert.equal(h.actions.copyLastReplyEnabled(), false);
  await h.actions.copyLastReply();
  assert.deepEqual(h.env.clipboard, []);

  h.env.current = {
    current: { kind: "session", sessionId },
    view: sessionView(sessionId, { turns: [turnView({ itemIds: [answer.id] })] }),
  };
  assert.equal(h.actions.copyLastReplyEnabled(), true);
  h.env.inWorkbench = false;
  assert.equal(h.actions.copyLastReplyEnabled(), false);
  h.env.inWorkbench = true;

  await h.actions.copyLastReply();
  assert.deepEqual(h.env.clipboard, ["the answer"]);
  assert.deepEqual(h.notices, ["conversation.copy.done"]);

  // A button's copy shows its own check mark: only the failure is a toast.
  assert.equal(await h.actions.copy("x"), true);
  assert.deepEqual(h.notices, ["conversation.copy.done"]);
  h.env.clipboardFails = true;
  assert.equal(await h.actions.copy("y"), false);
  await h.actions.copyLastReply();
  assert.deepEqual(h.notices, ["conversation.copy.done", "conversation.copy.failed", "conversation.copy.failed"]);
});

test("a session that cannot be loaded is either gone or failed with the raw error", () => {
  assert.deepEqual(loadFailure(failure("session.not_found")), { kind: "gone" });
  const other = loadFailure(failure("storage.failed"));
  assert.equal(other.kind, "failed");
  assert.match(other.kind === "failed" ? other.details : "", /storage\.failed/);
  // Without an error object there is still something to show.
  assert.equal(loadFailure(null).kind, "failed");
});

test("only web addresses are opened; a failure to open is logged and told", async () => {
  const h = setup();
  await h.actions.openLink("https://example.com/docs");
  await h.actions.openLink("file:///C:/Windows/system.ini");
  await h.actions.openLink("mailto:someone@example.com");
  await h.actions.openLink("not a url");
  assert.deepEqual(h.env.opened, ["https://example.com/docs"]);
  assert.deepEqual(h.notices, []);

  h.env.openFails = true;
  await h.actions.openLink("http://example.com/");
  assert.deepEqual(h.notices, ["conversation.markdown.openFailed"]);
  assert.equal(h.warnings.length, 1);
});

test("links that are neither web addresses nor in-page references become text with the address as a title", () => {
  assert.equal(isWebUrl("https://example.com"), true);
  assert.equal(isWebUrl("HTTP://example.com"), true);
  assert.equal(isWebUrl("file:///c:/x"), false);
  assert.equal(isWebUrl("javascript:alert(1)"), false);
  assert.equal(isWebUrl("/relative"), false);
  assert.equal(isInPageLink("#user-content-fn-1"), true);
  assert.equal(isInPageLink("https://example.com/#x"), false);

  const link = (href: string | undefined): HastNode => ({
    type: "element",
    tagName: "a",
    properties: href === undefined ? {} : { href },
    children: [{ type: "text" }],
  });
  const web = link("https://example.com");
  const note = link("#user-content-fn-1");
  const file = link("file:///c:/secret.txt");
  const mail = link("mailto:someone@example.com");
  const custom = link("vscode://open?x=1");
  const none = link(undefined);
  // A link inside other elements is found as well.
  const nested = link("ftp://example.com/x");
  const tree: HastNode = {
    type: "root",
    children: [web, note, file, mail, custom, none, { type: "element", tagName: "p", children: [nested] }],
  };
  plainLinks()(tree);

  assert.equal(web.tagName, "a");
  assert.deepEqual(web.properties, { href: "https://example.com" });
  assert.equal(note.tagName, "a");
  for (const [node, href] of [
    [file, "file:///c:/secret.txt"],
    [mail, "mailto:someone@example.com"],
    [custom, "vscode://open?x=1"],
    [nested, "ftp://example.com/x"],
  ] as const) {
    assert.equal(node.tagName, "span");
    assert.deepEqual(node.properties, { title: href });
    // The link's text stays.
    assert.equal(node.children?.length, 1);
  }
  assert.equal(none.tagName, "span");
  assert.deepEqual(none.properties, {});
});

test("the items of a turn are one source that changes when one of them does", () => {
  const first = userItem("question");
  const second = assistantItem();
  const stores = new Map([
    [first.id, createStore<Item | undefined>(first)],
    [second.id, createStore<Item | undefined>(undefined)],
  ]);
  const asked: ItemId[] = [];
  const itemsSource = createItemsSource((id): Source<Item | undefined> => {
    asked.push(id);
    const store = stores.get(id);
    assert.ok(store !== undefined);
    return store;
  });
  const ids: readonly ItemId[] = [first.id, second.id];
  const source = itemsSource(ids);
  // The same list of ids is the same source: a hook that asks on every render subscribes once.
  assert.equal(itemsSource(ids), source);
  assert.equal(asked.length, 2);
  // An item that has not arrived yet is a gap, not an error.
  assert.deepEqual(source.getSnapshot(), [first, undefined]);
  assert.equal(source.getSnapshot(), source.getSnapshot());

  let notified = 0;
  const off = source.subscribe(() => {
    notified += 1;
  });
  const before = source.getSnapshot();
  stores.get(second.id)?.set(second);
  assert.equal(notified, 1);
  assert.notEqual(source.getSnapshot(), before);
  assert.deepEqual(source.getSnapshot(), [first, second]);
  off();
  stores.get(second.id)?.set({ ...second, blocks: [{ type: "text", text: "late" }] });
  assert.equal(notified, 1);
  // Read without a subscription, the snapshot is still current.
  assert.equal(source.getSnapshot()[1]?.type, "assistantMessage");
  assert.notDeepEqual(source.getSnapshot()[1], second);
});
