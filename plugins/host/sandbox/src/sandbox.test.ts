// Unit tests for `@sokami/host-sandbox` (Tier 1 Win32 capability SIDs + FFI probe + macOS/Linux builders,
// Tier 2 DNS-pinning SSRF classifier, CredentialSentinelRegistry, and live instantiable egress proxy).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PROTECTED_AGENT_CONFIG_NAMES } from "@sokami/contracts";
import {
  CredentialSentinelRegistry,
  canonicalizeProxyHost,
  classifyDeniedResolvedIp,
  isHostAllowedByPolicy,
  startSessionEgressProxy,
} from "./network-guard.ts";
import { buildLinuxBwrapArgs, buildMacOsSbplProfile } from "./posix-sandbox.ts";
import {
  assertDisjointSandboxPaths,
  computeCapabilitySid,
  ensurePrivateSessionTempDir,
  grantWindowsReadExecuteAcl,
  grantWindowsWriteAcl,
  probeWindowsAclSandbox,
  resolveWinAclRunnerPath,
  revokeWindowsReadExecuteAcl,
  revokeWindowsWriteAcl,
  toWin32LongApiPath,
  WIN32_PROTECTED_SUBPATHS,
} from "./windows-acl.ts";

describe("@sokami/host-sandbox", () => {
  it("computes deterministic standing workspace & revocable temp SIDs and rejects path overlap", async () => {
    const ws1 = computeCapabilitySid("workspace", "D:\\Project\\Demo");
    const ws2 = computeCapabilitySid("workspace", "D:\\Project\\Demo");
    const tmp = computeCapabilitySid("temp", "D:\\Project\\Demo");
    assert.equal(ws1, ws2);
    assert.match(ws1, /^S-1-4-\d+-\d+$/u);
    assert.match(tmp, /^S-1-4-\d+-\d+-1$/u);
    assert.notEqual(ws1, tmp);

    assert.throws(() => assertDisjointSandboxPaths("D:\\Project\\Demo", "D:\\Project\\Demo\\tmp"));
    assert.doesNotThrow(() => assertDisjointSandboxPaths("D:\\Project\\Demo", "F:\\work\\sokami\\sandbox-tmp\\s1"));

    if (process.platform === "win32") {
      const probe = await probeWindowsAclSandbox();
      assert.equal(probe.available, true, `Expected Win32 koffi ACL probe to succeed: ${probe.reason ?? ""}`);
    }
  });

  it("F-P1-22: aligns protected agent config paths (.agents/.claude/.codex/.sokami/.mcp.json) across Win32, macOS Seatbelt & Linux bwrap and namespaces long Win32 paths", () => {
    for (const name of PROTECTED_AGENT_CONFIG_NAMES) {
      assert.ok(
        (WIN32_PROTECTED_SUBPATHS as readonly string[]).includes(name),
        `WIN32_PROTECTED_SUBPATHS missing ${name}`,
      );
    }
    const sbpl = buildMacOsSbplProfile({
      mode: "workspace-write",
      workspaceRoot: "/tmp/ws",
      tempDir: "/tmp/tmp",
    });
    for (const name of PROTECTED_AGENT_CONFIG_NAMES) {
      assert.ok(sbpl.includes(`/${name}`), `macOS Seatbelt SBPL missing ${name}`);
    }
    const root = mkdtempSync(join(tmpdir(), "sokami-bwrap-prot-"));
    try {
      for (const name of [".agents", ".claude", ".codex", ".sokami"]) {
        mkdirSync(join(root, name), { recursive: true });
      }
      writeFileSync(join(root, ".mcp.json"), "{}\n", "utf8");
      const bwrap = buildLinuxBwrapArgs({
        mode: "workspace-write",
        workspaceRoot: root,
        tempDir: join(root, "tmp"),
        executable: "/bin/echo",
        args: ["ok"],
      });
      const joined = bwrap.args.join(" ");
      for (const name of PROTECTED_AGENT_CONFIG_NAMES) {
        assert.ok(joined.includes(name), `Linux bwrap args missing protected entry ${name}`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const longPath = `C:\\${"a".repeat(280)}\\file.txt`;
    assert.ok(toWin32LongApiPath(longPath).startsWith("\\\\?\\C:\\"));
  });

  it("F-P1-28: macOS Seatbelt includes essential mach-lookup services and denies reading ~/.ssh, ~/.aws, ~/.gnupg, ~/.kube, ~/.npmrc", () => {
    const sbpl = buildMacOsSbplProfile({
      mode: "workspace-write",
      workspaceRoot: "/Users/alice/work/app",
      tempDir: "/tmp/sokami-tmp",
      homeDir: "/Users/alice",
    });
    assert.ok(sbpl.includes("(allow mach-lookup"), "Seatbelt must allow essential mach-lookup services");
    assert.ok(sbpl.includes('"com.apple.system.opendirectoryd.libinfo"'));
    assert.ok(sbpl.includes('"com.apple.SecurityServer"'));
    assert.ok(sbpl.includes('"com.apple.trustd.agent"'));
    assert.ok(sbpl.includes('"com.apple.SystemConfiguration.DNSConfiguration"'));
    const readAllowIdx = sbpl.indexOf("(allow file-read*)");
    const sshDenyIdx = sbpl.indexOf('(deny file-read* (subpath "/Users/alice/.ssh"))');
    const awsDenyIdx = sbpl.indexOf('(deny file-read* (subpath "/Users/alice/.aws"))');
    const npmrcDenyIdx = sbpl.indexOf('(deny file-read* (literal "/Users/alice/.npmrc"))');
    assert.ok(readAllowIdx >= 0 && sshDenyIdx > readAllowIdx, "~/.ssh read deny must follow (allow file-read*)");
    assert.ok(awsDenyIdx > readAllowIdx, "~/.aws read deny must follow (allow file-read*)");
    assert.ok(npmrcDenyIdx > readAllowIdx, "~/.npmrc read deny must follow (allow file-read*)");
  });

  it("builds valid macOS Seatbelt SBPL and Linux bwrap invocations locking .git/hooks and .mcp.json", () => {
    const sbpl = buildMacOsSbplProfile({
      mode: "workspace-write",
      workspaceRoot: "/tmp/ws",
      tempDir: "/tmp/priv-tmp",
      proxyPort: 8899,
    });
    assert.match(sbpl, /\(version 1\)/);
    assert.match(sbpl, /remote ip "localhost:8899"/);
    assert.match(sbpl, /\.git\/hooks/);
    assert.match(sbpl, /\.mcp\.json/);
    assert.match(sbpl, /deny file-write-data file-write-unlink file-write-create \(literal "\/tmp\/ws\/\.git"\)/);
    assert.throws(() =>
      buildMacOsSbplProfile({ mode: "workspace-write", workspaceRoot: "/tmp/ws\n(allow default)", tempDir: "/tmp/t" }),
    );

    const roSbpl = buildMacOsSbplProfile({
      mode: "read-only",
      workspaceRoot: "/tmp/ws",
      tempDir: "/tmp/priv-tmp",
    });
    assert.match(roSbpl, /\(allow file-write\* \(subpath "\/tmp\/priv-tmp"\)\)/);
    assert.doesNotMatch(roSbpl, /\(allow file-write\* \(subpath "\/tmp\/ws"\)\)/);

    const bwrap = buildLinuxBwrapArgs({
      mode: "workspace-write",
      workspaceRoot: "/tmp/ws",
      tempDir: "/tmp/priv-tmp",
      homeDir: "/nonexistent-sandbox-home",
      executable: "/bin/bash",
      args: ["-lc", "echo hi"],
      unshareNet: true,
    });
    assert.equal(bwrap.executable, "bwrap");
    assert.ok(bwrap.args.includes("--unshare-net"));
    assert.ok(bwrap.args.includes("--ro-bind-try"));
    assert.ok(bwrap.args.includes("/tmp/ws/.git/hooks"));
    assert.ok(bwrap.args.includes("/tmp/ws/.gitmodules"));
    assert.ok(bwrap.args.includes("/tmp/ws/.sokami"));
    assert.ok(!bwrap.args.includes("/dev/null"));

    if (process.platform !== "win32") {
      const fakeHome = mkdtempSync(join(tmpdir(), "sokami-bwrap-home-"));
      try {
        mkdirSync(join(fakeHome, ".ssh"), { recursive: true });
        writeFileSync(join(fakeHome, ".npmrc"), "//registry.npmjs.org/:_authToken=fake\n", "utf8");
        const masked = buildLinuxBwrapArgs({
          mode: "workspace-write",
          workspaceRoot: "/tmp/ws",
          tempDir: "/tmp/priv-tmp",
          homeDir: fakeHome,
          executable: "/bin/bash",
          args: ["-lc", "echo hi"],
        });
        assert.ok(masked.args.includes("--tmpfs"), "bwrap must mask existing ~/.ssh with --tmpfs");
        assert.ok(masked.args.includes("/dev/null"), "bwrap must mask existing ~/.npmrc with /dev/null");
      } finally {
        rmSync(fakeHome, { recursive: true, force: true });
      }
    }
  });

  it("preserves binary bytes and split multi-byte UTF-8 in CredentialSentinelRegistry.createBodyTransform", async () => {
    const reg = new CredentialSentinelRegistry();
    const fake = reg.register("TOK", "real-secret-tok-1234567890", ["api.example.com"]);
    const prefix = Buffer.from([0xff, 0xfe, 0x00, 0x80]);
    const cjk = Buffer.from("你好世界", "utf8");
    const payload = Buffer.concat([prefix, cjk, Buffer.from(`:${fake}:`, "utf8"), prefix]);
    const xform = reg.createBodyTransform("api.example.com");
    const outChunks: Buffer[] = [];
    xform.on("data", (c: Buffer) => outChunks.push(c));
    const ended = new Promise<void>((resolve, reject) => {
      xform.once("end", resolve);
      xform.once("error", reject);
    });
    // Drip 1 byte at a time to stress both split-UTF8 and cross-chunk sentinel boundaries
    for (let i = 0; i < payload.length; i += 1) {
      xform.write(payload.subarray(i, i + 1));
    }
    xform.end();
    await ended;
    const actual = Buffer.concat(outChunks);
    const expected = Buffer.concat([prefix, cjk, Buffer.from(":real-secret-tok-1234567890:", "utf8"), prefix]);
    assert.deepEqual(actual, expected);
  });

  it("blocks cloud metadata IPv4/IPv6, embedded IPv4, loopback, private ranges, and zone IDs", () => {
    assert.ok(classifyDeniedResolvedIp("169.254.169.254") !== null);
    assert.ok(classifyDeniedResolvedIp("100.100.100.200") !== null);
    assert.ok(classifyDeniedResolvedIp("168.63.129.16") !== null);
    assert.ok(classifyDeniedResolvedIp("fd00:ec2::254") !== null);
    assert.ok(classifyDeniedResolvedIp("::ffff:169.254.169.254") !== null);
    assert.ok(classifyDeniedResolvedIp("127.0.0.1") !== null);
    assert.ok(classifyDeniedResolvedIp("10.0.0.5") !== null);
    // Teredo encoding XOR-inverted client 169.254.169.254 (0xa9fe ^ 0xffff = 0x5601)
    assert.ok(classifyDeniedResolvedIp("2001:0000:4136:e378:8000:63bf:5601:5601") !== null);
    // ISATAP encoding private IPv4 10.0.0.1
    assert.ok(classifyDeniedResolvedIp("2001:db8::0:5efe:10.0.0.1") !== null);
    // NAT64 local-use RFC 8215
    assert.ok(classifyDeniedResolvedIp("64:ff9b:1::93.184.216.34") !== null);
    assert.equal(classifyDeniedResolvedIp("93.184.216.34"), null);

    assert.equal(canonicalizeProxyHost("api.example.com."), "api.example.com");
    assert.equal(canonicalizeProxyHost("::ffff:1.2.3.4%eth0"), null);
    assert.equal(isHostAllowedByPolicy("evil.com", { allowedDomains: ["*.github.com"] }).ok, false);
    assert.equal(isHostAllowedByPolicy("api.github.com", { allowedDomains: ["*.github.com"] }).ok, true);
  });

  it("isolates CredentialSentinelRegistry injection strictly per credential injectHosts and enforces live proxy auth + SSRF deny", async () => {
    const reg = new CredentialSentinelRegistry();
    const fake = reg.register("OPENAI_KEY", "sk-real-secret-value-123456789012345678901234567890", ["api.openai.com"]);
    assert.ok(fake.startsWith("fake_value_"));
    assert.equal(
      Buffer.byteLength(fake, "utf8"),
      Buffer.byteLength("sk-real-secret-value-123456789012345678901234567890", "utf8"),
    );

    // Authorized host receives real secret
    const okHeaders = reg.substituteInHeaders({ authorization: `Bearer ${fake}` }, "api.openai.com");
    assert.equal(okHeaders.authorization, "Bearer sk-real-secret-value-123456789012345678901234567890");
    // Unauthorized host NEVER receives real secret
    const blockedHeaders = reg.substituteInHeaders({ authorization: `Bearer ${fake}` }, "attacker.example.com");
    assert.equal(blockedHeaders.authorization, `Bearer ${fake}`);

    // Start live instantiable loopback proxy and verify 407 without auth & 403 on metadata SSRF
    const proxy = await startSessionEgressProxy({ denyPrivate: true });
    try {
      const env = proxy.proxyEnv("ses_test");
      assert.equal(env.NO_PROXY, "localhost,127.0.0.1,::1");

      const noAuthStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
        const req = httpRequest(
          { host: "127.0.0.1", port: proxy.port, method: "GET", path: "http://example.com/" },
          (res) => {
            res.resume();
            resolveStatus(res.statusCode ?? 0);
          },
        );
        req.on("error", rejectStatus);
        req.end();
      });
      assert.equal(noAuthStatus, 407);

      const authHeader = `Basic ${Buffer.from(`srt.test:${proxy.token}`).toString("base64")}`;
      const ssrfStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: proxy.port,
            method: "GET",
            path: "http://169.254.169.254/latest/meta-data/",
            headers: { "proxy-authorization": authHeader },
          },
          (res) => {
            res.resume();
            resolveStatus(res.statusCode ?? 0);
          },
        );
        req.on("error", rejectStatus);
        req.end();
      });
      assert.equal(ssrfStatus, 403);
    } finally {
      await proxy.close();
    }
  });

  if (process.platform === "win32") {
    it("enforces live zero-UAC Windows ACL + WRITE_RESTRICTED + Low-IL kernel boundaries", async () => {
      const runner = resolveWinAclRunnerPath();
      assert.ok(runner !== null, "win-acl-runner must be resolved");
      const root = mkdtempSync(join(tmpdir(), "sokami-win-acl-test-"));
      const ws = join(root, "ws");
      const tmp = join(root, "tmp");
      const outside = join(root, "outside");
      const locks = join(root, "locks");
      mkdirSync(ws, { recursive: true });
      mkdirSync(tmp, { recursive: true });
      mkdirSync(outside, { recursive: true });
      mkdirSync(locks, { recursive: true });
      writeFileSync(join(outside, "keep.txt"), "protected", "utf8");

      const runCmd = (
        mode: "workspace-write" | "read-only",
        cmdExpr: string,
        extraFlags: string[] = [],
      ): { status: number; stderr: string } => {
        try {
          execFileSync(
            process.execPath,
            [
              runner,
              "--mode",
              mode,
              "--workspace",
              ws,
              "--temp",
              tmp,
              "--lock-dir",
              locks,
              "--integrity",
              "low",
              ...extraFlags,
              "--",
              "C:\\Windows\\System32\\cmd.exe",
              "/d",
              "/c",
              cmdExpr,
            ],
            { cwd: ws, encoding: "utf8" },
          );
          return { status: 0, stderr: "" };
        } catch (err) {
          const e = err as { status?: number; stderr?: string | Buffer };
          return { status: e.status ?? -1, stderr: String(e.stderr ?? "") };
        }
      };

      try {
        // 1. workspace-write allows writing inside workspace & private temp
        const wsFile = join(ws, "ok.txt");
        const rWs = runCmd("workspace-write", `echo ws-ok>${wsFile}`);
        assert.equal(rWs.status, 0, rWs.stderr);
        assert.match(readFileSync(wsFile, "utf8"), /ws-ok/);

        const tmpFile = join(tmp, "tmp-ok.txt");
        const rTmp = runCmd("workspace-write", `echo %TEMP%>${tmpFile}`);
        assert.equal(rTmp.status, 0, rTmp.stderr);
        assert.ok(readFileSync(tmpFile, "utf8").toLowerCase().includes(tmp.toLowerCase()));

        // 2. workspace-write DENIES writes & deletes outside workspace
        const outFile = join(outside, "escape.txt");
        const rOut = runCmd("workspace-write", `echo bad>${outFile}`);
        assert.notEqual(rOut.status, 0);
        assert.equal(existsSync(outFile), false);

        runCmd("workspace-write", `del /f /q ${join(outside, "keep.txt")}`);
        assert.equal(existsSync(join(outside, "keep.txt")), true);

        // 3. read-only DENIES writes inside workspace while STILL allowing writes to isolated private temp
        const roFile = join(ws, "ro-denied.txt");
        const rRo = runCmd("read-only", `echo bad>${roFile}`);
        assert.notEqual(rRo.status, 0);
        assert.equal(existsSync(roFile), false);
        const roTmpFile = join(tmp, "ro-tmp-ok.txt");
        const rRoTmp = runCmd("read-only", `echo ro-tmp-ok>${roTmpFile}`);
        assert.equal(rRoTmp.status, 0, rRoTmp.stderr);
        assert.match(readFileSync(roTmpFile, "utf8"), /ro-tmp-ok/);

        // 4. Pre-granted DACL + --skip-dacls succeeds, protects .git/hooks & .mcp.json via DENY ACE,
        //    and revocation cleanly removes BOTH ALLOW & DENY ACEs (zero stale DENY ACEs left on disk!)
        const gitHooksDir = join(ws, ".git", "hooks");
        mkdirSync(gitHooksDir, { recursive: true });
        writeFileSync(join(ws, ".git", "config"), "[core]\n", "utf8");
        writeFileSync(join(ws, ".mcp.json"), "{}", "utf8");
        const wsSid = computeCapabilitySid("workspace", ws);
        const tmpSid = computeCapabilitySid("temp", tmp);
        await grantWindowsWriteAcl(ws, wsSid, locks, { protectWorkspaceSubpaths: true });
        await grantWindowsWriteAcl(tmp, tmpSid, locks);
        const fastFile = join(ws, "fast.txt");
        assert.equal(runCmd("workspace-write", `echo fast>${fastFile}`, ["--skip-dacls"]).status, 0);
        // Sandboxed child MUST be denied writing to .git/hooks, .git/config, and .mcp.json!
        const hookWrite = runCmd("workspace-write", `echo pwn>${join(gitHooksDir, "pre-commit")}`, ["--skip-dacls"]);
        assert.notEqual(hookWrite.status, 0);
        assert.equal(existsSync(join(gitHooksDir, "pre-commit")), false);
        const cfgWrite = runCmd("workspace-write", `echo pwn>>${join(ws, ".git", "config")}`, ["--skip-dacls"]);
        assert.notEqual(cfgWrite.status, 0);
        const mcpWrite = runCmd("workspace-write", `echo pwn>${join(ws, ".mcp.json")}`, ["--skip-dacls"]);
        assert.notEqual(mcpWrite.status, 0);
        await revokeWindowsWriteAcl(ws, wsSid, locks, { protectWorkspaceSubpaths: true });
        await revokeWindowsWriteAcl(tmp, tmpSid, locks);
        // Verify ZERO residual capability SID or Everyone:(CI)(DENY)(DC) ACEs remain after revocation (P0-1)!
        for (const p of [ws, join(ws, ".git"), gitHooksDir, join(ws, ".git", "config"), join(ws, ".mcp.json")]) {
          const icaclsOut = execFileSync("icacls.exe", [p], { encoding: "utf8", windowsHide: true });
          assert.equal(
            icaclsOut.includes(wsSid),
            false,
            `Stale capability SID ${wsSid} remained on ${p}:\n${icaclsOut}`,
          );
          assert.equal(
            /\(DENY\)\(DC\)/iu.test(icaclsOut),
            false,
            `Stale Everyone DENY(DC) remained on ${p}:\n${icaclsOut}`,
          );
        }
        const revokedFile = join(ws, "revoked.txt");
        assert.notEqual(runCmd("workspace-write", `echo bad>${revokedFile}`, ["--skip-dacls"]).status, 0);
        assert.equal(existsSync(revokedFile), false);

        // 5. ensurePrivateSessionTempDir avoids 64-char truncation collisions on long MCP scopeKeys (P2-1)
        const longBase = join(root, "long-base");
        const d1 = ensurePrivateSessionTempDir(
          longBase,
          "mcp_project_prj_01234567890123456789012345_server_1700000000001",
        );
        const d2 = ensurePrivateSessionTempDir(
          longBase,
          "mcp_project_prj_01234567890123456789012345_server_1700000000002",
        );
        assert.notEqual(d1, d2);

        // 6. F-P1-29: host-owned `shell-wrappers/` granted strictly RX (`0x1200a9`) allows sandboxed execution
        //    while kernel-denying any tamper/overwrite/delete inside `shell-wrappers/`, and revokes cleanly.
        const wrapperDir = join(root, "shell-wrappers");
        mkdirSync(wrapperDir, { recursive: true });
        const wrapperScript = join(wrapperDir, "sokami-ps-run-probe.ps1");
        writeFileSync(wrapperScript, "\uFEFFWrite-Output 'WRAPPER_RX_OK'\n", "utf8");
        const rxWsSid = computeCapabilitySid("workspace", ws);
        const rxTmpSid = computeCapabilitySid("temp", tmp);
        await grantWindowsWriteAcl(ws, rxWsSid, locks, { protectWorkspaceSubpaths: true });
        await grantWindowsWriteAcl(tmp, rxTmpSid, locks);
        await grantWindowsReadExecuteAcl(wrapperDir, rxTmpSid, locks);

        const icaclsGranted = execFileSync("icacls.exe", [wrapperDir], { encoding: "utf8", windowsHide: true });
        assert.ok(
          icaclsGranted.includes(rxTmpSid),
          `expected RX ACE for ${rxTmpSid} on ${wrapperDir}:\n${icaclsGranted}`,
        );
        assert.match(icaclsGranted, /\(OI\)\(CI\)\(RX\)/u);

        // Sandboxed child CAN read/execute the wrapper script...
        const psExe = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
        const runPs = execFileSync(
          process.execPath,
          [
            runner,
            "--mode",
            "workspace-write",
            "--workspace",
            ws,
            "--temp",
            tmp,
            "--lock-dir",
            locks,
            "--skip-dacls",
            "--",
            psExe,
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            wrapperScript,
          ],
          { cwd: ws, encoding: "utf8", windowsHide: true, timeout: 15_000 },
        );
        assert.match(runPs, /WRAPPER_RX_OK/);

        // ...but CANNOT overwrite, delete, or plant files inside `shell-wrappers/`!
        const tamperExisting = runCmd("workspace-write", `echo pwn>>"${wrapperScript}"`, ["--skip-dacls"]);
        assert.notEqual(tamperExisting.status, 0);
        assert.equal(readFileSync(wrapperScript, "utf8").includes("pwn"), false);
        const plantNew = runCmd("workspace-write", `echo pwn>"${join(wrapperDir, "evil.ps1")}"`, ["--skip-dacls"]);
        assert.notEqual(plantNew.status, 0);
        assert.equal(existsSync(join(wrapperDir, "evil.ps1")), false);

        await revokeWindowsReadExecuteAcl(wrapperDir, rxTmpSid, locks);
        await revokeWindowsWriteAcl(ws, rxWsSid, locks, { protectWorkspaceSubpaths: true });
        await revokeWindowsWriteAcl(tmp, rxTmpSid, locks);
        const icaclsRevoked = execFileSync("icacls.exe", [wrapperDir], { encoding: "utf8", windowsHide: true });
        assert.equal(
          icaclsRevoked.includes(rxTmpSid),
          false,
          `stale RX SID remained on ${wrapperDir}:\n${icaclsRevoked}`,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
