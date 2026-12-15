// Tests for @sokami/text-io: binary detection, BOM/EOL formatting, SHA-256, and atomic file writes.

import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  atomicWriteBytes,
  atomicWriteUtf8,
  atomicWriteUtf8Sync,
  canonicalPathKey,
  decodeTextStrict,
  detectTextFormat,
  encodeTextBytes,
  encodeTextWithFormat,
  isLikelyBinary,
  isWithinPath,
  pathKey,
  renameWithRetry,
  renameWithRetrySync,
  runWithFileLocks,
  sha256Hex,
  slicePrefixSafe,
  sliceSuffixSafe,
  unlinkWithRetry,
  unlinkWithRetrySync,
  WIN32_LOCK_RETRY_DELAYS_MS,
} from "./index.ts";

test("isLikelyBinary detects NUL bytes within the sampled prefix and passes UTF-8 text", () => {
  assert.equal(isLikelyBinary(Buffer.from("hello 世界\r\n", "utf8")), false);
  assert.equal(isLikelyBinary(new Uint8Array([0x41, 0x00, 0x42])), true);
  const trailingNul = new Uint8Array(9000);
  trailingNul.fill(0x61);
  trailingNul[8999] = 0x00;
  assert.equal(isLikelyBinary(trailingNul), false);
  assert.equal(isLikelyBinary(trailingNul, 9000), true);
});

test("detectTextFormat and encodeTextWithFormat preserve BOM, CRLF/LF, and detect mixed EOL", () => {
  const crlfBom = detectTextFormat("\uFEFFa\r\nb\r\nc");
  assert.deepEqual(crlfBom, { hasBom: true, eol: "\r\n", mixedEol: false, body: "a\r\nb\r\nc" });

  const lfPlain = detectTextFormat("a\nb\n");
  assert.deepEqual(lfPlain, { hasBom: false, eol: "\n", mixedEol: false, body: "a\nb\n" });

  const mixed = detectTextFormat("a\r\nb\nc\r\n");
  assert.equal(mixed.mixedEol, true);
  assert.equal(mixed.eol, "\r\n");

  assert.equal(encodeTextWithFormat("x\ny\n", { hasBom: true, eol: "\r\n" }), "\uFEFFx\r\ny\r\n");
  assert.equal(encodeTextWithFormat("\uFEFFx\r\ny\r\n", { hasBom: false, eol: "\n" }), "x\ny\n");
});

test("sha256Hex hashes UTF-8 strings and raw bytes identically", () => {
  const text = "sokami-你好";
  assert.equal(sha256Hex(text), sha256Hex(Buffer.from(text, "utf8")));
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
});

test("atomicWriteBytes and atomicWriteUtf8 create parent dirs, overwrite cleanly, and leave no temp files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-text-io-"));
  try {
    const target = join(dir, "nested", "sample.txt");
    await atomicWriteUtf8(target, "\uFEFFline1\r\nline2\r\n");
    assert.deepEqual(readFileSync(target), Buffer.from("\uFEFFline1\r\nline2\r\n", "utf8"));

    const raw = new Uint8Array([0x00, 0x01, 0x02, 0xff]);
    await atomicWriteBytes(target, raw);
    assert.deepEqual(new Uint8Array(readFileSync(target)), raw);
    assert.deepEqual(readdirSync(join(dir, "nested")), ["sample.txt"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("publish guards run after staging, clean up and never replace a concurrently created file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-publish-"));
  const file = join(dir, "file");
  try {
    await assert.rejects(
      atomicWriteUtf8(file, "draft", {
        createOnly: true,
        beforePublish: async () => {
          writeFileSync(file, "new file");
        },
      }),
      { code: "EEXIST" },
    );
    assert.equal(readFileSync(file, "utf8"), "new file");
    let checks = 0;
    await assert.rejects(
      atomicWriteBytes(file, Buffer.from("draft"), {
        beforePublish: async () => {
          checks++;
          const staged = readdirSync(dir).find((path) => path.startsWith(".sokami-tmp-"));
          assert.ok(staged);
          assert.equal(readFileSync(join(dir, staged), "utf8"), "draft");
          writeFileSync(file, "external save");
          throw Object.assign(new Error("conflict"), { code: "EBUSY" });
        },
      }),
      /conflict/,
    );
    assert.equal(checks, 1);
    assert.equal(readFileSync(file, "utf8"), "external save");
    assert.deepEqual(readdirSync(dir), ["file"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("atomic replacement preserves POSIX access and execute bits even under umask", {
  skip: process.platform === "win32",
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-mode-"));
  try {
    const file = join(dir, "build.sh");
    await atomicWriteUtf8(file, "first");
    chmodSync(file, 0o750);
    await atomicWriteUtf8(file, "second");
    assert.equal(statSync(file).mode & 0o777, 0o750);
    atomicWriteUtf8Sync(file, "third");
    assert.equal(statSync(file).mode & 0o777, 0o750);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("overlapping writes reserve every path and release the queue on failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-lock-"));
  try {
    const a = join(dir, "a");
    const b = join(dir, "b");
    const gate = Promise.withResolvers<void>();
    const order: string[] = [];
    const failed = assert.rejects(
      runWithFileLocks([b, a, b], async () => {
        order.push("first");
        await gate.promise;
        throw new Error("write failed");
      }),
      /write failed/,
    );
    const queued = runWithFileLocks([a, b], async () => {
      order.push("second");
    });
    await runWithFileLocks([join(dir, "c")], async () => {
      order.push("independent");
    });
    assert.deepEqual(order, ["first", "independent"]);
    gate.resolve();
    await Promise.all([failed, queued]);
    assert.equal(order.at(-1), "second");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pathKey and isWithinPath preserve POSIX backslashes, normalize Win32 extended prefixes, reject empty roots, and collapse ..", () => {
  // POSIX literal backslash in filenames must never act as a separator.
  assert.equal(pathKey("/app/root\\secret.txt", "linux"), "/app/root\\secret.txt");
  assert.equal(isWithinPath("/app/root\\secret.txt", "/app/root", { platform: "linux" }), false);
  assert.equal(isWithinPath("/home/user/.sokami\\photo.png", "/home/user/.sokami", { platform: "linux" }), false);
  assert.equal(pathKey("///", "linux"), "/");
  assert.equal(isWithinPath("///", "/", { platform: "linux" }), true);

  // Empty and bare UNC roots never match arbitrary paths.
  assert.equal(pathKey("", "linux"), "");
  assert.equal(pathKey("\\\\", "win32"), "");
  assert.equal(isWithinPath("/etc/passwd", "", { platform: "linux" }), false);
  assert.equal(isWithinPath("\\\\srv\\share\\a", "", { platform: "win32" }), false);
  assert.equal(isWithinPath("\\\\srv\\share\\a", "\\\\", { platform: "win32" }), false);

  // Windows extended-length prefixes normalize identically to standard paths, keeping device paths distinct.
  assert.equal(pathKey("\\\\?\\C:\\", "win32"), "c:/");
  assert.equal(pathKey("\\\\?\\C:", "win32"), "c:/");
  assert.equal(pathKey("\\\\?\\C:\\Windows\\System32\\", "win32"), "c:/windows/system32");
  assert.equal(pathKey("\\\\?\\UNC\\Srv\\Share\\File.txt", "win32"), "//srv/share/file.txt");
  assert.equal(isWithinPath("\\\\?\\C:\\Windows", "C:\\Windows", { platform: "win32" }), true);
  assert.equal(isWithinPath("C:\\Windows\\System32", "\\\\?\\C:\\", { platform: "win32" }), true);
  assert.equal(pathKey("\\\\?\\Volume{abc}\\foo", "win32"), "//?/volume{abc}/foo");

  // Non-canonical mode collapses `..` segments cleanly.
  assert.equal(isWithinPath("C:\\root\\..\\secret", "C:\\root", { platform: "win32" }), false);
  assert.equal(isWithinPath("/app/root/../secret", "/app/root", { platform: "linux" }), false);

  // `canonicalPathKey` resolves nearest existing symlinked/junctioned ancestor for non-existent targets.
  const dir = mkdtempSync(join(tmpdir(), "sokami-pathkey-"));
  try {
    const realDir = join(dir, "real");
    const linkDir = join(dir, "link");
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir, process.platform === "win32" ? "junction" : "dir");
    assert.equal(
      canonicalPathKey(join(linkDir, "missing", "leaf.txt")),
      canonicalPathKey(join(realDir, "missing", "leaf.txt")),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slicePrefixSafe and sliceSuffixSafe handle NaN, fractional bounds, and surrogate pairs", () => {
  assert.equal(slicePrefixSafe("hello", Number.NaN), "");
  assert.equal(sliceSuffixSafe("hello", Number.NaN), "");
  assert.equal(slicePrefixSafe("😀a", 1.5), "");
  assert.equal(sliceSuffixSafe("a😀", 1.5), "");
  assert.equal(slicePrefixSafe("a😀", 3), "a😀");
  assert.equal(sliceSuffixSafe("a😀", 3), "a😀");
  assert.equal(sliceSuffixSafe("hello", Number.POSITIVE_INFINITY), "hello");
});

test("F-P1-87: Windows Defender file-lock retry primitives expose 1,075 ms schedule and invoke beforePublish on publish", async () => {
  const totalMs = WIN32_LOCK_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
  assert.equal(totalMs, 1075);

  const dir = mkdtempSync(join(tmpdir(), "sokami-retry-"));
  try {
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    writeFileSync(a, "hello", "utf8");
    let beforeCalls = 0;
    await renameWithRetry(a, b, {
      beforeAttempt: async () => {
        beforeCalls += 1;
      },
    });
    assert.equal(beforeCalls, 1);
    assert.equal(readFileSync(b, "utf8"), "hello");

    const c = join(dir, "c.txt");
    renameWithRetrySync(b, c);
    assert.equal(readFileSync(c, "utf8"), "hello");
    await unlinkWithRetry(c);

    const d = join(dir, "d.txt");
    writeFileSync(d, "sync-del", "utf8");
    unlinkWithRetrySync(d);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F-P1-37: UTF-16LE/BE BOM is exempted from binary sniffing and non-UTF-8 (GBK) refuses lossy decode", () => {
  const utf16le = encodeTextBytes("Hello 世界\r\nLine 2\r\n", "utf16le", true);
  assert.equal(isLikelyBinary(utf16le), false);
  const decLe = decodeTextStrict(utf16le);
  assert.equal(decLe.ok, true);
  if (decLe.ok) {
    assert.equal(decLe.encoding, "utf16le");
    assert.equal(decLe.text, "Hello 世界\r\nLine 2\r\n");
  }

  const utf16be = encodeTextBytes("你好 UTF-16BE\n", "utf16be", true);
  assert.equal(isLikelyBinary(utf16be), false);
  const decBe = decodeTextStrict(utf16be);
  assert.equal(decBe.ok, true);
  if (decBe.ok) {
    assert.equal(decBe.encoding, "utf16be");
    assert.equal(decBe.text, "你好 UTF-16BE\n");
  }

  // Raw PNG binary still detected as binary; UTF-32LE (FF FE 00 00) NOT treated as UTF-16LE.
  assert.equal(isLikelyBinary(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])), true);
  assert.equal(isLikelyBinary(Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00])), true);

  // GBK bytes ("你好") MUST fail strict decode instead of silently emitting U+FFFD!
  const gbkBytes = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]);
  const decGbk = decodeTextStrict(gbkBytes);
  assert.equal(decGbk.ok, false);
  if (!decGbk.ok) {
    assert.equal(decGbk.reason, "invalid_utf8");
  }
});
