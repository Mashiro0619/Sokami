import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newId, type ProjectId, type SessionId } from "@sokami/contracts";
import type { SessionContent, SessionSummary } from "@sokami/host-sessions/protocol";
import { createSessionsCommands } from "./commands.ts";
import { createSessionsModel } from "./model.ts";
import { createSessionsViewStore } from "./view-store.ts";

function makeSummary(id: SessionId, title: string): SessionSummary {
  return {
    id,
    projectId: null,
    removedProject: null,
    title,
    modelId: newId("mdl", 1),
    protocol: null,
    reasoning: "off",
    createdAt: 1000,
    lastActivityAt: 1000,
    lastTurn: null,
    pinned: false,
    tags: [],
  };
}

describe("desktop-sessions dual-pane split view & ref-counted subscriptions", () => {
  it("streams two concurrent sessions side-by-side and tracks visibility/unsubscribe accurately", async () => {
    const sesA = newId("ses", 1);
    const sesB = newId("ses", 2);
    const subscribed: SessionId[] = [];
    const unsubscribed: SessionId[] = [];

    const model = createSessionsModel({
      request: async (method, params) => {
        if (method === "session/list") {
          return { sessions: [makeSummary(sesA, "Session A"), makeSummary(sesB, "Session B")] } as never;
        }
        if (method === "session/subscribe") {
          const sid = (params as { sessionId: SessionId }).sessionId;
          subscribed.push(sid);
          const content: SessionContent = { seq: 1, turns: [] };
          return content as never;
        }
        if (method === "session/unsubscribe") {
          unsubscribed.push((params as { sessionId: SessionId }).sessionId);
          return {} as never;
        }
        return {} as never;
      },
      projects: { status: () => "ready", registered: () => false },
      settings: { status: () => "ready", lastOpened: () => null, saveLastOpened: async () => {} },
      frame: (flush) => flush(),
      logWarn: () => {},
    });

    await model.reload();
    model.open(sesA);
    await Promise.resolve();
    model.openInSplit(sesB);
    await Promise.resolve();

    // Both panes subscribed concurrently & both visible!
    assert.deepEqual(subscribed, [sesA, sesB]);
    assert.equal(model.isSessionVisible(sesA), true);
    assert.equal(model.isSessionVisible(sesB), true);
    assert.equal(model.panesSource.getSnapshot().activePane, "secondary");
    const cur = model.currentSource.getSnapshot().current;
    assert.equal(cur?.kind, "session");
    if (cur?.kind === "session") {
      assert.equal(cur.sessionId, sesB);
    }

    // Both panes receive live turns simultaneously!
    const turnA = newId("trn", 10);
    const turnB = newId("trn", 20);
    model.applyTurnStarted({
      sessionId: sesA,
      seq: 2,
      turn: { id: turnA, status: "running", startedAt: 2000 },
    });
    model.applyTurnStarted({
      sessionId: sesB,
      seq: 2,
      turn: { id: turnB, status: "running", startedAt: 2001 },
    });
    assert.equal(model.panesSource.getSnapshot().primary.view?.turns.length, 1);
    assert.equal(model.panesSource.getSnapshot().secondary?.view?.turns.length, 1);

    // Overview mode hides chat panes from visibility check (so notifications can fire)
    model.setViewMode("overview");
    assert.equal(model.isSessionVisible(sesA), false);
    model.setViewMode("chat");

    // Closing split unsubscribes ONLY secondary and focuses primary
    model.closeSplit();
    assert.deepEqual(unsubscribed, [sesB]);
    assert.equal(model.panesSource.getSnapshot().secondary, null);
    assert.equal(model.panesSource.getSnapshot().activePane, "primary");
    assert.equal(model.isSessionVisible(sesA), true);
    assert.equal(model.isSessionVisible(sesB), false);

    model.dispose();
    assert.deepEqual(unsubscribed, [sesB, sesA]);
  });

  it("sends boolean `archived`, exits overview on active session open, clears unread, prevents duplicate new panes & unmounted resubscribe", async () => {
    const sesA = newId("ses", 101);
    const sesB = newId("ses", 102);
    const sesC = newId("ses", 103);
    const prj1: ProjectId = newId("prj", 1);
    const calls: { method: string; params: unknown }[] = [];
    const model = createSessionsModel({
      request: async (method, params) => {
        calls.push({ method, params });
        if (method === "session/list") {
          return {
            sessions: [makeSummary(sesA, "A"), makeSummary(sesB, "B"), makeSummary(sesC, "C")],
          } as never;
        }
        if (method === "session/subscribe") {
          return { seq: 1, turns: [] } satisfies SessionContent as never;
        }
        if (method === "session/updateMeta") {
          return { session: { ...makeSummary(sesA, "A"), archivedAt: 9999 } } as never;
        }
        return {} as never;
      },
      projects: { status: () => "ready", registered: () => true },
      settings: { status: () => "ready", lastOpened: () => null, saveLastOpened: async () => {} },
      frame: (flush) => flush(),
      logWarn: () => {},
    });

    await model.reload();
    model.open(sesA);
    await Promise.resolve();
    model.openInSplit(sesB);
    await Promise.resolve();

    // 1. Archive sends boolean `archived` (not `archivedAt`).
    await model.updateMeta(sesA, { archived: true });
    const metaCall = calls.find((c) => c.method === "session/updateMeta");
    assert.deepEqual(metaCall?.params, { sessionId: sesA, archived: true });

    // 2. Resubscribing an unmounted session must NOT leak a subscription.
    const subsBefore = calls.filter((c) => c.method === "session/subscribe").length;
    model.resubscribe(sesC);
    assert.equal(calls.filter((c) => c.method === "session/subscribe").length, subsBefore);

    // 3. Returning from Overview clears unread on both visible panes.
    model.setViewMode("overview");
    model.applySessionUpdated({
      session: { ...makeSummary(sesA, "A"), lastTurn: { id: newId("trn", 1), status: "running" } },
    });
    model.applySessionUpdated({
      session: { ...makeSummary(sesA, "A"), lastTurn: { id: newId("trn", 1), status: "completed" } },
    });
    assert.equal(model.hasUnread(sesA), true);

    // Clicking currently active session (`sesB`) from Overview exits overview!
    const store = createSessionsViewStore();
    const commands = createSessionsCommands({
      model,
      store,
      connected: () => true,
      sidebarVisible: () => true,
      showWorkbench: () => {},
      showProject: () => {},
      focusComposer: () => {},
    });
    commands.open({ sessionId: sesB });
    assert.equal(model.viewModeSource.getSnapshot(), "chat");

    // Switching back from Overview via setViewMode("chat") clears unread on primary too.
    model.setViewMode("overview");
    model.setViewMode("chat");
    assert.equal(model.hasUnread(sesA), false);

    // 4. Opening the same "new" project target when already open in the other pane focuses it instead of duplicating.
    model.focusPane("primary");
    model.openNew(prj1);
    model.focusPane("secondary");
    model.openNew(prj1);
    assert.equal(model.panesSource.getSnapshot().activePane, "primary");
    assert.notDeepEqual(model.panesSource.getSnapshot().secondary?.target, { kind: "new", projectId: prj1 });

    model.dispose();
  });

  it("opens subagent sessions in Dual-Pane Split View by default (parent left, subagent right)", async () => {
    const parentA = newId("ses", 201);
    const childA1 = newId("ses", 202);
    const childA2 = newId("ses", 203);
    const otherRoot = newId("ses", 204);

    const summaries: SessionSummary[] = [
      makeSummary(parentA, "Parent A"),
      {
        ...makeSummary(childA1, "[coder] Implement API"),
        kind: "subagent",
        parentSessionId: parentA,
        agentRole: "coder",
        delegationDepth: 1,
      },
      {
        ...makeSummary(childA2, "[tester] Run integration tests"),
        kind: "subagent",
        parentSessionId: parentA,
        agentRole: "tester",
        delegationDepth: 1,
      },
      makeSummary(otherRoot, "Other Root"),
    ];

    const model = createSessionsModel({
      request: async (method) => {
        if (method === "session/list") return { sessions: summaries } as never;
        if (method === "session/subscribe") return { seq: 1, turns: [] } satisfies SessionContent as never;
        return {} as never;
      },
      projects: { status: () => "ready", registered: () => false },
      settings: { status: () => "ready", lastOpened: () => null, saveLastOpened: async () => {} },
      frame: (flush) => flush(),
      logWarn: () => {},
    });

    await model.reload();

    // 1. Opening a subagent while viewing an unrelated session opens parent on left + subagent on right.
    model.open(otherRoot);
    await Promise.resolve();
    model.open(childA1);
    await Promise.resolve();
    let panes = model.panesSource.getSnapshot();
    assert.deepEqual(panes.primary.target, { kind: "session", sessionId: parentA });
    assert.deepEqual(panes.secondary?.target, { kind: "session", sessionId: childA1 });
    assert.equal(panes.activePane, "secondary");

    // 2. Clicking a sibling subagent swaps only the right pane while keeping parent on the left.
    model.open(childA2);
    await Promise.resolve();
    panes = model.panesSource.getSnapshot();
    assert.deepEqual(panes.primary.target, { kind: "session", sessionId: parentA });
    assert.deepEqual(panes.secondary?.target, { kind: "session", sessionId: childA2 });
    assert.equal(panes.activePane, "secondary");

    // 3. Clicking the parent focuses the primary pane without duplicating it into secondary.
    model.open(parentA);
    panes = model.panesSource.getSnapshot();
    assert.equal(panes.activePane, "primary");
    assert.deepEqual(panes.secondary?.target, { kind: "session", sessionId: childA2 });

    // 4. Switching from an active parent+subagent split to an unrelated top-level session closes the child split cleanly.
    model.focusPane("secondary");
    model.open(otherRoot);
    panes = model.panesSource.getSnapshot();
    assert.deepEqual(panes.primary.target, { kind: "session", sessionId: otherRoot });
    assert.equal(panes.secondary, null);
    assert.equal(panes.activePane, "primary");

    model.dispose();
  });

  it("routes subagents to a registered right Workbench panel viewer and manages ref-counted aside subscriptions", async () => {
    const parentA = newId("ses", 301);
    const childA1 = newId("ses", 302);
    const grandChild = newId("ses", 303);
    const otherRoot = newId("ses", 304);
    const subscribed: SessionId[] = [];
    const unsubscribed: SessionId[] = [];
    const openedInViewer: { sessionId: SessionId; rootSessionId: SessionId }[] = [];

    const summaries: SessionSummary[] = [
      makeSummary(parentA, "Parent A"),
      {
        ...makeSummary(childA1, "[coder] Implement API"),
        kind: "subagent",
        parentSessionId: parentA,
        agentRole: "coder",
        delegationDepth: 1,
      },
      {
        ...makeSummary(grandChild, "[tester] Verify edge cases"),
        kind: "subagent",
        parentSessionId: childA1,
        agentRole: "tester",
        delegationDepth: 2,
      },
      makeSummary(otherRoot, "Other Root"),
    ];

    const model = createSessionsModel({
      request: async (method, params) => {
        if (method === "session/list") return { sessions: summaries } as never;
        if (method === "session/subscribe") {
          subscribed.push((params as { sessionId: SessionId }).sessionId);
          return { seq: 1, turns: [] } satisfies SessionContent as never;
        }
        if (method === "session/unsubscribe") {
          unsubscribed.push((params as { sessionId: SessionId }).sessionId);
          return {} as never;
        }
        return {} as never;
      },
      projects: { status: () => "ready", registered: () => false },
      settings: { status: () => "ready", lastOpened: () => null, saveLastOpened: async () => {} },
      frame: (flush) => flush(),
      logWarn: () => {},
    });

    await model.reload();
    const unregister = model.registerSubagentViewer((sessionId, rootSessionId) => {
      openedInViewer.push({ sessionId, rootSessionId });
    });

    // 1. Opening a nested grandchild opens the root main session in `primary`, leaves `secondary` untouched, and invokes viewer.
    model.open(otherRoot);
    await Promise.resolve();
    model.open(grandChild);
    await Promise.resolve();
    let panes = model.panesSource.getSnapshot();
    assert.deepEqual(panes.primary.target, { kind: "session", sessionId: parentA });
    assert.equal(panes.secondary, null);
    assert.deepEqual(openedInViewer, [{ sessionId: grandChild, rootSessionId: parentA }]);

    // 2. Manual `openInSplit` on a subagent also routes to the registered panel viewer instead of creating a 3rd column.
    model.openInSplit(childA1);
    assert.equal(model.panesSource.getSnapshot().secondary, null);
    assert.deepEqual(openedInViewer.at(-1), { sessionId: childA1, rootSessionId: parentA });

    // 3. Manual `openInSplit` on a normal top-level session still opens `secondary` split view cleanly.
    model.openInSplit(otherRoot);
    await Promise.resolve();
    assert.deepEqual(model.panesSource.getSnapshot().secondary?.target, { kind: "session", sessionId: otherRoot });

    // 4. Mounting `aside` subscribes live, streams turns, marks visible, and does NOT steal `current`.
    const currentBeforeAside = model.currentSource.getSnapshot().current;
    model.setAsideSession(childA1);
    await Promise.resolve();
    assert.equal(model.isSessionVisible(childA1), true);
    assert.equal(model.currentSource.getSnapshot().current, currentBeforeAside);
    model.applyTurnStarted({
      sessionId: childA1,
      seq: 2,
      turn: { id: newId("trn", 31), status: "running", startedAt: 3000 },
    });
    panes = model.panesSource.getSnapshot();
    assert.equal(panes.aside?.view?.sessionId, childA1);
    assert.equal(panes.aside?.view?.turns.length, 1);

    // 5. Clearing `aside` unsubscribes only the aside session and marks it non-visible.
    model.setAsideSession(null);
    assert.equal(model.panesSource.getSnapshot().aside, null);
    assert.equal(model.isSessionVisible(childA1), false);
    assert.ok(unsubscribed.includes(childA1));

    // 6. Removing an aside-mounted subagent clears `panes.aside`.
    model.setAsideSession(grandChild);
    await Promise.resolve();
    assert.deepEqual(model.panesSource.getSnapshot().aside?.target, { kind: "session", sessionId: grandChild });
    model.applySessionRemoved({ sessionId: grandChild });
    assert.equal(model.panesSource.getSnapshot().aside, null);

    unregister();
    model.dispose();
  });

  it("supports markRead / markAllRead and keeps overview mode when replacing the archived primary pane", async () => {
    const sesA = newId("ses", 401);
    const sesB = newId("ses", 402);
    const prj1 = newId("prj", 401);

    const model = createSessionsModel({
      request: async (method) => {
        if (method === "session/list") {
          return {
            sessions: [{ ...makeSummary(sesA, "A"), projectId: prj1 }, makeSummary(sesB, "B")],
          } as never;
        }
        if (method === "session/subscribe") return { seq: 1, turns: [] } satisfies SessionContent as never;
        return {} as never;
      },
      projects: { status: () => "ready", registered: () => true },
      settings: { status: () => "ready", lastOpened: () => null, saveLastOpened: async () => {} },
      frame: (flush) => flush(),
      logWarn: () => {},
    });

    await model.reload();
    model.open(sesA);
    await Promise.resolve();
    model.setViewMode("overview");

    // Mark both sessions unread while in overview mode.
    model.applySessionUpdated({
      session: { ...makeSummary(sesA, "A"), projectId: prj1, lastTurn: { id: newId("trn", 41), status: "running" } },
    });
    model.applySessionUpdated({
      session: { ...makeSummary(sesA, "A"), projectId: prj1, lastTurn: { id: newId("trn", 41), status: "completed" } },
    });
    model.applySessionUpdated({
      session: { ...makeSummary(sesB, "B"), lastTurn: { id: newId("trn", 42), status: "running" } },
    });
    model.applySessionUpdated({
      session: { ...makeSummary(sesB, "B"), lastTurn: { id: newId("trn", 42), status: "completed" } },
    });
    assert.equal(model.hasUnread(sesA), true);
    assert.equal(model.hasUnread(sesB), true);

    model.markRead(sesA);
    assert.equal(model.hasUnread(sesA), false);
    assert.equal(model.hasUnread(sesB), true);
    assert.equal(model.viewModeSource.getSnapshot(), "overview");

    model.markAllRead();
    assert.equal(model.hasUnread(sesB), false);

    // Replacing the primary pane after archiving stays in overview mode.
    model.replacePrimaryWithNew(prj1);
    assert.equal(model.viewModeSource.getSnapshot(), "overview");
    assert.deepEqual(model.panesSource.getSnapshot().primary.target, { kind: "new", projectId: prj1 });

    model.dispose();
  });
});
