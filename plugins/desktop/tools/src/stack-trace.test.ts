import assert from "node:assert/strict";
import test from "node:test";
import { parseStackTrace, resolveWorkspaceRelPath, stripAnsi } from "./stack-trace.ts";

test("stripAnsi removes CSI, OSC, and CRLF escapes cleanly", () => {
  const input = "\x1b[31mTypeError\x1b[0m: boom\r\n\x1b]8;;https://example.com\x07link\x1b]8;;\x07\rline2";
  assert.equal(stripAnsi(input), "TypeError: boom\nlink\nline2");
});

test("resolveWorkspaceRelPath normalizes Windows paths, file:// URLs, toolCwd, and rejects escapes", () => {
  const root = "D:\\Project\\Sokami";
  assert.equal(resolveWorkspaceRelPath("d:/project/sokami/src/app.ts", { workspaceRoot: root }), "src/app.ts");
  assert.equal(
    resolveWorkspaceRelPath("file:///D:/Project/Sokami/packages/rpc/my%20file.ts?v=123", { workspaceRoot: root }),
    "packages/rpc/my file.ts",
  );
  assert.equal(
    resolveWorkspaceRelPath("\\\\?\\D:\\Project\\Sokami\\apps\\web\\src\\main.tsx", { workspaceRoot: root }),
    "apps/web/src/main.tsx",
  );
  assert.equal(
    resolveWorkspaceRelPath("src/index.ts", { workspaceRoot: root, toolCwd: "packages/rpc" }),
    "packages/rpc/src/index.ts",
  );
  assert.equal(
    resolveWorkspaceRelPath("../store/src/index.ts", { workspaceRoot: root, toolCwd: "packages/rpc" }),
    "packages/store/src/index.ts",
  );
  assert.equal(
    resolveWorkspaceRelPath("../../README.md", { workspaceRoot: root, toolCwd: "packages/rpc" }),
    "README.md",
  );
  // Boundary & traversal rejections.
  assert.equal(resolveWorkspaceRelPath("D:\\Project\\Sokami2\\evil.ts", { workspaceRoot: root }), null);
  assert.equal(resolveWorkspaceRelPath("../../../etc/passwd", { workspaceRoot: root, toolCwd: "packages/rpc" }), null);
  assert.equal(resolveWorkspaceRelPath("C:\\Windows\\System32\\cmd.exe", { workspaceRoot: root }), null);
  assert.equal(resolveWorkspaceRelPath("D:\\Project\\Sokami\\src\\a.ts", { workspaceRoot: null }), null);
  assert.equal(resolveWorkspaceRelPath("node:internal/modules/cjs/loader", { workspaceRoot: root }), null);
  assert.equal(resolveWorkspaceRelPath("Bar.kt", { workspaceRoot: root, allowBareFilename: false }), null);
});

test("parseStackTrace parses Node/V8/ESM stack with internal frame classification and Windows file URLs", () => {
  const raw = [
    "Exit code 1",
    "\x1b[31mTypeError: Cannot read properties of undefined (reading 'id')\x1b[0m",
    "    at loadUser (file:///D:/Project/Sokami/src/api/user.ts:42:17)",
    "    at async Layer.handle (D:\\Project\\Sokami\\node_modules\\express\\lib\\router\\layer.js:95:5)",
    "    at Server.emit (node:events:518:28)",
    "    at src/server.ts:18:3",
  ].join("\n");

  const parsed = parseStackTrace(raw, { workspaceRoot: "D:\\Project\\Sokami" });
  assert.ok(parsed !== null);
  assert.equal(parsed.runtime, "js");
  assert.equal(parsed.errorType, "TypeError");
  assert.equal(parsed.errorMessage, "Cannot read properties of undefined (reading 'id')");
  assert.equal(parsed.frames.length, 4);
  assert.equal(parsed.appFrameCount, 2);
  assert.equal(parsed.internalFrameCount, 2);
  assert.deepEqual(
    {
      fn: parsed.frames[0]?.fn,
      relPath: parsed.frames[0]?.relPath,
      line: parsed.frames[0]?.line,
      col: parsed.frames[0]?.col,
      internal: parsed.frames[0]?.internal,
    },
    { fn: "loadUser", relPath: "src/api/user.ts", line: 42, col: 17, internal: false },
  );
  assert.equal(parsed.frames[1]?.internal, true);
  assert.equal(parsed.frames[2]?.internal, true);
  assert.equal(parsed.frames[2]?.relPath, null);
  assert.equal(parsed.frames[3]?.relPath, "src/server.ts");
  assert.equal(parsed.frames[3]?.line, 18);
  assert.equal(parsed.frames[3]?.col, 3);
});

test("parseStackTrace parses Python traceback with source preview and caret skip", () => {
  const raw = [
    "Traceback (most recent call last):",
    '  File "/repo/app/main.py", line 14, in run',
    "    return divide(1, 0)",
    "           ^^^^^^^^^^^^",
    '  File "/repo/.venv/lib/python3.12/site-packages/pkg/math.py", line 9, in divide',
    "    return a / b",
    "ZeroDivisionError: division by zero",
  ].join("\n");

  const parsed = parseStackTrace(raw, { workspaceRoot: "/repo" });
  assert.ok(parsed !== null);
  assert.equal(parsed.runtime, "python");
  assert.equal(parsed.errorType, "ZeroDivisionError");
  assert.equal(parsed.errorMessage, "division by zero");
  assert.equal(parsed.appFrameCount, 1);
  assert.equal(parsed.internalFrameCount, 1);
  assert.equal(parsed.frames[0]?.relPath, "app/main.py");
  assert.equal(parsed.frames[0]?.line, 14);
  assert.equal(parsed.frames[0]?.codePreview, "return divide(1, 0)");
  assert.equal(parsed.frames[1]?.internal, true);
});

test("parseStackTrace parses Go panic and goroutine frames", () => {
  const raw = [
    "panic: runtime error: index out of range [3] with length 2",
    "",
    "goroutine 1 [running]:",
    "main.parseItems(0xc00012a000)",
    "\t/repo/cmd/server/main.go:57 +0x124",
    "runtime.main()",
    "\t/usr/local/go/src/runtime/proc.go:271 +0x29d",
  ].join("\n");

  const parsed = parseStackTrace(raw, { workspaceRoot: "/repo" });
  assert.ok(parsed !== null);
  assert.equal(parsed.runtime, "go");
  assert.equal(parsed.errorType, "panic");
  assert.equal(parsed.frames[0]?.relPath, "cmd/server/main.go");
  assert.equal(parsed.frames[0]?.internal, false);
  assert.equal(parsed.frames[1]?.relPath, null);
  assert.equal(parsed.frames[1]?.internal, true);
});

test("parseStackTrace parses Rust 1.73+ panic with and without backtrace", () => {
  const raw = [
    "thread 'worker' panicked at src/engine.rs:88:9:",
    "assertion `left == right` failed",
    "stack backtrace:",
    "   0: std::panicking::begin_panic_handler",
    "             at /rustc/abc/library/std/src/panicking.rs:645:5",
    "   1: myapp::engine::tick",
    "             at ./src/engine.rs:88:9",
  ].join("\n");

  const parsed = parseStackTrace(raw, { workspaceRoot: "/repo", toolCwd: "crates/core" });
  assert.ok(parsed !== null);
  assert.equal(parsed.runtime, "rust");
  assert.equal(parsed.errorType, "panic");
  assert.equal(parsed.errorMessage, "assertion `left == right` failed");
  assert.equal(parsed.frames[0]?.relPath, "crates/core/src/engine.rs");
  assert.equal(parsed.frames[1]?.internal, true);
  assert.equal(parsed.frames[2]?.relPath, "crates/core/src/engine.rs");
});

test("parseStackTrace parses JVM, PowerShell, and .NET stack traces", () => {
  const jvm = parseStackTrace(
    [
      "java.lang.IllegalStateException: closed",
      "\tat com.mashiro.sokami.core.Engine.step(Engine.kt:112)",
      "\tat java.base/java.lang.Thread.run(Thread.java:1583)",
    ].join("\n"),
    { workspaceRoot: "D:\\Project\\Sokami" },
  );
  assert.ok(jvm !== null);
  assert.equal(jvm.runtime, "jvm");
  assert.equal(jvm.frames[0]?.internal, false);
  assert.equal(jvm.frames[0]?.relPath, null); // bare filename not fabricated
  assert.equal(jvm.frames[1]?.internal, true);

  const ps = parseStackTrace(
    [
      "InvalidOperationError: missing key",
      "at Invoke-Build, D:\\Project\\Sokami\\scripts\\build.ps1: line 34",
      "at <ScriptBlock>, <No file>: line 1",
    ].join("\n"),
    { workspaceRoot: "D:\\Project\\Sokami" },
  );
  assert.ok(ps !== null);
  assert.equal(ps.runtime, "powershell");
  assert.equal(ps.frames[0]?.relPath, "scripts/build.ps1");
  assert.equal(ps.frames[0]?.line, 34);
  assert.equal(ps.frames[1]?.internal, true);

  const dotnet = parseStackTrace(
    [
      "System.NullReferenceException: Object reference not set",
      "   at MyApp.Orders.Process(Int32 id) in D:\\Project\\Sokami\\Orders.cs:line 71",
      "   at System.Threading.Tasks.Task.Execute()",
    ].join("\n"),
    { workspaceRoot: "D:\\Project\\Sokami" },
  );
  assert.ok(dotnet !== null);
  assert.equal(dotnet.runtime, "dotnet");
  assert.equal(dotnet.frames[0]?.relPath, "Orders.cs");
  assert.equal(dotnet.frames[0]?.line, 71);
  assert.equal(dotnet.frames[1]?.internal, true);
});

test("parseStackTrace avoids false positives on ordinary logs and caps huge traces", () => {
  assert.equal(parseStackTrace("On branch main\nnothing to commit, working tree clean"), null);
  assert.equal(parseStackTrace("See note at readme (docs/guide.md:10)"), null);

  const huge = [
    "Error: overflow",
    ...Array.from({ length: 200 }, (_, i) => `    at fn${i} (src/loop.ts:${i + 1}:1)`),
  ].join("\n");
  const parsed = parseStackTrace(huge, { workspaceRoot: "/repo" });
  assert.ok(parsed !== null);
  assert.equal(parsed.frames.length, 120);
  assert.equal(parsed.truncated, true);
});
