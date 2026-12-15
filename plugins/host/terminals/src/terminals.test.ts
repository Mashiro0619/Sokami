// Real Windows ConPTY + @xterm/headless reattach tests for `@sokami/host-terminals`.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import { newId, type ProjectId, type TerminalId } from "@sokami/contracts";
import { TerminalService } from "./service.ts";
import { buildCleanPtyEnv, detectAvailableShells } from "./shells.ts";

test("buildCleanPtyEnv strips ELECTRON_RUN_AS_NODE case-insensitively and sets xterm-256color", () => {
  const env = buildCleanPtyEnv({
    PATH: "C:\\Windows",
    ELECTRON_RUN_AS_NODE: "1",
    electron_run_as_node: "1",
  });
  assert.equal("ELECTRON_RUN_AS_NODE" in env, false);
  assert.equal("electron_run_as_node" in env, false);
  assert.equal(env.TERM, "xterm-256color");
  assert.equal(env.COLORTERM, "truecolor");
});

test("detectAvailableShells finds at least one Windows shell and PTY executes UTF-8 command + reattaches snapshot + exits cleanly", async () => {
  const shells = detectAvailableShells();
  assert.ok(shells.length >= 1, "expected at least one shell on host");

  const projectDir = mkdtempSync(join(tmpdir(), "sokami-pty-test-"));
  const projectId: ProjectId = newId("prj");
  const chunks: string[] = [];
  const events: string[] = [];
  const exits: { terminalId: TerminalId; exitCode: number | null }[] = [];

  const ctx = new Context();
  const service = new TerminalService(ctx, {
    projects: {
      get: (id) =>
        id === projectId
          ? ({ id, name: "pty-proj", path: projectDir, createdAt: 1, updatedAt: 1, missing: false } as never)
          : undefined,
    },
    getDefaultShell: () => "auto",
    now: Date.now,
    onData: (_id, data, seq) => assert.equal(seq, chunks.push(data)),
    onRemoved: (id) => events.push(`removed:${id}`),
    onExit: (terminalId, exitCode) => exits.push({ terminalId, exitCode }),
    onUpdated: (terminal) => events.push(`${terminal.status}:${terminal.id}`),
    logWarn: () => {},
  });

  try {
    const created = service.create({
      projectId,
      shell: process.platform === "win32" ? "cmd" : "auto",
      cols: 100,
      rows: 24,
    });
    assert.equal(created.status, "running");
    assert.ok(created.pid > 0);

    // Wait briefly for prompt, write UTF-8 echo + marker, verify live output and serialized reattach snapshot!
    await new Promise((r) => setTimeout(r, 300));
    await service.write(created.id, "echo SOKAMI_PTY_OK_你好世界\r\n");

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !chunks.join("").includes("SOKAMI_PTY_OK_你好世界")) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(chunks.join("").includes("SOKAMI_PTY_OK_你好世界"), `Missing marker in output: ${chunks.join("")}`);

    // Resize + attach snapshot must contain our marker!
    const attached = await service.attach(created.id, 110, 28);
    assert.ok(attached.seq > 0 && attached.seq <= chunks.length);
    assert.equal(attached.terminal.cols, 110);
    assert.equal(attached.terminal.rows, 28);
    assert.ok(
      attached.snapshot.includes("SOKAMI_PTY_OK_你好世界"),
      `Expected serialized snapshot to preserve output, got: ${attached.snapshot.slice(0, 300)}`,
    );

    // Clean close kills process cleanly with zero hang.
    const closing = service.close(created.id);
    const again = service.close(created.id);
    assert.equal(service.list(projectId)[0]?.status, "stopping");
    await assert.rejects(service.write(created.id, "unaccepted"), /no longer accepting input/);
    const [closed, duplicate] = await Promise.all([closing, again]);
    assert.equal(closed && duplicate, true);
    assert.deepEqual(events, [
      `running:${created.id}`,
      `stopping:${created.id}`,
      `exited:${created.id}`,
      `removed:${created.id}`,
    ]);
    assert.equal(await service.close(created.id), false);
    assert.equal(exits.length, 1);
    assert.equal(service.list(projectId).length, 0);
  } finally {
    await service.disposeAll();
    rmSync(projectDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function isPidAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

function listOpenConsoleChildren(parentPid: number): number[] {
  if (process.platform !== "win32") return [];
  try {
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `@(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${parentPid} AND Name = 'OpenConsole.exe'" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ProcessId) -join ','`,
      ],
      { encoding: "utf8", windowsHide: true, timeout: 5000 },
    ).trim();
    return out === "" ? [] : out.split(",").filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

test("F-P0-05: PTY binds Win32 Job Object so close() and sudden Host crash zero grandchild processes and OpenConsole.exe", async () => {
  if (process.platform !== "win32") return;

  const projectDir = mkdtempSync(join(tmpdir(), "sokami-pty-job-"));
  const grandchildScript = join(projectDir, "grandchild.cjs");
  const pidFileClose = join(projectDir, "gc-close.pid");
  const pidFileCrash = join(projectDir, "gc-crash.pid");
  writeFileSync(
    grandchildScript,
    'const fs = require("node:fs"); fs.writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);\n',
    "utf8",
  );

  // Part 1: Normal service.close() tears down grandchild AND leaves zero OpenConsole.exe orphans under this process.
  const projectId: ProjectId = newId("prj");
  const service = new TerminalService(new Context(), {
    projects: {
      get: (id) =>
        id === projectId
          ? ({ id, name: "pty-job", path: projectDir, createdAt: 1, updatedAt: 1, missing: false } as never)
          : undefined,
    },
    getDefaultShell: () => "cmd",
    now: Date.now,
    onData: () => {},
    onRemoved: () => {},
    onExit: () => {},
    onUpdated: () => {},
    logWarn: () => {},
  });
  let gcClosePid = 0;
  try {
    const created = service.create({ projectId, shell: "cmd", cols: 80, rows: 24 });
    await new Promise((r) => setTimeout(r, 300));
    await service.write(created.id, `"${process.execPath}" "${grandchildScript}" "${pidFileClose}"\r\n`);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !existsSync(pidFileClose)) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(existsSync(pidFileClose), "grandchild process did not write PID file");
    gcClosePid = Number(readFileSync(pidFileClose, "utf8").trim());
    assert.ok(gcClosePid > 0 && isPidAlive(gcClosePid), `expected grandchild PID ${gcClosePid} alive`);

    assert.equal(await service.close(created.id), true);
    const settleDeadline = Date.now() + 4000;
    while (Date.now() < settleDeadline && (isPidAlive(gcClosePid) || listOpenConsoleChildren(process.pid).length > 0)) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(isPidAlive(gcClosePid), false, `grandchild PID ${gcClosePid} survived PTY close`);
    assert.deepEqual(listOpenConsoleChildren(process.pid), [], "OpenConsole.exe orphan leaked after PTY close");
  } finally {
    await service.disposeAll();
    if (gcClosePid > 0 && isPidAlive(gcClosePid)) {
      try {
        process.kill(gcClosePid, "SIGKILL");
      } catch {}
    }
  }

  // Part 2: Simulated sudden Host crash (hard-kill helper hosting ManagedPtySession) -> OS closes Win32 Job handle
  // with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE and atomically terminates the grandchild process tree!
  const helperScript = join(projectDir, "host-crash-helper.mjs");
  const ptyModUrl = pathToFileURL(join(import.meta.dirname, "pty-session.ts")).href;
  const shellsModUrl = pathToFileURL(join(import.meta.dirname, "shells.ts")).href;
  writeFileSync(
    helperScript,
    [
      `import { ManagedPtySession } from ${JSON.stringify(ptyModUrl)};`,
      `import { resolveTerminalShell } from ${JSON.stringify(shellsModUrl)};`,
      `const shell = resolveTerminalShell("cmd");`,
      `const pty = new ManagedPtySession({`,
      `  id: "trm_crash_test",`,
      `  projectId: null,`,
      `  title: "crash",`,
      `  shell,`,
      `  cwd: ${JSON.stringify(projectDir)},`,
      `  cols: 80,`,
      `  rows: 24,`,
      `  now: Date.now,`,
      `  onData: () => {},`,
      `  onUpdated: () => {},`,
      `  onExit: () => {},`,
      `  logWarn: () => {},`,
      `});`,
      `await new Promise((r) => setTimeout(r, 300));`,
      `await pty.write(${JSON.stringify(`"${process.execPath}" "${grandchildScript}" "${pidFileCrash}"\r\n`)});`,
      `setInterval(() => {}, 1000);`,
    ].join("\n"),
    "utf8",
  );

  const helper = spawn(process.execPath, [helperScript], {
    cwd: process.cwd(),
    stdio: "ignore",
    windowsHide: true,
  });
  let gcCrashPid = 0;
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !existsSync(pidFileCrash)) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(existsSync(pidFileCrash), "crash-test grandchild did not start");
    gcCrashPid = Number(readFileSync(pidFileCrash, "utf8").trim());
    assert.ok(gcCrashPid > 0 && isPidAlive(gcCrashPid), `expected crash-test grandchild ${gcCrashPid} alive`);

    // Hard-kill helper process directly (no graceful shutdown, no taskkill): ONLY Win32 Job Object can kill grandchild!
    helper.kill("SIGKILL");
    const exitDeadline = Date.now() + 5000;
    while (Date.now() < exitDeadline && isPidAlive(gcCrashPid)) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(isPidAlive(gcCrashPid), false, `grandchild PID ${gcCrashPid} leaked after sudden Host crash`);
  } finally {
    try {
      helper.kill("SIGKILL");
    } catch {}
    if (gcCrashPid > 0 && isPidAlive(gcCrashPid)) {
      try {
        process.kill(gcCrashPid, "SIGKILL");
      } catch {}
    }
    rmSync(projectDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
