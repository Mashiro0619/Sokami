import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ItemId, ModelId, ModelProviderId, StepId, TurnId } from "@sokami/contracts";
import type { AssistantMessageItem, SessionContent, ToolCallItem, Turn } from "@sokami/host-sessions/protocol";
import katex from "katex";
import { renderSafeMarkdown } from "./markdown.ts";
import {
  applyItemDelta,
  applyItemUpsert,
  applySessionRewound,
  applyTurnCompleted,
  applyTurnStarted,
} from "./session-reducer.ts";

const TURN_1 = "trn_01000000000000000000000001" as TurnId;
const ITEM_A = "itm_01000000000000000000000001" as ItemId;
const ITEM_T = "itm_01000000000000000000000002" as ItemId;

function makeAssistant(): AssistantMessageItem {
  return {
    type: "assistantMessage",
    id: ITEM_A,
    stepId: "stp_01000000000000000000000001" as StepId,
    startedAt: 1,
    request: {
      provider: { id: "mpr_01000000000000000000000001" as ModelProviderId, name: "P", baseUrl: "https://x" },
      model: { id: "mdl_01000000000000000000000001" as ModelId, modelId: "m", name: "M" },
      reasoning: "off",
    },
    blocks: [],
  };
}

describe("apps/web session-reducer", () => {
  it("ignores stale seq events, strips retrying on content delta, and guards bounds & surrogates", () => {
    const runningTurn: Turn = { id: TURN_1, status: "running", startedAt: 1 };
    const doneTurn: Turn = { id: TURN_1, status: "completed", startedAt: 1, completedAt: 2 };
    let state: SessionContent = { seq: 5, turns: [] };

    // Stale seq <= 5 ignored
    assert.equal(applyTurnStarted(state, 5, runningTurn), state);

    state = applyTurnStarted(state, 6, runningTurn);
    state = applyItemUpsert(state, 7, TURN_1, makeAssistant());
    state = applyItemDelta(state, TURN_1, ITEM_A, {
      type: "retrying",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 1000,
      retryAt: 2000,
      errorCode: "model.network",
    });
    const retryingItem = state.turns[0]?.items[0] as AssistantMessageItem;
    assert.equal(retryingItem.retrying?.attempt, 1);

    // Content delta clears retrying badge
    state = applyItemDelta(state, TURN_1, ITEM_A, { type: "text.delta", index: 0, text: "hello" });
    const afterDelta = state.turns[0]?.items[0] as AssistantMessageItem;
    assert.equal(afterDelta.retrying, undefined);
    assert.deepEqual(afterDelta.blocks[0], { type: "text", text: "hello" });

    // No-op toolcall.delta preserves exact object identity (zero render churn)
    assert.equal(applyItemDelta(state, TURN_1, ITEM_A, { type: "toolcall.delta", index: 0, delta: "{}" }), state);

    // Out-of-bounds delta index rejected safely
    assert.equal(applyItemDelta(state, TURN_1, ITEM_A, { type: "text.delta", index: -1, text: "bad" }), state);
    assert.equal(applyItemDelta(state, TURN_1, ITEM_A, { type: "text.delta", index: 99999, text: "bad" }), state);

    // Tool delta tail trimming never strands a lone low surrogate
    const tool: ToolCallItem = {
      type: "toolCall",
      id: ITEM_T,
      stepId: "stp_01000000000000000000000001" as StepId,
      callId: "c1",
      toolName: "shell",
      arguments: {},
      cwd: "/",
      status: "running",
      startedAt: 1,
    };
    state = applyItemUpsert(state, 8, TURN_1, tool);
    const bigEmoji = `a${"😀".repeat(9000)}`;
    state = applyItemDelta(state, TURN_1, ITEM_T, { type: "tool.delta", text: bigEmoji });
    const toolAfter = state.turns[0]?.items[1] as ToolCallItem | undefined;
    const preview = toolAfter?.outputPreview ?? "";
    const firstCode = preview.charCodeAt(0);
    assert.equal(firstCode >= 0xdc00 && firstCode <= 0xdfff, false);

    // Stale turn/started after turn/completed does not revert status
    state = applyTurnCompleted(state, 9, doneTurn);
    assert.equal(applyTurnStarted(state, 8, runningTurn).turns[0]?.turn.status, "completed");

    // Rewind drops removed turn only when seq advances
    assert.equal(applySessionRewound(state, 9, [TURN_1]).turns.length, 1);
    assert.equal(applySessionRewound(state, 10, [TURN_1]).turns.length, 0);
  });
});

describe("apps/web markdown safety regressions", () => {
  it("requests math only for recognized non-code spans and keeps both render paths safe", () => {
    for (const source of ["no markup", "price $19.99$", "`$x$`", "~~~js\nconst f = '$x$'\n~~~", "\\$escaped$"]) {
      assert.equal(renderSafeMarkdown(source, "Copy").hasMath, false, source);
    }
    for (const source of ["before $x$ after", "$$x^2$$"]) {
      assert.equal(renderSafeMarkdown(source, "Copy").hasMath, true);
      assert.equal(renderSafeMarkdown(source, "Copy", katex).hasMath, true);
    }
  });
  it("resists $`-pattern expansion bombs, self-referential placeholders, literal @@SWCODE@@, and lone surrogates", () => {
    // 1. `$`` inside 20 KaTeX display blocks (previously expanded to >158 MB via replaceAll string patterns!)
    const dollarBomb = Array.from({ length: 20 }, () => "$$\\$`\n\\$`$$").join("\n\n");
    const renderedBomb = renderSafeMarkdown(dollarBomb, "Copy", katex).html;
    assert.ok(renderedBomb.length < 200_000, `Expected linear output, got ${renderedBomb.length} chars`);

    // 2. Self-referential literal placeholder names stay literal without exponential expansion
    const tokenSpam = Array.from({ length: 14 }, (_, i) => `$\\text{SWMATHTOKEN${i + 1}END}$`).join(" ");
    const renderedSpam = renderSafeMarkdown(tokenSpam, "Copy", katex).html;
    assert.ok(renderedSpam.length < 200_000);

    // 3. Literal @@SWCODE99@@ is preserved instead of silently deleted
    const literalCode = renderSafeMarkdown("keep @@SWCODE99@@ verbatim", "Copy", katex).html;
    assert.ok(literalCode.includes("@@SWCODE99@@"));

    // 4. Lone UTF-16 surrogate in fenced code block does not throw URIError
    const surrogateMd = "```txt\nbad \uD800 surrogate\n```";
    const renderedSurrogate = renderSafeMarkdown(surrogateMd, "Copy", katex).html;
    assert.ok(renderedSurrogate.includes("data-copy-btn"));
  });
});
