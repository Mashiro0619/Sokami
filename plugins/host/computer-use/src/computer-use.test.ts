import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { Context } from "@deepseek-ai/cordis";
import { type JsonObject, newId, type SessionId } from "@sokami/contracts";
import type { ResourceMeta } from "@sokami/host-resources/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { ToolExecutionContext, ToolTargetDescriptor } from "@sokami/host-tools";
import tarStream from "tar-stream";
import {
  AgentDesktopCliBackend,
  buildAgentDesktopArgv,
  type ComputerUseBackend,
  parseAgentDesktopEnvelope,
} from "./backend.ts";
import {
  defaultReleaseAssetName,
  installAgentDesktopBinary,
  RECOMMENDED_AGENT_DESKTOP_VERSION,
} from "./binary-manager.ts";
import {
  evaluateTargetPolicy,
  extractSnapshotIdFromRef,
  normalizeWindowHandle,
  type TargetDescriptor,
} from "./policy.ts";
import { ComputerUseService } from "./service.ts";
import { probeWin32WindowAtPoint } from "./win32-window-probe.ts";

async function makeTarGz(entries: ReadonlyArray<{ name: string; content: Buffer }>): Promise<Buffer> {
  const pack = tarStream.pack();
  const chunks: Buffer[] = [];
  pack.on("data", (chunk: unknown) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  });
  for (const entry of entries) {
    pack.entry({ name: entry.name }, entry.content);
  }
  pack.finalize();
  await new Promise<void>((resolve, reject) => {
    pack.once("end", resolve);
    pack.once("error", reject);
  });
  return gzipSync(Buffer.concat(chunks));
}

function makeExecCtx(sessionId: SessionId, modelSupportsImages = true): ToolExecutionContext {
  return {
    sessionId,
    turnId: newId("trn"),
    stepId: newId("stp"),
    callId: "call_1",
    projectId: null,
    cwd: ".",
    workspaceRoot: ".",
    sokamiDataRoot: ".",
    delegationDepth: 0,
    modelSupportsImages,
    signal: new AbortController().signal,
    onDelta: () => {},
  };
}

describe("@sokami/host-computer-use", () => {
  it("builds CLI argv with --headed/--session and parses JSON envelopes cleanly", () => {
    const argv = buildAgentDesktopArgv(["type", "@s1:e4", "--stdin"], {
      sessionId: "ses_123",
      agentId: "ses_123",
      headed: true,
    });
    assert.deepEqual(argv, ["--headed", "--session", "ses_123", "--agent-id", "ses_123", "type", "@s1:e4", "--stdin"]);

    const env = parseAgentDesktopEnvelope<{ ref_count: number }>(
      'warn: banner\n{"ok":true,"command":"snapshot","data":{"ref_count":12}}\n',
      "",
      0,
    );
    assert.equal(env.ok, true);
    assert.equal(env.data?.ref_count, 12);

    assert.equal(extractSnapshotIdFromRef("@s8f3k2p9:e14"), "s8f3k2p9");
    assert.equal(extractSnapshotIdFromRef("invalid"), null);
  });

  it("blocks Sokami self PID/HWND/w-<dec>/app, password managers, and Windows UAC prompts", () => {
    const selfId = { pids: [4242, 4243], hwnds: ["0x0012a4f0"] };

    assert.equal(normalizeWindowHandle("w-1221872"), "0x12a4f0");
    assert.equal(evaluateTargetPolicy({ pid: 4242 }, selfId).category, "self");
    assert.equal(evaluateTargetPolicy({ hwnd: "0x12A4F0" }, selfId).category, "self");
    assert.equal(evaluateTargetPolicy({ hwnd: "w-1221872" }, selfId).category, "self");
    assert.equal(evaluateTargetPolicy({ app: "Sokami.exe" }, selfId).category, "self");
    assert.equal(evaluateTargetPolicy({ app: "1Password.exe" }, selfId).category, "credential_vault");
    assert.equal(evaluateTargetPolicy({ app: "KeePassXC" }, selfId).category, "credential_vault");
    assert.equal(evaluateTargetPolicy({ app: "Bitwarden" }, selfId).category, "credential_vault");
    assert.equal(evaluateTargetPolicy({ app: "CredentialUIBroker.exe" }, selfId).category, "os_security");
    assert.equal(evaluateTargetPolicy({ app: "consent.exe" }, selfId).category, "os_security");
    assert.equal(evaluateTargetPolicy({ windowTitle: "User Account Control" }, selfId).blocked, true);
    assert.equal(evaluateTargetPolicy({ app: "Notepad.exe", pid: 9999, hwnd: "w-9999" }, selfId).blocked, false);
  });

  it("exposes ZERO tools by default, enables 5 tools per-session in memory (inherited by child), escalates POLICY_DENIED to single-use --headed, and stages screenshots", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "sokami-cu-test-"));
    const rootSession = newId("ses");
    const childSession = newId("ses");
    const calls: Array<{ args: readonly string[]; headed: boolean; stdin?: string }> = [];
    let askDecision: "allow_once" | "deny" = "allow_once";
    let askCalls = 0;

    const backend: ComputerUseBackend = {
      runCommand: async (args, opts) => {
        calls.push({
          args,
          headed: opts.headed === true,
          ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
        });
        const cmd = args[0];
        if (cmd === "status") {
          return {
            ok: true,
            data: {
              version: "1.4.1",
              permissions: {
                accessibility: { state: "granted" },
                screen_recording: { state: "denied" },
              },
            } as never,
          };
        }
        if (cmd === "snapshot") {
          return {
            ok: true,
            data: {
              app: "Notepad",
              window: { id: "w-34952", title: "Untitled - Notepad" },
              snapshot_id: "s1234",
              ref_count: 1,
              tree: {
                role: "window",
                name: "Untitled - Notepad",
                children: [{ role: "textbox", ref_id: "@s1234:e1" }],
              },
            } as never,
          };
        }
        if (cmd === "press" && args[1] === "Alt+F4") {
          return {
            ok: false,
            error: {
              code: "POLICY_DENIED",
              message: "Key combo 'Alt+F4' is blocked for safety; pass --force to override",
              suggestion: "Pass --force only if the user asked for this key combo",
            },
          };
        }
        if (cmd === "click" && opts.headed !== true) {
          return {
            ok: false,
            error: {
              code: "POLICY_DENIED",
              message: "Control does not support headless InvokePattern; pass --headed for physical click.",
            },
          };
        }
        if (cmd === "click" && opts.headed === true) {
          return { ok: true, data: { clicked: true } as never };
        }
        if (cmd === "type" || cmd === "mouse-click" || cmd === "hover" || cmd === "press") {
          return { ok: true, data: { ok: true } as never };
        }
        if (cmd === "screenshot") {
          // 1x1 transparent PNG returned in upstream `data.data` field
          const pngB64 =
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
          return { ok: true, data: { data: pngB64, format: "png", width: 1, height: 1 } as never };
        }
        return { ok: true, data: [] as never };
      },
    };

    const sessionsMap = new Map<SessionId, SessionSummary>([
      [childSession, { id: childSession, parentSessionId: rootSession } as SessionSummary],
    ]);
    const stagedResources: ResourceMeta[] = [];

    const service = new ComputerUseService(new Context(), {
      dataDir,
      backend,
      getSelfIdentity: async () => ({ pids: [5555], hwnds: ["0x5555"] }),
      getSessions: () => ({ getSummary: (id) => sessionsMap.get(id) }),
      getPermissions: () => ({
        askExternal: async () => {
          askCalls += 1;
          return { outcome: "selected", choiceId: askDecision };
        },
      }),
      getResources: () => ({
        createFromBuffer: async (input) => {
          const meta: ResourceMeta = {
            id: newId("res"),
            sha256: "abc",
            kind: input.kind,
            mimeType: input.mimeType,
            filename: input.filename ?? null,
            sizeBytes: input.data.byteLength,
            width: 1,
            height: 1,
            sessionId: input.sessionId ?? null,
            meta: null,
            createdAt: Date.now(),
          };
          stagedResources.push(meta);
          return meta;
        },
        ensureImageVariant: async (_id) => ({
          mimeType: "image/png",
          width: 1,
          height: 1,
          sizeBytes: 3,
          resized: false,
          buffer: Buffer.from("png"),
        }),
        delete: async () => true,
      }),
      getSettings: () => undefined,
      getRpc: () => undefined,
      probeWindowAtPoint: () => ({ hwnd: "0x8888", pid: 9999, app: "Notepad.exe", windowTitle: "Untitled - Notepad" }),
      probeForegroundWindow: () => ({
        hwnd: "0x8888",
        pid: 9999,
        app: "Notepad.exe",
        windowTitle: "Untitled - Notepad",
      }),
    });

    try {
      // 1. Default OFF -> zero tools (no Prompt Cache pollution!).
      assert.equal(service.buildToolsForSession({ sessionId: rootSession, projectId: null, cwd: "." }).length, 0);
      assert.equal(service.getSessionGrant(rootSession).granted, false);

      // 2. Grant in memory -> 5 tools appear for both root and child subagent.
      service.setSessionGrant(rootSession, true);
      const tools = service.buildToolsForSession({ sessionId: rootSession, projectId: null, cwd: "." });
      assert.equal(tools.length, 5);
      assert.equal(service.getSessionGrant(childSession).granted, true);
      assert.equal(service.getSessionGrant(childSession).inherited, true);

      const snapshotTool = tools.find((t) => t.name === "desktop_snapshot");
      const actTool = tools.find((t) => t.name === "desktop_act");
      const batchTool = tools.find((t) => t.name === "desktop_batch");
      const shotTool = tools.find((t) => t.name === "desktop_screenshot");
      assert.ok(snapshotTool && actTool && batchTool && shotTool);

      // 3. Hard blocklist blocks 1Password before CLI is even invoked!
      const blockedVault = await snapshotTool.execute({ app: "1Password" }, makeExecCtx(rootSession));
      assert.equal(blockedVault.isError, true);
      assert.equal(blockedVault.outcome, "denied");
      assert.equal(calls.length, 0);

      // 4. Snapshot Notepad succeeds & caches snapshot target.
      const snapRes = await snapshotTool.execute({ app: "Notepad" }, makeExecCtx(rootSession));
      assert.equal(snapRes.isError, false);

      // 5. `type` pipes secret text via `--stdin`, NOT process argv!
      const typeRes = await actTool.execute(
        { action: "type", ref: "@s1234:e1", text: "super-secret-value" },
        makeExecCtx(rootSession),
      );
      assert.equal(typeRes.isError, false);
      const typeCall = calls.find((c) => c.args[0] === "type");
      assert.equal(typeCall?.stdin, "super-secret-value");
      assert.equal(typeCall?.args.includes("super-secret-value"), false);

      // 6. POLICY_DENIED escalates via askExternal -> single-use `--headed` retry!
      askDecision = "allow_once";
      const clickOk = await actTool.execute({ action: "click", ref: "@s1234:e1" }, makeExecCtx(rootSession));
      assert.equal(clickOk.isError, false);
      assert.equal(askCalls, 1);
      assert.equal(calls.filter((c) => c.args[0] === "click").length, 2);
      assert.equal(calls.at(-1)?.headed, true);

      // 7. Denied escalation fails closed without running `--headed`.
      askDecision = "deny";
      const clickDenied = await actTool.execute({ action: "click", ref: "@s1234:e1" }, makeExecCtx(rootSession));
      assert.equal(clickDenied.isError, true);
      assert.equal(clickDenied.outcome, "denied");
      assert.equal(askCalls, 2);

      // 7b. Blocked dangerous key chord does NOT prompt `--headed`, and `press` forwards `--app`/`--window-id`!
      const dangerousKey = await actTool.execute(
        { action: "press", key: "Alt+F4", app: "Notepad", windowId: "w-34952" },
        makeExecCtx(rootSession),
      );
      assert.equal(dangerousKey.isError, true);
      assert.equal(dangerousKey.outcome, "denied");
      assert.equal(askCalls, 2); // unchanged: did NOT escalate blocked combo to --headed!
      const pressCall = calls.find((c) => c.args[0] === "press");
      assert.deepEqual(pressCall?.args, ["press", "Alt+F4", "--app", "Notepad", "--window-id", "w-34952"]);

      // 7c. `mouse-click` & `hover` use `--xy=x,y` (never `--x`/`--y`).
      await actTool.execute({ action: "mouse-click", x: 100, y: 200 }, makeExecCtx(rootSession));
      assert.deepEqual(calls.at(-1)?.args, ["mouse-click", "--xy=100,200"]);
      await actTool.execute({ action: "hover", x: -50, y: 80 }, makeExecCtx(rootSession));
      assert.deepEqual(calls.at(-1)?.args, ["hover", "--xy=-50,80"]);

      // 7d. `desktop_batch` enforces strict allowlist & blocks `clipboard-get`, `launch`, `force: true`, and sensitive title!
      const disallowedBatch = await batchTool.execute(
        { commands: [{ command: "clipboard-get" }] },
        makeExecCtx(rootSession),
      );
      assert.equal(disallowedBatch.isError, true);
      assert.equal(disallowedBatch.outcome, "denied");

      const forcedBatch = await batchTool.execute(
        { commands: [{ command: "press", args: { combo: "Alt+F4", force: true } }] },
        makeExecCtx(rootSession),
      );
      assert.equal(forcedBatch.isError, true);
      assert.equal(forcedBatch.outcome, "denied");

      const vaultTitleBatch = await batchTool.execute(
        { commands: [{ command: "focus-window", args: { title: "1Password Vault" } }] },
        makeExecCtx(rootSession),
      );
      assert.equal(vaultTitleBatch.isError, true);
      assert.equal(vaultTitleBatch.outcome, "denied");

      // 8. Screenshot uses positional `[PATH]` + `--screen` (NO `--output`/`--display`), reads `data.data`, stages into ctx.resources.
      const shotRes = await shotTool.execute({ display: 0 }, makeExecCtx(rootSession, true));
      assert.equal(shotRes.isError, false);
      const shotArgs = calls.find((c) => c.args[0] === "screenshot")?.args ?? [];
      assert.equal(shotArgs.includes("--output"), false);
      assert.equal(shotArgs.includes("--display"), false);
      assert.equal(shotArgs.includes("--screen"), true);
      assert.equal(stagedResources.length, 1);
      assert.ok(shotRes.content.some((p) => p.type === "image"));

      // 8b. Doctor parses upstream `{ state: "granted" | "denied" }` permission objects accurately.
      const managedDir = join(dataDir, "computer-use", "bin", "1.4.1");
      mkdirSync(managedDir, { recursive: true });
      writeFileSync(join(managedDir, process.platform === "win32" ? "agent-desktop.exe" : "agent-desktop"), "stub");
      const doc = await service.doctor();
      assert.equal(doc.binaryFound, true);
      assert.equal(doc.binaryVersion, "1.4.1");
      assert.equal(doc.recommendedVersion, "1.4.1");
      assert.equal(doc.accessibilityGranted, true);
      assert.equal(doc.screenRecordingGranted, false);

      // 9. Session delete clears memory grant.
      service.handleSessionDeleted(rootSession);
      assert.equal(service.getSessionGrant(rootSession).granted, false);
    } finally {
      service.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("installs managed agent-desktop .tar.gz archives with fail-closed checksums.txt verification and colocated helpers", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "sokami-cu-bin-"));
    const winExe = Buffer.alloc(128, 0x42);
    const winTarball = await makeTarGz([{ name: "agent-desktop.exe", content: winExe }]);
    const winSha = createHash("sha256").update(winTarball).digest("hex");
    const winAsset = defaultReleaseAssetName("1.4.1", "win32", "x64");
    assert.equal(winAsset, "agent-desktop-v1.4.1-x86_64-pc-windows-msvc.tar.gz");

    const macExe = Buffer.alloc(96, 0x33);
    const macHelper = Buffer.alloc(80, 0x44);
    const macTarball = await makeTarGz([
      { name: "agent-desktop", content: macExe },
      { name: "agent-desktop-macos-helper", content: macHelper },
    ]);
    const macSha = createHash("sha256").update(macTarball).digest("hex");
    const macAsset = defaultReleaseAssetName("1.4.1", "darwin", "arm64");
    assert.equal(macAsset, "agent-desktop-v1.4.1-aarch64-apple-darwin.tar.gz");

    const checksumsText = `${winSha}  ${winAsset}\n${macSha}  ${macAsset}\n`;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/checksums.txt")) return new Response(checksumsText, { status: 200 });
      if (url.endsWith(`/${winAsset}`)) return new Response(new Uint8Array(winTarball), { status: 200 });
      if (url.endsWith(`/${macAsset}`)) return new Response(new Uint8Array(macTarball), { status: 200 });
      return new Response("not found", { status: 404 });
    };

    try {
      // Fail closed if checksums.txt is unreachable and no expectedSha256 is provided!
      await assert.rejects(
        () =>
          installAgentDesktopBinary({
            dataDir,
            version: "1.4.1",
            platform: "win32",
            arch: "x64",
            fetchFn: async () => new Response("nope", { status: 404 }),
          }),
        /Refusing unverified binary installation/,
      );

      // Fail closed on custom downloadUrl without expectedSha256!
      await assert.rejects(
        () =>
          installAgentDesktopBinary({
            dataDir,
            version: "1.4.1",
            downloadUrl: "https://example.com/agent-desktop.tar.gz",
            fetchFn: mockFetch,
          }),
        /without an explicit expectedSha256/,
      );

      // Fail closed on SHA-256 mismatch!
      await assert.rejects(
        () =>
          installAgentDesktopBinary({
            dataDir,
            version: "1.4.1",
            downloadUrl: `https://example.com/${winAsset}`,
            expectedSha256: "0".repeat(64),
            platform: "win32",
            arch: "x64",
            fetchFn: mockFetch,
          }),
        /SHA-256 checksum mismatch/,
      );

      // Windows release tarball downloads, verifies checksums.txt, and extracts agent-desktop.exe!
      const winInstalled = await installAgentDesktopBinary({
        dataDir,
        version: "1.4.1",
        platform: "win32",
        arch: "x64",
        fetchFn: mockFetch,
      });
      assert.equal(winInstalled.ok, true);
      assert.equal(winInstalled.sha256, winSha);
      assert.ok(existsSync(winInstalled.binaryPath));
      assert.deepEqual(readFileSync(winInstalled.binaryPath), winExe);

      // macOS release tarball extracts both agent-desktop and colocated agent-desktop-macos-helper!
      const macDataDir = mkdtempSync(join(tmpdir(), "sokami-cu-mac-"));
      try {
        const macInstalled = await installAgentDesktopBinary({
          dataDir: macDataDir,
          version: "1.4.1",
          platform: "darwin",
          arch: "arm64",
          fetchFn: mockFetch,
        });
        assert.ok(existsSync(macInstalled.binaryPath));
        assert.ok(existsSync(join(macDataDir, "computer-use", "bin", "1.4.1", "agent-desktop-macos-helper")));
      } finally {
        rmSync(macDataDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("F-P0-04: gates fullscreen desktop_screenshot and enforces fail-closed HWND lookup on bare coordinates and targetless press in desktop_act & desktop_batch", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "sokami-cu-p0-04-"));
    const sessionId = newId("ses");
    let backendCalls = 0;
    let pointHit: TargetDescriptor | null = null;
    let fgHit: TargetDescriptor | null = null;

    const backend: ComputerUseBackend = {
      runCommand: async () => {
        backendCalls += 1;
        return { ok: true, data: { ok: true } as never };
      },
    };

    const service = new ComputerUseService(new Context(), {
      dataDir,
      backend,
      getSelfIdentity: async () => ({ pids: [5555], hwnds: ["0x5555"] }),
      getSessions: () => undefined,
      getPermissions: () => undefined,
      getResources: () => undefined,
      getSettings: () => undefined,
      getRpc: () => undefined,
      probeWindowAtPoint: () => pointHit,
      probeForegroundWindow: () => fgHit,
    });

    try {
      service.setSessionGrant(sessionId, true);
      const tools = service.buildToolsForSession({ sessionId, projectId: null, cwd: "." });
      const actTool = tools.find((t) => t.name === "desktop_act");
      const batchTool = tools.find((t) => t.name === "desktop_batch");
      const shotTool = tools.find((t) => t.name === "desktop_screenshot");
      assert.ok(actTool && batchTool && shotTool);

      // 1. Fullscreen desktop_screenshot variants MUST set readOnly=false, forceAsk=true, and explicit forceAskReason.
      const describeShot = shotTool.describeTarget;
      if (describeShot === undefined) throw new Error("expected describeTarget on desktop_screenshot");
      const fullscreenCases: JsonObject[] = [{ display: 0 }, {}, { app: "" }, { app: "   " }, { windowId: "  " }];
      for (const args of fullscreenCases) {
        const target: ToolTargetDescriptor = describeShot(args, ".");
        assert.equal(target.readOnly, false, `expected readOnly=false for ${JSON.stringify(args)}`);
        assert.equal(target.forceAsk, true, `expected forceAsk=true for ${JSON.stringify(args)}`);
        assert.match(target.forceAskReason ?? "", /Full-display screenshot/i);
      }
      // Targeted app/window screenshots keep readOnly=true and no forceAsk.
      const targetedCases: JsonObject[] = [{ app: "Notepad" }, { windowId: "w-34952" }];
      for (const args of targetedCases) {
        const target: ToolTargetDescriptor = describeShot(args, ".");
        assert.equal(target.readOnly, true);
        assert.equal(target.forceAsk, undefined);
      }

      // 2. Null probe (off-screen / elevated / secure desktop) -> fail-closed denied in BOTH desktop_act and desktop_batch.
      pointHit = null;
      fgHit = null;
      for (const res of [
        await actTool.execute({ action: "mouse-click", x: 100, y: 100 }, makeExecCtx(sessionId)),
        await actTool.execute({ action: "hover", x: 100, y: 100 }, makeExecCtx(sessionId)),
        await actTool.execute({ action: "press", key: "Return" }, makeExecCtx(sessionId)),
        await batchTool.execute(
          { commands: [{ command: "mouse-click", args: { x: 100, y: 100 } }] },
          makeExecCtx(sessionId),
        ),
        await batchTool.execute(
          { commands: [{ command: "mouse-click", args: { xy: "100,100" } }] },
          makeExecCtx(sessionId),
        ),
        await batchTool.execute({ commands: [{ command: "hover", args: { x: 100, y: 100 } }] }, makeExecCtx(sessionId)),
        await batchTool.execute({ commands: [{ command: "press", args: { key: "Return" } }] }, makeExecCtx(sessionId)),
      ]) {
        assert.equal(res.isError, true);
        assert.equal(res.outcome, "denied");
      }
      assert.equal(backendCalls, 0);

      // 3. Probe hitting Sokami self window/PID or password manager -> hard denied in BOTH desktop_act and desktop_batch.
      for (const blockedTarget of [
        { hwnd: "0x5555", pid: 5555, app: "Sokami.exe", windowTitle: "Sokami" },
        { hwnd: "0x7777", pid: 7777, app: "KeePassXC.exe", windowTitle: "KeePassXC" },
        { hwnd: "0x8888", pid: 8888, app: "1Password.exe", windowTitle: "1Password" },
      ]) {
        pointHit = blockedTarget;
        fgHit = blockedTarget;
        for (const res of [
          await actTool.execute({ action: "mouse-click", x: 200, y: 200 }, makeExecCtx(sessionId)),
          await actTool.execute({ action: "hover", x: 200, y: 200 }, makeExecCtx(sessionId)),
          await actTool.execute({ action: "press", key: "Return" }, makeExecCtx(sessionId)),
          await batchTool.execute(
            { commands: [{ command: "mouse-click", args: { x: 200, y: 200 } }] },
            makeExecCtx(sessionId),
          ),
          await batchTool.execute(
            { commands: [{ command: "hover", args: { xy: [200, 200] } }] },
            makeExecCtx(sessionId),
          ),
          await batchTool.execute(
            { commands: [{ command: "press", args: { combo: "Return" } }] },
            makeExecCtx(sessionId),
          ),
        ]) {
          assert.equal(res.isError, true);
          assert.equal(res.outcome, "denied");
        }
      }
      assert.equal(backendCalls, 0);

      // 4. Probe hitting safe Notepad window -> allowed cleanly.
      pointHit = { hwnd: "0x9999", pid: 9999, app: "Notepad.exe", windowTitle: "Notes - Notepad" };
      fgHit = pointHit;
      assert.equal(
        (await actTool.execute({ action: "mouse-click", x: 50, y: 50 }, makeExecCtx(sessionId))).isError,
        false,
      );
      assert.equal((await actTool.execute({ action: "press", key: "a" }, makeExecCtx(sessionId))).isError, false);
      assert.equal(
        (
          await batchTool.execute(
            { commands: [{ command: "mouse-click", args: { x: 50, y: 50 } }] },
            makeExecCtx(sessionId),
          )
        ).isError,
        false,
      );
      assert.equal(backendCalls, 3);

      // 5. Real Win32 off-screen coordinate fails closed to null.
      if (process.platform === "win32") {
        assert.equal(probeWin32WindowAtPoint(-999999, -999999), null);
      }
    } finally {
      service.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("F-P1-62: AgentDesktopCliBackend scrubs inherited host secrets before spawning child binary", async () => {
    const prevApiKey = process.env.OPENAI_API_KEY;
    const prevSokami = process.env.SOKAMI_TEST_SECRET;
    try {
      process.env.OPENAI_API_KEY = "sk-cua-leak-1234567890";
      process.env.SOKAMI_TEST_SECRET = "cua-internal-secret";
      const backend = new AgentDesktopCliBackend(async () => process.execPath);
      const res = await backend.runCommand<{
        api: string | null;
        sokami: string | null;
        noCwd: string | null;
      }>(
        [
          "-e",
          "console.log(JSON.stringify({ ok: true, data: { api: process.env.OPENAI_API_KEY ?? null, sokami: process.env.SOKAMI_TEST_SECRET ?? null, noCwd: process.env.NoDefaultCurrentDirectoryInExePath ?? null } }));",
        ],
        { sessionId: "", timeoutMs: 10_000 },
      );
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.data?.api, null);
        assert.equal(res.data?.sokami, null);
        if (process.platform === "win32") {
          assert.equal(res.data?.noCwd, "1");
        }
      }
    } finally {
      if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApiKey;
      if (prevSokami === undefined) delete process.env.SOKAMI_TEST_SECRET;
      else process.env.SOKAMI_TEST_SECRET = prevSokami;
    }
  });

  it("F-P1-38/39/40: enforces fail-closed ref policy, 24 KiB batch cap, no --headed batch replay, v1.4.1 version, and screenshot coordinate reverse-mapping", async () => {
    assert.equal(RECOMMENDED_AGENT_DESKTOP_VERSION, "1.4.1");
    const dataDir = mkdtempSync(join(tmpdir(), "sokami-cu-slice6-"));
    const sessionId = newId("ses");
    const calls: Array<{ args: readonly string[]; headed: boolean }> = [];
    const probedPoints: Array<{ x: number; y: number }> = [];
    let askCalls = 0;

    const backend: ComputerUseBackend = {
      runCommand: async (args, opts) => {
        calls.push({ args, headed: opts.headed === true });
        const cmd = args[0];
        if (cmd === "snapshot") {
          // Verify `@`-prefixed snapshot_id normalizes seamlessly with `@snap:eN` refs.
          return {
            ok: true,
            data: {
              app: "Notepad",
              window: { id: "w-34952", title: "Notes - Notepad" },
              snapshot_id: "@s9999",
              ref_count: 1,
            } as never,
          };
        }
        if (cmd === "batch") {
          return {
            ok: false,
            error: {
              code: "POLICY_DENIED",
              message: "Step 2 requires physical click (--headed).",
            },
          };
        }
        if (cmd === "screenshot") {
          const isWindow = args.includes("--window-id");
          const pngB64 =
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
          return {
            ok: true,
            data: {
              data: pngB64,
              format: "png",
              width: isWindow ? 2560 : 3840,
              height: isWindow ? 1440 : 2160,
              ...(isWindow ? { window: { id: "w-34952", title: "Notes - Notepad" }, app: "Notepad" } : {}),
            } as never,
          };
        }
        return { ok: true, data: { ok: true } as never };
      },
    };

    const service = new ComputerUseService(new Context(), {
      dataDir,
      backend,
      getSelfIdentity: async () => ({ pids: [5555], hwnds: ["0x5555"] }),
      getSessions: () => undefined,
      getPermissions: () => ({
        askExternal: async () => {
          askCalls += 1;
          return { outcome: "selected", choiceId: "allow_once" };
        },
      }),
      getResources: () => ({
        createFromBuffer: async (input) => ({
          id: newId("res"),
          sha256: "abc",
          kind: input.kind,
          mimeType: input.mimeType,
          filename: input.filename ?? null,
          sizeBytes: input.data.byteLength,
          width: 3840,
          height: 2160,
          sessionId: input.sessionId ?? null,
          meta: null,
          createdAt: Date.now(),
        }),
        ensureImageVariant: async () => ({
          mimeType: "image/png",
          width: 1568,
          height: 882,
          sizeBytes: 3,
          resized: true,
          buffer: Buffer.from("png"),
        }),
        delete: async () => true,
      }),
      getSettings: () => undefined,
      getRpc: () => undefined,
      probeWindowAtPoint: (x, y) => {
        probedPoints.push({ x, y });
        // Physical region around (3000, 1800) belongs to KeePassXC — must block even if scaled coords look innocent!
        if (x >= 2800 && y >= 1600) {
          return { hwnd: "0x7777", pid: 7777, app: "KeePassXC.exe", windowTitle: "KeePassXC" };
        }
        return { hwnd: "0x8888", pid: 9999, app: "Notepad.exe", windowTitle: "Notes - Notepad" };
      },
      probeForegroundWindow: () => ({ hwnd: "0x8888", pid: 9999, app: "Notepad.exe", windowTitle: "Notes - Notepad" }),
    });

    try {
      service.setSessionGrant(sessionId, true);
      const tools = service.buildToolsForSession({ sessionId, projectId: null, cwd: "." });
      const snapTool = tools.find((t) => t.name === "desktop_snapshot");
      const actTool = tools.find((t) => t.name === "desktop_act");
      const batchTool = tools.find((t) => t.name === "desktop_batch");
      const shotTool = tools.find((t) => t.name === "desktop_screenshot");
      assert.ok(snapTool && actTool && batchTool && shotTool);

      // 1. F-P1-38: Unverified / stale / malformed refs MUST fail closed (never invoke backend!).
      const staleRefRes = await actTool.execute({ action: "click", ref: "@s_evicted:e1" }, makeExecCtx(sessionId));
      assert.equal(staleRefRes.isError, true);
      assert.equal(staleRefRes.outcome, "denied");
      const malformedRefRes = await actTool.execute(
        { action: "click", ref: "@e1_snap_forged" },
        makeExecCtx(sessionId),
      );
      assert.equal(malformedRefRes.isError, true);
      assert.equal(malformedRefRes.outcome, "denied");
      assert.equal(calls.length, 0);

      // Valid snapshot with leading `@` in `snapshot_id` allows `@s9999:e1`.
      assert.equal((await snapTool.execute({ app: "Notepad" }, makeExecCtx(sessionId))).isError, false);
      assert.equal(
        (await actTool.execute({ action: "click", ref: "@s9999:e1" }, makeExecCtx(sessionId))).isError,
        false,
      );

      // 2. F-P1-38: `desktop_batch` rejects >24 KiB argv payload.
      const hugeBatch = await batchTool.execute(
        {
          commands: Array.from({ length: 5 }, () => ({
            command: "type",
            args: { ref_id: "@s9999:e1", text: "X".repeat(6000) },
          })),
        },
        makeExecCtx(sessionId),
      );
      assert.equal(hugeBatch.isError, true);
      assert.match(hugeBatch.content[0]?.type === "text" ? hugeBatch.content[0].text : "", /24576-byte/);

      // 3. F-P1-38: `desktop_batch` POLICY_DENIED NEVER prompts `--headed` or replays the batch!
      const callsBeforeBatch = calls.length;
      const deniedBatch = await batchTool.execute(
        { commands: [{ command: "click", args: { ref_id: "@s9999:e1" } }] },
        makeExecCtx(sessionId),
      );
      assert.equal(deniedBatch.isError, true);
      assert.equal(deniedBatch.outcome, "denied");
      assert.equal(askCalls, 0);
      assert.equal(calls.length, callsBeforeBatch + 1, "desktop_batch must NOT replay with --headed");
      assert.equal(calls.at(-1)?.headed, false);
      assert.match(deniedBatch.content[0]?.type === "text" ? deniedBatch.content[0].text : "", /desktop_act/);

      // 4. F-P1-39: 4K fullscreen screenshot (3840x2160 -> 1568x882) reverse-maps model (784, 441) -> physical (1920, 1080).
      const shotRes = await shotTool.execute({ display: 0 }, makeExecCtx(sessionId));
      assert.equal(shotRes.isError, false);
      assert.equal(
        (await actTool.execute({ action: "mouse-click", x: 784, y: 441 }, makeExecCtx(sessionId))).isError,
        false,
      );
      assert.deepEqual(probedPoints.at(-1), { x: 1920, y: 1080 });
      assert.deepEqual(calls.at(-1)?.args, ["mouse-click", "--xy=1920,1080"]);

      // Mapped point landing on KeePassXC at physical (3135, 1812) is blocked even though raw scaled (1280, 740) is small!
      const blockedMapped = await actTool.execute({ action: "mouse-click", x: 1280, y: 740 }, makeExecCtx(sessionId));
      assert.equal(blockedMapped.isError, true);
      assert.equal(blockedMapped.outcome, "denied");

      // Window screenshot (2560x1440 -> 1568x882) reverse-maps `--window-xy` accurately.
      const winShot = await shotTool.execute({ windowId: "w-34952" }, makeExecCtx(sessionId));
      assert.equal(winShot.isError, false);
      assert.equal(
        (await actTool.execute({ action: "mouse-click", windowId: "w-34952", x: 784, y: 441 }, makeExecCtx(sessionId)))
          .isError,
        false,
      );
      assert.deepEqual(calls.at(-1)?.args, ["mouse-click", "--window-id", "w-34952", "--window-xy=1280,720"]);
    } finally {
      service.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
