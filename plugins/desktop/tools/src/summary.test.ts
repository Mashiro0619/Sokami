import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { ToolCallItem } from "@sokami/host-sessions/protocol";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import {
  extractGuardianReview,
  extractShellCommand,
  formatCompactTokens,
  formatExactTokens,
  formatGuardianUsageDetail,
  parseWaitAgentsResult,
  summarizeToolCall,
} from "./summary.ts";

const t = (key: string, params?: Record<string, string | number>): string => {
  const raw = (zhCN as Record<string, string>)[key] ?? key;
  if (params === undefined) return raw;
  return raw.replace(/\{(\w+)\}/g, (_, k: string) => String(params[k] ?? ""));
};

function makeToolItem(toolName: string, change: Partial<ToolCallItem> = {}): ToolCallItem {
  return {
    type: "toolCall",
    id: newId("itm"),
    stepId: newId("stp"),
    callId: "call_1",
    toolName,
    arguments: {},
    cwd: ".",
    status: "completed",
    startedAt: 1000,
    completedAt: 2000,
    ...change,
  };
}

it("inflects grep matches and distinct files independently, including zero and the single-file case", () => {
  const en: Translate = (key, params) => {
    const message = enUS[key as keyof typeof enUS];
    assert.ok(message);
    const raw = typeof message === "string" ? message : params?.count === 1 ? message.one : message.other;
    assert.ok(raw);
    return raw.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name]));
  };
  const grep = (matchCount: number, fileCount: number) =>
    makeToolItem("grep", { details: { pattern: "x", matchCount, fileCount } });
  assert.equal(summarizeToolCall(grep(0, 0), en), "Search “x” · 0 hits (0 files)");
  assert.equal(summarizeToolCall(grep(1, 1), en), "Search “x” · 1 hit (1 file)");
  assert.equal(summarizeToolCall(grep(160, 1), en), "Search “x” · 160 hits (1 file)");
  assert.equal(summarizeToolCall(grep(3, 2), en), "Search “x” · 3 hits (2 files)");
  assert.equal(summarizeToolCall(grep(1, 1), t), "检索 “x” · 1 处命中（1 个文件）");
  assert.equal(
    summarizeToolCall(makeToolItem("read", { details: { path: "x", offset: 7, endLine: 7 } }), en),
    "Read x · line 7",
  );
});

describe("desktop-tools subagent summaries & wait_agents parsing", () => {
  it("formats human-readable Codex-style Chinese summaries for all subagent collaboration tools", () => {
    assert.equal(
      summarizeToolCall(
        makeToolItem("spawn_agent", { details: { role: "coder", agentSessionId: "ses_1" } }),
        t as never,
      ),
      "coder 开始工作",
    );
    assert.equal(
      summarizeToolCall(makeToolItem("spawn_agent", { status: "running", arguments: { role: "tester" } }), t as never),
      "正在启动 tester…",
    );
    assert.equal(
      summarizeToolCall(
        makeToolItem("send_agent_message", { details: { role: "coder", agentSessionId: "ses_1" } }),
        t as never,
      ),
      "已向 coder 发送消息",
    );
    assert.equal(
      summarizeToolCall(
        makeToolItem("wait_agents", { status: "running", arguments: { timeoutSeconds: 180 } }),
        t as never,
      ),
      "正在等待子 Agent…",
    );
    assert.equal(
      summarizeToolCall(makeToolItem("wait_agents", { details: { steered: true, agents: [] } }), t as never),
      "已因立即发送暂停等待",
    );
    assert.equal(
      summarizeToolCall(makeToolItem("stop_agent", { details: { role: "coder" } }), t as never),
      "已停止 coder",
    );
    assert.equal(
      summarizeToolCall(makeToolItem("list_agents", { details: { count: 2 } }), t as never),
      "已查看子 Agent 状态（2 个）",
    );
  });

  it("parses wait_agents from structured details and falls back cleanly to legacy JSON content", () => {
    const fromDetails = parseWaitAgentsResult(
      makeToolItem("wait_agents", {
        details: {
          timedOut: false,
          aborted: false,
          steered: true,
          agents: [{ agentSessionId: "ses_a", role: "coder", status: "running", branch: "sokami/wt-1" }],
        },
      }),
    );
    assert.equal(fromDetails.steered, true);
    assert.equal(fromDetails.agents.length, 1);
    assert.equal(fromDetails.agents[0]?.role, "coder");
    assert.equal(fromDetails.agents[0]?.branch, "sokami/wt-1");

    const fromLegacyJson = parseWaitAgentsResult(
      makeToolItem("wait_agents", {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              timedOut: false,
              aborted: false,
              agents: [
                { agentSessionId: "ses_b", role: "tester", status: "completed", summary: "All 12 tests passed." },
              ],
            }),
          },
        ],
      }),
    );
    assert.equal(fromLegacyJson.steered, false);
    assert.equal(fromLegacyJson.agents.length, 1);
    assert.equal(fromLegacyJson.agents[0]?.status, "completed");
    assert.equal(fromLegacyJson.agents[0]?.summary, "All 12 tests passed.");
  });

  it("extracts full shell commands without truncation while clipping the compact header summary", () => {
    const longCommand =
      "cd F:\\harness-test; node --test test/cli.test.js test/cli-json.test.js test/stats.test.js test/extra-long-suite-name.test.js --reporter=spec";
    const shellItem = makeToolItem("shell", {
      status: "denied",
      arguments: { command: longCommand },
    });
    assert.equal(extractShellCommand(shellItem), longCommand);
    const header = summarizeToolCall(shellItem, t as never);
    assert.ok(header.startsWith("运行 "));
    assert.ok(header.endsWith("…"));
    assert.equal(extractShellCommand(makeToolItem("read", { arguments: { path: "README.md" } })), null);
    assert.equal(extractShellCommand(makeToolItem("shell", { arguments: { command: "   " } })), null);
  });

  it("extracts persisted Guardian auto-review verdicts for approved, denied, and manual-fallback tool items", () => {
    const approved = extractGuardianReview(
      makeToolItem("shell", {
        details: {
          guardian: {
            verdict: "approved",
            riskLevel: "low",
            userAuthorization: "high",
            rationale: "User explicitly asked to run tests.",
          },
        },
      }),
    );
    assert.deepEqual(approved, {
      verdict: "approved",
      riskLevel: "low",
      userAuthorization: "high",
      rationale: "User explicitly asked to run tests.",
      circuitTripped: false,
    });

    const denied = extractGuardianReview(
      makeToolItem("shell", {
        status: "denied",
        details: {
          guardian: {
            verdict: "denied",
            riskLevel: "critical",
            userAuthorization: "unknown",
            rationale: "Destructive command blocked.",
            circuitTripped: true,
          },
        },
      }),
    );
    assert.deepEqual(denied, {
      verdict: "denied",
      riskLevel: "critical",
      userAuthorization: "unknown",
      rationale: "Destructive command blocked.",
      circuitTripped: true,
    });

    const fallback = extractGuardianReview(
      makeToolItem("shell", {
        details: {
          guardian: {
            verdict: "fallback",
            riskLevel: "high",
            userAuthorization: "low",
            rationale: "Needs user confirmation.",
            manualDecision: "allow",
          },
        },
      }),
    );
    assert.deepEqual(fallback, {
      verdict: "fallback",
      riskLevel: "high",
      userAuthorization: "low",
      rationale: "Needs user confirmation.",
      circuitTripped: false,
      manualDecision: "allow",
    });

    assert.equal(extractGuardianReview(makeToolItem("shell")), null);
    assert.equal(extractGuardianReview(makeToolItem("shell", { details: { guardian: { verdict: "bogus" } } })), null);
    // Cancelled Guardian telemetry without verdict should not produce a review badge.
    assert.equal(
      extractGuardianReview(
        makeToolItem("shell", {
          status: "interrupted",
          details: { guardian: { modelName: "Guardian", usage: { inputTokens: 100, outputTokens: 10 } } },
        }),
      ),
      null,
    );
  });

  it("extracts Guardian modelName and token usage without double-counting reasoningTokens", () => {
    const reviewed = extractGuardianReview(
      makeToolItem("shell", {
        details: {
          guardian: {
            verdict: "approved",
            riskLevel: "low",
            userAuthorization: "high",
            rationale: "Safe workspace build.",
            modelName: "deepseek-v4.1-flash",
            usage: {
              inputTokens: 320,
              outputTokens: 80,
              cacheReadTokens: 1_200,
              cacheWriteTokens: 50,
              reasoningTokens: 30,
            },
          },
        },
      }),
    );
    assert.ok(reviewed !== null);
    assert.equal(reviewed.modelName, "deepseek-v4.1-flash");
    assert.deepEqual(reviewed.usage, {
      inputTokens: 320,
      outputTokens: 80,
      cacheReadTokens: 1_200,
      cacheWriteTokens: 50,
      reasoningTokens: 30,
      totalTokens: 1_650,
    });
    assert.equal(formatCompactTokens(1_650), "1.7K");
    assert.equal(formatExactTokens(1_650), "1,650");
    if (reviewed.usage !== undefined) {
      assert.equal(
        formatGuardianUsageDetail(reviewed.usage, t as never),
        "输入 320 · 缓存读取 1,200 · 缓存写入 50 · 输出 80",
      );
    }

    // Zero or malformed usage is omitted cleanly.
    const noUsage = extractGuardianReview(
      makeToolItem("shell", {
        details: {
          guardian: {
            verdict: "approved",
            riskLevel: "low",
            userAuthorization: "high",
            rationale: "Safe.",
            usage: { inputTokens: 0, outputTokens: -10 },
          },
        },
      }),
    );
    assert.ok(noUsage !== null);
    assert.equal(noUsage.usage, undefined);
  });
});
