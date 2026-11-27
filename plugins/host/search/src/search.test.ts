import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId, type ProjectId, type SessionId, type TurnId } from "@sokami/contracts";
import type { SessionEvent } from "@sokami/host-sessions";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { SearchIndexDb } from "./index-db.ts";
import { SEARCH_HIGHLIGHT_CLOSE, SEARCH_HIGHLIGHT_OPEN } from "./protocol.ts";
import { SearchService } from "./service.ts";
import { buildCjkBigrams, buildFtsQuery, buildHighlightedSnippet, capToolOutputForIndex } from "./text.ts";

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

describe("host-search", () => {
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
        getSessions: () => ({
          list: () => [summary1, summary2],
          getEvents: (id) => (id === ses1 ? events1 : events2),
        }),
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
        assert.equal(toolsOn.length, 1);
        const searchTool = toolsOn[0];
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
        getSessions: () => ({
          list: () => [summaryA, summaryU, summaryUnordered],
          getSummary: (id) =>
            id === sesA ? summaryA : id === sesUnscoped ? summaryU : id === sesUnordered ? summaryUnordered : undefined,
          getEvents: (id) => eventsBySession.get(id) ?? [],
        }),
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
});
