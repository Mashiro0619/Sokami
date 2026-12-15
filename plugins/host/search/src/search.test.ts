import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId, type ProjectId, REDACTED, type SessionId, type TurnId } from "@sokami/contracts";
import type { SessionEvent } from "@sokami/host-sessions";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { fetchOpenAiEmbeddings } from "./embeddings.ts";
import { sessionMessagesSchema } from "./index.ts";
import { SearchIndexDb } from "./index-db.ts";
import { SEARCH_HIGHLIGHT_CLOSE, SEARCH_HIGHLIGHT_OPEN, SearchSettingsKey } from "./protocol.ts";
import { SearchService } from "./service.ts";
import {
  buildCjkBigrams,
  buildFtsQuery,
  buildHighlightedSnippet,
  capToolOutputForIndex,
  prepareFtsText,
} from "./text.ts";

function makeSummary(id: SessionId, projectId: ProjectId | null, title: string): SessionSummary {
  return {
    id,
    projectId,
    removedProject: null,
    title,
    modelId: newId("mdl", 1),
    protocol: null,
    reasoning: "off",
    createdAt: 1000,
    lastActivityAt: 2000,
    lastTurn: null,
    pinned: false,
    tags: [],
  };
}

function source(summaries: SessionSummary[], events: (id: SessionId) => readonly SessionEvent[]) {
  const getSearchHead = (id: SessionId) => events(id).at(-1)?.seq ?? 0;
  return {
    getSummary: (id: SessionId) => summaries.find((s) => s.id === id),
    listSearchHeads: () => new Map(summaries.map((s) => [s.id, getSearchHead(s.id)])),
    getSearchHead,
    readSearchPage: (id: SessionId, after: number, through: number, limit: number, controlsOnly = false) =>
      events(id)
        .filter(
          (e) =>
            e.seq > after &&
            e.seq <= through &&
            (!controlsOnly || e.type === "session.rewound" || e.type === "turn.started" || e.type === "session.forked"),
        )
        .slice(0, limit),
  };
}

describe("host-search", () => {
  it("persists independent cursors, replays an interrupted page and repairs only the affected sessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sokami-search-cursor-"));
    const dbPath = join(dir, "search-index.db");
    const a = newId("ses"),
      b = newId("ses"),
      empty = newId("ses");
    const list = [makeSummary(a, null, "first"), makeSummary(b, null, "other"), makeSummary(empty, null, "")];
    const message = (seq: number, text: string): SessionEvent => ({
      type: "user.message",
      turnId: newId("trn"),
      seq,
      createdAt: 100 + seq,
      body: { itemId: newId("itm"), text },
    });
    const log = Array.from({ length: 180 }, (_, i) => message(i * 2 + 1, `pagedneedle${i}`));
    const other = message(1, "isolatedneedle");
    const sessions = source(list, (id) => (id === a ? log : id === b ? [other] : []));
    const reads = new Set<SessionId>();
    let fail = false;
    const page = sessions.readSearchPage;
    sessions.readSearchPage = (...args) => {
      reads.add(args[0]);
      if (fail && args[0] === a && args[1] > 0) throw Error("test read failed");
      return page(...args);
    };
    const warnings: string[] = [];
    const make = () =>
      new SearchService(new Context(), {
        dbPath,
        getSettings: () => undefined,
        getSessions: () => sessions,
        warn: (msg) => warnings.push(msg),
      });
    let service = make();
    try {
      assert.equal((await service.scheduleBackfill()).ready, true);
      assert.equal(service.query({ query: "pagedneedle179" }).hits.length, 1);
      service.dispose();
      reads.clear();
      service = make();
      assert.equal((await service.scheduleBackfill()).ready, true);
      assert.equal(reads.size, 0);
      service.dispose();
      const raw = new DatabaseSync(dbPath);
      raw.prepare("INSERT INTO search_meta(key,value) VALUES(?,?)").run(`pending_tool:${b}`, "1");
      raw.close();
      service = make();
      assert.equal((await service.scheduleBackfill()).ready, true);
      assert.deepEqual([...reads], [b]);
      reads.clear();
      service.dispose();
      log.push(message(1017, "laterneedle"));
      fail = true;
      service = make();
      const pass = service.scheduleBackfill();
      assert.equal(service.query({ query: "pagedneedle0" }).hits.length, 0);
      assert.equal(service.query({ query: "isolatedneedle" }).hits.length, 1);
      assert.equal((await pass).ready, false);
      assert.equal(service.query({ query: "pagedneedle0" }).hits.length, 0);
      assert.deepEqual([...reads], [a]);
      assert.equal(warnings.length, 1);
      service.dispose();
      fail = false;
      service = make();
      assert.equal((await service.scheduleBackfill()).ready, true);
      assert.equal(service.query({ query: "laterneedle" }).hits.length, 1);
      assert.deepEqual([...reads], [a]);
      service.dispose();
      reads.clear();
      list.splice(1, 1);
      service = make();
      const deletion = service.scheduleBackfill();
      assert.equal(service.query({ query: "isolatedneedle" }).hits.length, 0);
      assert.equal((await deletion).ready, true);
      assert.equal(reads.size, 0);
    } finally {
      service.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("full rebuild clears orphan FTS entries, rolls back a failed reset and recovers interrupted sessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sokami-search-rebuild-"));
    const dbPath = join(dir, "search-index.db");
    const id = newId("ses");
    const events: SessionEvent[] = [
      {
        type: "user.message",
        turnId: newId("trn"),
        seq: 1,
        createdAt: 1,
        body: { itemId: newId("itm"), text: "originalneedle" },
      },
    ];
    const sessions = source([makeSummary(id, null, "title")], () => events);
    const read = sessions.readSearchPage;
    const warnings: string[] = [];
    const open = () =>
      new SearchService(new Context(), {
        dbPath,
        getSessions: () => sessions,
        getSettings: () => undefined,
        warn: (message) => warnings.push(message),
      });
    let service = open();
    const control = new DatabaseSync(dbPath);
    try {
      assert.ok((await service.scheduleBackfill()).ready);
      // A stale FTS row with no raw counterpart can't be found by walking search_docs_raw.
      control.exec(`
        INSERT INTO search_docs(rowid,content) VALUES(9999,'staleorphan');
        INSERT INTO search_docs_trigram(rowid,content) VALUES(9999,'staleorphan');
        CREATE TRIGGER block_reset BEFORE DELETE ON search_docs_raw BEGIN SELECT RAISE(ABORT,'test'); END;
      `);
      const count = (table: string, term: string) =>
        control.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${table} MATCH ?`).get(term)?.n;
      assert.equal((await service.rebuild()).ready, false);
      assert.equal(count("search_docs", "originalneedle"), 1);
      assert.equal(count("search_docs_trigram", "iginalneed"), 1);
      control.exec("DROP TRIGGER block_reset");
      sessions.readSearchPage = () => {
        throw Error("test interruption");
      };
      assert.equal((await service.rebuild()).ready, false);
      for (const table of ["search_docs", "search_docs_trigram"]) {
        assert.equal(count(table, "staleorphan"), 0);
      }
      service.dispose();
      sessions.readSearchPage = read;
      service = open();
      assert.ok((await service.scheduleBackfill()).ready);
      for (let pass = 0; pass < 3; pass++) {
        assert.equal(service.query({ query: "iginalneed" }).hits.length, 1);
        assert.equal(service.query({ query: "originalneedle" }).hits.length, 1);
        assert.equal((await service.rebuild()).documentCount, 2);
      }
      assert.equal(warnings.length, 2);
    } finally {
      control.close();
      service.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not expose partial pages and rechecks a moving tail and rewind during a queued rebuild", async () => {
    const id = newId("ses"),
      summary = makeSummary(id, null, "probe");
    const turn = newId("trn");
    const message = (seq: number, text: string): SessionEvent => ({
      type: "user.message",
      turnId: turn,
      seq,
      createdAt: 100 + seq,
      body: { itemId: newId("itm"), text },
    });
    const events = Array.from({ length: 150 }, (_, i) =>
      message(i + 1, i === 145 ? "abandonedfragment" : `initialneedle${i}`),
    );
    const sessions = source([summary], () => events);
    const warnings: string[] = [];
    const service = new SearchService(new Context(), {
      dbPath: ":memory:",
      getSessions: () => sessions,
      getSettings: () => undefined,
      warn: (msg) => warnings.push(msg),
    });
    try {
      const run = service.rebuild();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(service.query({ query: "initialneedle0" }).hits.length, 0);
      const appended = message(500, "appendedneedle");
      events.push(appended);
      service.onEventAppended(id, appended, summary);
      assert.equal((await run).ready, true);
      assert.equal(service.query({ query: "appendedneedle" }).hits.length, 1);
      const rebuilding = service.rebuild();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const rewind: SessionEvent = {
        type: "session.rewound",
        seq: 501,
        turnId: null,
        createdAt: 800,
        body: { keepThroughSeq: 12, fromTurnId: turn },
      };
      events.push(rewind, message(505, "branchedneedle"));
      service.onEventAppended(id, rewind, summary);
      assert.equal((await rebuilding).ready, true);
      assert.equal(service.query({ query: "appendedneedle" }).hits.length, 0);
      assert.equal(service.query({ query: "abandonedfragment" }).hits.length, 0);
      assert.equal(service.query({ query: "initialneedle2" }).hits[0]?.seq, 3);
      assert.equal(service.query({ query: "branchedneedle" }).hits.length, 1);
      assert.deepEqual(warnings, []);
    } finally {
      service.dispose();
    }
  });

  it("yields across empty control ranges without missing a late rewind", async () => {
    const other = makeSummary(newId("ses"), null, "foreground66title");
    const long = makeSummary(newId("ses"), null, "background66title");
    const turnId = newId("trn");
    const message = (seq: number, text: string): SessionEvent => ({
      type: "user.message",
      turnId,
      seq,
      createdAt: seq,
      body: { itemId: newId("itm"), text },
    });
    const events: SessionEvent[] = [
      message(1, "retainedtext"),
      message(2, "discardedtext"),
      {
        type: "session.rewound",
        seq: 18000,
        turnId: null,
        createdAt: 18000,
        body: { fromTurnId: turnId, keepThroughSeq: 1 },
      },
      message(18001, "replacementtext"),
    ];
    const sessions = source([other, long], (id) => (id === long.id ? events : []));
    const read = sessions.readSearchPage;
    const service = new SearchService(new Context(), {
      dbPath: ":memory:",
      getSessions: () => sessions,
      getSettings: () => undefined,
      warn: (message) => assert.fail(message),
    });
    let foreground: SessionId[] | undefined;
    let yieldedBeforeRewind = false;
    sessions.readSearchPage = (...args) => {
      const rows = read(...args);
      if (args[0] === long.id && args[4]) {
        if (args[1] === 0 && !rows.length) {
          setImmediate(() => {
            foreground = service.query({ query: "66" }).hits.map((hit) => hit.sessionId);
          });
        }
        if (rows.length) yieldedBeforeRewind = foreground !== undefined;
      }
      return rows;
    };
    try {
      assert.equal((await service.rebuild()).ready, true);
      assert.equal(yieldedBeforeRewind, true);
      assert.deepEqual(foreground, [other.id]);
      assert.equal(service.query({ query: "discardedtext" }).hits.length, 0);
      assert.equal(service.query({ query: "retainedtext" }).hits.length, 1);
      assert.equal(service.query({ query: "replacementtext" }).hits.length, 1);
    } finally {
      service.dispose();
    }
  });

  it("preserves archived bytes in forks and removes superseded chunks, ordered reads and recall units", async () => {
    const parent = newId("ses"),
      child = newId("ses"),
      resourceId = newId("res"),
      turnId = newId("trn");
    const handleId = `out_${"a".repeat(32)}`;
    const bytes = Buffer.from(`  { "hosted_tool" : [1,  2] }\n${"汉字".repeat(900)}\nUNIQUE_ARCHIVED_NEEDLE`);
    const ref = { handleId, resourceId, sha256: createHash("sha256").update(bytes).digest("hex") };
    const result: SessionEvent = {
      seq: 1,
      createdAt: 500,
      type: "tool.result",
      turnId,
      body: {
        itemId: newId("itm"),
        stepId: newId("stp"),
        toolName: "read",
        callId: "same",
        isError: false,
        content: [{ type: "text", text: "preview" }],
        outcome: "completed",
        durationMs: 1,
        resourceIds: [resourceId],
        outputRef: ref,
      },
    };
    const summaries = [makeSummary(parent, null, "one"), makeSummary(child, null, "two")];
    const parentEvents: SessionEvent[] = [result];
    const warnings: string[] = [];
    let corrupt = false;
    const service = new SearchService(new Context(), {
      dbPath: ":memory:",
      getSettings: () => undefined,
      getSessions: () => source(summaries, (id) => (id === parent ? parentEvents : [result])),
      readOutput: async (sid, id) => {
        assert.equal(id, resourceId);
        assert.ok(sid === parent || sid === child);
        return corrupt ? Buffer.from("bad") : bytes;
      },
      warn: (msg) => warnings.push(msg),
    });
    const read = (sessionId: SessionId) =>
      service.searchToolOutput({ sessionId, handleId, offset: 0 }).matches[0]?.text;
    try {
      await service.rebuild();
      assert.equal(read(parent), bytes.toString());
      assert.equal(read(child), bytes.toString());
      assert.equal(read(newId("ses")), undefined);
      const history = [
        { seq: 2, createdAt: 600, type: "compaction.completed", body: { status: "completed" } },
        { seq: 3, createdAt: 601, type: "user.message", body: { text: "never_matches", itemId: "previous" } },
      ];
      const incoming = { itemId: "current", text: "UNIQUE_ARCHIVED_NEEDLE" };
      const first = service.collectPostCompactionRecall(parent, history, incoming);
      assert.ok(first?.includes("UNIQUE_ARCHIVED_NEEDLE"));
      assert.equal(
        service.collectPostCompactionRecall(parent, [
          ...history,
          { seq: 4, createdAt: 602, type: "user.message", body: incoming },
        ]),
        first,
      );
      assert.equal(service.collectPostCompactionRecall(parent, history, { itemId: "empty", text: "" }), null);
      const rewind: SessionEvent = {
        type: "session.rewound",
        seq: 2,
        turnId: null,
        createdAt: 600,
        body: { keepThroughSeq: 0, fromTurnId: turnId },
      };
      parentEvents.push(rewind);
      assert.ok(summaries[0]);
      service.onEventAppended(parent, rewind, summaries[0]);
      assert.equal(read(parent), undefined);
      await service.scheduleBackfill();
      parentEvents.pop();
      assert.equal(read(parent), undefined);
      assert.equal(service.searchToolOutput({ sessionId: parent, query: "UNIQUE_ARCHIVED_NEEDLE" }).matches.length, 0);
      assert.equal(read(child), bytes.toString());
      service.onSessionDeleted(parent);
      assert.equal(read(child), bytes.toString());
      assert.deepEqual(warnings, []);
      corrupt = true;
      await service.rebuild();
      assert.equal(read(child), undefined);
      assert.equal(warnings.length, 2);
      assert.equal(service.needsBackfill, true);
      corrupt = false;
      await service.rebuild();
      assert.equal(read(child), bytes.toString());
    } finally {
      service.dispose();
    }
  });

  it("migrates a v7 cache without losing the only copy of legacy text", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-index-"));
    const path = join(dir, "search.db"),
      sessionId = newId("ses"),
      handleId = "out_0123456789abcdef";
    try {
      const db = new SearchIndexDb(path);
      db.indexToolOutput({ sessionId, handleId, text: "legacy only", callId: "c1", toolName: "read", createdAt: 1 });
      db.close();
      const legacy = new DatabaseSync(path);
      legacy.exec("PRAGMA user_version=7; CREATE UNIQUE INDEX old_single_handle ON search_tool_outputs(handle_id)");
      legacy.close();
      const migrated = new SearchIndexDb(path);
      try {
        const child = newId("ses");
        migrated.indexToolOutput({
          sessionId: child,
          handleId,
          text: "fork",
          callId: "c1",
          toolName: "read",
          createdAt: 2,
        });
        assert.equal(migrated.legacyOutput(sessionId, handleId), "legacy only");
        assert.equal(migrated.legacyOutput(child, handleId), "fork");
        assert.equal(migrated.needsBackfill, true);
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adds the title index to an existing cache and stops substring searches after the extra hit", () => {
    const dir = mkdtempSync(join(tmpdir(), "search-titles-"));
    const path = join(dir, "search.db");
    const first = newId("ses");
    const second = newId("ses");
    try {
      const db = new SearchIndexDb(path);
      db.ensureSessionTitle(first, null, "older66match", 1);
      db.ensureSessionTitle(second, null, "newer66match", 2);
      db.ensureSessionTitle(newId("ses"), null, "hidden66match", 3, { isArchived: true });
      db.setBackfillState("complete");
      db.close();
      const old = new DatabaseSync(path);
      old.exec("DROP INDEX idx_search_raw_title_order");
      old.close();
      const reopened = new SearchIndexDb(path);
      try {
        assert.equal(reopened.needsBackfill, false);
        const query = () => reopened.query({ query: "66", limit: 1, includeArchived: false });
        assert.equal(query().hits[0]?.sessionId, second);
        assert.equal(query().hasMore, true);
        reopened.updateSessionTitle(second, null, "renamed", 4);
        assert.equal(query().hits[0]?.sessionId, first);
        assert.equal(query().hasMore, false);
      } finally {
        reopened.close();
      }
      const check = new DatabaseSync(path, { readOnly: true });
      try {
        assert.ok(check.prepare("SELECT 1 FROM sqlite_schema WHERE name='idx_search_raw_title_order'").get());
      } finally {
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("generates CJK bigrams, prevents FTS5 operator injection, caps tool output, and builds sentinel highlights", () => {
    assert.equal(buildCjkBigrams("全文检索索引"), "全文 文检 检索 索索 索引 引");
    assert.equal(buildCjkBigrams("猫"), "猫");

    // Arbitrary FTS5 operators / malformed punctuation must never produce invalid syntax or throw.
    const safeQuery = buildFtsQuery('foo" OR NEAR/5 (bar*) ^baz:1');
    assert.ok(safeQuery !== null && !safeQuery.includes("NEAR/"));
    assert.equal(buildFtsQuery('   """ ***   '), null);

    // Non-ASCII Latin, Cyrillic, Greek, and CJK Ext-B all tokenize cleanly!
    assert.ok(buildFtsQuery("naïve résumé привет αβγ 𠀀") !== null);

    // Surrogate-safe tool output capping (both normal and tiny maxBytes).
    const big = `${"A".repeat(12_000)}MIDDLE${"Z".repeat(12_000)}`;
    const capped = capToolOutputForIndex(big, 16 * 1024);
    assert.ok(Buffer.byteLength(capped, "utf8") <= 16 * 1024);
    assert.ok(capped.includes("...[truncated]..."));
    assert.ok(capped.startsWith("AAA") && capped.endsWith("ZZZ"));

    const emojiCapped = capToolOutputForIndex("🚀".repeat(5000), 16 * 1024);
    assert.equal(emojiCapped.isWellFormed(), true);
    assert.ok(Buffer.byteLength(emojiCapped, "utf8") <= 16 * 1024);
    const tinyCapped = capToolOutputForIndex("hello world example", 12);
    assert.ok(Buffer.byteLength(tinyCapped, "utf8") <= 12);

    const snippet = buildHighlightedSnippet("使用 SQLite FTS5 进行中文全文检索速度非常快", "全文检索 SQLite");
    assert.ok(snippet.includes(`${SEARCH_HIGHLIGHT_OPEN}SQLite${SEARCH_HIGHLIGHT_CLOSE}`));
    assert.ok(snippet.includes(`${SEARCH_HIGHLIGHT_OPEN}全文检索${SEARCH_HIGHLIGHT_CLOSE}`));

    // Unicode case-folding (`İ` -> `i\u0307`) must NOT shift highlight indices, and surrogates stay well-formed!
    const dottedI = buildHighlightedSnippet(`${"İ".repeat(20)} hello world`, "hello", 220);
    assert.ok(dottedI.includes(`${SEARCH_HIGHLIGHT_OPEN}hello${SEARCH_HIGHLIGHT_CLOSE}`));
    const emojiSnippet = buildHighlightedSnippet(`A${"🚀".repeat(200)}`, "none", 10);
    assert.equal(emojiSnippet.isWellFormed(), true);
  });

  it("indexes CJK/English messages & tool outputs, filters by project/in-flight turn, and recovers corrupt DB", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sokami-search-test-"));
    const dbPath = join(dir, "search-index.db");
    const prjA: ProjectId = newId("prj", 1);
    const prjB: ProjectId = newId("prj", 2);
    const ses1: SessionId = newId("ses", 1);
    const ses2: SessionId = newId("ses", 2);
    const turn1: TurnId = newId("trn", 1);
    const turn2: TurnId = newId("trn", 2);

    try {
      // Write garbage bytes to simulate a corrupt derived DB — SearchIndexDb must self-heal cleanly!
      writeFileSync(dbPath, "not a sqlite database at all", "utf8");
      const probeDb = new SearchIndexDb(dbPath);
      assert.equal(probeDb.needsBackfill, true);
      probeDb.close();

      let modelToolEnabled = true;
      const summary1 = makeSummary(ses1, prjA, "重构权限引擎与审批气泡");
      const summary2 = makeSummary(ses2, prjB, "修复 MCP OAuth 回调超时");
      const events1: SessionEvent[] = [
        {
          seq: 1,
          type: "user.message",
          turnId: turn1,
          createdAt: 1001,
          body: { itemId: newId("itm", 1), text: "帮我检查 Windows Job Object 进程树回收逻辑" },
        },
        {
          seq: 2,
          type: "tool.result",
          turnId: turn1,
          createdAt: 1002,
          body: {
            itemId: newId("itm", 2),
            stepId: newId("stp", 1),
            callId: "c1",
            toolName: "shell",
            content: [{ type: "text", text: "JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE enabled successfully" }],
            isError: false,
            durationMs: 20,
            outcome: "completed",
          },
        },
      ];
      const events2: SessionEvent[] = [
        {
          seq: 1,
          type: "assistant.message",
          turnId: turn2,
          createdAt: 1003,
          body: {
            itemId: newId("itm", 3),
            stepId: newId("stp", 2),
            output: {
              blocks: [{ type: "text", text: "已修复 MCP OAuth loopback 回调超时问题并补充单元测试。" }],
              outcome: "completed",
            },
          },
        },
      ];

      const ctx = new Context();
      const service = new SearchService(ctx, {
        dbPath,
        getSessions: () => source([summary1, summary2], (id) => (id === ses1 ? events1 : events2)),
        getSettings: () => ({
          get: (key) => {
            if (key === "search.modelToolEnabled") return modelToolEnabled as never;
            if (key === "search.modelToolDefaultScope") return "project" as never;
            return undefined as never;
          },
        }),
        warn: () => {},
      });

      try {
        const status = await service.rebuild();
        assert.equal(status.indexedSessions, 2);
        assert.ok(status.documentCount >= 4);

        const remote = {
          getSummary: (id: SessionId) => (id === ses1 ? summary1 : summary2),
          getMessageItemId: (id: SessionId, turn: TurnId, seq: number) => {
            const evt = (id === ses1 ? events1 : events2).find((e) => e.seq === seq && e.turnId === turn);
            return evt?.type === "user.message" || evt?.type === "assistant.message" ? evt.body.itemId : undefined;
          },
        };
        for (const query of ["", "  ", "x".repeat(201)])
          assert.equal(sessionMessagesSchema.safeParse({ query }).success, false);
        for (const key of [
          "includeArchived",
          "includeSubagents",
          "includeToolOutputs",
          "projectId",
          "kinds",
          "limit",
        ]) {
          assert.equal(sessionMessagesSchema.safeParse({ query: "windows", [key]: true }).success, false);
        }
        const limited = service.querySessionMessages("Windows", remote);
        assert.equal(limited.indexing, false);
        assert.deepEqual(limited.hits, [
          {
            sessionId: ses1,
            turnId: turn1,
            itemId: remote.getMessageItemId(ses1, turn1, 1),
            snippet: "帮我检查 Windows Job Object 进程树回收逻辑",
          },
        ]);
        assert.equal(
          service.querySessionMessages("loopback", remote).hits[0]?.itemId,
          remote.getMessageItemId(ses2, turn2, 1),
        );
        assert.equal(service.querySessionMessages("enabled successfully", remote).hits.length, 0);
        for (const hidden of [
          undefined,
          { ...summary1, archivedAt: 123 },
          { ...summary1, kind: "subagent" as const },
          { ...summary1, parentSessionId: ses2 },
        ]) {
          assert.equal(service.querySessionMessages("Windows", { ...remote, getSummary: () => hidden }).hits.length, 0);
        }
        assert.equal(
          service.querySessionMessages("Windows", { ...remote, getMessageItemId: () => undefined }).hits.length,
          0,
        );

        // Chinese 4-char phrase recall + sentinel highlight
        const cjkRes = service.query({ query: "进程树回收" });
        assert.equal(cjkRes.hits.length, 1);
        assert.equal(cjkRes.hits[0]?.sessionId, ses1);
        assert.ok(cjkRes.hits[0]?.snippet.includes(`${SEARCH_HIGHLIGHT_OPEN}进程树回收${SEARCH_HIGHLIGHT_CLOSE}`));

        // Tool output toggle: hidden when includeToolOutputs=false, found when true
        assert.equal(service.query({ query: "KILL_ON_JOB_CLOSE", includeToolOutputs: false }).hits.length, 0);
        const toolHits = service.query({ query: "KILL_ON_JOB_CLOSE", includeToolOutputs: true }).hits;
        assert.equal(toolHits.length, 1);
        assert.equal(toolHits[0]?.toolName, "shell");

        // FTS5 injection characters must never throw
        assert.doesNotThrow(() => service.query({ query: 'NEAR/2 "MCP" OR (OAuth*)' }));

        // `session_search` model tool: respects toggle & excludes caller's in-flight `turnId`!
        const provider = service.createDynamicToolProvider();
        const toolsOn = provider({ sessionId: ses1, projectId: prjA, cwd: dir });
        assert.equal(toolsOn.length, 2);
        const searchTool = toolsOn.find((t) => t.name === "session_search");
        assert.ok(searchTool !== undefined);

        // When called from inside `turn1`, hits from `turn1` MUST be excluded!
        const selfRes = await searchTool.execute(
          { query: "进程树回收", scope: "project" },
          {
            sessionId: ses1,
            turnId: turn1,
            stepId: newId("stp", 9),
            callId: "c9",
            projectId: prjA,
            cwd: dir,
            workspaceRoot: dir,
            sokamiDataRoot: dir,
            modelSupportsImages: false,
            signal: new AbortController().signal,
            onDelta: () => {},
          },
        );
        assert.match(selfRes.content[0]?.type === "text" ? selfRes.content[0].text : "", /No matching/);

        // When called from a different turn with `scope: "all"`, finds ses2 cleanly!
        const crossRes = await searchTool.execute(
          { query: "OAuth 回调", scope: "all" },
          {
            sessionId: ses1,
            turnId: newId("trn", 99),
            stepId: newId("stp", 10),
            callId: "c10",
            projectId: prjA,
            cwd: dir,
            workspaceRoot: dir,
            sokamiDataRoot: dir,
            modelSupportsImages: false,
            signal: new AbortController().signal,
            onDelta: () => {},
          },
        );
        assert.match(crossRes.content[0]?.type === "text" ? crossRes.content[0].text : "", /修复 MCP OAuth/);

        // Toggling setting OFF removes the tool dynamically!
        modelToolEnabled = false;
        assert.equal(provider({ sessionId: ses1, projectId: prjA, cwd: dir }).length, 0);

        // Deleting a session cleans up all its rows!
        service.onSessionDeleted(ses2);
        assert.equal(service.query({ query: "OAuth 回调" }).hits.length, 0);

        // Rewinding a session (`session.rewound`) re-indexes active events and removes rewound turns from FTS5!
        const turnEdited: TurnId = newId("trn", 50);
        const rewindEvent: SessionEvent = {
          seq: 3,
          type: "session.rewound",
          turnId: null,
          createdAt: 1010,
          body: { fromTurnId: turn1, keepThroughSeq: 0 },
        };
        events1.push(rewindEvent, {
          seq: 4,
          type: "user.message",
          turnId: turnEdited,
          createdAt: 1011,
          body: { itemId: newId("itm", 50), text: "改写后的全新检索关键词量子退火" },
        });
        service.onEventAppended(ses1, rewindEvent, summary1);
        assert.equal(service.query({ query: "进程树回收" }).hits.length, 0);
        assert.equal(service.query({ query: "KILL_ON_JOB_CLOSE", includeToolOutputs: true }).hits.length, 0);
        await service.scheduleBackfill();
        const rewoundHits = service.query({ query: "量子退火" }).hits;
        assert.equal(rewoundHits.length, 1);
        assert.equal(rewoundHits[0]?.turnId, turnEdited);
      } finally {
        service.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces unscoped isolation, 1-char CJK & accented recall, contiguous CJK phrases, SQL pre-limit filtering, clean title updates, and safe dispose during backfill", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sokami-search-hard-"));
    const dbPath = join(dir, "search-index.db");
    const prjA: ProjectId = newId("prj", 10);
    const sesA: SessionId = newId("ses", 10);
    const sesUnscoped: SessionId = newId("ses", 11);
    const sesUnordered: SessionId = newId("ses", 12);
    const turnA: TurnId = newId("trn", 10);
    const turnU: TurnId = newId("trn", 11);

    try {
      const summaryA = makeSummary(sesA, prjA, "Alpha Secret Title");
      const summaryU = makeSummary(sesUnscoped, null, "Unscoped Session Title");
      const summaryUnordered = makeSummary(sesUnordered, prjA, "Unordered Check");

      const eventsBySession = new Map<SessionId, SessionEvent[]>([
        [
          sesA,
          [
            {
              seq: 1,
              type: "user.message",
              turnId: turnA,
              createdAt: 1001,
              body: {
                itemId: newId("itm", 1),
                text: "prod database password rotation naïve résumé привет αβγ 使用全文检索",
              },
            },
            // Insert 120 noisy tool_output rows matching "starvekey" to verify SQL pre-LIMIT filtering!
            ...Array.from({ length: 120 }, (_, i) => ({
              seq: 2 + i,
              type: "tool.result" as const,
              turnId: turnA,
              createdAt: 1002 + i,
              body: {
                itemId: newId("itm", 10 + i),
                stepId: newId("stp", 1),
                callId: `c${i}`,
                toolName: "shell",
                content: [{ type: "text" as const, text: `starvekey noisy output ${i}` }],
                isError: false,
                durationMs: 1,
                outcome: "completed" as const,
              },
            })),
          ],
        ],
        [
          sesUnscoped,
          [
            {
              seq: 1,
              type: "user.message",
              turnId: turnU,
              createdAt: 2001,
              body: { itemId: newId("itm", 200), text: "starvekey real user hit in unscoped session" },
            },
          ],
        ],
        [
          sesUnordered,
          [
            {
              seq: 1,
              type: "user.message",
              turnId: newId("trn", 12),
              createdAt: 3001,
              body: { itemId: newId("itm", 201), text: "检索系统中的全文，正文检查通过" },
            },
          ],
        ],
      ]);

      const ctx = new Context();
      const service = new SearchService(ctx, {
        dbPath,
        getSessions: () => source([summaryA, summaryU, summaryUnordered], (id) => eventsBySession.get(id) ?? []),
        getSettings: () => ({
          get: (key) => {
            if (key === "search.modelToolEnabled") return true as never;
            if (key === "search.modelToolDefaultScope") return "project" as never;
            return undefined as never;
          },
        }),
        warn: () => {},
      });

      try {
        await service.rebuild();

        // 1. Unscoped session (`projectId: null`) calling `session_search({ scope: "project" })` MUST NOT leak Project A!
        const tool = service.createDynamicToolProvider()({ sessionId: sesUnscoped, projectId: null, cwd: dir })[0];
        assert.ok(tool !== undefined);
        const leakCheck = await tool.execute(
          { query: "password", scope: "project" },
          {
            sessionId: sesUnscoped,
            turnId: newId("trn", 99),
            stepId: newId("stp", 9),
            callId: "c1",
            projectId: null,
            cwd: dir,
            workspaceRoot: dir,
            sokamiDataRoot: dir,
            modelSupportsImages: false,
            signal: new AbortController().signal,
            onDelta: () => {},
          },
        );
        assert.match(leakCheck.content[0]?.type === "text" ? leakCheck.content[0].text : "", /No matching/);

        // Also excludes current session's own `title` doc (`Unscoped Session Title`).
        const ownTitleCheck = await tool.execute(
          { query: "Unscoped Session Title", scope: "project" },
          {
            sessionId: sesUnscoped,
            turnId: newId("trn", 99),
            stepId: newId("stp", 9),
            callId: "c2",
            projectId: null,
            cwd: dir,
            workspaceRoot: dir,
            sokamiDataRoot: dir,
            modelSupportsImages: false,
            signal: new AbortController().signal,
            onDelta: () => {},
          },
        );
        assert.match(ownTitleCheck.content[0]?.type === "text" ? ownTitleCheck.content[0].text : "", /No matching/);

        // 2. 1-char CJK recall (both interior "检" and trailing "索"), accented Latin, Cyrillic, Greek!
        assert.equal(
          service.query({ query: "检", projectId: prjA }).hits.some((h) => h.sessionId === sesA),
          true,
        );
        assert.equal(
          service.query({ query: "索", projectId: prjA }).hits.some((h) => h.sessionId === sesA),
          true,
        );
        assert.equal(service.query({ query: "naïve", projectId: prjA }).hits.length, 1);
        assert.equal(service.query({ query: "résumé", projectId: prjA }).hits.length, 1);
        assert.equal(service.query({ query: "привет", projectId: prjA }).hits.length, 1);
        assert.equal(service.query({ query: "αβγ", projectId: prjA }).hits.length, 1);

        // 3. Exact contiguous CJK phrase avoids unordered bigram false positive!
        const phraseHits = service.query({ query: "全文检索", projectId: prjA }).hits;
        assert.deepEqual(
          phraseHits.map((h) => h.sessionId),
          [sesA],
        );

        // 4. SQL pre-LIMIT filtering avoids false 0-hit starvation across >100 matching tool_outputs!
        const nonToolHits = service.query({ query: "starvekey", includeToolOutputs: false, limit: 5 }).hits;
        assert.equal(nonToolHits.length, 1);
        assert.equal(nonToolHits[0]?.sessionId, sesUnscoped);

        // 5. Renaming a session leaves NO stale old title tokens in FTS5!
        service.onEventAppended(
          sesA,
          {
            seq: 999,
            createdAt: 4000,
            type: "session.renamed",
            turnId: null,
            body: { title: "Beta Renamed", source: "user" },
          },
          { ...summaryA, title: "Beta Renamed" },
        );
        assert.equal(service.query({ query: "Alpha Secret Title" }).hits.length, 0);
        assert.equal(service.query({ query: "Beta Renamed" }).hits.length, 1);

        // 6. `dispose()` right after scheduling backfill MUST NOT throw ERR_INVALID_STATE!
        const pendingRebuild = service.rebuild();
        service.dispose();
        const disposedStatus = await pendingRebuild;
        assert.equal(disposedStatus.ready, false);
        assert.deepEqual(service.query({ query: "Beta" }).hits, []);
      } finally {
        service.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches CJK-adjacent Latin tokens and falls back to same-session cross-message co-occurrence while preserving scope/turn isolation", async () => {
    assert.equal(prepareFtsText("在独立worktree里改源码"), "在独立 worktree 里改源码");

    const dir = mkdtempSync(join(tmpdir(), "sokami-search-cjk-cross-"));
    const dbPath = join(dir, "search-index.db");
    const prjA: ProjectId = newId("prj", 20);
    const prjB: ProjectId = newId("prj", 21);
    const sesAdjacent: SessionId = newId("ses", 20);
    const sesSplit: SessionId = newId("ses", 21);
    const sesPartialOnly: SessionId = newId("ses", 22);
    const sesOtherProject: SessionId = newId("ses", 23);
    const turnPrev: TurnId = newId("trn", 20);
    const turnInFlight: TurnId = newId("trn", 21);

    try {
      const db = new SearchIndexDb(dbPath);
      try {
        // 1. CJK glued directly to English ("在独立worktree里")
        db.upsertDocument({
          sessionId: sesAdjacent,
          projectId: prjA,
          seq: 1,
          turnId: turnPrev,
          kind: "assistant",
          title: "测试harness",
          content: "开两个子代理并行干活，B在独立worktree里改源码。",
          createdAt: 1000,
        });
        // 2. Cross-message co-occurrence inside one session ("子代理" in user, "worktree" in assistant)
        db.upsertDocument({
          sessionId: sesSplit,
          projectId: prjA,
          seq: 1,
          turnId: turnPrev,
          kind: "user",
          title: "拆分测试",
          content: "帮我开两个子代理耍耍",
          createdAt: 2000,
        });
        db.upsertDocument({
          sessionId: sesSplit,
          projectId: prjA,
          seq: 2,
          turnId: turnPrev,
          kind: "assistant",
          title: "拆分测试",
          content: "已在独立 worktree 分支完成修改。",
          createdAt: 2001,
        });
        // 3. Partial-only session (only "worktree", never mentions "子代理") MUST NOT match!
        db.upsertDocument({
          sessionId: sesPartialOnly,
          projectId: prjA,
          seq: 1,
          turnId: turnPrev,
          kind: "assistant",
          title: "无关会话",
          content: "清理残留 worktree 分支完成。",
          createdAt: 3000,
        });
        // 4. Other project session MUST NOT leak into prjA!
        db.upsertDocument({
          sessionId: sesOtherProject,
          projectId: prjB,
          seq: 1,
          turnId: turnPrev,
          kind: "assistant",
          title: "其他项目",
          content: "子代理使用worktree隔离",
          createdAt: 4000,
        });
        // 5. In-flight turn doc MUST be excluded by excludeTurnId!
        db.upsertDocument({
          sessionId: sesPartialOnly,
          projectId: prjA,
          seq: 2,
          turnId: turnInFlight,
          kind: "user",
          title: "无关会话",
          content: "正在问子代理的事情",
          createdAt: 5000,
        });

        // CJK-adjacent single-message hit works on fast path:
        const adjHits = db.query({ query: "子代理 worktree", projectId: prjA }).hits;
        assert.deepEqual(
          adjHits.map((h) => h.sessionId),
          [sesAdjacent],
        );

        // Remove sesAdjacent so strict single-doc AND returns 0 -> triggers session-level co-occurrence fallback!
        db.deleteSession(sesAdjacent);
        const splitRes = db.query({
          query: "子代理 worktree",
          projectId: prjA,
          excludeTurnId: turnInFlight,
        });
        assert.ok(splitRes.hits.length >= 1, "expected cross-message co-occurrence hit in sesSplit");
        assert.equal(
          splitRes.hits.every((h) => h.sessionId === sesSplit),
          true,
          "must only match sesSplit (not sesPartialOnly or sesOtherProject)",
        );
        assert.equal(
          splitRes.hits.every((h) => h.matchMode === "session"),
          true,
          "cross-message fallback hits should carry matchMode='session'",
        );

        // Precise `kinds` filtering & `hasMore` & multi-line `preview`:
        db.upsertDocument({
          sessionId: sesSplit,
          projectId: prjA,
          seq: 3,
          turnId: turnPrev,
          kind: "tool_output",
          toolName: "shell",
          title: "拆分测试",
          content: "line 1: setup\nline 2: worktree ready\n\n\nline 3: done",
          createdAt: 2002,
        });

        const onlyUser = db.query({ query: "子代理", projectId: prjA, kinds: ["user"], excludeTurnId: turnInFlight });
        assert.equal(onlyUser.hits.length, 1);
        assert.equal(onlyUser.hits[0]?.kind, "user");

        const onlyTools = db.query({ query: "worktree", projectId: prjA, kinds: ["tool_output"] });
        assert.equal(onlyTools.hits.length, 1);
        assert.equal(onlyTools.hits[0]?.kind, "tool_output");
        assert.ok(onlyTools.hits[0]?.preview.includes("\n"), "preview should preserve meaningful newlines");
        assert.ok(!onlyTools.hits[0]?.preview.includes("\n\n\n"), "preview should collapse excessive blank lines");

        const paged = db.query({ query: "worktree", projectId: prjA, includeToolOutputs: true, limit: 1 });
        assert.equal(paged.hits.length, 1);
        assert.equal(paged.hasMore, true);

        // Precise `sessionId` scoping works for single-session and unscoped ("无项目") searches alike!
        const sesStandaloneA = newId("ses", 24);
        const sesStandaloneB = newId("ses", 25);
        db.upsertDocument({
          sessionId: sesStandaloneA,
          projectId: null,
          seq: 1,
          turnId: turnPrev,
          kind: "user",
          title: "6666",
          content: "standalone alpha keyword",
          createdAt: 6000,
        });
        db.upsertDocument({
          sessionId: sesStandaloneB,
          projectId: null,
          seq: 1,
          turnId: turnPrev,
          kind: "user",
          title: "666",
          content: "standalone alpha other",
          createdAt: 6001,
        });
        const scopedStandalone = db.query({ query: "standalone alpha", sessionId: sesStandaloneA });
        assert.deepEqual(
          scopedStandalone.hits.map((h) => h.sessionId),
          [sesStandaloneA],
        );

        // Single-char Latin/digit queries highlight at word-start boundaries (matching FTS5 prefix semantics,
        // never mid-word letters like `Same`/`False`), and fall back to substring highlight for mid-word title matches!
        const singleLetterSnippet = buildHighlightedSnippet(
          "The 'stderrSame=False' is a PowerShell artifact (it wraps native stderr)",
          "a",
        );
        assert.equal(
          singleLetterSnippet,
          `The 'stderrSame=False' is ${SEARCH_HIGHLIGHT_OPEN}a${SEARCH_HIGHLIGHT_CLOSE} PowerShell ${SEARCH_HIGHLIGHT_OPEN}a${SEARCH_HIGHLIGHT_CLOSE}rtifact (it wraps native stderr)`,
        );
        const prefixSnippet = buildHighlightedSnippet("在独立worktree里排查 network working 状态", "work");
        assert.equal(
          prefixSnippet,
          `在独立${SEARCH_HIGHLIGHT_OPEN}work${SEARCH_HIGHLIGHT_CLOSE}tree里排查 network ${SEARCH_HIGHLIGHT_OPEN}work${SEARCH_HIGHLIGHT_CLOSE}ing 状态`,
        );

        // Single-digit `6` matches titles `6666`, `666`, and mid-word `demo666` cleanly under `kinds: ["title"]`,
        // while `includeArchived: false` excludes archived sessions in SQL before LIMIT!
        db.ensureSessionTitle(sesStandaloneA, null, "6666", 6010);
        db.ensureSessionTitle(sesStandaloneB, null, "666", 6011);
        const sesDemoMid = newId("ses", 27);
        db.ensureSessionTitle(sesDemoMid, null, "demo666", 6012);
        const sesArchivedSix = newId("ses", 28);
        db.ensureSessionTitle(sesArchivedSix, null, "6666", 6013, { isArchived: true });

        const titleHitsActive = db.query({
          query: "6",
          projectId: null,
          kinds: ["title"],
          includeArchived: false,
          includeSubagents: false,
        });
        assert.deepEqual(
          new Set(titleHitsActive.hits.map((h) => h.sessionId)),
          new Set([sesStandaloneA, sesStandaloneB, sesDemoMid]),
        );
        const midTitleHit = titleHitsActive.hits.find((h) => h.sessionId === sesDemoMid);
        assert.equal(midTitleHit?.snippet, `demo${SEARCH_HIGHLIGHT_OPEN}666${SEARCH_HIGHLIGHT_CLOSE}`);

        const titleHitsWithArchived = db.query({
          query: "6",
          projectId: null,
          kinds: ["title"],
          includeArchived: true,
          includeSubagents: false,
        });
        assert.equal(
          titleHitsWithArchived.hits.some((h) => h.sessionId === sesArchivedSix),
          true,
        );

        // Live archive toggle updates `is_archived` immediately.
        db.updateSessionArchived(sesArchivedSix, false);
        const afterUnarchive = db.query({
          query: "6",
          projectId: null,
          kinds: ["title"],
          includeArchived: false,
        });
        assert.equal(
          afterUnarchive.hits.some((h) => h.sessionId === sesArchivedSix),
          true,
        );

        // Subagent documents are excluded before LIMIT when `includeSubagents: false`, and included under their parent when opted in!
        const sesSubChild = newId("ses", 26);
        db.upsertDocument({
          sessionId: sesSubChild,
          projectId: null,
          isSubagent: true,
          parentSessionId: sesStandaloneA,
          seq: 1,
          turnId: turnPrev,
          kind: "assistant",
          title: "[coder] child task",
          content: "standalone alpha subagent reply",
          createdAt: 6002,
        });
        const withoutSubs = db.query({
          query: "standalone alpha",
          sessionId: sesStandaloneA,
          includeSubagents: false,
        });
        assert.deepEqual(
          withoutSubs.hits.map((h) => h.sessionId),
          [sesStandaloneA],
        );
        const withSubs = db.query({
          query: "standalone alpha",
          sessionId: sesStandaloneA,
          includeSubagents: true,
        });
        assert.deepEqual(new Set(withSubs.hits.map((h) => h.sessionId)), new Set([sesStandaloneA, sesSubChild]));
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("excludes superseded retryOf turns from FTS5 and defaults session_search to active root sessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sokami-search-retry-"));
    const dbPath = join(dir, "search-index.db");
    const sesRoot: SessionId = newId("ses", 301);
    const sesArchived: SessionId = newId("ses", 302);
    const sesSub: SessionId = newId("ses", 303);
    const turnOld: TurnId = newId("trn", 301);
    const turnNew: TurnId = newId("trn", 302);
    const turnCaller: TurnId = newId("trn", 399);
    const baseSummary = (id: SessionId, extra: Record<string, unknown> = {}) =>
      ({
        id,
        projectId: null,
        removedProject: null,
        title: "Retry Check",
        modelId: newId("mdl", 1),
        protocol: null,
        reasoning: "off",
        createdAt: 1000,
        lastActivityAt: 2000,
        lastTurn: null,
        pinned: false,
        tags: [],
        ...extra,
      }) as never;

    const eventsBySession = new Map<SessionId, unknown[]>([
      [
        sesRoot,
        [
          { seq: 1, createdAt: 1000, type: "turn.started", turnId: turnOld, body: {} },
          {
            seq: 2,
            createdAt: 1001,
            type: "user.message",
            turnId: turnOld,
            body: { itemId: newId("itm", 1), text: "SUPERSEDED_OBSOLETE_TOKEN" },
          },
          { seq: 3, createdAt: 1002, type: "turn.started", turnId: turnNew, body: { retryOf: turnOld } },
          {
            seq: 4,
            createdAt: 1003,
            type: "user.message",
            turnId: turnNew,
            body: { itemId: newId("itm", 2), text: "ACTIVE_RETRY_TOKEN sharedneedle" },
          },
        ],
      ],
      [
        sesArchived,
        [
          {
            seq: 1,
            createdAt: 1005,
            type: "user.message",
            turnId: newId("trn", 305),
            body: { itemId: newId("itm", 3), text: "sharedneedle archivedonly" },
          },
        ],
      ],
      [
        sesSub,
        [
          {
            seq: 1,
            createdAt: 1006,
            type: "user.message",
            turnId: newId("trn", 306),
            body: { itemId: newId("itm", 4), text: "sharedneedle subagentonly" },
          },
        ],
      ],
    ]);

    const summaries = [
      baseSummary(sesRoot),
      baseSummary(sesArchived, { archivedAt: 1500, title: "Archived" }),
      baseSummary(sesSub, { kind: "subagent", parentSessionId: sesRoot, title: "Sub" }),
    ];

    const ctx = new Context();
    const service = new SearchService(ctx, {
      dbPath,
      getSessions: () => source(summaries, (id) => (eventsBySession.get(id) ?? []) as SessionEvent[]),
      getSettings: () => ({ get: () => undefined as never }),
      warn: () => {},
    });

    try {
      await service.rebuild();
      assert.equal(service.query({ query: "SUPERSEDED_OBSOLETE_TOKEN" }).hits.length, 0);
      assert.equal(service.query({ query: "ACTIVE_RETRY_TOKEN" }).hits.length, 1);

      const tools = service.createDynamicToolProvider()({
        sessionId: newId("ses", 399),
        projectId: null,
        cwd: dir,
        delegationDepth: 0,
      });
      const searchTool = tools[0];
      assert.ok(searchTool !== undefined);
      const execBase = {
        sessionId: newId("ses", 399),
        turnId: turnCaller,
        stepId: newId("stp", 399),
        callId: "c1",
        projectId: null,
        cwd: dir,
        workspaceRoot: dir,
        sokamiDataRoot: dir,
        delegationDepth: 0,
        modelSupportsImages: false,
        signal: new AbortController().signal,
        onDelta: () => {},
      };
      const defaultRes = await searchTool.execute({ query: "sharedneedle", scope: "all" }, execBase);
      const defaultText = defaultRes.content[0]?.type === "text" ? defaultRes.content[0].text : "";
      assert.ok(defaultText.includes(sesRoot));
      assert.equal(defaultText.includes(sesArchived), false);
      assert.equal(defaultText.includes(sesSub), false);

      const optedInRes = await searchTool.execute(
        { query: "sharedneedle", scope: "all", includeArchived: true, includeSubagents: true },
        execBase,
      );
      const optedInText = optedInRes.content[0]?.type === "text" ? optedInRes.content[0].text : "";
      assert.ok(optedInText.includes(sesArchived));
      assert.ok(optedInText.includes(sesSub));
    } finally {
      service.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts secrets in memory texts and search queries before sending to remote embeddings (F-P0-06)", async () => {
    const githubPat = "ghp_1234567890abcdef1234567890abcdef1234";
    const awsKey = "AKIAIOSFODNN7EXAMPLE";
    const stripeKey = "sk_live_51AbCdEfGhIjKlMnOpQrStUvWxYz";
    const pgUri = "postgres://admin:SuperSecretPass!2026@db.internal:5432/prod";
    const capturedBodies: Array<{ input: string[] }> = [];
    const origFetch = globalThis.fetch;

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
      capturedBodies.push(parsed);
      return new Response(
        JSON.stringify({
          data: parsed.input.map((_t, index) => ({ index, embedding: [0.5, 0.5, 0.5, 0.5] })),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof globalThis.fetch;

    const dir = mkdtempSync(join(tmpdir(), "sokami-search-embed-redact-"));
    const dbPath = join(dir, "search-index.db");
    const ctx = new Context();
    const service = new SearchService(ctx, {
      dbPath,
      getSessions: () => source([], () => []),
      getSettings: () => ({
        get: (key) => {
          if (key === "search.embeddingBaseUrl") return "https://embed.example.com/v1" as never;
          if (key === "search.embeddingModel") return "text-embedding-3-small" as never;
          return undefined as never;
        },
      }),
      warn: () => {},
    });

    try {
      // 1. Direct fetchOpenAiEmbeddings redacts every input string before HTTP egress.
      const vecs = await fetchOpenAiEmbeddings(
        { baseUrl: "https://embed.example.com/v1", model: "text-embedding-3-small" },
        [`Legacy note: ${githubPat} ${awsKey}`, `Query for ${stripeKey} and ${pgUri}`],
      );
      assert.equal(vecs.length, 2);
      const directSent = JSON.stringify(capturedBodies[0]?.input ?? []);
      for (const secret of [githubPat, awsKey, stripeKey, "SuperSecretPass!2026"]) {
        assert.equal(directSent.includes(secret), false, `fetchOpenAiEmbeddings leaked ${secret}`);
      }
      assert.ok(directSent.includes(REDACTED));
      assert.ok(directSent.includes("Legacy note:"));

      // 2. End-to-end SearchService.queryMemories redacts BOTH legacy unredacted memory text AND query string.
      capturedBodies.length = 0;
      service.syncMemoryDocument({
        scope: "global",
        projectId: null,
        slug: "legacy-prod",
        name: "Legacy Prod",
        description: `Old ${githubPat}`,
        type: "reference",
        body: `Use pnpm deploy. AWS=${awsKey} DB=${pgUri}`,
        contentHash: "hash-legacy-prod-1",
        updatedAt: 1000,
      });
      const res = await service.queryMemories({
        query: `pnpm deploy ${stripeKey}`,
        scope: "global",
      });
      assert.ok(res.hits.length >= 1);
      assert.equal(capturedBodies.length, 2, "expected batch doc embedding call + query embedding call");
      const allSent = JSON.stringify(capturedBodies);
      for (const secret of [githubPat, awsKey, stripeKey, "SuperSecretPass!2026"]) {
        assert.equal(allSent.includes(secret), false, `queryMemories leaked ${secret}`);
      }
      assert.ok(allSent.includes("Use pnpm deploy."));
      assert.ok(allSent.includes(REDACTED));
    } finally {
      globalThis.fetch = origFetch;
      service.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces Slice 9 fixes: CJK 2-char trigram AND, ASCII-only typo vocab, reserved-word prefix/highlight, isolated hidden sessions, and downgrade/transient DB preservation (F-P1-64/66/67/83)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sokami-search-slice9-"));
    try {
      // 1. F-P1-66: 2-char CJK + English trigram AND, ASCII-only typo vocab, reserved word prefix & highlight!
      const dbPath = join(dir, "cjk.db");
      const db = new SearchIndexDb(dbPath);
      try {
        const sesMatch = newId("ses", 1);
        const sesNoise = newId("ses", 2);
        const sesReserved = newId("ses", 3);
        db.upsertDocument({
          sessionId: sesMatch,
          projectId: null,
          seq: 1,
          turnId: newId("trn", 1),
          kind: "user",
          title: "配置工作树",
          content: "如何配置 my_worktree_dir 环境",
          createdAt: 1000,
        });
        db.upsertDocument({
          sessionId: sesNoise,
          projectId: null,
          seq: 1,
          turnId: newId("trn", 2),
          kind: "user",
          title: "纯英文噪声",
          content: "unrelated worktree branch cleanup only",
          createdAt: 1001,
        });
        db.upsertDocument({
          sessionId: sesReserved,
          projectId: null,
          seq: 1,
          turnId: newId("trn", 3),
          kind: "user",
          title: "Android Order Notification",
          content: "android notification order nearby authentication",
          createdAt: 1002,
        });
        // Add 450 distinct CJK docs to verify they do NOT crowd out ASCII `authentication` in the 400-term typo vocab!
        for (let i = 0; i < 450; i += 1) {
          db.upsertDocument({
            sessionId: sesNoise,
            projectId: null,
            seq: 10 + i,
            turnId: newId("trn", 10 + i),
            kind: "user",
            title: "中文填充",
            content: `中文长句测试编号零一二三四五${String.fromCodePoint(0x4e00 + i)}`,
            createdAt: 2000 + i,
          });
        }

        // 1a. "配置 worktree" MUST NOT return sesNoise (which lacks "配置")!
        const mixedHits = db.query({ query: "配置 worktree" }).hits;
        assert.deepEqual(
          mixedHits.map((h) => h.sessionId),
          [sesMatch],
          '2-char CJK "配置" must not be dropped by trigram AND',
        );

        // 1b. Reserved FTS5 keywords ("and", "not", "or", "near") support prefix matching & highlight!
        assert.equal(buildFtsQuery("and"), '"and"*');
        const andHits = db.query({ query: "and" }).hits;
        assert.equal(
          andHits.some((h) => h.sessionId === sesReserved),
          true,
        );
        assert.ok(
          andHits[0]?.snippet.includes(`${SEARCH_HIGHLIGHT_OPEN}and${SEARCH_HIGHLIGHT_CLOSE}roid`),
          `expected prefix highlight on android, got: ${andHits[0]?.snippet}`,
        );
        assert.equal(
          db.query({ query: "not" }).hits.some((h) => h.sessionId === sesReserved),
          true,
        );
        assert.equal(
          db.query({ query: "or" }).hits.some((h) => h.sessionId === sesReserved),
          true,
        );

        // 1c. Typo correction still finds `authentication` even with 450 CJK terms in index!
        const typoHits = db.query({ query: "authenitcation" }).hits;
        assert.equal(
          typoHits.some((h) => h.sessionId === sesReserved),
          true,
        );

        // 1d. NUL bytes in query never break trigram!
        assert.doesNotThrow(() => db.query({ query: "work\u0000tree" }));
      } finally {
        db.close();
      }

      // 2. F-P1-83: Downgrade (user_version > 8) MUST throw & preserve unique `search_tool_outputs` intact!
      const dgPath = join(dir, "downgrade.db");
      const dgInit = new SearchIndexDb(dgPath);
      dgInit.indexToolOutput({
        handleId: "hdl_unique_v7",
        sessionId: newId("ses", 9),
        toolName: "shell",
        callId: "c1",
        text: "UNIQUE_HISTORICAL_TOOL_OUTPUT_ONLY_IN_DB",
        createdAt: 1700000000000,
      });
      dgInit.close();
      const bump = new DatabaseSync(dgPath);
      bump.exec("PRAGMA user_version = 9;");
      bump.close();

      assert.throws(() => new SearchIndexDb(dgPath), /newer than supported version 8/);
      const verifyDg = new DatabaseSync(dgPath);
      try {
        const row = verifyDg.prepare("SELECT count(*) AS c FROM search_tool_outputs").get() as { c: number };
        const ver = verifyDg.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(row.c, 1, "downgrade must never wipe unique search_tool_outputs");
        assert.equal(ver.user_version, 9);
      } finally {
        verifyDg.close();
      }

      // 3. F-P1-67: Single corrupt session failing repair stays isolated — healthy sessions remain queryable via querySessionMessages!
      const sesGood = newId("ses", 30);
      const sesBad = newId("ses", 31);
      const trnGood = newId("trn", 30);
      const itmGood = newId("itm", 30);
      const goodSummary = makeSummary(sesGood, null, "Healthy Session");
      const badSummary = makeSummary(sesBad, null, "Corrupt Session");
      const sessionsMock = source([goodSummary, badSummary], (id) =>
        id === sesGood
          ? [
              {
                seq: 1,
                type: "user.message",
                turnId: trnGood,
                createdAt: 1000,
                body: { itemId: itmGood, text: "alpha unique searchable message in healthy session" },
              },
            ]
          : [],
      );
      const origReadPage = sessionsMock.readSearchPage;
      sessionsMock.readSearchPage = (...args) => {
        if (args[0] === sesBad) throw new Error("Simulated corrupt event JSON in sesBad");
        return origReadPage(...args);
      };
      const service = new SearchService(new Context(), {
        dbPath: join(dir, "isolated.db"),
        getSessions: () => sessionsMock,
        getSettings: () => ({
          get: (key) => {
            if (key === "search.modelToolEnabled") return true as never;
            if (key === "search.modelToolDefaultScope") return "all" as never;
            return undefined as never;
          },
        }),
        warn: () => {},
      });
      try {
        const st = await service.scheduleBackfill();
        assert.equal(st.ready, false);
        assert.equal(st.degradedSessions, 1);
        const msgRes = service.querySessionMessages("searchable", {
          getSummary: (id) => (id === sesGood ? goodSummary : undefined),
          getMessageItemId: () => itmGood,
        });
        assert.equal(msgRes.hits.length, 1, "healthy session must remain searchable despite corrupt sibling");
        assert.equal(msgRes.hits[0]?.sessionId, sesGood);

        // 4. F-P1-64: session_search describeTarget enforces forceAsk when effectiveScope==="all" (including via default setting!)
        //    and 0-hit response NEVER suggests escalating to scope="all" or includeToolOutputs=true!
        const searchTool = service
          .createDynamicToolProvider()({ sessionId: sesGood, projectId: null, cwd: dir })
          .find((t) => t.name === "session_search");
        assert.ok(searchTool !== undefined);
        // Default setting is "all", so omitting `scope` STILL triggers forceAsk + readOnly: false!
        const omittedScopeTarget = searchTool.describeTarget?.({ query: "secret" }, dir);
        assert.equal(omittedScopeTarget?.forceAsk, true);
        assert.equal(omittedScopeTarget?.readOnly, false);
        // Explicit scope="project" stays read-only without forceAsk!
        const projectOnlyTarget = searchTool.describeTarget?.({ query: "secret", scope: "project" }, dir);
        assert.equal(projectOnlyTarget?.forceAsk, undefined);
        // Explicit includeToolOutputs=true triggers forceAsk even in project scope!
        const toolOutTarget = searchTool.describeTarget?.(
          { query: "secret", scope: "project", includeToolOutputs: true },
          dir,
        );
        assert.equal(toolOutTarget?.forceAsk, true);
        // 0-hit reply must not suggest escalating parameters!
        const zeroRes = await searchTool.execute(
          { query: "nonexistent_xyz_token", scope: "project" },
          {
            sessionId: sesGood,
            turnId: newId("trn", 99),
            stepId: newId("stp", 1),
            callId: "c1",
            projectId: null,
            cwd: dir,
            workspaceRoot: dir,
            sokamiDataRoot: dir,
            modelSupportsImages: false,
            signal: new AbortController().signal,
            onDelta: () => {},
          },
        );
        const zeroText = zeroRes.content[0]?.type === "text" ? zeroRes.content[0].text : "";
        assert.equal(zeroText.includes("includeToolOutputs"), false);
        assert.equal(zeroText.includes('scope="all"'), false);
      } finally {
        service.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("F-P1-34: isOutputIndexingAvailable gates outputIndexer off when modelToolEnabled is false or disposed", () => {
    const dir = mkdtempSync(join(tmpdir(), "sokami-search-f-p1-34-"));
    try {
      let enabled = true;
      const service = new SearchService(new Context(), {
        dbPath: join(dir, "search-index.db"),
        getSessions: () => undefined,
        getSettings: () =>
          ({
            get: (key: string) => (key === SearchSettingsKey.modelToolEnabled ? enabled : undefined),
          }) as never,
        warn: () => {},
      });
      try {
        const ses = newId("ses", 34);
        assert.equal(service.isOutputIndexingAvailable(ses), true);
        enabled = false;
        assert.equal(service.isOutputIndexingAvailable(ses), false);
        enabled = true;
        assert.equal(service.isOutputIndexingAvailable(ses), true);
      } finally {
        service.dispose();
      }
      assert.equal(service.isOutputIndexingAvailable(), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("F-P2-20: fetchOpenAiEmbeddings truncates oversized emoji inputs without splitting UTF-16 surrogate pairs", async () => {
    let sentInput = "";
    const fakeFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      sentInput = body.input?.[0] ?? "";
      return new Response(
        JSON.stringify({
          data: [{ index: 0, embedding: [0.5, 0.5] }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    // Prefix with "a" so index floor(65536/3) - 1 = 21844 lands on the high surrogate of a 2-unit emoji!
    const emojiInput = `a${"🚀".repeat(20_000)}`;
    const vectors = await fetchOpenAiEmbeddings(
      { baseUrl: "https://example.com/v1", model: "text-embedding-3-small" },
      [emojiInput],
      undefined,
      { fetchImpl: fakeFetch },
    );
    assert.equal(vectors.length, 1);
    assert.equal(sentInput.isWellFormed(), true, "truncated embedding input must not leave a lone surrogate");
    assert.ok(sentInput.length > 0 && sentInput.length <= Math.floor((64 * 1024) / 3));
  });
});
