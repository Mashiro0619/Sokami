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
});
