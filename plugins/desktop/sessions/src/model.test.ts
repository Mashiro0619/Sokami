// Tests for the client model of the desktop plugin `sessions`. The Host, the settings, the projects and the frame
// are fakes the test drives.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type ItemId, type ModelId, newId, type ProjectId, type SessionId, type TurnId } from "@sokami/contracts";
import type {
  AssistantMessageItem,
  Item,
  SessionContent,
  SessionSummary,
  Turn,
  UserMessageItem,
} from "@sokami/host-sessions/protocol";
import { CONNECTION_CLOSED, RPC_CODE, RpcError } from "@sokami/rpc";
import { createForkPicker, forkWorkspaces } from "./fork-workspaces.ts";
import { createSessionsModel, foldDelta, toTurnViews, VIEW_CACHE_SIZE } from "./model.ts";

const MODEL_ID: ModelId = newId("mdl");
let clock = 1000;

function summary(title: string, change: Partial<SessionSummary> = {}): SessionSummary {
  clock += 1;
  return {
    id: newId("ses", clock),
    projectId: null,
    removedProject: null,
    title,
    modelId: MODEL_ID,
    protocol: null,
    reasoning: "off",
    createdAt: clock,
    lastActivityAt: clock,
    lastTurn: null,
    ...change,
  };
}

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
      provider: { id: newId("mpr", clock), name: "Provider", baseUrl: "https://example.test/v1" },
      model: { id: MODEL_ID, modelId: "upstream", name: "Model" },
      reasoning: "off",
    },
    blocks: [],
    ...change,
  };
}

function turn(change: Partial<Turn> = {}): Turn {
  clock += 1;
  return { id: newId("trn", clock), status: "completed", startedAt: clock, completedAt: clock, ...change };
}

/** A finished exchange: one turn with a user message and a reply. */
function exchange(question: string, answer: string, change: Partial<Turn> = {}): { turn: Turn; items: Item[] } {
  const reply = assistantItem({ blocks: [{ type: "text", text: answer }], outcome: "completed", completedAt: clock });
  return { turn: turn(change), items: [userItem(question), reply] };
}

function failure(code: string): RpcError {
  return new RpcError(RPC_CODE.application, `failed with ${code}`, { code });
}

interface Pending {
  method: string;
  params: Record<string, unknown>;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

function setup(options: { lastOpened?: SessionId | null; settings?: "loading" | "ready" | "failed" } = {}) {
  /** Requests that were sent and not answered yet, oldest first. */
  const pending: Pending[] = [];
  /** Every request that was sent, as `method` or `method sessionId`. */
  const sent: string[] = [];
  const warnings: { message: string; fields: Record<string, unknown> }[] = [];
  const saved: (SessionId | null)[] = [];
  const frames: (() => void)[] = [];
  const env = {
    connected: true,
    settingsStatus: options.settings ?? ("ready" as "loading" | "ready" | "failed"),
    lastOpened: (options.lastOpened === undefined ? null : options.lastOpened) as SessionId | null | undefined,
    saveFails: undefined as RpcError | undefined,
    projectsStatus: "ready" as "loading" | "ready" | "error",
    projects: new Set<ProjectId>(),
  };
  const model = createSessionsModel({
    request: (method, params) => {
      const record = params as Record<string, unknown>;
      sent.push(typeof record.sessionId === "string" ? `${method} ${record.sessionId}` : method);
      if (!env.connected) return Promise.reject(failure(CONNECTION_CLOSED));
      return new Promise((resolve, reject) => {
        pending.push({ method, params: record, resolve: resolve as (value: unknown) => void, reject });
      });
    },
    projects: { status: () => env.projectsStatus, registered: (id) => env.projects.has(id) },
    settings: {
      status: () => env.settingsStatus,
      lastOpened: () => (env.settingsStatus === "ready" ? env.lastOpened : undefined),
      saveLastOpened: (value) => {
        saved.push(value);
        return env.saveFails === undefined ? Promise.resolve() : Promise.reject(env.saveFails);
      },
    },
    frame: (flush) => void frames.push(flush),
    logWarn: (message, fields) => void warnings.push({ message, fields }),
  });
  const take = (method: string): Pending => {
    const index = pending.findIndex((request) => request.method === method);
    assert.ok(index !== -1, `no pending ${method}; pending: ${pending.map((request) => request.method).join(", ")}`);
    const [request] = pending.splice(index, 1);
    assert.ok(request !== undefined);
    return request;
  };
  /** Lets promise continuations and microtask notifications run. */
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 5; round += 1) await Promise.resolve();
  };
  return {
    model,
    pending,
    sent,
    warnings,
    saved,
    env,
    take,
    settle,
    /** Runs the frame callbacks that are due. */
    frame(): void {
      for (const flush of frames.splice(0)) flush();
    },
    frames,
    /** Answers the pending `session/list`. */
    async listed(sessions: SessionSummary[]): Promise<void> {
      take("session/list").resolve({ sessions });
      await settle();
    },
    /** Answers the latest pending `session/subscribe`: the only one whose answer is still wanted. */
    async subscribed(content: SessionContent): Promise<void> {
      const index = pending.findLastIndex((request) => request.method === "session/subscribe");
      assert.ok(index !== -1, "no pending session/subscribe");
      const [request] = pending.splice(index, 1);
      request?.resolve(content);
      await settle();
    },
  };
}

/** A model with the list read, the restore done and the given session open with `content`. */
async function opened(content: SessionContent = { seq: 1, turns: [] }, others: SessionSummary[] = []) {
  const h = setup();
  const session = summary("current");
  void h.model.connected();
  await h.listed([session, ...others]);
  h.model.open(session.id);
  await h.subscribed(content);
  h.sent.length = 0;
  h.saved.length = 0;
  return { ...h, session, sessionId: session.id };
}

test("reply times stay in the originating view, survive a refresh and evict older measurements", async () => {
  const { model, sessionId, subscribed } = await opened();
  const target = { kind: "session" as const, sessionId };
  const times = () => model.currentSource.getSnapshot().view?.windowFirstTextMs;
  const ids: TurnId[] = [];
  for (let seq = 2; seq <= 67; seq++) {
    const next = turn();
    ids.push(next.id);
    const wait = model.replyTiming.begin(target);
    model.applyTurnStarted({ sessionId, seq, turn: next });
    wait?.confirm(sessionId, next.id);
    model.replyTiming.observe(sessionId, next.id)?.visible();
  }
  assert.deepEqual([...(times()?.keys() ?? [])], ids.slice(-64));
  model.resubscribe();
  await subscribed({ seq: 67, turns: [], timelineUnchanged: true });
  assert.deepEqual([...(times()?.keys() ?? [])], ids.slice(-64));
  model.openNew(null);
  assert.equal(model.replyTiming.begin(target), undefined);
  assert.equal(times(), undefined);
});

test("the list is read on connection and sorted by the most recent activity", async () => {
  const h = setup();
  assert.equal(h.model.listStateSource.getSnapshot().status, "loading");
  const connecting = h.model.connected();
  const old = summary("old", { lastActivityAt: 10 });
  const recent = summary("recent", { lastActivityAt: 30 });
  const middle = summary("middle", { lastActivityAt: 20 });
  await h.listed([old, recent, middle]);
  await connecting;
  assert.deepEqual(h.model.list(), [recent, middle, old]);
  assert.deepEqual(h.model.listStateSource.getSnapshot(), { status: "ready", error: null, unread: [] });
  assert.equal(h.model.get(middle.id), middle);
  assert.equal(h.model.get(newId("ses")), undefined);
});

test("an empty timeline delta retains loaded annotations and a large replacement resubscribes", async () => {
  const item = exchange("q", "a");
  const marker = {
    kind: "permissionMode" as const,
    seq: 5,
    createdAt: 50,
    turnId: item.turn.id,
    afterItemId: null,
    previousMode: "ask",
    mode: "plan",
  };
  const h = await opened({ seq: 5, turns: [item], markers: [marker] });
  h.model.resubscribe();
  await h.subscribed({ seq: 5, turns: [], timelineUnchanged: true });
  assert.deepEqual(h.model.currentSource.getSnapshot().view?.markers, [marker]);
  h.model.applyMarkersUpdated({ sessionId: h.sessionId, seq: 6, markers: [], resync: true });
  assert.deepEqual(h.take("session/subscribe").params, { sessionId: h.sessionId });
});

test("session/updated inserts and replaces by id; unchanged summaries keep their objects", async () => {
  const h = setup();
  void h.model.connected();
  const a = summary("a", { lastActivityAt: 10 });
  const b = summary("b", { lastActivityAt: 20 });
  await h.listed([a, b]);
  let notified = 0;
  h.model.listSource.subscribe(() => {
    notified += 1;
  });

  const c = summary("c", { lastActivityAt: 15 });
  h.model.applySessionUpdated({ session: c });
  assert.deepEqual(h.model.list(), [b, c, a]);
  assert.equal(notified, 1);

  // The same content again: nothing changes and nobody is told.
  const before = h.model.list();
  h.model.applySessionUpdated({ session: { ...c } });
  assert.equal(h.model.list(), before);
  assert.equal(notified, 1);

  // Activity moves a session to the front; a rename does not move it.
  const moved = { ...a, lastActivityAt: 99 };
  h.model.applySessionUpdated({ session: moved });
  assert.deepEqual(h.model.list(), [moved, b, c]);
  assert.equal(h.model.list()[1], b);
  const renamed = { ...c, title: "renamed" };
  h.model.applySessionUpdated({ session: renamed });
  assert.deepEqual(h.model.list(), [moved, b, renamed]);

  h.model.applySessionRemoved({ sessionId: b.id });
  assert.deepEqual(h.model.list(), [moved, renamed]);
  h.model.applySessionRemoved({ sessionId: b.id });
  assert.equal(notified, 4);
});

test("listByProject separates a project's sessions from those without a registered project", async () => {
  const h = setup();
  const projectId = newId("prj");
  const inProject = summary("in", { projectId });
  const without = summary("without");
  const orphan = summary("orphan", { removedProject: { id: newId("prj"), name: "gone", path: "D:\\gone" } });
  void h.model.connected();
  await h.listed([inProject, without, orphan]);
  assert.deepEqual(h.model.listByProject(projectId), [inProject]);
  assert.deepEqual(h.model.listByProject(null), [orphan, without]);
  assert.deepEqual(h.model.listByProject(newId("prj")), []);
});

test("a session of a removed project stays in the project until the project mirror drops it", async () => {
  const h = setup();
  const projectId = newId("prj");
  h.env.projects.add(projectId);
  const removedProject = { id: projectId, name: "alpha", path: "D:\\alpha" };
  const first = summary("first", { projectId });
  const second = summary("second", { projectId });
  void h.model.connected();
  await h.listed([first, second]);
  let notified = 0;
  h.model.listSource.subscribe(() => {
    notified += 1;
  });

  // The Host tells the sessions first: nothing to show changes yet.
  const firstSent = { ...first, projectId: null, removedProject };
  const secondSent = { ...second, projectId: null, removedProject };
  h.model.applySessionUpdated({ session: firstSent });
  h.model.applySessionUpdated({ session: secondSent });
  assert.equal(notified, 0);
  assert.deepEqual(h.model.listByProject(projectId), [second, first]);
  assert.deepEqual(h.model.listByProject(null), []);
  // A change of anything else still arrives, under the project.
  h.model.applySessionUpdated({ session: { ...firstSent, title: "renamed" } });
  assert.equal(notified, 1);
  assert.deepEqual(h.model.get(first.id), { ...first, title: "renamed" });
  // A change of the list that keeps the project changes nothing.
  h.model.projectsChanged();
  assert.equal(notified, 1);

  // The project leaves the mirror: the sessions are what the Host sent.
  h.env.projects.delete(projectId);
  h.model.projectsChanged();
  assert.deepEqual(h.model.listByProject(projectId), []);
  assert.deepEqual(h.model.listByProject(null), [secondSent, { ...firstSent, title: "renamed" }]);
  const after = notified;
  h.model.projectsChanged();
  assert.equal(notified, after);
});

test("a list read while the mirror still has a removed project keeps its sessions there; a deleted one is let go", async () => {
  const h = setup();
  const projectId = newId("prj");
  h.env.projects.add(projectId);
  const removedProject = { id: projectId, name: "alpha", path: "D:\\alpha" };
  const kept = summary("kept", { removedProject });
  const deleted = summary("deleted", { removedProject });
  void h.model.connected();
  await h.listed([kept, deleted]);
  assert.deepEqual(h.model.listByProject(projectId), [
    { ...deleted, projectId, removedProject: null },
    { ...kept, projectId, removedProject: null },
  ]);

  h.model.applySessionRemoved({ sessionId: deleted.id });
  h.env.projects.delete(projectId);
  h.model.projectsChanged();
  assert.deepEqual(h.model.list(), [kept]);
});

test("a reload keeps the objects of what did not change and forgets what is gone", async () => {
  const h = setup();
  void h.model.connected();
  const a = summary("a");
  const b = summary("b");
  await h.listed([a, b]);
  const changed = { ...b, title: "b2" };
  const reading = h.model.reload();
  // The list stays ready while it is read again.
  assert.equal(h.model.listStateSource.getSnapshot().status, "ready");
  await h.listed([{ ...a }, changed]);
  await reading;
  assert.equal(h.model.get(a.id), a);
  assert.equal(h.model.get(b.id), changed);

  void h.model.reload();
  await h.listed([changed]);
  assert.deepEqual(h.model.list(), [changed]);
});

test("a failed first read is an error; a failed later read keeps the list; a closed connection is neither", async () => {
  const h = setup();
  void h.model.connected();
  const error = failure("storage.busy");
  h.take("session/list").reject(error);
  await h.settle();
  assert.deepEqual(h.model.listStateSource.getSnapshot(), { status: "error", error, unread: [] });

  const retry = h.model.reload();
  assert.equal(h.model.listStateSource.getSnapshot().status, "loading");
  const a = summary("a");
  await h.listed([a]);
  await retry;
  assert.equal(h.model.listStateSource.getSnapshot().status, "ready");

  void h.model.reload();
  h.take("session/list").reject(failure("storage.busy"));
  await h.settle();
  assert.equal(h.model.listStateSource.getSnapshot().status, "ready");
  assert.deepEqual(h.model.list(), [a]);
  assert.deepEqual(h.warnings, [{ message: "session list reload failed", fields: { code: "storage.busy" } }]);

  h.env.connected = false;
  await h.model.reload();
  assert.equal(h.model.listStateSource.getSnapshot().status, "ready");
  assert.equal(h.warnings.length, 1);

  // Only the latest read counts.
  h.env.connected = true;
  void h.model.reload();
  void h.model.reload();
  const [first, second] = h.pending.splice(0);
  second?.resolve({ sessions: [] });
  await h.settle();
  first?.resolve({ sessions: [a] });
  await h.settle();
  assert.deepEqual(h.model.list(), []);
});

test("a reply that finishes in the background marks the session unread until it is opened", async () => {
  const other = summary("other", { lastTurn: { id: newId("trn"), status: "running" } });
  const h = await opened({ seq: 1, turns: [] }, [other]);
  const done = (session: SessionSummary, status: "completed" | "failed" | "interrupted"): SessionSummary => ({
    ...session,
    lastTurn: {
      id: session.lastTurn?.id ?? newId("trn"),
      status,
      ...(status === "interrupted" ? { interruptReason: "user" as const } : {}),
    },
  });

  // Not from running: no mark.
  h.model.applySessionUpdated({ session: { ...other, title: "renamed" } });
  assert.equal(h.model.hasUnread(other.id), false);
  // Running to failed: a state of its own, not a new reply.
  h.model.applySessionUpdated({ session: done(other, "failed") });
  assert.equal(h.model.hasUnread(other.id), false);

  h.model.applySessionUpdated({ session: other });
  h.model.applySessionUpdated({ session: done(other, "completed") });
  assert.equal(h.model.hasUnread(other.id), true);
  assert.deepEqual(h.model.listStateSource.getSnapshot().unread, [other.id]);

  // The current session is being watched: no mark.
  const running = { ...h.session, lastTurn: { id: newId("trn"), status: "running" as const } };
  h.model.applySessionUpdated({ session: running });
  h.model.applySessionUpdated({ session: done(running, "completed") });
  assert.equal(h.model.hasUnread(h.sessionId), false);

  h.model.open(other.id);
  assert.equal(h.model.hasUnread(other.id), false);

  // Removal clears it too.
  const third = summary("third", { lastTurn: { id: newId("trn"), status: "running" } });
  h.model.applySessionUpdated({ session: third });
  h.model.applySessionUpdated({ session: done(third, "completed") });
  assert.equal(h.model.hasUnread(third.id), true);
  h.model.applySessionRemoved({ sessionId: third.id });
  assert.deepEqual(h.model.listStateSource.getSnapshot().unread, []);
});

test("open and openNew change the current place before they return, and tell once per microtask", async () => {
  const h = await opened();
  const other = summary("other");
  h.model.applySessionUpdated({ session: other });
  let notified = 0;
  h.model.currentSource.subscribe(() => {
    notified += 1;
  });

  h.model.open(other.id);
  assert.deepEqual(h.model.currentSource.getSnapshot().current, { kind: "session", sessionId: other.id });
  assert.equal(h.model.currentSource.getSnapshot().view?.status, "loading");
  assert.equal(notified, 0);
  await h.settle();
  assert.equal(notified, 1);
  // The old session is left, the new one subscribed, in that order.
  assert.deepEqual(h.sent, [`session/unsubscribe ${h.sessionId}`, `session/subscribe ${other.id}`]);

  // Opening what is open does nothing.
  h.sent.length = 0;
  h.model.open(other.id);
  await h.settle();
  assert.deepEqual(h.sent, []);
  assert.equal(notified, 1);

  const projectId = newId("prj");
  h.model.openNew(projectId);
  assert.deepEqual(h.model.currentSource.getSnapshot(), { current: { kind: "new", projectId }, view: null });
  assert.deepEqual(h.sent, [`session/unsubscribe ${other.id}`]);
  h.model.openNew(projectId);
  h.model.openNew(null);
  await h.settle();
  assert.deepEqual(h.sent, [`session/unsubscribe ${other.id}`]);
  assert.deepEqual(h.model.currentSource.getSnapshot().current, { kind: "new", projectId: null });
});

test("when the current session is removed the place becomes new session in its project", async () => {
  const projectId = newId("prj");
  const h = setup();
  const session = summary("in project", { projectId });
  void h.model.connected();
  await h.listed([session]);
  h.model.open(session.id);
  await h.subscribed({ seq: 1, turns: [] });
  h.sent.length = 0;

  h.model.applySessionRemoved({ sessionId: session.id });
  assert.deepEqual(h.model.currentSource.getSnapshot(), { current: { kind: "new", projectId }, view: null });
  // The Host dropped the subscription with the session.
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.model.list(), []);
});

test("a new-session place loses its project when the project is gone, once the projects are known", async () => {
  const h = await opened();
  const projectId = newId("prj");
  h.env.projects.add(projectId);
  h.model.openNew(projectId);
  h.model.projectsChanged();
  assert.deepEqual(h.model.currentSource.getSnapshot().current, { kind: "new", projectId });

  h.env.projects.delete(projectId);
  h.env.projectsStatus = "loading";
  h.model.projectsChanged();
  assert.deepEqual(h.model.currentSource.getSnapshot().current, { kind: "new", projectId });

  h.env.projectsStatus = "ready";
  h.model.projectsChanged();
  assert.deepEqual(h.model.currentSource.getSnapshot().current, { kind: "new", projectId: null });
  // A session's place is not touched.
  h.model.open(h.sessionId);
  h.model.projectsChanged();
  assert.equal(h.model.currentSource.getSnapshot().current?.kind, "session");
});

test("the last opened session is restored once the settings and the list are both there", async () => {
  const session = summary("last");
  const h = setup({ lastOpened: session.id, settings: "loading" });
  void h.model.connected();
  await h.listed([session]);
  // The settings are not there yet: nothing is shown, not even the new-session view.
  assert.equal(h.model.currentSource.getSnapshot().current, null);

  h.env.settingsStatus = "ready";
  h.model.settingsChanged();
  assert.deepEqual(h.model.currentSource.getSnapshot().current, { kind: "session", sessionId: session.id });
  assert.deepEqual(h.sent, ["session/list", `session/subscribe ${session.id}`]);
  // It is what the record says already.
  assert.deepEqual(h.saved, []);

  // Only once: a reconnection does not jump back.
  h.model.openNew(null);
  assert.deepEqual(h.saved, [null]);
  void h.model.connected();
  await h.listed([session]);
  h.model.settingsChanged();
  assert.deepEqual(h.model.currentSource.getSnapshot().current, { kind: "new", projectId: null });
});

test("without a record, or with one whose session is gone, the new-session view opens", async () => {
  const none = setup({ lastOpened: null });
  void none.model.connected();
  assert.equal(none.model.currentSource.getSnapshot().current, null);
  await none.listed([summary("a")]);
  assert.deepEqual(none.model.currentSource.getSnapshot().current, { kind: "new", projectId: null });
  assert.deepEqual(none.saved, []);

  const gone = setup({ lastOpened: newId("ses") });
  void gone.model.connected();
  await gone.listed([summary("a")]);
  assert.deepEqual(gone.model.currentSource.getSnapshot().current, { kind: "new", projectId: null });
  // The stale record is cleared.
  assert.deepEqual(gone.saved, [null]);
});

test("when the list or the settings cannot be read the new-session view opens and the record is left alone", async () => {
  const session = summary("last");
  const h = setup({ lastOpened: session.id });
  void h.model.connected();
  h.take("session/list").reject(failure("storage.busy"));
  await h.settle();
  assert.deepEqual(h.model.currentSource.getSnapshot().current, { kind: "new", projectId: null });
  assert.deepEqual(h.saved, []);
  // The retry succeeds: no jump, and still no rewrite.
  void h.model.reload();
  await h.listed([session]);
  assert.deepEqual(h.model.currentSource.getSnapshot().current, { kind: "new", projectId: null });
  h.model.openNew(newId("prj"));
  assert.deepEqual(h.saved, []);
  // What the user opens from then on is recorded.
  h.model.open(session.id);
  assert.deepEqual(h.saved, [session.id]);

  const failed = setup({ lastOpened: session.id, settings: "failed" });
  void failed.model.connected();
  await failed.listed([session]);
  assert.deepEqual(failed.model.currentSource.getSnapshot().current, { kind: "new", projectId: null });
  assert.deepEqual(failed.saved, []);
});

test("going somewhere before the restore stands: the restore is not done any more", async () => {
  const last = summary("last");
  const other = summary("other");
  const h = setup({ lastOpened: last.id, settings: "loading" });
  void h.model.connected();
  await h.listed([last, other]);
  // The list is there, the settings are not: the user opens a session from the sidebar.
  h.model.open(other.id);
  assert.deepEqual(h.model.currentSource.getSnapshot().current, { kind: "session", sessionId: other.id });
  assert.deepEqual(h.saved, [other.id]);

  h.env.settingsStatus = "ready";
  h.model.settingsChanged();
  assert.deepEqual(h.model.currentSource.getSnapshot().current, { kind: "session", sessionId: other.id });
  assert.deepEqual(h.sent, ["session/list", `session/subscribe ${other.id}`]);
});

test("after the restore every change of the place is saved once; a failed save is a warning", async () => {
  const h = await opened();
  const other = summary("other");
  h.model.applySessionUpdated({ session: other });
  h.model.open(other.id);
  h.model.openNew(null);
  // Two new-session places are the same record.
  h.model.openNew(newId("prj"));
  h.model.open(h.sessionId);
  assert.deepEqual(h.saved, [other.id, null, h.sessionId]);

  h.env.saveFails = failure("settings.invalid");
  h.model.openNew(null);
  await h.settle();
  assert.deepEqual(h.warnings, [{ message: "last opened session not saved", fields: { code: "settings.invalid" } }]);
  h.env.saveFails = failure(CONNECTION_CLOSED);
  h.model.open(other.id);
  await h.settle();
  assert.equal(h.warnings.length, 1);
});

test("the subscription response rebuilds the view and fills the items", async () => {
  const first = exchange("one", "1");
  const retried = exchange("two", "half", { status: "interrupted", interruptReason: "user" });
  const again = exchange("two", "2", { retryOf: retried.turn.id });
  const h = await opened({ seq: 12, turns: [first, retried, again] });
  const view = h.model.currentSource.getSnapshot().view;
  assert.deepEqual(view, {
    sessionId: h.sessionId,
    status: "ready",
    error: null,
    seq: 12,
    turns: [
      { ...first.turn, superseded: false, itemIds: first.items.map((item) => item.id) },
      { ...retried.turn, superseded: true, itemIds: retried.items.map((item) => item.id) },
      { ...again.turn, superseded: false, itemIds: again.items.map((item) => item.id) },
    ],
    stats: null,
    forkedFrom: null,
  });
  for (const { items } of [first, retried, again]) {
    for (const item of items) {
      assert.equal(h.model.getItem(h.sessionId, item.id), item);
      assert.equal(h.model.itemSource(h.sessionId, item.id).getSnapshot(), item);
    }
  }
  // The same source for the same id, also for one that is not known yet.
  const unknown = newId("itm");
  assert.equal(h.model.itemSource(h.sessionId, unknown), h.model.itemSource(h.sessionId, unknown));
  assert.equal(h.model.getItem(h.sessionId, unknown), undefined);
});

test("a session opened before shows its cached view immediately and refreshes changed turns", async () => {
  const cached = exchange("one", "1");
  const h = await opened({ seq: 6, turns: [cached] });
  const other = summary("other");
  h.model.applySessionUpdated({ session: other });
  h.model.open(other.id);
  await h.subscribed({ seq: 1, turns: [] });
  h.sent.length = 0;

  h.model.open(h.sessionId);
  const shown = h.model.currentSource.getSnapshot().view;
  assert.equal(shown?.status, "ready");
  assert.equal(shown?.seq, 6);
  assert.deepEqual(h.sent, [`session/unsubscribe ${other.id}`, `session/subscribe ${h.sessionId}`]);
  assert.deepEqual(h.take("session/subscribe").params, { sessionId: h.sessionId, afterSeq: 6 });

  // What happened while it was not open is in the answer; an item that is gone leaves the table.
  h.model.open(other.id);
  h.model.open(h.sessionId);
  const more = exchange("two", "2");
  const [question, answer] = cached.items;
  assert.ok(question !== undefined && answer !== undefined);
  h.pending
    .splice(0)
    .at(-1)
    ?.resolve({ seq: 11, turns: [{ turn: cached.turn, items: [question] }, more] });
  await h.settle();
  const view = h.model.currentSource.getSnapshot().view;
  assert.equal(view?.seq, 11);
  assert.equal(view?.turns.length, 2);
  assert.equal(h.model.getItem(h.sessionId, answer.id), undefined);
  assert.equal(h.model.getItem(h.sessionId, more.items[1]?.id ?? newId("itm"))?.type, "assistantMessage");
});

test("an answer that arrives after the place changed is dropped", async () => {
  const h = await opened();
  const a = summary("a");
  const b = summary("b");
  h.model.applySessionUpdated({ session: a });
  h.model.applySessionUpdated({ session: b });
  h.model.open(a.id);
  const late = h.take("session/subscribe");
  h.model.open(b.id);
  late.resolve({ seq: 9, turns: [exchange("x", "y")] });
  await h.settle();
  const view = h.model.currentSource.getSnapshot().view;
  assert.equal(view?.sessionId, b.id);
  assert.equal(view?.status, "loading");
  // The same for a late failure.
  h.model.open(a.id);
  h.model.open(b.id);
  const [failing] = h.pending.filter((request) => request.params.sessionId === a.id);
  failing?.reject(failure("session.not_found"));
  await h.settle();
  assert.equal(h.model.currentSource.getSnapshot().view?.status, "loading");
});

test("a failed subscription is an error to retry; a closed connection leaves the view as it is", async () => {
  const h = await opened({ seq: 6, turns: [exchange("one", "1")] });
  const other = summary("other");
  h.model.applySessionUpdated({ session: other });
  h.model.open(other.id);
  const error = failure("storage.busy");
  h.take("session/subscribe").reject(error);
  await h.settle();
  assert.deepEqual(h.model.currentSource.getSnapshot().view, {
    sessionId: other.id,
    status: "error",
    error,
    seq: 0,
    turns: [],
    stats: null,
    forkedFrom: null,
  });

  h.sent.length = 0;
  h.model.resubscribe();
  assert.equal(h.model.currentSource.getSnapshot().view?.status, "loading");
  assert.deepEqual(h.sent, [`session/subscribe ${other.id}`]);
  await h.subscribed({ seq: 1, turns: [] });
  assert.equal(h.model.currentSource.getSnapshot().view?.status, "ready");

  // Not connected: opening still changes the place, and the cached view stays on screen.
  h.env.connected = false;
  h.model.open(h.sessionId);
  await h.settle();
  const view = h.model.currentSource.getSnapshot().view;
  assert.equal(view?.status, "ready");
  assert.equal(view?.seq, 6);
  // Neither the failed unsubscribe nor the failed subscribe is worth a warning.
  assert.deepEqual(h.warnings, []);
});

test("a failed unsubscribe is a warning", async () => {
  const h = await opened();
  h.model.openNew(null);
  const error = failure("protocol.internal");
  h.take("session/unsubscribe").reject(error);
  await h.settle();
  assert.deepEqual(h.warnings, [{ message: "session unsubscribe failed", fields: { sessionId: h.sessionId, error } }]);
});

test("the cache keeps the eight most recently opened sessions", async () => {
  const h = await opened({ seq: 3, turns: [exchange("first", "1")] });
  const firstItem = h.model.currentSource.getSnapshot().view?.turns[0]?.itemIds[0];
  assert.ok(firstItem !== undefined);
  const others: SessionSummary[] = [];
  for (let index = 0; index < VIEW_CACHE_SIZE - 1; index += 1) {
    const other = summary(`other ${index}`);
    others.push(other);
    h.model.applySessionUpdated({ session: other });
    h.model.open(other.id);
    await h.subscribed({ seq: 2, turns: [exchange(`q${index}`, `a${index}`)] });
  }
  // Eight sessions were opened: the first is still there.
  assert.equal(h.model.getItem(h.sessionId, firstItem)?.type, "userMessage");
  h.model.open(h.sessionId);
  assert.equal(h.model.currentSource.getSnapshot().view?.status, "ready");
  await h.subscribed({ seq: 3, turns: [exchange("first", "1")] });

  // A ninth pushes out the one opened longest ago: the first of the others.
  const ninth = summary("ninth");
  h.model.applySessionUpdated({ session: ninth });
  h.model.open(ninth.id);
  await h.subscribed({ seq: 1, turns: [] });
  const [evicted, kept] = others;
  assert.ok(evicted !== undefined && kept !== undefined);
  h.model.open(evicted.id);
  assert.equal(h.model.currentSource.getSnapshot().view?.status, "loading");
  await h.subscribed({ seq: 2, turns: [] });
  h.model.open(ninth.id);
  assert.equal(h.model.currentSource.getSnapshot().view?.status, "ready");
});

test("a reconnection reads the list, subscribes to the current session again and empties the rest of the cache", async () => {
  const h = await opened({ seq: 6, turns: [exchange("one", "1")] });
  const other = summary("other");
  h.model.applySessionUpdated({ session: other });
  h.model.open(other.id);
  await h.subscribed({ seq: 4, turns: [exchange("x", "y")] });
  h.sent.length = 0;

  const again = h.model.connected();
  assert.deepEqual(h.sent, ["session/list", `session/subscribe ${other.id}`]);
  // What was on screen stays until the answer comes; content notifications wait for it.
  const cached = h.model.currentSource.getSnapshot().view;
  assert.equal(cached?.seq, 4);
  h.model.applyTurnStarted({ sessionId: other.id, seq: 5, turn: turn({ status: "running" }) });
  assert.equal(h.model.currentSource.getSnapshot().view?.turns.length, 1);
  await h.listed([h.session, other]);
  await h.subscribed({ seq: 9, turns: [] });
  await again;
  assert.deepEqual(h.model.currentSource.getSnapshot().view, {
    sessionId: other.id,
    status: "ready",
    error: null,
    seq: 9,
    turns: cached?.turns,
    stats: null,
    forkedFrom: null,
  });
  // The other session's view was dropped: opening it starts from nothing.
  h.model.open(h.sessionId);
  assert.equal(h.model.currentSource.getSnapshot().view?.status, "loading");
});

test("two sessions keep items with the same ids apart: letting go of one leaves the other's", async () => {
  // A fork starts with a copy of its source's turns, ids included.
  const shared = exchange("one", "1");
  const h = await opened({ seq: 6, turns: [shared] });
  const [question, answer] = shared.items;
  assert.ok(question !== undefined && answer !== undefined);
  const fork = summary("fork");
  h.model.applySessionUpdated({ session: fork });
  h.model.open(fork.id);
  const more = exchange("two", "2");
  await h.subscribed({ seq: 9, turns: [shared, more] });
  const held = h.model.itemSource(h.sessionId, answer.id);
  assert.notEqual(h.model.itemSource(fork.id, answer.id), held);
  assert.equal(held.getSnapshot(), answer);
  assert.equal(h.model.getItem(fork.id, answer.id), answer);
  // What only the fork has is not the source's.
  assert.equal(h.model.getItem(h.sessionId, more.items[0]?.id ?? newId("itm")), undefined);

  // A reconnection empties the cache of the session that is not open: the open one keeps its items.
  const again = h.model.connected();
  assert.equal(held.getSnapshot(), undefined);
  assert.equal(h.model.getItem(h.sessionId, question.id), undefined);
  assert.equal(h.model.getItem(fork.id, question.id), question);
  assert.equal(h.model.getItem(fork.id, answer.id), answer);
  await h.listed([h.session, fork]);
  await h.subscribed({ seq: 9, turns: [shared, more] });
  await again;

  // The same when the source is opened again and then deleted.
  h.model.open(h.sessionId);
  await h.subscribed({ seq: 6, turns: [shared] });
  assert.equal(h.model.getItem(h.sessionId, answer.id), answer);
  h.model.applySessionRemoved({ sessionId: h.sessionId });
  assert.equal(h.model.getItem(h.sessionId, answer.id), undefined);
  h.model.open(fork.id);
  assert.equal(h.model.currentSource.getSnapshot().view?.status, "ready");
  assert.equal(h.model.getItem(fork.id, answer.id), answer);
});

test("the view of a fork says where it came from, through its own turns and a refresh that fails", async () => {
  const copied = exchange("one", "1");
  const origin = { sessionId: newId("ses"), turnId: copied.turn.id, cut: "after", inheritedTurns: 1 } as const;
  const h = await opened({ seq: 7, turns: [copied], forkedFrom: origin });
  const view = () => h.model.currentSource.getSnapshot().view;
  assert.deepEqual(view()?.forkedFrom, origin);
  // A turn of its own leaves it as it is.
  h.model.applyTurnStarted({ sessionId: h.sessionId, seq: 8, turn: turn({ status: "running" }) });
  assert.equal(view()?.turns.length, 2);
  assert.deepEqual(view()?.forkedFrom, origin);

  // A session that is not a fork has none; back in the fork, the cached view has it at once.
  const other = summary("other");
  h.model.applySessionUpdated({ session: other });
  h.model.open(other.id);
  assert.equal(view()?.forkedFrom, null);
  await h.subscribed({ seq: 1, turns: [] });
  assert.equal(view()?.forkedFrom, null);
  h.model.open(h.sessionId);
  assert.deepEqual(view()?.forkedFrom, origin);
  h.take("session/subscribe").reject(failure("storage.busy"));
  await h.settle();
  assert.equal(view()?.status, "error");
  assert.deepEqual(view()?.forkedFrom, origin);
});

test("a reload that no longer lists the current session moves to new session", async () => {
  const h = await opened();
  void h.model.reload();
  await h.listed([]);
  assert.deepEqual(h.model.currentSource.getSnapshot(), { current: { kind: "new", projectId: null }, view: null });
});

test("the notifications of a turn fold into the view in order", async () => {
  const before = exchange("one", "1");
  const h = await opened({ seq: 6, turns: [before] });
  const sessionId = h.sessionId;
  const view = () => h.model.currentSource.getSnapshot().view;
  const started = turn({ status: "running" });
  delete started.completedAt;
  const question = userItem("two");
  const answer = assistantItem();

  h.model.applyTurnStarted({ sessionId, seq: 7, turn: started });
  assert.deepEqual(view()?.turns[1], { ...started, superseded: false, itemIds: [] });
  assert.equal(view()?.seq, 7);
  // The turn before keeps its object.
  assert.equal(view()?.turns[0], h.model.currentSource.getSnapshot().view?.turns[0]);

  h.model.applyItemStarted({ sessionId, seq: 8, turnId: started.id, item: question });
  h.model.applyItemCompleted({ sessionId, seq: 8, turnId: started.id, item: question });
  h.model.applyItemStarted({ sessionId, seq: 9, turnId: started.id, item: answer });
  assert.deepEqual(view()?.turns[1]?.itemIds, [question.id, answer.id]);
  assert.equal(view()?.seq, 9);
  assert.equal(h.model.getItem(h.sessionId, question.id), question);
  assert.equal(h.model.getItem(h.sessionId, answer.id), answer);

  const delta = (index: number, type: "text.delta" | "thinking.delta", text: string) =>
    h.model.applyItemDelta({ sessionId, turnId: started.id, itemId: answer.id, delta: { type, index, text } });
  // Deltas of two blocks interleaved: they are merged by index.
  delta(0, "thinking.delta", "h");
  delta(1, "text.delta", "He");
  delta(0, "thinking.delta", "m");
  delta(1, "text.delta", "llo");
  const streaming = h.model.getItem(h.sessionId, answer.id);
  assert.ok(streaming?.type === "assistantMessage");
  assert.deepEqual(streaming.blocks, [
    { type: "thinking", text: "hm" },
    { type: "text", text: "Hello" },
  ]);
  h.model.applyItemDelta({
    sessionId,
    turnId: started.id,
    itemId: answer.id,
    delta: { type: "block.end", index: 0, block: { type: "thinking", text: "hm.", durationMs: 9 } },
  });
  const ended = h.model.getItem(h.sessionId, answer.id);
  assert.ok(ended?.type === "assistantMessage");
  assert.deepEqual(ended.blocks[0], { type: "thinking", text: "hm.", durationMs: 9 });
  // Deltas carry no seq.
  assert.equal(view()?.seq, 9);

  const whole: AssistantMessageItem = {
    ...answer,
    blocks: [
      { type: "thinking", text: "hm.", durationMs: 9 },
      { type: "text", text: "Hello!" },
    ],
    outcome: "completed",
    completedAt: 5000,
  };
  h.model.applyItemCompleted({ sessionId, seq: 10, turnId: started.id, item: whole });
  assert.equal(h.model.getItem(h.sessionId, answer.id), whole);
  const completed: Turn = { ...started, status: "completed", completedAt: 5000 };
  h.model.applyTurnCompleted({ sessionId, seq: 11, turn: completed });
  assert.deepEqual(view()?.turns[1], { ...completed, superseded: false, itemIds: [question.id, answer.id] });
  assert.equal(view()?.seq, 11);
});

test("a retry marks the turn it retries as superseded, the same as a rebuild does", async () => {
  const failed = exchange("ask", "", { status: "failed" });
  const h = await opened({ seq: 6, turns: [failed] });
  const retry = turn({ status: "running", retryOf: failed.turn.id });
  delete retry.completedAt;
  h.model.applyTurnStarted({ sessionId: h.sessionId, seq: 7, turn: retry });
  const folded = h.model.currentSource.getSnapshot().view?.turns;
  assert.deepEqual(
    folded?.map((item) => [item.id, item.superseded]),
    [
      [failed.turn.id, true],
      [retry.id, false],
    ],
  );
  const rebuilt = toTurnViews({ seq: 7, turns: [failed, { turn: retry, items: [] }] });
  assert.deepEqual(
    rebuilt.map((item) => [item.id, item.superseded]),
    folded?.map((item) => [item.id, item.superseded]),
  );
  // An interrupted turn keeps its reason through the end notification.
  const stopped: Turn = { ...retry, status: "interrupted", interruptReason: "user", completedAt: 9 };
  h.model.applyTurnCompleted({ sessionId: h.sessionId, seq: 9, turn: stopped });
  const last = h.model.currentSource.getSnapshot().view?.turns[1];
  assert.equal(last?.status, "interrupted");
  assert.equal(last?.interruptReason, "user");
  assert.equal(last?.retryOf, failed.turn.id);
});

test("other sessions and notifications already covered by a subscription snapshot are ignored", async () => {
  const h = await opened({ seq: 6, turns: [exchange("one", "1")] });
  const other = summary("other");
  h.model.applySessionUpdated({ session: other });
  const started = turn({ status: "running" });
  const item = userItem("x");
  const view = h.model.currentSource.getSnapshot().view;

  h.model.applyTurnStarted({ sessionId: other.id, seq: 2, turn: started });
  h.model.applyItemStarted({ sessionId: other.id, seq: 3, turnId: started.id, item });
  h.model.applyItemCompleted({ sessionId: other.id, seq: 3, turnId: started.id, item });
  h.model.applyTurnCompleted({ sessionId: other.id, seq: 4, turn: started });
  assert.equal(h.model.currentSource.getSnapshot().view, view);
  assert.equal(h.model.getItem(other.id, item.id), undefined);
  assert.equal(h.model.getItem(h.sessionId, item.id), undefined);

  // The same session, shown from the cache while its new subscription has not answered.
  h.model.open(other.id);
  h.model.open(h.sessionId);
  const cached = h.model.currentSource.getSnapshot().view;
  assert.equal(cached?.status, "ready");
  h.model.applyTurnStarted({ sessionId: h.sessionId, seq: 7, turn: started });
  h.model.applyItemStarted({ sessionId: h.sessionId, seq: 8, turnId: started.id, item });
  assert.equal(h.model.currentSource.getSnapshot().view, cached);
  // A delta for an item that is not in the table is dropped too.
  await h.subscribed({ seq: 8, turns: [] });
  h.model.applyItemDelta({
    sessionId: h.sessionId,
    turnId: started.id,
    itemId: newId("itm"),
    delta: { type: "text.delta", index: 0, text: "x" },
  });
  assert.equal(h.model.currentSource.getSnapshot().view?.turns.length, 1);
  assert.equal(h.model.getItem(h.sessionId, item.id), undefined);
});

test("a delta replaces only its item: the view, the turns and the other items keep their objects", async () => {
  const before = exchange("one", "1");
  const running = turn({ status: "running" });
  delete running.completedAt;
  const question = userItem("two");
  const answer = assistantItem();
  const h = await opened({ seq: 9, turns: [before, { turn: running, items: [question, answer] }] });
  const view = h.model.currentSource.getSnapshot().view;
  const other = h.model.getItem(h.sessionId, question.id);
  let structural = 0;
  h.model.currentSource.subscribe(() => {
    structural += 1;
  });

  h.model.applyItemDelta({
    sessionId: h.sessionId,
    turnId: running.id,
    itemId: answer.id,
    delta: { type: "text.delta", index: 0, text: "2" },
  });
  await h.settle();
  assert.equal(h.model.currentSource.getSnapshot().view, view);
  assert.equal(h.model.getItem(h.sessionId, question.id), other);
  assert.notEqual(h.model.getItem(h.sessionId, answer.id), answer);
  assert.equal(structural, 0);
  // The item it was folded from is not changed in place.
  assert.deepEqual(answer.blocks, []);
});

test("structural changes are told once per microtask and an item's deltas once per frame", async () => {
  const running = turn({ status: "running" });
  delete running.completedAt;
  const answer = assistantItem();
  const h = await opened({ seq: 4, turns: [{ turn: running, items: [userItem("q"), answer] }] });
  h.frame();
  let structural = 0;
  let itemChanges = 0;
  h.model.currentSource.subscribe(() => {
    structural += 1;
  });
  h.model.itemSource(h.sessionId, answer.id).subscribe(() => {
    itemChanges += 1;
  });

  const next = turn({ status: "running" });
  const item = userItem("next");
  h.model.applyTurnCompleted({
    sessionId: h.sessionId,
    seq: 6,
    turn: { ...running, status: "completed", completedAt: 1 },
  });
  h.model.applyTurnStarted({ sessionId: h.sessionId, seq: 7, turn: next });
  h.model.applyItemStarted({ sessionId: h.sessionId, seq: 8, turnId: next.id, item });
  assert.equal(structural, 0);
  await h.settle();
  assert.equal(structural, 1);
  // The frame of the item that started.
  h.frame();

  for (const text of ["a", "b", "c"]) {
    h.model.applyItemDelta({
      sessionId: h.sessionId,
      turnId: running.id,
      itemId: answer.id,
      delta: { type: "text.delta", index: 0, text },
    });
  }
  await h.settle();
  // The value is there at once; the telling waits for the frame.
  const now = h.model.getItem(h.sessionId, answer.id);
  assert.ok(now?.type === "assistantMessage");
  assert.deepEqual(now.blocks, [{ type: "text", text: "abc" }]);
  assert.equal(itemChanges, 0);
  assert.equal(h.frames.length, 1);
  h.frame();
  assert.equal(itemChanges, 1);
  assert.equal(structural, 1);
});

test("foldDelta leaves a user message as it is and makes the block a delta is the first of", () => {
  const user = userItem("x");
  assert.equal(foldDelta(user, { type: "text.delta", index: 0, text: "y" }), user);
  const empty = assistantItem();
  const thinking = foldDelta(empty, { type: "thinking.delta", index: 0, text: "t" });
  assert.ok(thinking.type === "assistantMessage");
  assert.deepEqual(thinking.blocks, [{ type: "thinking", text: "t" }]);
  // A block that had no delta appears with its end.
  const ended = foldDelta(thinking, { type: "block.end", index: 1, block: { type: "text", text: "whole" } });
  assert.ok(ended.type === "assistantMessage");
  assert.deepEqual(ended.blocks, [
    { type: "thinking", text: "t" },
    { type: "text", text: "whole" },
  ]);
});

test("rename and remove change the mirror only when the Host answers, and reject with its error", async () => {
  const h = await opened();
  const renaming = h.model.rename(h.sessionId, "new title");
  assert.equal(h.model.get(h.sessionId)?.title, "current");
  const renamed = { ...h.session, title: "new title" };
  h.take("session/rename").resolve({ session: renamed });
  await renaming;
  assert.equal(h.model.get(h.sessionId), renamed);

  const error = failure("session.not_found");
  const failing = h.model.rename(h.sessionId, "again");
  h.take("session/rename").reject(error);
  await assert.rejects(failing, (thrown) => thrown === error);
  assert.equal(h.model.get(h.sessionId), renamed);

  const removing = h.model.remove(h.sessionId);
  h.take("session/delete").reject(error);
  await assert.rejects(removing, (thrown) => thrown === error);
  assert.equal(h.model.get(h.sessionId), renamed);
  assert.equal(h.model.currentSource.getSnapshot().current?.kind, "session");

  const removed = h.model.remove(h.sessionId);
  assert.equal(h.model.get(h.sessionId), renamed);
  h.take("session/delete").resolve({});
  await removed;
  assert.equal(h.model.get(h.sessionId), undefined);
  assert.deepEqual(h.model.currentSource.getSnapshot().current, { kind: "new", projectId: null });
});

test("fork picker groups shared worktrees, selects the current one, and treats cancellation as a non-action", async () => {
  const projectId = newId("prj");
  const worktree = { id: newId("wkt"), path: "F:/branch", baseBranch: "main", branch: "sokami/task" };
  const source = summary("source", { projectId, worktree });
  const shared = summary("shared", { projectId, worktree: { ...worktree, inherited: true } });
  const project = summary("project", { projectId });
  const other = summary("other", { projectId: newId("prj"), worktree });
  const choices = forkWorkspaces(source, [shared, other, project, source], "F:/repo");
  assert.deepEqual(
    choices.map((item) => [item.target, item.sharedBy]),
    [
      [source.id, ["shared"]],
      ["project", ["project"]],
    ],
  );
  const picker = createForkPicker();
  const answer = picker.choose(choices);
  picker.settle(null);
  assert.equal(await answer, null);
  assert.equal(await picker.choose(forkWorkspaces(project, [project], "F:/repo")), undefined);
  const selected = picker.choose(choices);
  picker.settle("project");
  assert.equal(await selected, "project");
});

test("fork lists the new session when the Host answers and resolves with its id; the place stays", async () => {
  const h = await opened({ seq: 6, turns: [exchange("one", "1")] });
  const turnId = h.model.currentSource.getSnapshot().view?.turns[0]?.id;
  assert.ok(turnId !== undefined);
  const place = h.model.currentSource.getSnapshot().current;

  const forking = h.model.fork(h.sessionId, turnId, "after");
  const request = h.take("session/fork");
  assert.deepEqual(request.params, { sessionId: h.sessionId, turnId, cut: "after" });
  assert.equal(h.model.list().length, 1);
  const forked = summary("current");
  request.resolve({ session: forked });
  assert.equal(await forking, forked.id);
  // The newer session is first; nothing was opened.
  assert.deepEqual(h.model.list(), [forked, h.session]);
  assert.equal(h.model.currentSource.getSnapshot().current, place);
  assert.deepEqual(h.sent, [`session/fork ${h.sessionId}`]);

  // The Host tells of the new session before it answers: the answer adds nothing.
  const again = h.model.fork(h.sessionId, turnId, "before", "project");
  const second = summary("current");
  h.model.applySessionUpdated({ session: second });
  const listed = h.model.list();
  const switched = h.take("session/fork");
  assert.deepEqual(switched.params, { sessionId: h.sessionId, turnId, cut: "before", workspace: "project" });
  switched.resolve({ session: second });
  assert.equal(await again, second.id);
  assert.equal(h.model.list(), listed);

  const error = failure("turn.not_ended");
  const failing = h.model.fork(h.sessionId, turnId, "after");
  h.take("session/fork").reject(error);
  await assert.rejects(failing, (thrown) => thrown === error);
  assert.equal(h.model.list(), listed);
});

test("dispose ends the subscription of the current session", async () => {
  const h = await opened();
  h.model.dispose();
  assert.deepEqual(h.sent, [`session/unsubscribe ${h.sessionId}`]);
  const nothing = setup();
  nothing.model.dispose();
  assert.deepEqual(nothing.sent, []);
});

test("session/updated notifies listSource when only protocol changes", async () => {
  const h = setup();
  const s = summary("multi", { protocol: "anthropic-messages" });
  void h.model.connected();
  h.take("session/list").resolve({ sessions: [s] });
  await Promise.resolve();
  await Promise.resolve();

  let notifications = 0;
  h.model.listSource.subscribe(() => {
    notifications += 1;
  });
  h.model.applySessionUpdated({ session: { ...s, protocol: "google-generative-ai" } });
  assert.equal(notifications, 1);
  assert.equal(h.model.get(s.id)?.protocol, "google-generative-ai");
});

test("session/subscribe loads markers and session/markersUpdated replaces or clears them live", async () => {
  const firstTurn = exchange("hello", "world");
  const initialMarker = {
    kind: "permissionMode" as const,
    seq: 7,
    createdAt: 2000,
    turnId: firstTurn.turn.id,
    afterItemId: null,
    previousMode: "ask",
    mode: "workspace_auto",
  };
  const h = await opened({ seq: 7, turns: [firstTurn], markers: [initialMarker] });
  assert.deepEqual(h.model.currentSource.getSnapshot().view?.markers, [initialMarker]);

  const modelMarker = {
    kind: "model" as const,
    seq: 8,
    createdAt: 2100,
    turnId: firstTurn.turn.id,
    afterItemId: null,
    modelId: MODEL_ID,
    modelName: "Claude Opus",
    protocol: null,
    reasoning: "high" as const,
    previousModelId: MODEL_ID,
    previousModelName: "Claude Opus",
    previousProtocol: null,
    previousReasoning: "medium" as const,
  };
  h.model.applyMarkersUpdated({ sessionId: h.sessionId, seq: 8, markers: [initialMarker, modelMarker] });
  assert.deepEqual(h.model.currentSource.getSnapshot().view?.markers, [initialMarker, modelMarker]);
  assert.equal(h.model.currentSource.getSnapshot().view?.seq, 8);

  // Reverting to net no-op clears `markers` cleanly.
  h.model.applyMarkersUpdated({ sessionId: h.sessionId, seq: 9, markers: [] });
  assert.equal(h.model.currentSource.getSnapshot().view?.markers, undefined);
  assert.equal(h.model.currentSource.getSnapshot().view?.seq, 9);

  // Completing a running turn normalizes any trailing mid-turn marker on its last item to `afterItemId: null`.
  const runningTurn = turn({ status: "running" });
  const { completedAt: _drop, ...liveRunningTurn } = runningTurn;
  const userMsg = userItem("go");
  const asstMsg = assistantItem();
  h.model.applyTurnStarted({ sessionId: h.sessionId, seq: 10, turn: liveRunningTurn });
  h.model.applyItemStarted({ sessionId: h.sessionId, seq: 11, turnId: liveRunningTurn.id, item: userMsg });
  h.model.applyItemStarted({ sessionId: h.sessionId, seq: 12, turnId: liveRunningTurn.id, item: asstMsg });
  h.model.applyMarkersUpdated({
    sessionId: h.sessionId,
    seq: 13,
    markers: [
      {
        kind: "permissionMode",
        seq: 13,
        createdAt: 2200,
        turnId: liveRunningTurn.id,
        afterItemId: asstMsg.id,
        previousMode: "ask",
        mode: "workspace_auto",
      },
    ],
  });
  assert.equal(h.model.currentSource.getSnapshot().view?.markers?.[0]?.afterItemId, asstMsg.id);
  h.model.applyTurnCompleted({
    sessionId: h.sessionId,
    seq: 14,
    turn: { ...liveRunningTurn, status: "completed", completedAt: 2300 },
  });
  assert.equal(h.model.currentSource.getSnapshot().view?.markers?.[0]?.afterItemId, null);
});

test("session/subscribe loads stats and session/statsUpdated updates SessionView live", async () => {
  const initialStats = {
    turns: 1,
    steps: 2,
    llmMs: 2400,
    toolMs: 300,
    ttftMs: 500,
    ttftSteps: 2,
    decodeMs: 1900,
    decodeTokens: 200,
    legacyOutputMs: 0,
    legacyOutputTokens: 0,
    usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 9000, cacheWriteTokens: 0, reasoningTokens: 40 },
    auxiliaryUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
  };
  const h = await opened({ seq: 4, turns: [exchange("hi", "ok")], stats: initialStats });
  assert.deepEqual(h.model.currentSource.getSnapshot().view?.stats, initialStats);

  const nextStats = { ...initialStats, steps: 3, decodeTokens: 350, decodeMs: 3000 };
  h.model.applyStatsUpdated({ sessionId: h.sessionId, stats: nextStats });
  assert.deepEqual(h.model.currentSource.getSnapshot().view?.stats, nextStats);
  assert.deepEqual(h.model.panesSource.getSnapshot().primary.view?.stats, nextStats);
});

test("session/rewound removes rewound turns, clears orphaned items, and updates markers, compactions & inheritedTurns", async () => {
  const t1 = exchange("keep me", "kept reply");
  const t2 = exchange("rewrite me", "old reply");
  const t3 = exchange("drop me too", "dropped reply");
  const origin = { sessionId: newId("ses"), turnId: t2.turn.id, cut: "after", inheritedTurns: 2 } as const;
  const keptMarker = {
    kind: "permissionMode" as const,
    seq: 5,
    createdAt: 1500,
    turnId: t1.turn.id,
    afterItemId: null,
    previousMode: "ask",
    mode: "workspace_auto",
  };
  const droppedMarker = {
    kind: "permissionMode" as const,
    seq: 11,
    createdAt: 2500,
    turnId: t2.turn.id,
    afterItemId: null,
    previousMode: "workspace_auto",
    mode: "plan",
  };
  const h = await opened({
    seq: 15,
    turns: [t1, t2, t3],
    forkedFrom: origin,
    markers: [keptMarker, droppedMarker],
  });

  const droppedItem = t2.items[0];
  assert.ok(droppedItem !== undefined);
  assert.equal(h.model.getItem(h.sessionId, droppedItem.id), droppedItem);

  h.model.applySessionRewound({
    sessionId: h.sessionId,
    seq: 16,
    fromTurnId: t2.turn.id,
    removedTurnIds: [t2.turn.id, t3.turn.id],
    compactions: [],
    markers: [keptMarker],
    inheritedTurns: 1,
  });

  const view = h.model.currentSource.getSnapshot().view;
  assert.equal(view?.seq, 16);
  assert.deepEqual(
    view?.turns.map((item) => item.id),
    [t1.turn.id],
  );
  const keptItem = t1.items[0];
  const droppedThirdItem = t3.items[1];
  assert.ok(keptItem !== undefined && droppedThirdItem !== undefined);
  assert.equal(h.model.getItem(h.sessionId, keptItem.id), keptItem);
  assert.equal(h.model.getItem(h.sessionId, droppedItem.id), undefined);
  assert.equal(h.model.getItem(h.sessionId, droppedThirdItem.id), undefined);
  assert.deepEqual(view?.markers, [keptMarker]);
  assert.equal(view?.compactions, undefined);
  assert.deepEqual(view?.forkedFrom, { ...origin, inheritedTurns: 1 });
});

test("foldDelta updates and clears transient tool.phase on running tool calls", () => {
  const toolItem = {
    type: "toolCall" as const,
    id: newId("itm"),
    stepId: newId("stp"),
    callId: "c1",
    toolName: "shell",
    arguments: { command: "pnpm test" },
    cwd: ".",
    status: "running" as const,
    startedAt: 1000,
  };
  const reviewing = foldDelta(toolItem, { type: "tool.phase", phase: "guardian_reviewing" });
  assert.equal(reviewing.type === "toolCall" ? reviewing.phase : undefined, "guardian_reviewing");
  const waiting = foldDelta(reviewing, { type: "tool.phase", phase: "awaiting_approval" });
  assert.equal(waiting.type === "toolCall" ? waiting.phase : undefined, "awaiting_approval");
  const cleared = foldDelta(waiting, { type: "tool.phase", phase: null });
  assert.equal(cleared.type === "toolCall" ? cleared.phase : "bad", undefined);
  assert.equal("phase" in cleared, false);
});

// Keeps the helper types honest: a turn id is not an item id.
const _turnId: TurnId = newId("trn");
const _itemId: ItemId = newId("itm");
void _turnId;
void _itemId;
test("older pages merge split turns without replacing the active suffix or regressing live sequence", async () => {
  const before = exchange("before", "A");
  const span = exchange("split", "B", { retryOf: before.turn.id });
  const [start, end] = span.items;
  assert.ok(start && end);
  const cursor = { generation: 2, beforeSeq: 7 };
  const h = await opened({
    seq: 12,
    turns: [{ turn: span.turn, items: [end], partialStart: true }],
    turnOffset: 1,
    olderCursor: cursor,
  });
  assert.equal(h.model.currentSource.getSnapshot().view?.turns[0]?.partialStart, true);
  h.model.readOlder(h.sessionId);
  h.model.readOlder(h.sessionId);
  const page = h.take("session/readPage");
  assert.deepEqual(page.params, { sessionId: h.sessionId, cursor });
  assert.equal(h.pending.length, 0);
  const active = turn({ status: "running" });
  h.model.applyTurnStarted({ sessionId: h.sessionId, turn: active, seq: 23, subscriptionCursor: 1 });
  page.resolve({ seq: 12, turns: [before, { turn: span.turn, items: [start, { ...end, startedAt: 123 }] }] });
  await h.settle();
  const view = h.model.currentSource.getSnapshot().view;
  assert.equal(view?.seq, 23);
  assert.equal(view?.olderCursor, undefined);
  assert.equal(view?.turnOffset, undefined);
  assert.deepEqual(
    view?.turns.map((t) => [t.id, t.superseded]),
    [
      [before.turn.id, true],
      [span.turn.id, false],
      [active.id, false],
    ],
  );
  assert.deepEqual(view?.turns[1]?.itemIds, [start.id, end.id]);
  assert.equal(view?.turns[1]?.partialStart, undefined);
  assert.equal(h.model.getItem(h.sessionId, end.id), end);
});

test("a far search hit reads one detached window, pages both ways, and never replaces the streaming tail", async () => {
  const tail = exchange("latest", "ok");
  const target = exchange("match", "earlier");
  const [first, second] = target.items;
  assert.ok(first && second);
  const olderCursor = { generation: 18, beforeSeq: 41000 };
  const h = await opened({ seq: 43000, turns: [tail], turnOffset: 4270, olderCursor });
  const { sessionId } = h;
  const get = () => h.model.currentSource.getSnapshot().view;
  h.model.readWindow(sessionId, { turnId: target.turn.id, itemId: first.id });
  const query = h.take("session/readWindow");
  assert.deepEqual(query.params, { sessionId, generation: 18, turnId: target.turn.id, itemId: first.id });
  const active = turn({ status: "running" });
  h.model.applyTurnStarted({ sessionId, seq: 43001, turn: active, subscriptionCursor: 1 });
  const earlier = { generation: 18, beforeSeq: 120 };
  const later = { generation: 18, afterSeq: 128 };
  query.resolve({
    seq: 43000,
    turns: [{ turn: target.turn, items: [first], partialEnd: true }],
    olderCursor: earlier,
    newerCursor: later,
    turnOffset: 9,
  });
  await h.settle();
  assert.equal(h.pending.length, 0);
  assert.equal(get()?.seq, 43001);
  assert.deepEqual(
    get()?.turns.map((t) => t.id),
    [tail.turn.id, active.id],
  );
  assert.deepEqual(
    get()?.reading?.turns.map((t) => t.id),
    [target.turn.id],
  );
  assert.equal(get()?.reading?.turnOffset, 9);
  assert.equal(get()?.reading?.turns[0]?.partialEnd, true);
  const prefix = exchange("prefix", "answer"),
    next = exchange("next", "answer");
  h.model.readOlder(sessionId);
  const page = h.take("session/readPage");
  assert.deepEqual(page.params, { sessionId, cursor: earlier });
  h.model.readWindow(sessionId, "newer");
  const continuation = h.take("session/readWindow");
  assert.deepEqual(continuation.params, { sessionId, newerCursor: later });
  continuation.resolve({
    seq: 43001,
    turns: [{ turn: target.turn, items: [second], partialStart: true }, next],
    turnOffset: 9,
    newerCursor: { generation: 18, afterSeq: 153 },
  });
  page.resolve({ seq: 43000, turns: [prefix], turnOffset: 8 });
  await h.settle();
  assert.deepEqual(
    get()?.reading?.turns.map((t) => t.id),
    [prefix.turn.id, target.turn.id, next.turn.id],
  );
  assert.deepEqual(get()?.reading?.turns[1]?.itemIds, [first.id, second.id]);
  assert.equal(get()?.reading?.turns[1]?.partialStart, undefined);
  assert.equal(get()?.reading?.turns[1]?.partialEnd, undefined);
  assert.equal(get()?.reading?.turnOffset, 8);
  assert.equal(get()?.reading?.olderCursor, undefined);
  assert.equal(get()?.reading?.newerCursor?.afterSeq, 153);
  assert.equal(get()?.olderCursor, olderCursor);
  assert.equal(get()?.turnOffset, 4270);
  const liveItem = assistantItem();
  h.model.applyItemStarted({ sessionId, turnId: active.id, item: liveItem, seq: 43002, subscriptionCursor: 2 });
  assert.equal(h.model.getItem(sessionId, second.id), second);
  h.model.readWindow(sessionId, "latest");
  assert.equal(get()?.reading, undefined);
  assert.equal(get()?.readingRequest, undefined);
  assert.equal(get()?.seq, 43002);
  assert.equal(get()?.turns.at(-1)?.itemIds[0], liveItem.id);
  assert.equal(h.model.getItem(sessionId, liveItem.id), liveItem);
  assert.equal(h.model.getItem(sessionId, second.id), undefined);
  assert.equal(h.pending.length, 0);
});

test("a replaced target, cancellation, a stale generation and an own send leave no delayed seek behind", async () => {
  const tail = exchange("tail", "answer");
  const olderCursor = { generation: 2, beforeSeq: 12 };
  const h = await opened({ seq: 180, turns: [tail], olderCursor });
  const { sessionId } = h;
  const get = () => h.model.currentSource.getSnapshot().view;
  const first = exchange("first", "1"),
    second = exchange("second", "2");
  h.model.readWindow(sessionId, { turnId: first.turn.id });
  const old = h.take("session/readWindow");
  h.model.readWindow(sessionId, { turnId: second.turn.id });
  h.take("session/readWindow").resolve({ seq: 180, turns: [second] });
  old.resolve({ seq: 180, turns: [first] });
  await h.settle();
  assert.equal(get()?.reading?.turns[0]?.id, second.turn.id);
  h.model.readWindow(sessionId, { turnId: first.turn.id });
  const canceled = h.take("session/readWindow");
  h.model.followOwnTurn(sessionId, tail.turn.id);
  canceled.resolve({ seq: 180, turns: [first] });
  await h.settle();
  assert.equal(get()?.reading, undefined);
  assert.equal(get()?.ownTurnId, tail.turn.id);
  h.model.readWindow(sessionId, { turnId: first.turn.id });
  h.take("session/readWindow").reject(failure("session.history_stale"));
  await h.settle();
  const resync = h.take("session/subscribe");
  assert.deepEqual(resync.params, { sessionId });
  resync.resolve({ seq: 181, turns: [tail], olderCursor: { ...olderCursor, generation: 3 } });
  await h.settle();
  assert.ok(get()?.readingRequest?.error);
  assert.equal(get()?.seq, 181);
  assert.equal(h.pending.length, 0);
  h.model.readWindow(sessionId, { turnId: first.turn.id });
  const retry = h.take("session/readWindow");
  assert.deepEqual(retry.params, { sessionId, turnId: first.turn.id, generation: 3 });
  retry.resolve({ seq: 181, turns: [first] });
  await h.settle();
  assert.equal(get()?.reading?.turns[0]?.id, first.turn.id);
  assert.equal(get()?.readingRequest, undefined);
});

test("an unchanged subscription keeps the paged view and still resumes its own stream cursor", async () => {
  const cursor = { generation: 2, beforeSeq: 7 };
  const exchangeA = exchange("before", "A");
  const h = await opened({ seq: 12, turns: [exchangeA], olderCursor: cursor, turnOffset: 20 });
  const current = () => h.model.currentSource.getSnapshot().view;
  const cached = current();
  h.model.resubscribe();
  await h.subscribed({ seq: 12, turns: [], subscriptionCursor: 5 });
  assert.equal(current(), cached);
  const active = turn({ status: "running" });
  h.model.applyTurnStarted({ sessionId: h.sessionId, turn: active, seq: 13, subscriptionCursor: 6 });
  assert.equal(current()?.turns.at(-1)?.id, active.id);
  assert.equal(current()?.olderCursor, cursor);
  assert.equal(current()?.turnOffset, 20);
});

test("same-sequence metadata and live turn replacements remain authoritative", async () => {
  const h = await opened({ seq: 12, turns: [exchange("before", "A")] });
  const next = exchange("live", "B", { status: "running" });
  const todos = { todos: [], updatedAt: 1, turnId: next.turn.id, callId: "call-1" };
  h.model.resubscribe();
  await h.subscribed({ seq: 12, turns: [], todos });
  assert.equal(h.model.currentSource.getSnapshot().view?.todos, todos);
  h.model.resubscribe();
  await h.subscribed({ seq: 12, turns: [next], todos });
  assert.equal(h.model.currentSource.getSnapshot().view?.turns.at(-1)?.id, next.turn.id);
});

test("the same cursor retries after failure and stale history restarts only its subscription", async () => {
  const cursor = { generation: 2, beforeSeq: 7 };
  const h = await opened({ seq: 12, turns: [exchange("before", "A")], olderCursor: cursor });
  h.model.readOlder(h.sessionId);
  h.take("session/readPage").reject(failure("storage.busy"));
  await h.settle();
  assert.equal(h.model.currentSource.getSnapshot().view?.olderCursor, cursor);
  assert.ok(h.model.currentSource.getSnapshot().view?.olderError);
  h.model.readOlder(h.sessionId);
  h.take("session/readPage").reject(failure("session.history_stale"));
  await h.settle();
  const full = h.take("session/subscribe");
  assert.deepEqual(full.params, { sessionId: h.sessionId });
  full.resolve({ seq: 19, turns: [] });
  await h.settle();
  assert.equal(h.model.currentSource.getSnapshot().view?.turns.length, 0);
  h.model.resubscribe();
  const delta = h.take("session/subscribe");
  assert.deepEqual(delta.params, { sessionId: h.sessionId, afterSeq: 19 });
  delta.reject(failure("session.history_stale"));
  await h.settle();
  assert.deepEqual(h.take("session/subscribe").params, { sessionId: h.sessionId });
});

test("subscriptions replay only newer cursors, skip duplicate deltas and restart on a real gap", async () => {
  const h = await opened();
  const started = turn({ status: "running" });
  const item = assistantItem({ blocks: [{ type: "text", text: "A" }] });
  const delta = (subscriptionCursor: number, text: string) =>
    h.model.applyItemDelta({
      sessionId: h.sessionId,
      turnId: started.id,
      itemId: item.id,
      subscriptionCursor,
      delta: { type: "text.delta", index: 0, text },
    });
  h.model.resubscribe();
  delta(1, "A");
  delta(2, "B");
  await h.subscribed({ seq: 11, turns: [{ turn: started, items: [item] }], subscriptionCursor: 1 });
  delta(2, "B");
  delta(3, "C");
  assert.deepEqual((h.model.getItem(h.sessionId, item.id) as AssistantMessageItem).blocks, [
    { type: "text", text: "ABC" },
  ]);
  delta(5, "D");
  assert.deepEqual(h.take("session/subscribe").params, { sessionId: h.sessionId });
});

test("deferred items publish only at the matching version after all chunks arrive", async () => {
  const full = userItem("全文 😀");
  const text = JSON.stringify(full);
  const preview = { ...full, text: "全", deferred: { bytes: Buffer.byteLength(text), version: 9 } };
  const owner = turn();
  const h = await opened({ seq: 9, turns: [{ turn: owner, items: [preview] }] });
  const reading = h.model.readItem(h.sessionId, owner.id, preview.id);
  const first = h.take("session/readItem");
  assert.deepEqual(first.params, {
    sessionId: h.sessionId,
    turnId: owner.id,
    itemId: preview.id,
    version: 9,
    offset: 0,
  });
  first.resolve({ chunk: text.slice(0, 20), nextOffset: 20 });
  await h.settle();
  const second = h.take("session/readItem");
  assert.equal(second.params.offset, 20);
  assert.equal(h.model.getItem(h.sessionId, preview.id), preview);
  second.resolve({ chunk: text.slice(20), nextOffset: null });
  await reading;
  assert.deepEqual(h.model.getItem(h.sessionId, full.id), full);
});
