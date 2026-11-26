// Tests for `@sokami/host-tool-shell`: UTF-8 + LASTEXITCODE PowerShell execution, Win32 Job Object grandchild kill,
// and automatic background promotion (`shell_status` / `shell_wait` / `shell_kill`).

import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId } from "@sokami/contracts";
import * as toolsPlugin from "@sokami/host-tools";
import * as shellPlugin from "./index.ts";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("shell runs UTF-8 commands cleanly and propagates non-zero native exit codes", async () => {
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
    const ok = await ctx.tools.execute("shell", { command: "Write-Output '你好 Sokami'" }, execCtx);
    assert.equal(ok.isError, false);
    assert.ok(ok.content[0]?.type === "text" && ok.content[0].text.includes("你好 Sokami"));
    // P1-10: `-OutputFormat Text` prevents `#< CLIXML` XML pollution on Windows PowerShell 5.1!
    assert.equal(ok.content[0]?.type === "text" && ok.content[0].text.includes("CLIXML"), false);

    const fail = await ctx.tools.execute("shell", { command: "cmd /c 'exit 7'" }, execCtx);
    assert.equal(fail.isError, true);
    assert.equal(fail.details?.exitCode, 7);

    // P1-10: Trailing succeeding PowerShell cmdlet after non-zero native exit code must NOT false-fail!
    const recovered = await ctx.tools.execute(
      "shell",
      { command: "cmd /c 'exit 1'; Write-Output 'recovered-ok'" },
      execCtx,
    );
    assert.equal(recovered.isError, false);
    assert.ok(recovered.content[0]?.type === "text" && recovered.content[0].text.includes("recovered-ok"));

    // P1-10: >8 KB command executes cleanly via temp .ps1 fallback without Win32 ENAMETOOLONG!
    const bigPad = "x".repeat(9000);
    const bigRes = await ctx.tools.execute("shell", { command: `# ${bigPad}\nWrite-Output 'BIG_OK'` }, execCtx);
    assert.equal(bigRes.isError, false);
    assert.ok(bigRes.content[0]?.type === "text" && bigRes.content[0].text.includes("BIG_OK"));
  } finally {
    await ctx.fiber.dispose();
  }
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
    const cmd = `$gc = Start-Process -FilePath '${process.execPath}' -ArgumentList '-e','setTimeout(()=>{},60000)' -PassThru -WindowStyle Hidden; Write-Output "GC_PID=$($gc.Id)"; Start-Sleep -Seconds 60`;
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
