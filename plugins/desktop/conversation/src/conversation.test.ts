// Tests for what the desktop plugin `conversation` works out without React: the main view, the turn footers,
// retry chains, the boundary of a fork, the rewrite action of a user message, the wording of errors, the project
// location, the view store, the operations, the links the conversation opens and the source of a turn's items.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type ItemId, type ModelId, newId, type ProjectId, type SessionId, type TurnId } from "@sokami/contracts";
import type { CurrentState, SessionView, TurnView } from "@sokami/desktop-sessions";
import type { ModelErrorCode } from "@sokami/host-models/protocol";
import type {
  AssistantMessageItem,
  Item,
  SessionMarker,
  ToolCallItem,
  UserMessageItem,
} from "@sokami/host-sessions/protocol";
import { CONNECTION_CLOSED, RPC_CODE, RpcError } from "@sokami/rpc";
import { createStore, type Source } from "@sokami/store";
import { type HastNode, isInPageLink, isWebUrl, plainLinks } from "@sokami/ui-desktop/lib/plain-links";
import { createConversationActions } from "./actions.ts";
import {
  addProjectError,
  editError,
  failureNotice,
  forkError,
  hostOf,
  loadFailure,
  renameError,
  retryError,
} from "./errors.ts";
import { createItemsSource } from "./items-source.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { composerLayout, mainView } from "./main-view.ts";
import { projectLocation, splitPath } from "./project-location.ts";
import { cachedThumbnails } from "./thumbnails.ts";
import { groupTurnItems } from "./trace-grouping.ts";
import {
  findRevealTargetTurn,
  forkBoundary,
  formatSwitchMarker,
  inputTokens,
  lastReplyText,
  partitionSessionMarkers,
  replyText,
  rewriteAction,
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

test("a missing attachment identifies the original file even when metadata is gone", () => {
  for (const report of [retryError, editError]) {
    for (const code of ["resource.not_found", "resource.read_failed"]) {
      const named = new RpcError(RPC_CODE.application, "cannot read", {
        code,
        details: { resourceId: "resource-id", filename: "修订稿.txt" },
      });
      assert.equal(report(named).message, "conversation.error.attachmentUnavailable");
      assert.deepEqual(report(named).params, { name: "修订稿.txt" });
      const unknown = new RpcError(RPC_CODE.application, "cannot read", {
        code,
        details: { resourceId: "resource-id", filename: null },
      });
      assert.deepEqual(report(unknown).params, { name: "resource-id" });
      assert.equal(report(failure(code)).message, "conversation.error.attachmentReadFailed");
    }
  }
});

function failure(code: string): RpcError {
  return new RpcError(RPC_CODE.application, `failed with ${code}`, { code });
}

function sessionView(sessionId: SessionId, change: Partial<SessionView> = {}): SessionView {
  return { sessionId, status: "ready", error: null, seq: 1, turns: [], stats: null, forkedFrom: null, ...change };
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
  const hidden = {
    line: { kind: "hidden" },
    truncated: false,
    copy: false,
    retry: "hidden",
    fork: "hidden",
    info: null,
  };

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

test("a split turn cannot be copied or replayed as a complete reply until both edges are loaded", () => {
  const reply = assistantItem({ blocks: [{ type: "text", text: "A" }], outcome: "completed" });
  for (const edge of [{ partialStart: true }, { partialEnd: true }] as const) {
    const turn = turnView({ ...edge, itemIds: [reply.id] });
    const footer = turnFooter({ turn, items: [reply], last: false, connected: true, now: 0 });
    assert.equal(footer.copy, false);
    assert.equal(footer.info, null);
    assert.equal(footer.retry, "hidden");
    assert.equal(footer.fork, "hidden");
    assert.equal(
      lastReplyText([turn], () => reply),
      null,
    );
  }
});

test("an ended turn: its line, copy, retry, fork and the model with the time taken", () => {
  const question = userItem("q");
  const answer = assistantItem({ blocks: [{ type: "text", text: "A" }], outcome: "completed", completedAt: 22_000 });
  const done = turnFooter({ turn: turnView(), items: [question, answer], last: true, connected: true, now: 0 });
  assert.deepEqual(done, {
    line: { kind: "completed" },
    truncated: false,
    copy: true,
    retry: "enabled",
    fork: "enabled",
    info: { item: answer, durationMs: 12_000 },
  });
  // A historical retry forks and needs a live connection.
  const earlier = turnFooter({ turn: turnView(), items: [question, answer], last: false, connected: true, now: 0 });
  assert.equal(earlier.retry, "enabled");
  assert.equal(earlier.fork, "enabled");
  assert.equal(earlier.copy, true);
  const offline = turnFooter({ turn: turnView(), items: [question, answer], last: true, connected: false, now: 0 });
  assert.equal(offline.retry, "disabled");
  assert.equal(offline.fork, "disabled");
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
    fork: "enabled",
    info: null,
  });
  for (const interruptReason of ["host_shutdown", "host_restarted", "schedule_timeout"] as const) {
    const turn = turnView({ status: "interrupted", interruptReason });
    // Recovered after a crash: no content, so nothing to copy.
    const footer = turnFooter({ turn, items: [question], last: true, connected: true, now: 0 });
    assert.deepEqual(footer, {
      line: { kind: interruptReason === "schedule_timeout" ? "scheduleTimeout" : "interrupted" },
      truncated: false,
      copy: false,
      retry: "enabled",
      fork: "enabled",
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
  assert.deepEqual(failed, {
    line: { kind: "failed" },
    truncated: false,
    copy: false,
    retry: "enabled",
    fork: "enabled",
    info: null,
  });

  // A superseded turn keeps "copy" and "fork", and never offers "retry".
  const old = turnFooter({
    turn: turnView({ status: "failed", superseded: true }),
    items: [question, partial],
    last: false,
    connected: true,
    now: 0,
  });
  assert.equal(old.retry, "hidden");
  assert.equal(old.fork, "enabled");
  assert.equal(old.copy, true);
});

test("copy takes only the final assistant message's text blocks, skipping earlier process steps and thinking", () => {
  const processStep = assistantItem({
    blocks: [
      { type: "thinking", text: "secret" },
      { type: "text", text: "Checking database..." },
      { type: "toolCall", id: "tc1", name: "shell", arguments: { command: "sqlite3" } },
    ],
  });
  const finalReply = assistantItem({
    blocks: [
      { type: "thinking", text: "final thought" },
      { type: "text", text: "One" },
      { type: "text", text: "  " },
      { type: "text", text: "Two\nlines" },
    ],
  });
  const emptyTrailing = assistantItem({ blocks: [{ type: "thinking", text: "only" }] });

  // Multi-step turn: copies ONLY the final reply, excluding earlier process narration before tool calls.
  assert.equal(replyText([userItem("q"), processStep, undefined, finalReply]), "One\n\nTwo\nlines");
  // If a trailing assistant message has only thinking/no text, falls back to the last assistant message with text.
  assert.equal(replyText([userItem("q"), processStep, finalReply, emptyTrailing]), "One\n\nTwo\nlines");
  assert.equal(replyText([userItem("q"), emptyTrailing]), null);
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

test("the boundary of a fork stands above the first entry with a turn of the session's own", () => {
  const first = turnView();
  const second = turnView();
  const own = turnView();
  // Two copied turns and one of its own; all copied: past the last entry; nothing copied: above the first.
  assert.equal(forkBoundary(turnEntries([first, second, own]), 2), 2);
  assert.equal(forkBoundary(turnEntries([first, second]), 2), 2);
  assert.equal(forkBoundary(turnEntries([first, second]), 0), 0);
  assert.equal(forkBoundary(turnEntries([]), 0), 0);

  // Copied turns that were retried before the fork count, folded as they are.
  const failedOnce = turnView({ status: "failed", superseded: true });
  const final = turnView({ retryOf: failedOnce.id });
  assert.equal(forkBoundary(turnEntries([first, failedOnce, final]), 3), 2);
  assert.equal(forkBoundary(turnEntries([first, failedOnce, final, own]), 3), 2);

  // The last copied turn retried in the fork: it is folded into the entry of the retry, below the boundary.
  const copied = turnView({ status: "failed", superseded: true });
  const again = turnView({ status: "failed", superseded: true, retryOf: copied.id });
  const retried = turnView({ retryOf: again.id });
  assert.equal(forkBoundary(turnEntries([first, copied, retried]), 2), 1);
  assert.equal(forkBoundary(turnEntries([first, copied, again, retried]), 2), 1);
});

test("the rewrite action of a user message follows the fork that cuts before it", () => {
  const turnId: TurnId = newId("trn");
  const other: TurnId = newId("trn");
  const error = { message: "conversation.fork.failed", details: "x" } as const;
  const idle = { pending: false, disabled: false, error: null };
  assert.deepEqual(rewriteAction(null, turnId, true), idle);
  // Without a connection nothing is started.
  assert.deepEqual(rewriteAction(null, turnId, false), { ...idle, disabled: true });

  // Its own fork under way: pending, and not to be started again.
  assert.deepEqual(rewriteAction({ turnId, cut: "before", phase: "pending" }, turnId, true), {
    pending: true,
    disabled: true,
    error: null,
  });
  // A fork elsewhere in the session only disables it: before another message, or after this very turn.
  assert.deepEqual(rewriteAction({ turnId: other, cut: "before", phase: "pending" }, turnId, true), {
    ...idle,
    disabled: true,
  });
  assert.deepEqual(rewriteAction({ turnId, cut: "after", phase: "pending" }, turnId, true), {
    ...idle,
    disabled: true,
  });

  // A failure shows at the message it was asked at, and leaves the action to be tried again.
  assert.deepEqual(rewriteAction({ turnId, cut: "before", phase: "failed", error }, turnId, true), { ...idle, error });
  assert.deepEqual(rewriteAction({ turnId, cut: "after", phase: "failed", error }, turnId, true), idle);
  assert.deepEqual(rewriteAction({ turnId: other, cut: "before", phase: "failed", error }, turnId, true), idle);
  assert.ok("conversation.user.rewrite" in zhCN);
});

test("every classification of a failed turn has its sentence, action and details", () => {
  const expected: Record<
    ModelErrorCode,
    [string, "openModelSettings" | "newSession" | "compactOrNewSession" | null, boolean]
  > = {
    "model.unauthorized": ["conversation.error.unauthorized", "openModelSettings", false],
    "model.credential_unavailable": ["conversation.error.credentialUnavailable", "openModelSettings", false],
    "model.not_found": ["conversation.error.notFound", "openModelSettings", false],
    "model.rate_limited": ["conversation.error.rateLimited", null, false],
    "model.quota_exceeded": ["conversation.error.quotaExceeded", null, false],
    "model.context_overflow": ["conversation.error.contextOverflow", "compactOrNewSession", false],
    "model.invalid_request": ["conversation.error.invalidRequest", null, true],
    "model.image_unavailable": ["conversation.error.imageUnavailable", null, true],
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

test("the wording of failed retries, forks, renames and added projects", () => {
  const retry = (code: string) => retryError(failure(code));
  assert.deepEqual(retry("turn.model_unavailable"), { message: "conversation.retry.modelUnavailable", details: null });
  assert.deepEqual(retry("turn.reasoning_unsupported"), {
    message: "conversation.retry.reasoningUnsupported",
    details: null,
  });
  assert.deepEqual(retry("turn.protocol_unsupported"), {
    message: "conversation.retry.protocolUnsupported",
    details: null,
  });
  assert.ok("conversation.retry.protocolUnsupported" in zhCN);
  assert.deepEqual(retry("turn.already_running"), { message: "conversation.retry.alreadyRunning", details: null });
  assert.deepEqual(retry("turn.not_last"), { message: "conversation.retry.notLast", details: null });
  assert.deepEqual(retry("session.not_found"), { message: "conversation.retry.sessionNotFound", details: null });
  // What is on screen is out of date: the general sentence, with the reason.
  assert.deepEqual(retry("turn.not_found"), {
    message: "conversation.retry.failed",
    details: "turn.not_found: failed with turn.not_found",
  });

  const fork = (code: string) => forkError(failure(code));
  assert.deepEqual(fork("turn.not_ended"), { message: "conversation.fork.notEnded", details: null });
  assert.deepEqual(fork("session.not_found"), { message: "conversation.fork.sessionNotFound", details: null });
  assert.deepEqual(fork("turn.not_found"), {
    message: "conversation.fork.failed",
    details: "turn.not_found: failed with turn.not_found",
  });
  assert.deepEqual(forkError(new Error("boom")), { message: "conversation.fork.failed", details: "boom" });
  for (const key of ["notEnded", "sessionNotFound", "failed", "action", "origin", "originGone", "openOrigin"]) {
    assert.ok(`conversation.fork.${key}` in zhCN, key);
  }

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

test("the reading anchor tracks a message within a turn even when the absolute position is unchanged", () => {
  const store = createConversationViewStore();
  const id = newId("ses");
  const turnId = newId("trn");
  const item = { key: newId("itm"), offset: 12 };
  const saved = { top: 900, following: false, anchor: { turnId, offset: 160, item } };
  store.actions.setScroll(id, saved);
  const before = store.getSnapshot();
  store.actions.setScroll(id, { ...saved, anchor: { ...saved.anchor, item: { ...item } } });
  assert.equal(store.getSnapshot(), before);
  const moved = { ...saved, anchor: { ...saved.anchor, item: { ...item, offset: 38 } } };
  store.actions.setScroll(id, moved);
  assert.equal(store.getSnapshot().sessions[id]?.scroll, moved);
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

  // A fork is told apart by its turn, its cut and its outcome.
  const failedFork = { message: "conversation.fork.failed", details: "x" } as const;
  actions.setFork(sessionId, { turnId, cut: "after", phase: "pending" });
  actions.setFork(sessionId, { turnId, cut: "after", phase: "pending" });
  actions.setFork(sessionId, { turnId, cut: "before", phase: "pending" });
  actions.setFork(sessionId, { turnId, cut: "before", phase: "failed", error: failedFork });
  actions.setFork(sessionId, { turnId, cut: "before", phase: "failed", error: { ...failedFork } });
  assert.deepEqual(session().fork, { turnId, cut: "before", phase: "failed", error: failedFork });
  assert.equal(notified, 12);
  actions.setFork(sessionId, null);
  actions.setFork(sessionId, null);
  assert.equal(session().fork, null);
  assert.equal(notified, 13);

  actions.setAddProjectError(error);
  actions.setAddProjectError({ ...error });
  actions.setAddProjectError(null);
  actions.setAddProjectError(null);
  assert.equal(notified, 15);

  // A deleted session takes everything under its name.
  actions.setScroll(other, { top: 1, following: true });
  actions.dropSession(sessionId);
  actions.dropSession(sessionId);
  assert.deepEqual(Object.keys(store.getSnapshot().sessions), [other]);
  assert.equal(notified, 17);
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
  /** The items the sessions hold, by session id, a space and the item id. */
  const items = new Map<string, Item>();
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
    getItem: (sessionId, id) => items.get(`${sessionId} ${id}`),
    rename: (sessionId, title) => {
      calls.push(`rename ${sessionId} ${title}`);
      return env.renameFails === undefined ? Promise.resolve() : Promise.reject(env.renameFails);
    },
    fork: (sessionId, turnId, cut) =>
      new Promise((resolve, reject) => {
        const params = { sessionId, turnId, cut };
        pending.push({ method: "fork", params, resolve: resolve as (value: unknown) => void, reject });
      }),
    open: (sessionId) => void calls.push(`open ${sessionId}`),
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
  h.take().resolve({ sessionId, turnId: newId("trn") });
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

test("a fork is pending until the new session is there, which is opened unless the user has left", async () => {
  const h = setup();
  const sessionId = newId("ses");
  const turnId: TurnId = newId("trn");
  const fork = () => h.store.getSnapshot().sessions[sessionId]?.fork ?? null;
  h.env.current = { current: { kind: "session", sessionId }, view: sessionView(sessionId) };

  const first = h.actions.fork(sessionId, turnId, "after");
  assert.deepEqual(fork(), { turnId, cut: "after", phase: "pending" });
  // A second one while it runs, at this turn or another, starts nothing.
  await h.actions.fork(sessionId, newId("trn"), "before");
  assert.equal(h.pending.length, 1);
  assert.deepEqual(h.pending[0]?.params, { sessionId, turnId, cut: "after" });
  const forked = newId("ses");
  h.take().resolve(forked);
  await first;
  assert.equal(fork(), null);
  assert.deepEqual(h.calls, [`open ${forked}`]);

  h.calls.length = 0;
  const cancelled = h.actions.fork(sessionId, turnId, "after");
  h.take().resolve(null);
  await cancelled;
  assert.equal(fork(), null);
  assert.deepEqual(h.calls, []);

  // The user went elsewhere while it ran: the new session is in the sidebar, and they stay where they are.
  const second = h.actions.fork(sessionId, turnId, "after");
  h.env.current = { current: { kind: "new", projectId: null }, view: null };
  h.take().resolve(newId("ses"));
  await second;
  assert.equal(fork(), null);
  assert.deepEqual(h.calls, []);
  // Another session open is elsewhere too.
  const third = h.actions.fork(sessionId, turnId, "after");
  h.env.current = { current: { kind: "session", sessionId: newId("ses") }, view: null };
  h.take().resolve(newId("ses"));
  await third;
  assert.deepEqual(h.calls, []);
});

test("a failed fork stays at its turn until the next one; a lost connection shows nothing", async () => {
  const h = setup();
  const sessionId = newId("ses");
  const turnId: TurnId = newId("trn");
  const fork = () => h.store.getSnapshot().sessions[sessionId]?.fork ?? null;
  h.env.current = { current: { kind: "session", sessionId }, view: sessionView(sessionId) };

  const failed = h.actions.fork(sessionId, turnId, "after");
  h.take().reject(failure("turn.not_ended"));
  await failed;
  assert.deepEqual(fork(), {
    turnId,
    cut: "after",
    phase: "failed",
    error: { message: "conversation.fork.notEnded", details: null },
  });
  assert.deepEqual(h.calls, []);
  // A new turn of the session does not take the error away: it is about the fork, not the last turn.
  h.actions.turnsChanged();
  assert.equal(fork()?.phase, "failed");

  // The next fork, at another turn, replaces it at once.
  const other: TurnId = newId("trn");
  const again = h.actions.fork(sessionId, other, "before");
  assert.deepEqual(fork(), { turnId: other, cut: "before", phase: "pending" });
  h.take().reject(failure(CONNECTION_CLOSED));
  await again;
  assert.equal(fork(), null);
  assert.deepEqual(h.calls, []);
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
  h.items.set(`${sessionId} ${answer.id}`, answer);
  // Another session has an item under the same id: a fork and its source do.
  h.items.set(`${newId("ses")} ${answer.id}`, assistantItem({ blocks: [{ type: "text", text: "another session's" }] }));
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
  const sessionId = newId("ses");
  const asked: string[] = [];
  const itemsSource = createItemsSource((session, id): Source<Item | undefined> => {
    asked.push(`${session} ${id}`);
    const store = stores.get(id);
    assert.ok(store !== undefined);
    return store;
  });
  const ids: readonly ItemId[] = [first.id, second.id];
  const source = itemsSource({ sessionId, ids });
  // The same list of the same session is the same source: a hook that asks on every render subscribes once.
  assert.equal(itemsSource({ sessionId, ids }), source);
  assert.deepEqual(asked, [`${sessionId} ${first.id}`, `${sessionId} ${second.id}`]);
  // Item ids are a session's own: the same list under another session is asked for there.
  const other = newId("ses");
  assert.notEqual(itemsSource({ sessionId: other, ids }), source);
  assert.deepEqual(asked.slice(2), [`${other} ${first.id}`, `${other} ${second.id}`]);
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

test("turnFooter reports retrying countdown while an assistant item is waiting to auto-retry", () => {
  const baseItem = assistantItem({
    retrying: {
      attempt: 2,
      maxAttempts: 3,
      delayMs: 4000,
      retryAt: 10_000,
      errorCode: "model.rate_limited",
    },
  });
  const { completedAt: _c, ...item } = baseItem;
  const baseTurn = turnView({ status: "running", itemIds: [item.id] });
  const { completedAt: _tc, ...turn } = baseTurn;
  const footer = turnFooter({ turn, items: [item], last: true, connected: true, now: 6_500 });
  assert.deepEqual(footer.line, {
    kind: "retrying",
    attempt: 2,
    maxAttempts: 3,
    secondsLeft: 4,
    errorCode: "model.rate_limited",
  });
});

test("thinking block display mode supports streaming preview, collapsed, expanded, and user overrides", async () => {
  const { resolveThinkingDisplay } = await import("./settings.ts");
  // Preview mode: open in preview while streaming with content, collapses once finished.
  assert.deepEqual(
    resolveThinkingDisplay({
      displayMode: "preview",
      userOverride: undefined,
      inProgress: true,
      connected: true,
      empty: false,
    }),
    { open: true, previewing: true },
  );
  assert.deepEqual(
    resolveThinkingDisplay({
      displayMode: "preview",
      userOverride: undefined,
      inProgress: false,
      connected: true,
      empty: false,
    }),
    { open: false, previewing: false },
  );
  // Explicit user toggle always overrides automatic preview/collapsed/expanded state.
  assert.deepEqual(
    resolveThinkingDisplay({
      displayMode: "preview",
      userOverride: false,
      inProgress: true,
      connected: true,
      empty: false,
    }),
    { open: false, previewing: false },
  );
  assert.deepEqual(
    resolveThinkingDisplay({
      displayMode: "collapsed",
      userOverride: undefined,
      inProgress: true,
      connected: true,
      empty: false,
    }),
    { open: false, previewing: false },
  );
  assert.deepEqual(
    resolveThinkingDisplay({
      displayMode: "expanded",
      userOverride: undefined,
      inProgress: false,
      connected: true,
      empty: false,
    }),
    { open: true, previewing: false },
  );
  assert.deepEqual(
    resolveThinkingDisplay({
      displayMode: "expanded",
      userOverride: false,
      inProgress: false,
      connected: true,
      empty: false,
    }),
    { open: false, previewing: false },
  );
});

function toolItem(toolName: string, change: Partial<ToolCallItem> = {}): ToolCallItem {
  const status = change.status ?? "completed";
  const dur = change.durationMs ?? 100;
  clock += 1;
  const startedAt = change.startedAt ?? clock;
  const completedAt = status === "running" ? undefined : (change.completedAt ?? startedAt + dur);
  if (completedAt !== undefined && completedAt > clock) clock = completedAt;
  clock += 1;
  return {
    type: "toolCall",
    id: newId("itm", clock),
    stepId: newId("stp", clock),
    callId: `call_${clock}`,
    toolName,
    arguments: {},
    cwd: "D:/repo",
    status,
    startedAt,
    ...(completedAt === undefined ? {} : { completedAt, durationMs: dur }),
    ...change,
  };
}

test("groupTurnItems folds settled multi-step thinking and tool traces into one summary with inner same-category groups", () => {
  const items: Item[] = [
    userItem("run checks"),
    toolItem("shell", { arguments: { command: "echo 1" }, durationMs: 1200 }),
    toolItem("write", { details: { path: "src/probe.txt" } }),
    toolItem("glob", { arguments: { pattern: "**/*.ts" } }),
    // Intermediate thinking step folds inside the trace segment!
    assistantItem({ blocks: [{ type: "thinking", text: "analyze", durationMs: 400 }], completedAt: clock + 1 }),
    // Consecutive read/search tools group inside the trace!
    toolItem("read", { arguments: { path: "a.ts" } }),
    toolItem("grep", { arguments: { pattern: "foo" } }),
    toolItem("glob", { arguments: { pattern: "*.ts" } }),
    // Second intermediate thinking step also stays inside the trace fold!
    assistantItem({ blocks: [{ type: "thinking", text: "next", durationMs: 300 }], completedAt: clock + 2 }),
    // 3 consecutive shell commands group inside the trace!
    toolItem("shell", { arguments: { command: "cmd1" }, durationMs: 1000 }),
    toolItem("shell_wait", { arguments: { jobId: "job_1" }, durationMs: 2800 }),
    toolItem("shell_kill", { arguments: { jobId: "job_1" }, durationMs: 50 }),
    // Edit with inline diagnostics and failed shell stay ungrouped inside the expanded trace!
    toolItem("edit", {
      details: {
        path: "src/c.ts",
        diagnostics: [{ relPath: "src/c.ts", line: 1, severity: "error", message: "bad", source: "biome" }],
      },
    }),
    toolItem("shell", { status: "error", isError: true }),
    // Leading thinking of the final reply also folds into the trace, leaving clean text in `single`!
    assistantItem({
      blocks: [
        { type: "thinking", text: "final thoughts", durationMs: 500 },
        { type: "text", text: "done" },
      ],
      completedAt: clock + 3,
    }),
  ];

  const segments = groupTurnItems(items, "completed");
  assert.equal(segments.length, 3);
  assert.equal(segments[1]?.kind, "trace");
  assert.equal(segments[2]?.kind, "single");
  if (segments[2]?.kind === "single") {
    assert.equal(segments[2].renderMode, "withoutLeadingThinking");
  }

  if (segments[1]?.kind === "trace") {
    assert.equal(segments[1].shouldAutoCollapse, true);
    assert.equal(segments[1].summary.thinkingCount, 3);
    assert.equal(segments[1].summary.shellCount, 5);
    assert.equal(segments[1].summary.editFileCount, 2);
    assert.equal(segments[1].summary.readCount, 1);
    assert.equal(segments[1].summary.searchCount, 3);
    assert.equal(segments[1].summary.errorCount, 1);
    assert.equal(segments[1].summary.totalDurationMs, 1200 + 700 + 400 + 300 + 3850 + 500);

    // Entries: [shell1, write, glob, thinking1, readGroup(3), thinking2, shellGroup(3), edit(diag), shell(err), leadingThinking] = 10
    assert.equal(segments[1].entries.length, 10);
    const readGrp = segments[1].entries[4];
    assert.equal(readGrp?.kind, "toolGroup");
    if (readGrp?.kind === "toolGroup") {
      assert.equal(readGrp.groupKind, "read");
      assert.equal(readGrp.stats.readCount, 1);
      assert.equal(readGrp.stats.searchCount, 2);
    }
    const shellGrp = segments[1].entries[6];
    assert.equal(shellGrp?.kind, "toolGroup");
    if (shellGrp?.kind === "toolGroup") {
      assert.equal(shellGrp.groupKind, "shell");
      assert.equal(shellGrp.stats.count, 3);
      assert.equal(shellGrp.stats.totalDurationMs, 3850);
    }
    const trailingThinking = segments[1].entries[9];
    assert.equal(trailingThinking?.kind, "item");
    if (trailingThinking?.kind === "item") {
      assert.equal(trailingThinking.renderMode, "leadingThinkingOnly");
    }
  }
});

test("groupTurnItems keeps running traces expanded, avoids double-wrapping single groups, and keeps pure chat thoughts standalone", () => {
  // Running tail stays uncollapsed (`shouldAutoCollapse: false`), while consecutive same-category tools still group.
  const runningTail: Item[] = [
    userItem("work"),
    toolItem("read", { arguments: { path: "a.ts" } }),
    toolItem("grep", { arguments: { pattern: "x" } }),
    toolItem("edit", { details: { path: "a.ts", addedLines: 2, removedLines: 1 } }),
    toolItem("shell", { status: "running" }),
  ];
  const runningSegments = groupTurnItems(runningTail, "running");
  const trace = runningSegments[1];
  assert.equal(trace?.kind, "trace");
  if (trace?.kind === "trace") {
    assert.equal(trace.shouldAutoCollapse, false);
    assert.equal(trace.summary.hasRunning, true);
    // [readGroup(2), edit(1), runningShell(1)] -> never hides live progress!
    assert.equal(trace.entries.length, 3);
    assert.equal(trace.entries[0]?.kind, "toolGroup");
    assert.equal(trace.entries[1]?.kind, "item");
    assert.equal(trace.entries[2]?.kind, "item");
  }

  // Consecutive clean edits with no other steps collapse into a single edit group without outer double-wrap.
  const editRun: Item[] = [
    userItem("edit"),
    toolItem("edit", { details: { path: "src/a.ts", addedLines: 3, removedLines: 1 } }),
    toolItem("edit", { details: { path: "src/a.ts", addedLines: 2, removedLines: 0 } }),
    toolItem("write", { details: { path: "src/b.ts" } }),
    assistantItem({ blocks: [{ type: "text", text: "ok" }], completedAt: clock + 1 }),
  ];
  const editSegs = groupTurnItems(editRun, "completed");
  assert.equal(editSegs[1]?.kind, "trace");
  if (editSegs[1]?.kind === "trace") {
    assert.equal(editSegs[1].shouldAutoCollapse, false);
    assert.equal(editSegs[1].entries.length, 1);
    const group = editSegs[1].entries[0];
    assert.equal(group?.kind, "toolGroup");
    if (group?.kind === "toolGroup") {
      assert.equal(group.groupKind, "edit");
      assert.equal(group.stats.fileCount, 2);
      assert.equal(group.stats.addedLines, 5);
      assert.equal(group.stats.removedLines, 1);
    }
  }

  // Pure chat turn with thinking + text (no preceding tools) keeps a single standalone reply segment.
  const pureChat: Item[] = [
    userItem("hello"),
    assistantItem({
      blocks: [
        { type: "thinking", text: "greet", durationMs: 200 },
        { type: "text", text: "hi!" },
      ],
      completedAt: clock + 2,
    }),
  ];
  const chatSegs = groupTurnItems(pureChat, "completed");
  assert.equal(chatSegs.length, 2);
  assert.equal(chatSegs[1]?.kind, "single");
  if (chatSegs[1]?.kind === "single") {
    assert.equal(chatSegs[1].renderMode, "all");
  }

  // Interactive `ask_user` stays standalone (`single`) rather than swallowed into a trace fold.
  const withAsk: Item[] = [
    userItem("setup"),
    toolItem("read", { arguments: { path: "a.ts" } }),
    toolItem("ask_user", { arguments: { question: "which?" } }),
  ];
  const askSegs = groupTurnItems(withAsk, "completed");
  assert.equal(askSegs.length, 3);
  assert.equal(askSegs[2]?.kind, "single");
});

test("groupTurnItems breaks tool folding around inline switch markers and preserves markers after invisible steps", () => {
  const user = userItem("work");
  const invisibleStep = assistantItem({
    blocks: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }],
    completedAt: clock + 1,
  });
  const read1 = toolItem("read", { arguments: { path: "a.ts" } });
  const read2 = toolItem("read", { arguments: { path: "b.ts" } });
  const read3 = toolItem("read", { arguments: { path: "c.ts" } });
  const read4 = toolItem("read", { arguments: { path: "d.ts" } });

  const turnId = newId("trn");
  const afterInvisible: SessionMarker = {
    kind: "permissionMode",
    seq: 10,
    createdAt: 1000,
    turnId,
    afterItemId: invisibleStep.id,
    previousMode: "ask",
    mode: "workspace_auto",
  };
  const midReads: SessionMarker = {
    kind: "model",
    seq: 15,
    createdAt: 2000,
    turnId,
    afterItemId: read2.id,
    modelId: newId("mdl"),
    modelName: "Claude Opus",
    protocol: null,
    reasoning: "high",
    previousModelId: MODEL_ID,
    previousModelName: "GPT-5",
    previousProtocol: null,
    previousReasoning: "medium",
  };

  const segments = groupTurnItems([user, invisibleStep, read1, read2, read3, read4], "completed", [
    afterInvisible,
    midReads,
  ]);
  // [single(user), markers(afterInvisible), trace(read1+read2), markers(midReads), trace(read3+read4)]
  assert.equal(segments.length, 5);
  assert.equal(segments[0]?.kind, "single");
  assert.equal(segments[1]?.kind, "markers");
  assert.equal(segments[2]?.kind, "trace");
  assert.equal(segments[3]?.kind, "markers");
  assert.equal(segments[4]?.kind, "trace");
  if (segments[2]?.kind === "trace" && segments[4]?.kind === "trace") {
    assert.equal(segments[2].entries.length, 1);
    assert.equal(segments[4].entries.length, 1);
    assert.equal(segments[2].entries[0]?.kind, "toolGroup");
    assert.equal(segments[4].entries[0]?.kind, "toolGroup");
  }
});

test("partitionSessionMarkers places inline, trailing-ended, retried, and post-fork markers accurately", () => {
  const itemA = newId("itm");
  const itemB = newId("itm");
  const repTurn = turnView({ superseded: true, itemIds: [itemA] });
  const activeTurn = running({ itemIds: [itemA] });
  const finishedTurn = turnView({ itemIds: [itemA, itemB] });
  const entries = turnEntries([finishedTurn, repTurn, activeTurn]);
  const boundary = forkBoundary(entries, 1);

  const markers: SessionMarker[] = [
    // Mid-turn switch inside finishedTurn with itemB following -> stays inline!
    {
      kind: "permissionMode",
      seq: 5,
      createdAt: 100,
      turnId: finishedTurn.id,
      afterItemId: itemA,
      previousMode: "ask",
      mode: "workspace_auto",
    },
    // Trailing switch after finishedTurn's last item (itemB) once turn ended -> moves after turn footer!
    {
      kind: "permissionMode",
      seq: 8,
      createdAt: 200,
      turnId: finishedTurn.id,
      afterItemId: itemB,
      previousMode: "workspace_auto",
      mode: "full_access",
    },
    // Post-fork switch -> renders right below ForkBoundary!
    {
      kind: "permissionMode",
      seq: 9,
      createdAt: 250,
      turnId: finishedTurn.id,
      afterItemId: null,
      afterFork: true,
      previousMode: "full_access",
      mode: "plan",
    },
    // Switch after replaced turn before retry -> renders between <ReplacedTurns> and replacement <Turn>!
    {
      kind: "permissionMode",
      seq: 12,
      createdAt: 300,
      turnId: repTurn.id,
      afterItemId: null,
      previousMode: "plan",
      mode: "workspace_auto",
    },
    // Trailing switch on currently RUNNING turn -> renders inline immediately!
    {
      kind: "permissionMode",
      seq: 15,
      createdAt: 400,
      turnId: activeTurn.id,
      afterItemId: itemA,
      previousMode: "workspace_auto",
      mode: "full_access",
    },
  ];

  const partitioned = partitionSessionMarkers(entries, markers, boundary);
  assert.equal(partitioned.inlineByTurn.get(finishedTurn.id)?.[0]?.seq, 5);
  assert.equal(partitioned.afterTurnByEntry.get(finishedTurn.id)?.[0]?.seq, 8);
  assert.equal(partitioned.afterForkBoundary[0]?.seq, 9);
  assert.equal(partitioned.afterReplacedByEntry.get(activeTurn.id)?.[0]?.seq, 12);
  assert.equal(partitioned.inlineByTurn.get(activeTurn.id)?.[0]?.seq, 15);
});

test("formatSwitchMarker formats permission, model, reasoning, and protocol switches cleanly", () => {
  const t = (key: string, params?: Record<string, string | number>): string => {
    const raw = (zhCN as Record<string, string>)[key] ?? key;
    if (params === undefined) return raw;
    return raw.replace(/\{(\w+)\}/g, (_, k: string) => String(params[k] ?? ""));
  };
  const turnId = newId("trn");
  const mdlA = newId("mdl");
  const mdlB = newId("mdl");

  const perm = formatSwitchMarker(
    {
      kind: "permissionMode",
      seq: 1,
      createdAt: 1,
      turnId,
      afterItemId: null,
      previousMode: "ask",
      mode: "full_access",
    },
    t as never,
  );
  assert.equal(perm.icon, "full_access");
  assert.equal(perm.label, "权限模式已切换为 完全权限");
  assert.equal(perm.detail, "权限模式从“手动确认”切换为“完全权限”");

  const reasoningOnly = formatSwitchMarker(
    {
      kind: "model",
      seq: 2,
      createdAt: 2,
      turnId,
      afterItemId: null,
      modelId: mdlA,
      modelName: "GPT-5",
      protocol: null,
      reasoning: "high",
      previousModelId: mdlA,
      previousModelName: "GPT-5",
      previousProtocol: null,
      previousReasoning: "medium",
    },
    t as never,
  );
  assert.equal(reasoningOnly.icon, "reasoning");
  assert.equal(reasoningOnly.label, "思考强度已切换为 High");

  const modelOnly = formatSwitchMarker(
    {
      kind: "model",
      seq: 3,
      createdAt: 3,
      turnId,
      afterItemId: null,
      modelId: mdlB,
      modelName: "Claude Opus 4.6",
      protocol: null,
      reasoning: "high",
      previousModelId: mdlA,
      previousModelName: "GPT-5",
      previousProtocol: null,
      previousReasoning: "high",
    },
    t as never,
  );
  assert.equal(modelOnly.icon, "model");
  assert.equal(modelOnly.label, "模型已切换为 Claude Opus 4.6");

  const modelAndReasoning = formatSwitchMarker(
    {
      kind: "model",
      seq: 4,
      createdAt: 4,
      turnId,
      afterItemId: null,
      modelId: mdlB,
      modelName: "Claude Opus 4.6",
      protocol: "anthropic-messages",
      reasoning: "max",
      previousModelId: mdlA,
      previousModelName: "GPT-5",
      previousProtocol: null,
      previousReasoning: "medium",
    },
    t as never,
  );
  assert.equal(modelAndReasoning.icon, "model");
  assert.equal(modelAndReasoning.label, "已切换为 Claude Opus 4.6（Anthropic） · Max");

  const protocolOnly = formatSwitchMarker(
    {
      kind: "model",
      seq: 5,
      createdAt: 5,
      turnId,
      afterItemId: null,
      modelId: mdlB,
      modelName: "GPT-5",
      protocol: "openai-responses",
      reasoning: "medium",
      previousModelId: mdlB,
      previousModelName: "GPT-5",
      previousProtocol: "openai-completions",
      previousReasoning: "medium",
    },
    t as never,
  );
  assert.equal(protocolOnly.icon, "protocol");
  assert.equal(protocolOnly.label, "协议已切换为 Responses");

  // Same model switching protocol back to default (`null`) AND changing reasoning shows both changes symmetrically.
  const protocolToDefaultAndReasoning = formatSwitchMarker(
    {
      kind: "model",
      seq: 6,
      createdAt: 6,
      turnId,
      afterItemId: null,
      modelId: mdlB,
      modelName: "GPT-5",
      protocol: null,
      reasoning: "high",
      previousModelId: mdlB,
      previousModelName: "GPT-5",
      previousProtocol: "openai-responses",
      previousReasoning: "medium",
    },
    t as never,
  );
  assert.equal(protocolToDefaultAndReasoning.icon, "protocol");
  assert.equal(protocolToDefaultAndReasoning.label, "已切换为 默认协议 · High");
  assert.equal(protocolToDefaultAndReasoning.detail, "从“GPT-5（Responses） · Medium”切换为“GPT-5（默认协议） · High”");
});

test("groupTurnItems does not prematurely collapse a mixed batch before a running tool when a later marker segment exists", () => {
  const user = userItem("work");
  const read1 = toolItem("read", { arguments: { path: "a.ts" } });
  const edit1 = toolItem("edit", { details: { path: "a.ts", addedLines: 1, removedLines: 0 } });
  const runningShell = toolItem("shell", { status: "running" });
  const midSwitch: SessionMarker = {
    kind: "permissionMode",
    seq: 20,
    createdAt: 5000,
    turnId: newId("trn"),
    afterItemId: runningShell.id,
    previousMode: "ask",
    mode: "workspace_auto",
  };
  const segments = groupTurnItems([user, read1, edit1, runningShell], "running", [midSwitch]);
  assert.equal(segments[1]?.kind, "trace");
  assert.equal(segments[2]?.kind, "markers");
  if (segments[1]?.kind === "trace") {
    // `read1` + `edit1` precede a still-running shell (not settled), so the trace stays expanded with 3 entries!
    assert.equal(segments[1].shouldAutoCollapse, false);
    assert.equal(segments[1].entries.length, 3);
    assert.equal(segments[1].entries[0]?.kind, "item");
    assert.equal(segments[1].entries[1]?.kind, "item");
    assert.equal(segments[1].entries[2]?.kind, "item");
  }
});

test("groupTurnItems ignores empty thinking & whitespace text, settles stopped/failed turns, and merges parallel tool durations", () => {
  const user = userItem("audit");
  // Empty completed thinking block between two reads must NOT break inner read grouping or trigger outer double-wrap.
  const emptyThought = assistantItem({
    blocks: [{ type: "thinking", text: "   ", durationMs: 50 }],
    completedAt: clock + 1,
  });
  const blankTextStep = assistantItem({
    blocks: [{ type: "text", text: "\n  " }],
    completedAt: clock + 2,
  });
  const r1 = toolItem("read", {
    arguments: { path: "a.ts" },
    startedAt: 100_000,
    completedAt: 102_000,
    durationMs: 2000,
  });
  const r2 = toolItem("read", {
    arguments: { path: "b.ts" },
    startedAt: 100_000,
    completedAt: 102_000,
    durationMs: 2000,
  });
  const r3 = toolItem("read", {
    arguments: { path: "c.ts" },
    startedAt: 100_500,
    completedAt: 102_500,
    durationMs: 2000,
  });

  const cleanSegs = groupTurnItems([user, emptyThought, r1, blankTextStep, r2, r3], "completed");
  assert.equal(cleanSegs.length, 2);
  assert.equal(cleanSegs[1]?.kind, "trace");
  if (cleanSegs[1]?.kind === "trace") {
    // Only 1 entry (`toolGroup` of all 3 reads) -> NO double-wrap!
    assert.equal(cleanSegs[1].entries.length, 1);
    assert.equal(cleanSegs[1].entries[0]?.kind, "toolGroup");
    assert.equal(cleanSegs[1].shouldAutoCollapse, false);
    // Wall-clock span [100_000..102_500] = 2500ms (NOT 6000ms sum!).
    assert.equal(cleanSegs[1].summary.totalDurationMs, 2500);
  }

  // Interrupted / failed multi-step turn with no trailing reply settles and folds cleanly.
  const s1 = toolItem("shell", { status: "completed", durationMs: 500 });
  const s2 = toolItem("edit", { status: "interrupted", durationMs: 200 });
  const stoppedSegs = groupTurnItems([user, s1, s2], "interrupted");
  assert.equal(stoppedSegs[1]?.kind, "trace");
  if (stoppedSegs[1]?.kind === "trace") {
    assert.equal(stoppedSegs[1].shouldAutoCollapse, true);
    assert.equal(stoppedSegs[1].summary.errorCount, 1);
  }

  // View store persists `traceOpen` per session and is idempotent.
  const store = createConversationViewStore();
  const ses = newId("ses");
  let count = 0;
  store.subscribe(() => {
    count += 1;
  });
  store.actions.setTraceOpen(ses, "trace:1", true);
  store.actions.setTraceOpen(ses, "trace:1", true);
  assert.equal(store.getSnapshot().sessions[ses]?.traceOpen["trace:1"], true);
  assert.equal(count, 1);
});

test("groupTurnItems keeps subagent collaboration tools uncollapsed in a dedicated collab segment while regular traces still fold", () => {
  const user = userItem("parallel work");
  const r1 = toolItem("read", { arguments: { path: "a.ts" } });
  const r2 = toolItem("read", { arguments: { path: "b.ts" } });
  const spawnA = toolItem("spawn_agent", { details: { role: "coder", agentSessionId: "ses_1" } });
  const spawnB = toolItem("spawn_agent", { details: { role: "tester", agentSessionId: "ses_2" } });
  const sendA = toolItem("send_agent_message", { details: { role: "coder", agentSessionId: "ses_1" } });
  const wait = toolItem("wait_agents", { details: { steered: false, agents: [] } });
  const reply = assistantItem({ blocks: [{ type: "text", text: "Done." }], completedAt: clock + 5 });

  const segs = groupTurnItems([user, r1, r2, spawnA, spawnB, sendA, wait, reply], "completed");
  // [single(user), trace(read*2), collab(spawnA, spawnB, sendA, wait), single(reply)]
  assert.equal(segs.length, 4);
  assert.equal(segs[0]?.kind, "single");
  assert.equal(segs[1]?.kind, "trace");
  assert.equal(segs[2]?.kind, "collab");
  assert.equal(segs[3]?.kind, "single");
  if (segs[2]?.kind === "collab") {
    assert.deepEqual(
      segs[2].items.map((item) => item.toolName),
      ["spawn_agent", "spawn_agent", "send_agent_message", "wait_agents"],
    );
  }
});

test("findRevealTargetTurn and pendingReveal resolve direct or superseded turns and clean up cleanly", () => {
  const t1 = turnView({ superseded: true });
  const t2 = turnView({ retryOf: t1.id });
  const t3 = turnView();
  const entries = turnEntries([t1, t2, t3]);

  assert.deepEqual(findRevealTargetTurn(entries, t3.id), { entryTurnId: t3.id, expandSuperseded: false });
  assert.deepEqual(findRevealTargetTurn(entries, t2.id), { entryTurnId: t2.id, expandSuperseded: false });
  assert.deepEqual(findRevealTargetTurn(entries, t1.id), { entryTurnId: t2.id, expandSuperseded: true });
  assert.equal(findRevealTargetTurn(entries, newId("trn")), null);

  const store = createConversationViewStore();
  const sesA = newId("ses");
  const sesB = newId("ses");
  store.actions.requestReveal(sesA, t1.id);
  const first = store.getSnapshot().pendingReveal;
  assert.equal(first?.sessionId, sesA);
  assert.equal(first?.turnId, t1.id);
  assert.equal(first?.nonce, 1);

  // Re-triggering the same turn bumps nonce so repeated jump requests still fire.
  store.actions.requestReveal(sesA, t1.id);
  assert.equal(store.getSnapshot().pendingReveal?.nonce, 2);

  // Clearing a different session/turn does not clear the pending reveal.
  store.actions.clearReveal(sesB, t1.id);
  assert.equal(store.getSnapshot().pendingReveal?.sessionId, sesA);

  // Dropping the session removes its pending reveal too.
  store.actions.dropSession(sesA);
  assert.equal(store.getSnapshot().pendingReveal, null);
});

test("in-place message editing maps turn/edit errors and handles success, business errors & disconnects", async () => {
  const editCases: Array<[string, string, boolean]> = [
    ["turn.model_unavailable", "conversation.edit.modelUnavailable", false],
    ["turn.protocol_unsupported", "conversation.edit.protocolUnsupported", false],
    ["turn.reasoning_unsupported", "conversation.edit.reasoningUnsupported", false],
    ["turn.images_unsupported", "conversation.edit.imagesUnsupported", false],
    ["turn.already_running", "conversation.edit.alreadyRunning", false],
    ["turn.not_editable", "conversation.edit.notEditable", false],
    ["turn.not_found", "conversation.edit.notFound", false],
    ["turn.blocked_by_hook", "conversation.edit.blockedByHook", true],
    ["session.compaction_running", "conversation.edit.compactionRunning", false],
    ["session.not_found", "conversation.edit.sessionNotFound", false],
    ["storage.busy", "conversation.edit.failed", true],
  ];
  for (const [code, expectedKey, hasDetails] of editCases) {
    const shown = editError(failure(code));
    assert.equal(shown.message, expectedKey, code);
    assert.equal(shown.details !== null, hasDetails, code);
    assert.ok(expectedKey in zhCN, expectedKey);
  }

  const h = setup();
  const sessionId = newId("ses");
  const turnId = newId("trn");

  h.env.current = { current: { kind: "session", sessionId }, view: sessionView(sessionId) };
  const itemId = newId("itm");
  const child = newId("ses");
  const okRun = h.actions.edit(sessionId, turnId, itemId, "revised prompt");
  const req1 = h.take();
  assert.equal(req1.method, "turn/edit");
  assert.deepEqual(req1.params, { sessionId, turnId, itemId, input: { text: "revised prompt" } });
  req1.resolve({ sessionId: child, turnId: newId("trn") });
  assert.equal(await okRun, null);
  assert.ok(h.calls.includes(`open ${child}`));

  const errRun = h.actions.edit(sessionId, turnId, itemId, "blocked");
  h.take().reject(failure("turn.not_editable"));
  assert.deepEqual(await errRun, { message: "conversation.edit.notEditable", details: null });

  const discRun = h.actions.edit(sessionId, turnId, itemId, "offline");
  h.take().reject(failure(CONNECTION_CLOSED));
  assert.equal(await discRun, "disconnected");
});
test("streaming text updates only the live item until a new block or completion changes grouping", () => {
  const first = userItem("question");
  const assistant = assistantItem({ blocks: [{ type: "text", text: "hello" }] });
  const question = createStore<Item | undefined>(first);
  const answer = createStore<Item | undefined>(assistant);
  const sessionId = newId("ses");
  let reads = 0;
  const items = createItemsSource((_session, id) =>
    id === first.id
      ? {
          getSnapshot: () => {
            reads++;
            return question.getSnapshot();
          },
          subscribe: question.subscribe,
        }
      : answer,
  );
  const source = items({ sessionId, ids: [first.id, assistant.id], structure: true });
  const direct = items({ sessionId, ids: [assistant.id] });
  let groups = 0;
  let updates = 0;
  const off = source.subscribe(() => {
    groups++;
  });
  const offDirect = direct.subscribe(() => {
    updates++;
  });
  reads = 0;
  for (let i = 0; i < 50; i++) {
    answer.set({ ...assistant, blocks: [{ type: "text", text: `hello${i}` }] });
    source.getSnapshot();
  }
  assert.equal(reads, 0);
  assert.equal(groups, 0);
  assert.equal(updates, 50);
  answer.set({ ...assistant, completedAt: 400 });
  assert.equal(groups, 1);
  off();
  offDirect();
});
test("thumbnail reads coalesce, evict by byte budget, and never keep lightbox images", async () => {
  let calls = 0;
  const { load, clear } = cachedThumbnails(async () => String(++calls), 240 * 240 * 4 + 2);
  const first = newId("res");
  const second = newId("res");
  assert.deepEqual(await Promise.all([load(first, 240), load(first, 240)]), ["1", "1"]);
  assert.equal(await load(first, 240), "1");
  assert.equal(await load(second, 240), "2");
  assert.equal(await load(first, 240), "3");
  assert.equal(await load(first), "4");
  assert.equal(await load(first), "5");
  clear();
  assert.equal(await load(first, 240), "6");
});
