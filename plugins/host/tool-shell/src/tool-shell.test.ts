// Tests for `@sokami/host-tool-shell`: UTF-8 + LASTEXITCODE PowerShell execution, Win32 Job Object grandchild kill,
// and automatic background promotion (`shell_status` / `shell_wait` / `shell_kill`).

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId } from "@sokami/contracts";
import * as toolsPlugin from "@sokami/host-tools";
import * as shellPlugin from "./index.ts";
import { ShellOutput } from "./output.ts";
import { buildShellEnvironmentContext, STATIC_SHELL_TOOL_DESCRIPTION } from "./tools.ts";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("shell output keeps an exact UTF-8 suffix across growth, wraparound and partial code points", () => {
  const output = new ShellOutput(512 * 1024);
  let all = "";
  for (const part of [
    "中文",
    "🙂".repeat(2100),
    "界".repeat(180000),
    "x",
    "y",
    "z",
    "a".repeat(15000),
    "😀中文".repeat(2),
  ]) {
    all += part;
    output.append(part);
    assert.equal(output.totalBytes, Buffer.byteLength(all));
    for (const limit of [4096, 512 * 1024]) {
      const suffix = output.readTail(limit);
      const length = Buffer.byteLength(suffix);
      assert.ok(all.endsWith(suffix));
      assert.ok(length <= limit);
      assert.ok(length >= Math.min(limit - 3, Buffer.byteLength(all), Math.floor(512 * 1024 * 0.75) - 3));
    }
  }
});

test("F-P1-36: ShellOutput preserves line-1 root-cause errors beyond 512 KiB and shell injects NO_COLOR/PAGER/POWERSHELL_TELEMETRY_OPTOUT", async () => {
  const output = new ShellOutput(512 * 1024);
  const rootCause = "FATAL ROOT CAUSE ERROR: Cannot find module './broken-entry.ts'\n";
  output.append(rootCause);
  output.append("noise log line 0123456789abcdef\n".repeat(17_000)); // > 540 KiB
  output.append("FINAL_TAIL_MARKER_OK\n");

  const combined = output.read();
  assert.ok(combined.includes(rootCause), "head root-cause error must survive >512 KiB trailing noise");
  assert.ok(combined.includes("FINAL_TAIL_MARKER_OK"), "tail summary must also survive");
  assert.ok(combined.includes("omitted"), "omission marker must appear between head and tail");

  // Verify child process receives non-interactive env hygiene vars
  const ctx = new Context();
  const fTools = ctx.plugin(toolsPlugin, {});
  const fShell = ctx.plugin(shellPlugin, {});
  await Promise.all([fTools, fShell]);
  try {
    const active = shellPlugin.describeActiveShell("auto");
    const isPs = active.kind === "powershell" || active.kind === "pwsh";
    const cmd = isPs
      ? 'Write-Output "$env:NO_COLOR|$env:PAGER|$env:GIT_PAGER|$env:POWERSHELL_TELEMETRY_OPTOUT"'
      : 'printf "%s|%s|%s|%s\\n" "$NO_COLOR" "$PAGER" "$GIT_PAGER" "$POWERSHELL_TELEMETRY_OPTOUT"';
    const res = await ctx.tools.execute(
      "shell",
      { command: cmd },
      {
        sessionId: newId("ses"),
        turnId: newId("trn"),
        stepId: newId("stp"),
        callId: "call_env",
        cwd: tmpdir(),
        workspaceRoot: tmpdir(),
        sokamiDataRoot: tmpdir(),
        modelSupportsImages: false,
        signal: new AbortController().signal,
        onDelta: () => {},
      },
    );
    assert.equal(res.isError, false);
    const outText = res.content[0]?.type === "text" ? res.content[0].text : "";
    assert.ok(outText.includes("1|cat|cat|1"), `expected non-interactive env vars, got: ${outText}`);
  } finally {
    await fShell.dispose();
    await fTools.dispose();
  }
});

test("shell runs UTF-8 commands cleanly, preserves native exit codes across pipelines/statements, and avoids CLIXML/wrapper leaks", async () => {
  const ctx = new Context();
  await ctx.plugin(toolsPlugin, {});
  await ctx.plugin(shellPlugin, {});
  const execCtx = {
    sessionId: newId("ses"),
    turnId: newId("trn"),
    stepId: newId("stp"),
    callId: "call_1",
    cwd: tmpdir(),
    workspaceRoot: tmpdir(),
    sokamiDataRoot: tmpdir(),
    modelSupportsImages: false,
    signal: new AbortController().signal,
    onDelta: () => {},
  };
  try {
    // `shell` tool description stays static for Prompt Cache stability; active shell & syntax rules travel via `environment-shell` context.
    const active = shellPlugin.describeActiveShell("auto");
    const shellDef = ctx.tools.get("shell");
    assert.ok(shellDef !== undefined);
    assert.equal(shellDef.description, STATIC_SHELL_TOOL_DESCRIPTION);
    const envNotice = buildShellEnvironmentContext("auto");
    assert.ok(envNotice.includes(active.displayName));
    if (active.kind === "powershell") {
      assert.ok(envNotice.includes("does NOT support `&&` or `||`"));
    }

    const isPowerShell = active.kind === "powershell" || active.kind === "pwsh";

    if (isPowerShell) {
      const ok = await ctx.tools.execute("shell", { command: "Write-Output '你好 Sokami'" }, execCtx);
      assert.equal(ok.isError, false);
      const okText = ok.content[0]?.type === "text" ? ok.content[0].text : "";
      assert.ok(okText.includes("你好 Sokami"));
      assert.equal(okText.includes("CLIXML"), false);

      // Bare native failure propagates exact exit code.
      const fail = await ctx.tools.execute("shell", { command: "cmd /c 'exit 7'" }, execCtx);
      assert.equal(fail.isError, true);
      assert.equal(fail.details?.exitCode, 7);

      // P0: Trailing PowerShell statements after a failing native command MUST NOT swallow `$LASTEXITCODE`!
      const maskedByStmt = await ctx.tools.execute(
        "shell",
        { command: "cmd /c 'exit 5'; Write-Output 'THIS LINE STILL RAN'" },
        execCtx,
      );
      assert.equal(maskedByStmt.isError, true);
      assert.equal(maskedByStmt.details?.exitCode, 5);
      assert.ok(
        maskedByStmt.content[0]?.type === "text" && maskedByStmt.content[0].text.includes("THIS LINE STILL RAN"),
      );

      // P0: Pipelines (`2>&1 | Select-Object -Last N` and `2>&1 | Out-String`) MUST NOT mask native failures or emit CLIXML!
      const pipeSelect = await ctx.tools.execute(
        "shell",
        {
          command: `node -e "console.log('line1'); console.error('err2'); process.exit(2)" 2>&1 | Select-Object -Last 3`,
        },
        execCtx,
      );
      assert.equal(pipeSelect.isError, true);
      assert.equal(pipeSelect.details?.exitCode, 2);
      const pipeSelectText = pipeSelect.content[0]?.type === "text" ? pipeSelect.content[0].text : "";
      assert.equal(pipeSelectText.includes("CLIXML"), false);
      assert.equal(pipeSelectText.includes("\uFFFD"), false);

      const pipeOutStr = await ctx.tools.execute(
        "shell",
        { command: `node -e "console.error('boom'); process.exit(3)" 2>&1 | Out-String` },
        execCtx,
      );
      assert.equal(pipeOutStr.isError, true);
      assert.equal(pipeOutStr.details?.exitCode, 3);

      // Explicit `exit 0` overrides a prior failing native exit code intentionally.
      const explicitZero = await ctx.tools.execute("shell", { command: "cmd /c 'exit 1'; exit 0" }, execCtx);
      assert.equal(explicitZero.isError, false);
      assert.equal(explicitZero.details?.exitCode, 0);

      // P1: Native command writing UTF-8 Chinese stderr and exiting 0 must stay exit 0 with zero CLIXML or mojibake!
      const stderrWarn = await ctx.tools.execute(
        "shell",
        { command: `node -e "process.stderr.write('中文警告测试\\n'); process.exit(0)" 2>&1` },
        execCtx,
      );
      assert.equal(stderrWarn.isError, false);
      assert.equal(stderrWarn.details?.exitCode, 0);
      const stderrWarnText = stderrWarn.content[0]?.type === "text" ? stderrWarn.content[0].text : "";
      assert.ok(stderrWarnText.includes("中文警告测试"));
      assert.equal(stderrWarnText.includes("CLIXML"), false);
      assert.equal(stderrWarnText.includes("\uFFFD"), false);

      // P2: `Write-Error` reports non-zero exit with clean Chinese message and ZERO harness wrapper script leak!
      const writeErr = await ctx.tools.execute("shell", { command: `Write-Error "中文错误信息测试"` }, execCtx);
      assert.equal(writeErr.isError, true);
      assert.equal(writeErr.details?.exitCode, 1);
      const writeErrText = writeErr.content[0]?.type === "text" ? writeErr.content[0].text : "";
      assert.ok(writeErrText.includes("中文错误信息测试"));
      assert.equal(writeErrText.includes("CLIXML"), false);
      assert.equal(writeErrText.includes("$ErrorActionPreference"), false);
      assert.equal(writeErrText.includes("__sokami_"), false);

      // P1: On Windows PowerShell 5.1, `&&` parse error outputs clean UTF-8 (no CLIXML/mojibake) + actionable PS 5.1 hint.
      if (active.kind === "powershell") {
        const andAndErr = await ctx.tools.execute("shell", { command: "echo a && echo b" }, execCtx);
        assert.equal(andAndErr.isError, true);
        assert.equal(andAndErr.details?.exitCode, 1);
        const andAndText = andAndErr.content[0]?.type === "text" ? andAndErr.content[0].text : "";
        assert.equal(andAndText.includes("CLIXML"), false);
        assert.equal(andAndText.includes("\uFFFD"), false);
        assert.ok(andAndText.includes("Windows PowerShell 5.1"));
      }

      // Top-level `param()` and >8 KB commands execute cleanly via the two-file UTF-8-BOM runner.
      const paramRes = await ctx.tools.execute(
        "shell",
        { command: `param($x = 'PARAM_OK'); Write-Output $x` },
        execCtx,
      );
      assert.equal(paramRes.isError, false);
      assert.ok(paramRes.content[0]?.type === "text" && paramRes.content[0].text.includes("PARAM_OK"));

      const bigPad = "x".repeat(9000);
      const bigRes = await ctx.tools.execute("shell", { command: `# ${bigPad}\nWrite-Output 'BIG_OK'` }, execCtx);
      assert.equal(bigRes.isError, false);
      assert.ok(bigRes.content[0]?.type === "text" && bigRes.content[0].text.includes("BIG_OK"));
    } else {
      const ok = await ctx.tools.execute("shell", { command: "printf '%s\\n' '你好 Sokami'" }, execCtx);
      assert.equal(ok.isError, false);
      const okText = ok.content[0]?.type === "text" ? ok.content[0].text : "";
      assert.ok(okText.includes("你好 Sokami"));
      assert.equal(okText.includes("\uFFFD"), false);

      const fail = await ctx.tools.execute("shell", { command: "exit 7" }, execCtx);
      assert.equal(fail.isError, true);
      assert.equal(fail.details?.exitCode, 7);

      const pipeFail = await ctx.tools.execute(
        "shell",
        {
          command: `set -o pipefail; "${process.execPath}" -e "console.log('line1'); console.error('err2'); process.exit(2)" 2>&1 | tail -n 3`,
        },
        execCtx,
      );
      assert.equal(pipeFail.isError, true);
      assert.equal(pipeFail.details?.exitCode, 2);

      const explicitZero = await ctx.tools.execute("shell", { command: "(exit 1); exit 0" }, execCtx);
      assert.equal(explicitZero.isError, false);
      assert.equal(explicitZero.details?.exitCode, 0);

      const stderrWarn = await ctx.tools.execute(
        "shell",
        { command: `"${process.execPath}" -e "process.stderr.write('中文警告测试\\n'); process.exit(0)" 2>&1` },
        execCtx,
      );
      assert.equal(stderrWarn.isError, false);
      assert.equal(stderrWarn.details?.exitCode, 0);
      const stderrWarnText = stderrWarn.content[0]?.type === "text" ? stderrWarn.content[0].text : "";
      assert.ok(stderrWarnText.includes("中文警告测试"));
      assert.equal(stderrWarnText.includes("\uFFFD"), false);

      const bigPad = "x".repeat(9000);
      const bigRes = await ctx.tools.execute("shell", { command: `# ${bigPad}\nprintf 'BIG_OK\\n'` }, execCtx);
      assert.equal(bigRes.isError, false);
      assert.ok(bigRes.content[0]?.type === "text" && bigRes.content[0].text.includes("BIG_OK"));
    }
  } finally {
    await ctx.fiber.dispose();
  }
});
test("a stop never makes a job dismissible or publishes a terminal update before its exit", async () => {
  const updates: shellPlugin.BackgroundJobInfo[] = [];
  const manager = shellPlugin.createShellJobManager({ onJobUpdated: (info) => updates.push(info) });
  const sessionId = newId("ses");
  try {
    const running = await manager.run({
      sessionId,
      command: process.platform === "win32" ? "Start-Sleep -Seconds 20" : "sleep 20",
      cwd: tmpdir(),
      preference: "auto",
      autoBackgroundMs: 0,
      signal: new AbortController().signal,
      onDelta: () => {},
    });
    assert.equal(running.kind, "backgrounded");
    const id = running.job.id;
    const first = manager.kill(id);
    const concurrent = manager.kill(id);
    assert.equal(manager.get(id)?.status, "running");
    assert.equal(manager.get(id)?.endedAt, null);
    assert.equal(manager.dismiss(id), false);
    assert.deepEqual(await Promise.all([first, concurrent]), [true, true]);
    assert.equal(manager.active().length, 0);
    assert.equal(manager.get(id)?.status, "killed");
    assert.equal(updates.filter((u) => u.status === "killed").length, 1);
    assert.equal(await manager.kill(id), false);
    assert.equal(manager.dismiss(id), true);
  } finally {
    await manager.killAll();
  }
});

test("session cleanup fences pending shell preparation before spawn and waits for its cleanup", async () => {
  const gate = Promise.withResolvers<void>();
  let cleaned = false;
  const manager = shellPlugin.createShellJobManager({
    getSandbox: () => ({
      prepareShellExecution: async ({ executable, args }) => {
        await gate.promise;
        return {
          executable,
          args: [...args],
          extraEnv: {},
          cleanup() {
            cleaned = true;
          },
        };
      },
    }),
  });
  const sessionId = newId("ses");
  const run = manager.run({
    sessionId,
    command: "echo blocked",
    cwd: tmpdir(),
    preference: "auto",
    autoBackgroundMs: 0,
    signal: new AbortController().signal,
    onDelta: () => {},
  });
  const cleanup = manager.killSession(sessionId);
  gate.resolve();
  assert.equal(await cleanup, 0);
  assert.equal(cleaned, true);
  assert.equal((await run).kind, "aborted");
  assert.deepEqual(manager.list(), []);
  await manager.killAll();
});

test("long-running command auto-promotes to a background job and shell_kill terminates its grandchild tree", async () => {
  const ctx = new Context();
  await ctx.plugin(toolsPlugin, {});
  await ctx.plugin(shellPlugin, {});
  const sessionId = newId("ses");
  const execCtx = {
    sessionId,
    turnId: newId("trn"),
    stepId: newId("stp"),
    callId: "call_bg",
    cwd: tmpdir(),
    workspaceRoot: tmpdir(),
    sokamiDataRoot: tmpdir(),
    modelSupportsImages: false,
    signal: new AbortController().signal,
    onDelta: () => {},
  };

  try {
    // Spawn a grandchild node process, print its PID, and sleep so foreground timeout triggers auto-backgrounding.
    const active = shellPlugin.describeActiveShell("auto");
    const isPowerShell = active.kind === "powershell" || active.kind === "pwsh";
    const cmd = isPowerShell
      ? `$gc = Start-Process -FilePath '${process.execPath}' -ArgumentList '-e','setTimeout(()=>{},60000)' -PassThru -WindowStyle Hidden; Write-Output "GC_PID=$($gc.Id)"; Start-Sleep -Seconds 60`
      : `"${process.execPath}" -e "setTimeout(()=>{},60000)" & printf 'GC_PID=%s\\n' "$!"; sleep 60`;
    const res = await ctx.tools.execute("shell", { command: cmd, timeoutMs: 2500 }, execCtx);
    assert.equal(res.isError, false);
    assert.equal(res.details?.backgrounded, true);
    const jobId = res.details?.jobId;
    assert.equal(typeof jobId, "string");

    // Wait briefly for GC_PID line to arrive in status output.
    let gcPid: number | undefined;
    for (let attempt = 0; attempt < 20; attempt++) {
      const status = await ctx.tools.execute("shell_status", { jobId: String(jobId) }, execCtx);
      const text = status.content[0]?.type === "text" ? status.content[0].text : "";
      const match = /GC_PID=(\d+)/.exec(text);
      if (match?.[1] !== undefined) {
        gcPid = Number(match[1]);
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(gcPid !== undefined, "expected grandchild PID from background job");
    assert.equal(isAlive(gcPid), true, "grandchild should be alive before shell_kill");

    const killed = await ctx.tools.execute("shell_kill", { jobId: String(jobId) }, execCtx);
    assert.equal(killed.isError, false);
    assert.equal(killed.details?.killed, true);

    await new Promise((r) => setTimeout(r, 300));
    assert.equal(isAlive(gcPid), false, "Win32 Job Object must terminate grandchild process too");
  } finally {
    await ctx.fiber.dispose();
  }
});

test("shell_wait yields immediately on steerSignal while leaving the background job running", async () => {
  const ctx = new Context();
  await ctx.plugin(toolsPlugin, {});
  await ctx.plugin(shellPlugin, {});
  const sessionId = newId("ses");
  const execCtx = {
    sessionId,
    turnId: newId("trn"),
    stepId: newId("stp"),
    callId: "call_wait_steer",
    cwd: tmpdir(),
    workspaceRoot: tmpdir(),
    sokamiDataRoot: tmpdir(),
    modelSupportsImages: false,
    signal: new AbortController().signal,
    onDelta: () => {},
  };

  try {
    const active = shellPlugin.describeActiveShell("auto");
    const sleepCmd = active.kind === "powershell" || active.kind === "pwsh" ? "Start-Sleep -Seconds 30" : "sleep 30";
    const started = await ctx.tools.execute("shell", { command: sleepCmd, background: true }, execCtx);
    assert.equal(started.isError, false);
    const jobId = String(started.details?.jobId ?? "");
    assert.ok(jobId.startsWith("job_"));

    const timeout = await ctx.tools.execute("shell_wait", { jobId, timeoutMs: 100 }, execCtx);
    assert.equal(timeout.isError, true);
    assert.equal(timeout.details?.timedOut, true);
    assert.equal(timeout.details?.status, "running");

    const steerAc = new AbortController();
    const t0 = Date.now();
    const waitPromise = ctx.tools.execute(
      "shell_wait",
      { jobId, timeoutMs: 30_000 },
      { ...execCtx, steerSignal: steerAc.signal },
    );
    setTimeout(() => steerAc.abort(), 50);

    const waitRes = await waitPromise;
    assert.ok(Date.now() - t0 < 2000, "shell_wait should yield promptly on steerSignal");
    assert.equal(waitRes.isError, false);
    assert.equal(waitRes.outcome, "completed");
    assert.equal(waitRes.details?.steered, true);
    assert.equal(waitRes.details?.status, "running");

    // Background job must still be running until explicitly killed.
    const status = await ctx.tools.execute("shell_status", { jobId }, execCtx);
    assert.equal(status.details?.status, "running");

    const killed = await ctx.tools.execute("shell_kill", { jobId }, execCtx);
    assert.equal(killed.details?.killed, true);
  } finally {
    await ctx.fiber.dispose();
  }
});

test("buildPowerShellFileInvocation toggles -NoProfile via loadProfile option", () => {
  const withoutProfile = shellPlugin.buildPowerShellFileInvocation("Write-Output 1");
  try {
    assert.ok(withoutProfile.args.includes("-NoProfile"));
  } finally {
    withoutProfile.cleanup();
  }

  const withProfile = shellPlugin.buildPowerShellFileInvocation("Write-Output 1", true);
  try {
    assert.equal(withProfile.args.includes("-NoProfile"), false);
  } finally {
    withProfile.cleanup();
  }
});

test("ShellJobManager supports promoteCall, throttled live job updates, readOutput, killCall, and dismiss", async () => {
  const updates: shellPlugin.BackgroundJobInfo[] = [];
  const removed: string[] = [];
  const manager = shellPlugin.createShellJobManager({
    onJobUpdated: (info) => updates.push(info),
    onJobRemoved: (jobId) => removed.push(jobId),
  });
  const sessionId = newId("ses");
  try {
    // 1. promoteCall turns an in-flight foreground run into a background job that streams live updates and supports dismiss.
    const fgPromise = manager.run({
      sessionId,
      callId: "call_promote",
      command: `node -e "console.log('FIRST_LINE'); setTimeout(() => { console.log('SECOND_LINE'); process.exit(0); }, 450)"`,
      cwd: tmpdir(),
      preference: "auto",
      autoBackgroundMs: 30_000,
      signal: new AbortController().signal,
      onDelta: () => {},
    });
    const promoted = manager.promoteCall("call_promote");
    assert.ok(promoted !== undefined);
    const fgOutcome = await fgPromise;
    assert.equal(fgOutcome.kind, "backgrounded");
    assert.equal(fgOutcome.job.id, promoted.id);
    // Cannot dismiss while still running.
    assert.equal(manager.dismiss(promoted.id), false);

    const finished = await manager.wait(promoted.id, 10_000, new AbortController().signal);
    assert.equal(finished?.status, "exited");
    const full = manager.readOutput(promoted.id);
    assert.ok(full !== undefined);
    assert.equal(full.info.retainedBytes, Buffer.byteLength(full.output));
    assert.equal(full.info.exitSignal, null);
    assert.ok(full.output.includes("FIRST_LINE"));
    assert.ok(full.output.includes("SECOND_LINE"));
    assert.ok(
      updates.some((u) => u.id === promoted.id && u.status === "exited" && u.outputTail.includes("SECOND_LINE")),
    );
    assert.equal(manager.dismiss(promoted.id), true);
    assert.deepEqual(removed, [promoted.id]);
    assert.equal(manager.get(promoted.id), undefined);

    // 2. killCall terminates a single foreground call cleanly as aborted.
    const active = shellPlugin.describeActiveShell("auto");
    const sleepCmd = active.kind === "powershell" || active.kind === "pwsh" ? "Start-Sleep -Seconds 30" : "sleep 30";
    const killPromise = manager.run({
      sessionId,
      callId: "call_kill_fg",
      command: sleepCmd,
      cwd: tmpdir(),
      preference: "auto",
      autoBackgroundMs: 30_000,
      signal: new AbortController().signal,
      onDelta: () => {},
    });
    assert.equal(await manager.killCall("call_kill_fg"), true);
    const killOutcome = await killPromise;
    assert.equal(killOutcome.kind, "aborted");
  } finally {
    await manager.killAll();
  }
});

test("F-P1-29: ShellJobManager places PowerShell wrappers in host-owned shell-wrappers/ (never sandboxTempDir) and passes readOnlyDirs", async () => {
  if (process.platform !== "win32") return;
  const root = mkdtempSync(join(tmpdir(), "sokami-shell-wrapper-iso-"));
  const wsDir = join(root, "workspace");
  const sandboxTmpDir = join(root, "sandbox-tmp", "ses_1");
  const wrapperDir = join(root, "shell-wrappers");
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(sandboxTmpDir, { recursive: true });

  let capturedReadOnlyDirs: readonly string[] | undefined;
  let capturedFileArg: string | undefined;
  const manager = shellPlugin.createShellJobManager({
    getSandbox: () => ({
      getMode: () => "workspace-write",
      getOrCreateSessionTempDir: () => sandboxTmpDir,
      getOrCreateShellWrapperDir: () => {
        mkdirSync(wrapperDir, { recursive: true });
        return wrapperDir;
      },
      prepareShellExecution: async (input) => {
        capturedReadOnlyDirs = input.readOnlyDirs;
        const fileIdx = input.args.indexOf("-File");
        capturedFileArg = fileIdx >= 0 ? input.args[fileIdx + 1] : undefined;
        return { executable: input.executable, args: [...input.args], extraEnv: {} };
      },
    }),
  });

  try {
    const res = await manager.run({
      sessionId: newId("ses"),
      command: "Write-Output 'HELLO_WRAPPER_DIR'",
      cwd: wsDir,
      workspaceRoot: wsDir,
      preference: "powershell",
      autoBackgroundMs: 15_000,
      signal: new AbortController().signal,
      onDelta: () => {},
    });
    assert.equal(res.kind, "exited");
    assert.equal(res.exitCode, 0);
    assert.match(res.output, /HELLO_WRAPPER_DIR/);
    assert.ok(capturedFileArg !== undefined, "expected PowerShell -File wrapper argument");
    assert.ok(
      capturedFileArg.toLowerCase().startsWith(wrapperDir.toLowerCase()),
      `wrapper script must live in ${wrapperDir}, got ${capturedFileArg}`,
    );
    assert.equal(
      capturedFileArg.toLowerCase().startsWith(sandboxTmpDir.toLowerCase()),
      false,
      "wrapper script MUST NOT live in sandbox-writable sandboxTempDir",
    );
    assert.deepEqual(capturedReadOnlyDirs, [wrapperDir]);
  } finally {
    await manager.killAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("F-P1-35: foreground onAbort settles cleanly within bounded timeout even when child spawns lingering stdout holder", async () => {
  const root = mkdtempSync(join(tmpdir(), "sokami-shell-f-p1-35-"));
  const manager = shellPlugin.createShellJobManager();
  try {
    const ac = new AbortController();
    const runPromise = manager.run({
      sessionId: newId("ses"),
      command: `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000)"`,
      cwd: root,
      preference: "auto",
      autoBackgroundMs: 60_000,
      signal: ac.signal,
      onDelta: () => {},
    });
    setTimeout(() => ac.abort(), 150);
    const t0 = Date.now();
    const outcome = await runPromise;
    const elapsed = Date.now() - t0;
    assert.equal(outcome.kind, "aborted");
    assert.ok(elapsed < 5_000, `foreground abort must settle within bounded grace timeout, took ${elapsed}ms`);
  } finally {
    await manager.killAll();
    rmSync(root, { recursive: true, force: true });
  }
});
