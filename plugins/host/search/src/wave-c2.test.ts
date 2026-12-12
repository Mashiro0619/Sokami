// Unit tests for Wave C2: Porter+Trigram+Typo FTS5, code-fence-aware chunking/snippets,
// statistical shape digest, lossless tool-output FTS5 + Lost-Bet breaker, post-compaction MMR recall,
// and hybrid FTS5 + Float32 vector weighted RRF memory search.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newId } from "@sokami/contracts";
import { cosineSimilarity, fuseWeightedRrf } from "./embeddings.ts";
import { SearchIndexDb } from "./index-db.ts";
import {
  balanceMarkdownFences,
  buildStatisticalShapeDigest,
  chunkMarkdownDocument,
  extractIndentLineUnits,
  levenshteinDistance,
  selectMmrUnits,
} from "./text.ts";

describe("Wave C2 search, tool-output FTS5, MMR recall & hybrid memory", () => {
  it("supports Porter stemming, Trigram mid-word recall, and fts5vocab Levenshtein typo fallback", () => {
    const db = new SearchIndexDb(":memory:");
    try {
      const ses = newId("ses");
      db.upsertDocument({
        sessionId: ses,
        projectId: null,
        seq: 1,
        turnId: null,
        kind: "assistant",
        title: "Architecture",
        content: "We configured the myWorktreePoolManager with deterministic configuration validation.",
        createdAt: 1000,
      });

      // Porter stemming: "configuring" matches "configured"
      const stem = db.query({ query: "configuring" });
      assert.equal(stem.hits.length, 1);

      // Trigram mid-word recall: "WorktreePool" inside camelCase identifier "myWorktreePoolManager"
      const tri = db.query({ query: "WorktreePool" });
      assert.equal(tri.hits.length, 1);

      // fts5vocab Levenshtein typo fallback (distance 1 against Porter stem `determinist`): "deterministc" -> "deterministic"
      const typo = db.query({ query: "deterministc" });
      assert.equal(typo.hits.length, 1);
      assert.equal(levenshteinDistance("deterministc", "determinist", 2), 1);
    } finally {
      db.close();
    }
  });

  it("balances unclosed Markdown fences and chunks oversized fenced blocks safely", () => {
    assert.equal(balanceMarkdownFences("```ts\nconst x = 1;"), "```ts\nconst x = 1;\n```");
    assert.equal(balanceMarkdownFences("```ts\nconst x = 1;\n```"), "```ts\nconst x = 1;\n```");

    const bigCode = Array.from({ length: 40 }, (_, i) => `console.log("line-${i}-payload-abcdef0123456789");`).join(
      "\n",
    );
    const doc = `# Guide\n\n## Setup\n\n\`\`\`ts\n${bigCode}\n\`\`\`\n`;
    const chunks = chunkMarkdownDocument(doc, { maxBytes: 512 });
    assert.ok(chunks.length >= 3);
    for (const ch of chunks) {
      if (ch.body.includes("console.log")) {
        assert.equal(ch.title, "Guide > Setup");
        assert.ok(ch.body.startsWith("```ts\n"));
        assert.ok(ch.body.endsWith("\n```"));
      }
    }
  });

  it("produces statistical shape digests for skewed JSON arrays and Drain-clustered logs", () => {
    const jsonRows = Array.from({ length: 25 }, (_, i) => ({
      id: i,
      status: i === 17 ? "FAILED" : "OK",
      service: "worker",
    }));
    const jsonDigest = buildStatisticalShapeDigest(JSON.stringify(jsonRows), 512);
    assert.ok(jsonDigest !== null);
    assert.match(jsonDigest, /25 objects/);
    assert.match(jsonDigest, /1 rare/);
    assert.match(jsonDigest, /FAILED/);

    const logLines = Array.from({ length: 24 }, (_, i) =>
      i === 19 ? "ERROR fatal database deadlock on shard 9" : `INFO processed request ${1000 + i} in ${12 + i}ms`,
    ).join("\n");
    const logDigest = buildStatisticalShapeDigest(logLines, 512);
    assert.ok(logDigest !== null);
    assert.match(logDigest, /24 lines, 1 rare:/);
    assert.match(logDigest, /deadlock/);
  });

  it("indexes tool outputs into FTS5 chunks, supports ordered read + Lost-Bet breaker, and packs post-compaction MMR recall", () => {
    const db = new SearchIndexDb(":memory:");
    try {
      const ses = newId("ses");
      const longBody = [
        "root:",
        "  auth:",
        "    jwtIssuer: https://auth.sokami.dev",
        "    tokenTtlSeconds: 3600",
        "  database:",
        "    sqliteJournalMode: WAL",
        "    sqliteBusyTimeout: 5000",
        ...Array.from({ length: 80 }, (_, i) => `  noise_${i}: value_${i}_padding_text`),
      ].join("\n");

      const indexed = db.indexToolOutput({
        handleId: "out_call_1",
        sessionId: ses,
        toolName: "shell",
        callId: "call_1",
        text: longBody,
        createdAt: 1000,
      });
      assert.ok(indexed.chunkCount >= 1);
      assert.ok(indexed.unitCount >= 10);

      // Search specific handle
      const found = db.searchToolOutput({ sessionId: ses, handleId: "out_call_1", query: "jwtIssuer" });
      assert.equal(found.mode, "search");
      assert.ok(found.matches.length >= 1);
      assert.match(found.matches[0]?.text ?? "", /auth\.sokami\.dev/);

      // Ordered read covering >= 50% triggers Lost-Bet breaker for (ses, "shell")
      assert.equal(db.hasLostBet(ses, "shell"), false);
      const ordered = db.searchToolOutput({ sessionId: ses, handleId: "out_call_1", query: "" });
      assert.equal(ordered.mode, "ordered_read");
      assert.equal(ordered.lostBetTriggered, true);
      assert.equal(db.hasLostBet(ses, "shell"), true);

      // Compaction clears Lost-Bet marks
      db.clearSessionLostBets(ses);
      assert.equal(db.hasLostBet(ses, "shell"), false);

      // Post-compaction MMR push recall retrieves pre-compaction indent-aware line units within 2048 B
      const seen = new Set<string>();
      const recall = db.recallPreCompactionUnits({
        sessionId: ses,
        query: "What was the jwtIssuer and sqliteJournalMode setting?",
        beforeTimestamp: 2000,
        budgetBytes: 2048,
        seenKeys: seen,
      });
      assert.ok(recall !== null);
      assert.match(recall, /<indexed_tool_recall>/);
      assert.match(recall, /jwtIssuer/);
      assert.ok(Buffer.byteLength(recall, "utf8") <= 2048);

      // Second call with same seen set deduplicates already-recalled units
      const second = db.recallPreCompactionUnits({
        sessionId: ses,
        query: "jwtIssuer",
        beforeTimestamp: 2000,
        budgetBytes: 2048,
        seenKeys: seen,
      });
      assert.ok(second === null || !second.includes("jwtIssuer: https://auth.sokami.dev"));

      // Unit helpers sanity
      const units = extractIndentLineUnits("a:\n  b:\n    c: 1");
      assert.equal(units[2]?.body, "a:\n  b:\n    c: 1");
      const mmr = selectMmrUnits(
        [
          { id: "1", text: "alpha beta gamma ".repeat(4), score: 10 },
          { id: "2", text: "alpha beta gamma ".repeat(4), score: 9.8 },
          { id: "3", text: "delta epsilon zeta ".repeat(4), score: 9.0 },
        ],
        { budgetBytes: 160, lambda: 0.7 },
      );
      assert.deepEqual(
        mmr.map((m) => m.id),
        ["1", "3"],
      );
    } finally {
      db.close();
    }
  });

  it("indexes Markdown memories and ranks hybrid FTS5 + Float32 vector cosine hits via weighted RRF", () => {
    const db = new SearchIndexDb(":memory:");
    try {
      const prj = newId("prj");
      const id1 = db.upsertMemoryDocument({
        scope: "global",
        projectId: null,
        slug: "windows-paths",
        name: "Windows Cache Rule",
        description: "Keep all build caches on F drive",
        type: "feedback",
        body: "Always route pnpm and gradle caches to F:\\work\\sokami.",
        contentHash: "h1",
        updatedAt: 1000,
      });
      const id2 = db.upsertMemoryDocument({
        scope: "project",
        projectId: prj,
        slug: "release-signing",
        name: "Ed25519 Release Signatures",
        description: "Verify offline signature before auto-update",
        type: "project",
        body: "Desktop updater validates latest.yml Ed25519 signature.",
        contentHash: "h2",
        updatedAt: 2000,
      });

      const space = "remote-openai:test";
      const missing = (scope: "global" | "project" | "all", projectId: typeof prj | null) =>
        db.listMemoriesMissingEmbeddings(space, { scope, projectId }).map((row) => row.memId);
      assert.deepEqual(missing("project", prj), [id2]);
      assert.deepEqual(missing("project", null), []);
      assert.deepEqual(missing("project", newId("prj")), []);
      assert.deepEqual(missing("global", prj), [id1]);
      assert.deepEqual(missing("all", newId("prj")), [id1]);
      assert.deepEqual(missing("all", null), [id1]);
      assert.deepEqual(missing("all", prj), [id1, id2]);
      db.upsertMemoryEmbedding(id1, space, "h1", new Float32Array([0.1, 0.9, 0.0]));
      db.upsertMemoryEmbedding(id2, space, "h2", new Float32Array([0.95, 0.05, 0.0]));

      // Pure FTS5 query
      const ftsHits = db.queryMemories({ query: "gradle caches", scope: "all", projectId: prj });
      assert.equal(ftsHits.length, 1);
      assert.equal(ftsHits[0]?.slug, "windows-paths");
      assert.equal(ftsHits[0]?.matchSource, "fts");

      // Hybrid query: vector strongly aligns with id2 ("cryptographic verification" not literally in text!)
      const hybridHits = db.queryMemories({
        query: "cryptographic verification",
        scope: "all",
        projectId: prj,
        queryVector: new Float32Array([1.0, 0.0, 0.0]),
        vectorSpace: space,
      });
      assert.ok(hybridHits.length >= 1);
      assert.equal(hybridHits[0]?.slug, "release-signing");
      assert.equal(hybridHits[0]?.matchSource, "hybrid");

      // Weighted RRF + cosine sanity (item in BOTH lists outranks single-list item; higher weight wins ties)
      assert.ok(Math.abs(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0])) - 1) < 1e-6);
      const fusedOverlap = fuseWeightedRrf([
        { weight: 2.0, ids: ["a", "b"] },
        { weight: 1.0, ids: ["b", "c"] },
      ]);
      assert.equal(fusedOverlap[0]?.id, "b");
      const fusedWeight = fuseWeightedRrf([
        { weight: 2.0, ids: ["a"] },
        { weight: 1.0, ids: ["b"] },
      ]);
      assert.equal(fusedWeight[0]?.id, "a");

      // Updating a memory document with a new contentHash MUST invalidate stale vector embeddings.
      db.upsertMemoryDocument({
        scope: "project",
        projectId: prj,
        slug: "release-signing",
        name: "Ed25519 Release Signatures v2",
        description: "Updated body without embedding yet",
        type: "project",
        body: "Brand new unrelated content.",
        contentHash: "h2-v2",
        updatedAt: 3000,
      });
      const afterUpdate = db.queryMemories({
        query: "cryptographic verification",
        scope: "all",
        projectId: prj,
        queryVector: new Float32Array([1.0, 0.0, 0.0]),
        vectorSpace: space,
      });
      assert.equal(
        afterUpdate.some((h) => h.slug === "release-signing"),
        false,
      );

      // Pruning removed slugs drops deleted files from search_memories_raw & FTS5.
      const pruned = db.pruneMemoryScope("global", null, new Set());
      assert.equal(pruned, 1);
      assert.equal(db.queryMemories({ query: "gradle caches", scope: "global" }).length, 0);
    } finally {
      db.close();
    }
  });

  it("keeps contentless search_docs_trigram intact across repeated session renames and handle replacements", () => {
    const db = new SearchIndexDb(":memory:");
    try {
      const ses = newId("ses");
      db.upsertDocument({
        sessionId: ses,
        projectId: null,
        seq: 1,
        turnId: null,
        kind: "user",
        title: "OldAlphaTitle",
        content: "hello body message",
        createdAt: 1000,
      });
      db.ensureSessionTitle(ses, null, "OldAlphaTitle", 1000);
      db.updateSessionTitle(ses, null, "NewBetaTitle", 2000);
      db.updateSessionTitle(ses, null, "FinalGammaTitle", 3000);

      // Old titles must not match; new title must match cleanly via trigram and Porter.
      assert.equal(db.query({ query: "OldAlpha" }).hits.length, 0);
      assert.equal(db.query({ query: "NewBeta" }).hits.length, 0);
      const hit = db.query({ query: "FinalGamma" });
      assert.equal(hit.hits.length, 1);
      assert.equal(hit.hits[0]?.sessionTitle, "FinalGammaTitle");

      // Replacing an indexed tool output handle must NOT accumulate duplicate chunks.
      db.indexToolOutput({
        handleId: "out_dup",
        sessionId: ses,
        toolName: "shell",
        callId: "c1",
        text: "alpha_unique_token_one",
        createdAt: 1000,
      });
      db.indexToolOutput({
        handleId: "out_dup",
        sessionId: ses,
        toolName: "shell",
        callId: "c1",
        text: "beta_unique_token_two",
        createdAt: 2000,
      });
      assert.equal(
        db.searchToolOutput({ sessionId: ses, handleId: "out_dup", query: "alpha_unique_token_one" }).mode,
        "ordered_read",
      );
      const found = db.searchToolOutput({ sessionId: ses, handleId: "out_dup", query: "beta_unique_token_two" });
      assert.equal(found.mode, "search");
      assert.equal(found.matches.length, 1);
    } finally {
      db.close();
    }
  });
});
