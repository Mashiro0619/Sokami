// Reference providers and session search. The workspace plugin tests the shared filename index.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { ReferenceService } from "./index.ts";
import { scoreTextMatch } from "./indexer.ts";

test("Title search does not split paths", () => {
  assert.ok(scoreTextMatch("Fix CI/CD pipeline", "ci/cd") > 0);
});

test("ReferenceService.listExternal runs providers concurrently with timeout, error isolation, dedup, fair empty-query quota, and description scoring", async () => {
  const ctx = new Context();
  const service = new ReferenceService(ctx, { externalTimeoutMs: 60 });

  let hungAborted = false;
  const disposeHung = service.registerExternalProvider(
    ({ signal }) =>
      new Promise((resolve) => {
        signal?.addEventListener("abort", () => {
          hungAborted = true;
        });
        const t = setTimeout(() => resolve([{ kind: "mcp_resource", token: "hung://1", label: "Hung" }]), 5000);
        t.unref?.();
      }),
  );
  const disposeThrow = service.registerExternalProvider(() => {
    throw new Error("boom");
  });
  const disposeA = service.registerExternalProvider(async () => [
    { kind: "mcp_resource", token: "mcp://dup", label: "Dup A", description: "shared uri", badge: "srvA" },
    { kind: "mcp_resource", token: "mcp://a1", label: "Alpha 1", description: "billing metrics", badge: "stripe" },
    { kind: "mcp_resource", token: "mcp://a2", label: "Alpha 2", description: "orders", badge: "stripe" },
  ]);
  const disposeB = service.registerExternalProvider(async () => [
    { kind: "mcp_resource", token: "mcp://dup", label: "Dup B Exact", description: "shared uri", badge: "srvB" },
    { kind: "mcp_resource", token: "mcp://b1", label: "Beta 1", description: "database schema", badge: "postgres" },
  ]);

  try {
    // 1. Timeout + error isolation + fair round-robin + token deduplication on empty query!
    const started = performance.now();
    const emptyRes = await service.listExternal({ query: "", limit: 4 });
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, `expected timeout isolation (<1000ms), got ${elapsed}ms`);
    assert.equal(hungAborted, true);
    const tokens = emptyRes.map((e) => e.token);
    assert.equal(new Set(tokens).size, tokens.length); // Zero duplicates!
    assert.ok(tokens.includes("mcp://b1"), "second provider must not be starved by first provider");

    // 2. Description & badge scoring works and deduplicates by token keeping best match.
    const descMatch = await service.listExternal({ query: "billing", limit: 10 });
    assert.deepEqual(
      descMatch.map((e) => e.token),
      ["mcp://a1"],
    );
    const badgeMatch = await service.listExternal({ query: "postgres", limit: 10 });
    assert.deepEqual(
      badgeMatch.map((e) => e.token),
      ["mcp://b1"],
    );

    // 3. Disposal cleanly unregisters provider.
    disposeB();
    const afterDispose = await service.listExternal({ query: "postgres", limit: 10 });
    assert.equal(afterDispose.length, 0);
  } finally {
    disposeHung();
    disposeThrow();
    disposeA();
    disposeB();
  }
});
