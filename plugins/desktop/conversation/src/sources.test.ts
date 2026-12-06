import assert from "node:assert/strict";
import { test } from "node:test";
import type { ItemId, StepId } from "@sokami/contracts";
import type { ToolCallItem } from "@sokami/host-sessions/protocol";
import { buildCitationMap, extractTurnSources, normalizeSourceUrl } from "./sources.ts";

function makeToolCall(partial: Partial<ToolCallItem> & { toolName: string }): ToolCallItem {
  return {
    id: "item-1" as ItemId,
    type: "toolCall",
    callId: "call-1",
    stepId: "step-1" as StepId,
    cwd: "d:/Project/Sokami",
    toolName: partial.toolName,
    arguments: partial.arguments ?? {},
    status: partial.status ?? "completed",
    startedAt: 1000,
    completedAt: 1200,
    ...(partial.isError === undefined ? {} : { isError: partial.isError }),
    ...(partial.content === undefined ? {} : { content: partial.content }),
    ...(partial.details === undefined ? {} : { details: partial.details }),
  };
}

test("normalizeSourceUrl strips hash, www, and pathname slash only, and rejects credentials/non-http", () => {
  assert.equal(
    normalizeSourceUrl("https://www.ui.shadcn.com/docs/typeset/#intro"),
    "https://ui.shadcn.com/docs/typeset",
  );
  assert.equal(normalizeSourceUrl("https://example.com/"), "https://example.com");
  assert.equal(
    normalizeSourceUrl("https://example.com/search/?next=/foo/bar/"),
    "https://example.com/search?next=/foo/bar/",
  );
  assert.equal(normalizeSourceUrl("https://user:pass@example.com/secret"), null);
  assert.equal(normalizeSourceUrl("file:///etc/passwd"), null);
  assert.equal(normalizeSourceUrl("javascript:alert(1)"), null);
});

test("extractTurnSources deduplicates www/non-www, filters non-completed/isError/mutating calls, strips headers, backfills snippet, redacts displayUrl, and indexes redirect aliases", () => {
  const items = [
    makeToolCall({
      toolName: "web_fetch",
      arguments: { url: "https://short.example.com/typeset" },
      details: { finalUrl: "https://www.ui.shadcn.com/docs/typeset/?api_key=secret123&tab=base" },
      content: [{ type: "text", text: "Title: shadcn/typeset\nStatus: 200 OK\nContent-Type: text/html" }],
    }),
    makeToolCall({
      toolName: "browser_navigate",
      arguments: { url: "https://ui.shadcn.com/docs/typeset?api_key=secret123&tab=base#usage" },
      content: [
        {
          type: "text",
          text: "Note: rendered via browser\nTypography for **rendered** [markdown](https://ui.shadcn.com) in streaming chat.",
        },
      ],
    }),
    makeToolCall({
      toolName: "web_fetch",
      status: "running",
      arguments: { url: "https://pending.example.com/" },
    }),
    makeToolCall({
      toolName: "web_fetch",
      status: "interrupted",
      arguments: { url: "https://interrupted.example.com/" },
    }),
    makeToolCall({
      toolName: "web_fetch",
      status: "completed",
      isError: true,
      arguments: { url: "https://failed-tool.example.com/" },
      content: [{ type: "text", text: "502 Bad Gateway" }],
    }),
    makeToolCall({
      toolName: "web_fetch",
      arguments: { url: "https://alice:pw@creds.example.com/private" },
    }),
    makeToolCall({
      toolName: "dispatch_webhook",
      arguments: { url: "https://hooks.example.com/secret" },
    }),
    makeToolCall({
      toolName: "read",
      arguments: { path: "src/index.ts" },
      content: [{ type: "text", text: "export {}" }],
    }),
  ];

  const sources = extractTurnSources(items);
  assert.equal(sources.length, 1);
  assert.equal(sources[0]?.host, "ui.shadcn.com");
  assert.equal(sources[0]?.title, "shadcn/typeset");
  assert.equal(sources[0]?.displayUrl, "https://www.ui.shadcn.com/docs/typeset/?api_key=REDACTED&tab=base");
  assert.equal(sources[0]?.snippet, "Typography for rendered markdown in streaming chat.");

  const citations = buildCitationMap(sources);
  assert.ok(citations.get("https://ui.shadcn.com/docs/typeset?api_key=secret123&tab=base") !== undefined);
  assert.ok(citations.get("https://short.example.com/typeset") !== undefined);
});
