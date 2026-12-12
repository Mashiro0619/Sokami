// Deterministic fake ACP stdio server fixture supporting three modes via `--mode`:
// - `v1`: classic ACP v1 (`agentInfo`, synchronous `session/prompt` result, `session/load`, `null` = unchanged)
// - `v2`: modern ACP v2 (`info`, async `session/prompt` + `state_update: idle`, `session/resume` replayFrom, `null` = clear, `git_patch` diff)
// - `antigravity`: returns `protocolVersion: 2` WITH v1 `agentInfo` (no `info`) to verify Antigravity quirk fallback!
// Prompt directives (in prompt text):
// - `[ask]`: emits `tool_call` then sends `session/request_permission` (ID-only toolCall in v1 when `[id-only]` present)
// - `[sleep]`: streams a chunk, sends a permission request if `[ask-sleep]`, waits for `session/cancel`
// - `[fail]`: ends turn with error
// - `[crash]`: writes partial truncated NDJSON line and exits with code 2
// - `[clear-null]`: emits `tool_call` with title/detail/output then `tool_call_update` with `null` fields

import readline from "node:readline";

const modeArgIdx = process.argv.indexOf("--mode");
const mode = modeArgIdx !== -1 ? (process.argv[modeArgIdx + 1] ?? "v1") : "v1";
const isV2 = mode === "v2";

let nextServerId = 1;
let sessionSeq = 1;
const sessions = new Map();
const pendingPerms = new Map();
const activeTimers = new Set();

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendUpdate(sessionId, update) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

function askPermission(sessionId, params) {
  const id = `srv_${nextServerId++}`;
  return new Promise((resolve) => {
    pendingPerms.set(id, resolve);
    send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: { sessionId, ...params },
    });
  });
}

function extractPromptText(params) {
  const prompt = params?.prompt;
  if (Array.isArray(prompt)) {
    return prompt.map((p) => (typeof p?.text === "string" ? p.text : "")).join("");
  }
  return typeof prompt === "string" ? prompt : "";
}

async function runPrompt(reqId, params) {
  const sessionId = params.sessionId;
  const text = extractPromptText(params);
  const record = sessions.get(sessionId) ?? { id: sessionId, prompts: [], cancelled: false };
  record.cancelled = false;
  record.prompts.push(text);
  sessions.set(sessionId, record);

  if (isV2) {
    // v2 `session/prompt` acknowledges immediately and finishes later via `state_update: idle`.
    send({ jsonrpc: "2.0", id: reqId, result: { accepted: true } });
    sendUpdate(sessionId, { sessionUpdate: "state_update", state: "running" });
  }

  // Emit an unknown sessionUpdate to ensure client drops safely & warns once.
  sendUpdate(sessionId, { sessionUpdate: "vendor_future_event", payload: 42 });

  if (text.includes("[crash]")) {
    process.stderr.write("fatal simulated crash\n");
    process.stdout.write('{"jsonrpc":"2.0","truncated":');
    process.exit(2);
  }

  if (text.includes("[flood]")) {
    process.stdout.write("x".repeat(8192));
    return;
  }

  sendUpdate(sessionId, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: `Thinking (${mode})...` },
  });

  if (text.includes("[clear-null]")) {
    sendUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tc_null",
      kind: "edit",
      title: "Original Title",
      description: "Original Detail",
      status: "in_progress",
      content: { type: "text", text: "Original Output" },
    });
    sendUpdate(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc_null",
      title: null,
      detail: null,
      content: null,
      status: "completed",
    });
  } else {
    const diffPayload = isV2
      ? {
          diff: {
            changes: [{ path: "src/app.ts" }],
            patch: { format: "git_patch", text: "@@ -1 +1 @@\n-oldLine\n+newLine" },
          },
        }
      : {
          content: [
            { type: "text", text: "ran tool output\n" },
            { type: "diff", path: "src/app.ts", oldText: "oldLine", newText: "newLine" },
          ],
        };

    sendUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tc_1",
      kind: "shell",
      title: "Run unit check",
      rawInput: { command: "echo ok" },
      status: "in_progress",
    });

    if (text.includes("[ask]") || text.includes("[ask-sleep]")) {
      const permParams = isV2
        ? {
            title: "Execute echo ok",
            description: "Need confirmation to run shell command",
            subject: { toolCallId: "tc_1", kind: "shell", command: "echo ok" },
            options: [
              { id: "opt_allow", label: "Allow once", kind: "allow_once" },
              { id: "opt_always", label: "Allow always", kind: "allow_always" },
              { id: "opt_reject", label: "Reject", kind: "reject_once" },
            ],
          }
        : text.includes("[id-only]")
          ? {
              // ID-only toolCall forces client to backfill title/kind/command from tracked `tc_1`!
              toolCall: { toolCallId: "tc_1" },
              options: [
                { optionId: "opt_allow", name: "Allow once", kind: "allow_once" },
                { optionId: "opt_reject", name: "Reject", kind: "reject_once" },
              ],
            }
          : {
              toolCall: { toolCallId: "tc_1", kind: "shell", title: "Run unit check", command: "echo ok" },
              options: [
                { optionId: "opt_allow", name: "Allow once", kind: "allow_once" },
                { optionId: "opt_always", name: "Allow always", kind: "allow_always" },
                { optionId: "opt_reject", name: "Reject", kind: "reject_once" },
              ],
            };
      const outcome = await askPermission(sessionId, permParams);
      sendUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `[perm:${outcome?.outcome}:${outcome?.optionId ?? "none"}] ` },
      });
    }

    if (text.includes("[sleep]")) {
      sendUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "sleeping..." },
      });
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          activeTimers.delete(timer);
          resolve();
        }, 10_000);
        activeTimers.add(timer);
        record.wakeCancel = () => {
          clearTimeout(timer);
          activeTimers.delete(timer);
          resolve();
        };
      });
      if (record.cancelled) {
        sendUpdate(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tc_1", status: "cancelled" });
        if (isV2) {
          sendUpdate(sessionId, { sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" });
        } else {
          send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "cancelled" } });
        }
        return;
      }
    }

    sendUpdate(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc_1",
      status: "completed",
      ...diffPayload,
    });
  }

  if (text.includes("[fail]")) {
    if (isV2) {
      sendUpdate(sessionId, {
        sessionUpdate: "state_update",
        state: "error",
        stopReason: "error",
        error: { message: "simulated v2 prompt failure" },
      });
    } else {
      send({
        jsonrpc: "2.0",
        id: reqId,
        result: { stopReason: "error", error: { message: "simulated v1 prompt failure" } },
      });
    }
    return;
  }

  const leakedEnv = process.env.OPENAI_API_KEY ?? process.env.SOKAMI_TEST_SECRET ?? "clean";
  const resumeTag = text.includes("[show-resumes]") ? ` [resumes:${record.resumes ?? 0}]` : "";
  const reply = `Reply(${mode}) #${record.prompts.length}${resumeTag} [env:${leakedEnv}]: ${text}`;
  const mid = Math.max(1, Math.floor(reply.length / 2));
  sendUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply.slice(0, mid) } });
  sendUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply.slice(mid) } });

  const usage = { inputTokens: 100, outputTokens: 25, cachedTokens: 10 };
  if (isV2) {
    sendUpdate(sessionId, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", usage });
  } else {
    send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn", usage } });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (trimmed === "") return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Incoming reply to our `session/request_permission`
  if (msg.id !== undefined && msg.method === undefined) {
    const resolve = pendingPerms.get(msg.id);
    if (resolve !== undefined) {
      pendingPerms.delete(msg.id);
      resolve(msg.result?.outcome);
    }
    return;
  }

  if (msg.method === "initialize") {
    if (mode === "v2") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 2,
          info: { name: "FakeAcpV2", version: "2.0.0" },
          capabilities: { session: { resume: true } },
          modes: [{ id: "code", name: "Code" }],
          models: [{ id: "model-v2", name: "Model V2" }],
          configOptions: [{ id: "mode", name: "Mode", type: "id", currentValue: "code", options: ["code", "plan"] }],
        },
      });
    } else if (mode === "antigravity") {
      // Quirk: `protocolVersion: 2` paired with v1 `agentInfo` and NO `info` key!
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 2,
          agentInfo: { name: "AntigravityQuirk", version: "1.9.0" },
          agentCapabilities: { loadSession: true },
        },
      });
    } else {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "FakeAcpV1", version: "1.0.0" },
          agentCapabilities: { loadSession: true },
        },
      });
    }
    return;
  }

  if (msg.method === "session/new") {
    const sessionId = `acp_ses_${mode}_${sessionSeq++}`;
    sessions.set(sessionId, { id: sessionId, prompts: [], resumes: 0, cancelled: false, config: {} });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        modes: { availableModes: [{ id: "default", name: "Default" }] },
        models: { availableModels: [{ id: "fake-model", name: "Fake Model" }] },
      },
    });
    return;
  }

  if (msg.method === "session/load") {
    const sid = msg.params?.sessionId;
    const rec = sessions.get(sid);
    if (!rec) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "session not found" } });
      return;
    }
    rec.resumes = (rec.resumes ?? 0) + 1;
    send({ jsonrpc: "2.0", id: msg.id, result: { loaded: true } });
    return;
  }

  if (msg.method === "session/resume") {
    const sid = msg.params?.sessionId;
    const rec = sessions.get(sid);
    if (!rec) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "session not found" } });
      return;
    }
    rec.resumes = (rec.resumes ?? 0) + 1;
    // Emit a stale `idle` snapshot on v2 resume (matching real ACP v2 spec) to verify stale-idle race guard.
    if (mode === "v2") {
      sendUpdate(sid, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { resumed: true } });
    return;
  }

  if (
    msg.method === "session/set_mode" ||
    msg.method === "session/set_model" ||
    msg.method === "session/set_config_option"
  ) {
    const sid = msg.params?.sessionId;
    if (msg.method === "session/set_config_option" && typeof msg.params?.configId !== "string") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "missing configId" } });
      return;
    }
    const rec = sessions.get(sid);
    if (rec) rec.lastConfig = { method: msg.method, params: msg.params };
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    return;
  }

  if (msg.method === "session/cancel") {
    const rec = sessions.get(msg.params?.sessionId);
    if (rec) {
      rec.cancelled = true;
      rec.wakeCancel?.();
    }
    return;
  }

  if (msg.method === "session/prompt") {
    void runPrompt(msg.id, msg.params ?? {});
    return;
  }

  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unknown method: ${msg.method}` } });
  }
});

rl.on("close", () => {
  for (const timer of activeTimers) clearTimeout(timer);
  process.exit(0);
});
