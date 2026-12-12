// Real Windows ConPTY + @xterm/headless reattach tests for `@sokami/host-terminals`.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
