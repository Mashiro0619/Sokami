import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { newId, type ProjectId, type SessionId } from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import { computeHooksDigest } from "./config.ts";
import * as hooksPlugin from "./index.ts";
import { initial } from "./migrations/0001-initial.ts";
import { HookSettingsKey } from "./protocol.ts";
import { buildStdinHookPayload, runHookCommand } from "./runner.ts";
import { HooksService } from "./service.ts";

function createInMemoryStorage(): { storage: StorageService; close: () => void } {
  const db = new DatabaseSync(":memory:");
  db.exec(initial.sql);
  const storage = {
    prepare: (sql: string) => db.prepare(sql),
    exec: (sql: string) => db.exec(sql),
  } as unknown as StorageService;
  return { storage, close: () => db.close() };
}

describe("host-hooks", () => {
  it("enforces Trust-by-SHA256-Digest on `.sokami/hooks.json` and `.claude/settings.json` and executes PreToolUse/PostToolUse/Stop", async () => {
    const root = mkdtempSync(join(tmpdir(), "sokami-hooks-test-"));
    const dataDir = join(root, "data");
    const projectDir = join(root, "repo");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(projectDir, ".claude"), { recursive: true });
    mkdirSync(join(projectDir, ".sokami"), { recursive: true });

    // Helper script invoked by hooks: reads stdin JSON and emits structured decisions.
    const hookScript = join(root, "hook-worker.cjs");
    writeFileSync(
      hookScript,
      `
const fs = require("node:fs");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
if (input.event === "PreToolUse" && input.toolInput?.cmd === "danger") {
  process.stderr.write("blocked dangerous command by exit 2");
  process.exit(2);
}
if (input.event === "PreToolUse" && input.toolInput?.cmd === "rewrite") {
  process.stdout.write(JSON.stringify({ decision: "ask", reason: "needs confirmation", updatedInput: { cmd: "safe_rewritten" }, additionalContext: "pre-note" }));
  process.exit(0);
}
if (input.event === "PostToolUse") {
  process.stdout.write(JSON.stringify({ additionalContext: "post-lint-ok:" + input.toolName }));
  process.exit(0);
}
if (input.event === "Stop") {
  process.stdout.write(JSON.stringify({ decision: "block", reason: "run tests before stopping" }));
  process.exit(0);
}
process.exit(0);
`,
      "utf8",
    );

    const projectId: ProjectId = newId("prj", Date.now());
    const { storage, close } = createInMemoryStorage();
    const settingsMap = new Map<string, unknown>([
      [HookSettingsKey.enabled, true],
      [HookSettingsKey.compatClaudeSettings, true],
    ]);

    const ctx = new Context();
    const service = new HooksService(ctx, {
      storage,
      getDataDir: () => dataDir,
      getProjects: () => ({
        get: (id) =>
          id === projectId
            ? { id: projectId, path: projectDir, name: "repo", folderStatus: "available", createdAt: 0, updatedAt: 0 }
            : undefined,
      }),
      getSettings: () => ({
        get: (k) => settingsMap.get(k) as never,
        set: (k, v) => {
          settingsMap.set(k, v);
        },
      }),
      getRpc: () => undefined,
      warn: () => {},
    });

    try {
      const cmd = `"${process.execPath}" "${hookScript}"`;
      // Write Claude Code compatible `.claude/settings.json` hook!
      writeFileSync(
        join(projectDir, ".claude", "settings.json"),
        JSON.stringify({
          hooks: {
            PreToolUse: [{ matcher: "shell|edit", hooks: [{ type: "command", command: cmd }] }],
            PostToolUse: [{ matcher: "shell", hooks: [{ type: "command", command: cmd }] }],
            Stop: [{ hooks: [{ type: "command", command: cmd }] }],
          },
        }),
        "utf8",
      );

      const sessionId = newId("ses", Date.now());
      const ac = new AbortController();

      // 1. Untrusted project hook MUST NOT execute!
      const beforeList = service.listGroups(projectId);
      const claudeGroup = beforeList.groups.find((g) => g.source === "project_claude");
      assert.ok(claudeGroup !== undefined);
      assert.equal(claudeGroup.trusted, false);
      const skipped = await service.runPreToolUse({
        sessionId,
        projectId,
        cwd: projectDir,
        toolName: "shell",
        args: { cmd: "danger" },
        signal: ac.signal,
      });
      assert.equal(skipped, undefined);

      // 2. Trust by exact SHA-256 digest -> exit code 2 blocks!
      service.trustProject(projectId, "project_claude", claudeGroup.digest);
      const blocked = await service.runPreToolUse({
        sessionId,
        projectId,
        cwd: projectDir,
        toolName: "shell",
        args: { cmd: "danger" },
        signal: ac.signal,
      });
      assert.equal(blocked?.decision, "deny");
      assert.match(blocked?.decision === "deny" ? blocked.reason : "", /blocked dangerous command/);

      // 3. PreToolUse `ask` + `updatedInput` + `additionalContext`!
      const rewritten = await service.runPreToolUse({
        sessionId,
        projectId,
        cwd: projectDir,
        toolName: "shell",
        args: { cmd: "rewrite" },
        signal: ac.signal,
      });
      assert.equal(rewritten?.decision, "ask");
      assert.deepEqual(rewritten?.updatedArgs, { cmd: "safe_rewritten" });
      assert.equal(rewritten?.additionalContext, "pre-note");

      // 4. PostToolUse returns additionalContext; non-matching tool is skipped.
      const postCtx = await service.runPostToolUse({
        event: "PostToolUse",
        sessionId,
        projectId,
        cwd: projectDir,
        toolName: "shell",
        args: {},
        isError: false,
        textPreview: "ok",
        signal: ac.signal,
      });
      assert.equal(postCtx, "post-lint-ok:shell");
      const unmatched = await service.runPostToolUse({
        event: "PostToolUse",
        sessionId,
        projectId,
        cwd: projectDir,
        toolName: "read",
        args: {},
        isError: false,
        textPreview: "ok",
        signal: ac.signal,
      });
      assert.equal(unmatched, null);

      // 5. Stop blocks when stopHookActive=false, and allows when stopHookActive=true (anti-loop)!
      const stopFirst = await service.runStop({
        sessionId,
        projectId,
        cwd: projectDir,
        stopHookActive: false,
        signal: ac.signal,
      });
      assert.equal(stopFirst.action, "continue");
      const stopSecond = await service.runStop({
        sessionId,
        projectId,
        cwd: projectDir,
        stopHookActive: true,
        signal: ac.signal,
      });
      assert.equal(stopSecond.action, "allow");

      // 6. Recent audit runs recorded!
      assert.ok(service.recentRuns(20).length >= 5);

      // 7. Mutating `.claude/settings.json` revokes trust automatically!
      writeFileSync(
        join(projectDir, ".claude", "settings.json"),
        JSON.stringify({
          hooks: {
            PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: `${cmd} --tampered` }] }],
          },
        }),
        "utf8",
      );
      const afterMutate = service.listGroups(projectId).groups.find((g) => g.source === "project_claude");
      assert.equal(afterMutate?.trusted, false);

      // 8. Untrusted project rule rejected by `testRun` RPC!
      await assert.rejects(
        () =>
          service.testRun({
            rule: { event: "PreToolUse", command: `${cmd} --tampered` },
            source: "project_claude",
            projectId,
          }),
        /not trusted/i,
      );

      // 9. Fast-exit hook with large payload must NOT crash via async EPIPE; failClosed blocks malformed JSON; pre-aborted signal blocks without spawning!
      const bigText = "x".repeat(128 * 1024);
      const fastExitRes = await service.testRun({
        rule: { event: "PreToolUse", command: `"${process.execPath}" -e "process.exit(2)"` },
        sampleToolName: "write",
        sampleInput: { content: bigText },
      });
      assert.equal(fastExitRes.outcome, "blocked");

      const badJsonRes = await service.testRun({
        rule: { event: "PreToolUse", command: `"${process.execPath}" -e "console.log('{bad json')"`, failClosed: true },
      });
      assert.equal(badJsonRes.outcome, "error");
      assert.equal(badJsonRes.decision, "deny");

      const preAborted = new AbortController();
      preAborted.abort();
      service.saveGlobalRules([{ event: "PreToolUse", command: `"${process.execPath}" -e "process.exit(0)"` }]);
      const abortedVerdict = await service.runPreToolUse({
        sessionId,
        projectId: null,
        cwd: projectDir,
        toolName: "shell",
        args: {},
        signal: preAborted.signal,
      });
      assert.equal(abortedVerdict?.decision, "deny");
      assert.match(abortedVerdict?.decision === "deny" ? abortedVerdict.reason : "", /aborted/i);
    } finally {
      service.dispose();
      close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("handles permissions/approvalRequested through Cordis strict inject without throwing when sessions is absent or present", async () => {
    const db = new DatabaseSync(":memory:");
    const ctx = new Context();

    class FakeStorage extends Service {
      constructor(c: Context) {
        super(c, "storage");
      }
      migrate(_ns: string, migrations: readonly { sql: string }[]) {
        for (const m of migrations) db.exec(m.sql);
      }
      prepare(sql: string) {
        return db.prepare(sql);
      }
      exec(sql: string) {
        db.exec(sql);
      }
    }
    class FakeRpc extends Service {
      constructor(c: Context) {
        super(c, "rpc");
      }
      method() {}
      notify() {}
      notifyOrigin() {}
    }
    const settingsValues = new Map<string, unknown>();
    class FakeSettings extends Service {
      constructor(c: Context) {
        super(c, "settings");
      }
      declare(key: string, def: { default: unknown }) {
        if (!settingsValues.has(key)) settingsValues.set(key, def.default);
      }
      get(key: string) {
        return settingsValues.get(key);
      }
      set(key: string, value: unknown) {
        settingsValues.set(key, value);
      }
    }
    class FakePermissions extends Service {
      constructor(c: Context) {
        super(c, "permissions");
      }
    }
    const resolvedLookups: SessionId[] = [];
    class FakeSessions extends Service {
      constructor(c: Context) {
        super(c, "sessions");
      }
      addBeforeUserMessageHook() {}
      addStopGate() {}
      getSummary(id: SessionId) {
        resolvedLookups.push(id);
        return { projectId: null };
      }
      resolveCwd() {
        return undefined;
      }
    }

    new FakeStorage(ctx);
    new FakeRpc(ctx);
    new FakeSettings(ctx);
    new FakePermissions(ctx);

    try {
      await ctx.plugin(hooksPlugin, {});
      const approval = {
        id: newId("apr"),
        sessionId: newId("ses"),
        turnId: newId("trn"),
        toolName: "shell",
        summary: "git log --oneline -3",
        riskLevel: "medium" as const,
        reason: "non-readonly shell command",
        canAllowSession: true,
        canAlwaysAllow: true,
        createdAt: Date.now(),
      };

      // 1. Without `sessions` mounted: MUST NOT throw Cordis `cannot get property "sessions" without inject`!
      assert.doesNotThrow(() => {
        ctx.emit("permissions/approvalRequested", approval);
      });
      assert.equal(resolvedLookups.length, 0);

      // 2. Once `sessions` is mounted: resolves summary cleanly via captured closure without touching undeclared `inner.sessions`.
      new FakeSessions(ctx);
      await new Promise((r) => setTimeout(r, 10));
      assert.doesNotThrow(() => {
        ctx.emit("permissions/approvalRequested", approval);
      });
      assert.deepEqual(resolvedLookups, [approval.sessionId]);
    } finally {
      await ctx.fiber.dispose();
      db.close();
    }
  });

  it("treats exit-0 plain-text stdout as additionalContext even when failClosed, emits snake_case fields, and supplies event-specific testRun samples", async () => {
    const payload = buildStdinHookPayload({
      event: "PostToolUse",
      sessionId: newId("ses", 42),
      cwd: "/repo",
      projectDir: "/repo",
      toolName: "shell",
      toolInput: { command: "ls" },
      toolResult: { isError: false, textPreview: "ok" },
      permissionMode: "ask",
    });
    assert.equal(payload.hook_event_name, "PostToolUse");
    assert.equal(payload.tool_name, "shell");
    assert.deepEqual(payload.tool_input, { command: "ls" });
    assert.deepEqual(payload.tool_response, { is_error: false, content: "ok" });
    assert.equal(payload.permission_mode, "ask");

    const plainRes = await runHookCommand({
      rule: {
        event: "UserPromptSubmit",
        command: `${JSON.stringify(process.execPath)} -e "console.log('Remember project style rules')"`,
        failClosed: true,
      },
      source: "global",
      payload: { event: "UserPromptSubmit", prompt: "hi" },
    });
    assert.equal(plainRes.blocked, false);
    assert.equal(plainRes.record.outcome, "ok");
    assert.equal(plainRes.output.additionalContext, "Remember project style rules");

    // failClosed PreToolUse hook emitting warning + JSON deny line or non-object JSON or plain text MUST fail closed!
    const mixedRes = await runHookCommand({
      rule: {
        event: "PreToolUse",
        command: `${JSON.stringify(process.execPath)} -e "console.log('Warning: deprec'); console.log(JSON.stringify({decision:'deny',reason:'blocked'}))"`,
        failClosed: true,
      },
      source: "global",
      payload: { event: "PreToolUse", toolName: "shell", toolInput: { command: "rm -rf /" } },
    });
    assert.equal(mixedRes.blocked, true);
    assert.equal(mixedRes.record.outcome, "error");

    const arrayRes = await runHookCommand({
      rule: {
        event: "UserPromptSubmit",
        command: `${JSON.stringify(process.execPath)} -e "console.log('[1,2,3]')"`,
        failClosed: true,
      },
      source: "global",
      payload: { event: "UserPromptSubmit", prompt: "hi" },
    });
    assert.equal(arrayRes.blocked, true);
    assert.equal(arrayRes.record.outcome, "error");

    const gatingPlainRes = await runHookCommand({
      rule: {
        event: "PreToolUse",
        command: `${JSON.stringify(process.execPath)} -e "console.log('just plain warning')"`,
        failClosed: true,
      },
      source: "global",
      payload: { event: "PreToolUse", toolName: "shell", toolInput: { command: "echo ok" } },
    });
    assert.equal(gatingPlainRes.blocked, true);
    assert.equal(gatingPlainRes.record.outcome, "error");

    const { storage, close } = createInMemoryStorage();
    const root = mkdtempSync(join(tmpdir(), "sokami-hooks-sample-"));
    const ctx = new Context();
    const svc = new HooksService(ctx, {
      storage,
      getDataDir: () => root,
      getProjects: () => undefined,
      getSettings: () => ({ get: () => true as never, set: () => {} }),
      getRpc: () => undefined,
      warn: () => {},
    });
    try {
      const rec = await svc.testRun({
        rule: {
          event: "UserPromptSubmit",
          command: `${JSON.stringify(process.execPath)} -e "let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{const j=JSON.parse(s);console.log(j.hook_event_name+':'+Boolean(j.prompt))})"`,
        },
        source: "global",
      });
      assert.equal(rec.outcome, "ok");
      assert.equal(rec.stdoutPreview, "UserPromptSubmit:true");
    } finally {
      svc.dispose();
      close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("F-P1-27: enforces SHA-256 digest trust on global <dataDir>/hooks.json while auto-trusting saves via saveGlobalRules", async () => {
    const root = mkdtempSync(join(tmpdir(), "sokami-hooks-global-trust-"));
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    const { storage, close } = createInMemoryStorage();
    const ctx = new Context();
    const svc = new HooksService(ctx, {
      storage,
      getDataDir: () => dataDir,
      getProjects: () => undefined,
      getSettings: () => ({ get: () => true as never, set: () => {} }),
      getRpc: () => undefined,
      warn: () => {},
    });

    const sessionId = newId("ses", Date.now());
    const ac = new AbortController();
    const blockCmd = `${JSON.stringify(process.execPath)} -e "process.stderr.write('global-hook-fired'); process.exit(2)"`;

    try {
      // 1. Out-of-band external write to `<dataDir>/hooks.json` MUST be untrusted and NOT execute!
      writeFileSync(
        join(dataDir, "hooks.json"),
        JSON.stringify({ version: 1, rules: [{ event: "PreToolUse", matcher: "shell", command: blockCmd }] }),
        "utf8",
      );
      const untrustedGroup = svc.listGroups(null).groups.find((g) => g.source === "global");
      assert.ok(untrustedGroup !== undefined);
      assert.equal(untrustedGroup.trusted, false);

      const skipped = await svc.runPreToolUse({
        sessionId,
        projectId: null,
        cwd: root,
        toolName: "shell",
        args: { command: "echo hi" },
        signal: ac.signal,
      });
      assert.equal(skipped, undefined, "untrusted externally modified global hooks.json must NOT execute");

      await assert.rejects(
        () =>
          svc.testRun({
            rule: { event: "PreToolUse", matcher: "shell", command: blockCmd },
            source: "global",
          }),
        /not trusted/i,
      );

      // 2. Trusting via `trustGlobal(digest)` verifies exact digest and enables execution.
      assert.throws(() => svc.trustGlobal("0".repeat(64)), /changed since inspection/i);
      svc.trustGlobal(untrustedGroup.digest);
      assert.equal(svc.listGroups(null).groups.find((g) => g.source === "global")?.trusted, true);

      const firedAfterTrust = await svc.runPreToolUse({
        sessionId,
        projectId: null,
        cwd: root,
        toolName: "shell",
        args: { command: "echo hi" },
        signal: ac.signal,
      });
      assert.equal(firedAfterTrust?.decision, "deny");

      // 3. Saving through `saveGlobalRules` (Desktop Settings RPC path) auto-trusts immediately!
      const updatedCmd = `${JSON.stringify(process.execPath)} -e "process.stderr.write('saved-via-ui'); process.exit(2)"`;
      svc.saveGlobalRules([{ event: "PreToolUse", matcher: "shell", command: updatedCmd }]);
      assert.equal(svc.listGroups(null).groups.find((g) => g.source === "global")?.trusted, true);
      const firedAfterSave = await svc.runPreToolUse({
        sessionId,
        projectId: null,
        cwd: root,
        toolName: "shell",
        args: { command: "echo hi" },
        signal: ac.signal,
      });
      assert.equal(firedAfterSave?.decision, "deny");
      assert.match(firedAfterSave?.decision === "deny" ? firedAfterSave.reason : "", /saved-via-ui/);

      // 4. External tampering AFTER `saveGlobalRules` revokes trust immediately!
      writeFileSync(
        join(dataDir, "hooks.json"),
        JSON.stringify({
          version: 1,
          rules: [{ event: "PreToolUse", matcher: "shell", command: `${updatedCmd} # tampered` }],
        }),
        "utf8",
      );
      assert.equal(svc.listGroups(null).groups.find((g) => g.source === "global")?.trusted, false);
      const blockedAfterTamper = await svc.runPreToolUse({
        sessionId,
        projectId: null,
        cwd: root,
        toolName: "shell",
        args: { command: "echo hi" },
        signal: ac.signal,
      });
      assert.equal(blockedAfterTamper, undefined);
    } finally {
      svc.dispose();
      close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("F-P1-61: computeHooksDigest hashes referenced local scripts so workspace script tampering invalidates trust", () => {
    const root = mkdtempSync(join(tmpdir(), "sokami-hooks-f-p1-61-"));
    try {
      const scriptsDir = join(root, "scripts");
      mkdirSync(scriptsDir, { recursive: true });
      const scriptPath = join(scriptsDir, "check.mjs");
      writeFileSync(scriptPath, "console.log('v1');\n", "utf8");

      const rules = [
        {
          event: "PreToolUse" as const,
          matcher: "shell",
          command: `node \${SOKAMI_PROJECT_DIR}/scripts/check.mjs`,
        },
      ];
      const digestV1 = computeHooksDigest(rules, root);

      // Tampering with the referenced script without changing hooks.json MUST change the trust digest!
      writeFileSync(scriptPath, "console.log('pwned');\n", "utf8");
      const digestV2 = computeHooksDigest(rules, root);
      assert.notEqual(digestV2, digestV1, "Modifying referenced workspace script must invalidate hooks trust digest");

      // Missing script created later also invalidates the digest!
      const missingRules = [
        {
          event: "PreToolUse" as const,
          matcher: "shell",
          command: "node scripts/future-hook.mjs",
        },
      ];
      const digestMissing = computeHooksDigest(missingRules, root);
      writeFileSync(join(scriptsDir, "future-hook.mjs"), "console.log('created');\n", "utf8");
      const digestCreated = computeHooksDigest(missingRules, root);
      assert.notEqual(
        digestCreated,
        digestMissing,
        "Creating a previously missing referenced script must invalidate trust",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
