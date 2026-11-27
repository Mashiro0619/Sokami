// Unit & stdio integration tests for `@sokami/host-lsp`: UTF-8 Content-Length framing and mock LSP lifecycle.

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { LspClientProcess } from "./client.ts";
import { encodeLspMessage, LspMessageParser } from "./framing.ts";

describe("@sokami/host-lsp framing", () => {
  it("handles multi-byte UTF-8 payloads split byte-by-byte across chunks", () => {
    const parser = new LspMessageParser();
    const payload1 = { jsonrpc: "2.0", id: 1, result: { message: "类型不匹配：无法将字符串赋给数字 🚀" } };
    const payload2 = { jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { diagnostics: [] } };
    const combined = Buffer.concat([encodeLspMessage(payload1), encodeLspMessage(payload2)]);

    const decoded: unknown[] = [];
    for (let i = 0; i < combined.length; i += 1) {
      decoded.push(...parser.push(combined.subarray(i, i + 1)));
    }
    assert.deepEqual(decoded, [payload1, payload2]);
  });
});

describe("@sokami/host-lsp real stdio client", () => {
  it("initializes, publishes UTF-8 diagnostics on didOpen, and shuts down cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sokami-lsp-test-"));
    try {
      const sampleFile = join(dir, "demo.ts");
      await writeFile(sampleFile, "const x: number = 'oops';\n", "utf8");

      const mockServerScript = join(dir, "mock-lsp.mjs");
      await writeFile(
        mockServerScript,
        `
const DELIM = Buffer.from("\\r\\n\\r\\n", "ascii");
let buf = Buffer.alloc(0);
function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write(Buffer.concat([Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n", "ascii"), body]));
}
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf(DELIM);
    if (idx === -1) break;
    const header = buf.subarray(0, idx).toString("ascii");
    const m = /content-length:\\s*(\\d+)/i.exec(header);
    const len = m ? Number(m[1]) : 0;
    const start = idx + 4;
    if (buf.length < start + len) break;
    const msg = JSON.parse(buf.subarray(start, start + len).toString("utf8"));
    buf = buf.subarray(start + len);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 1 } } });
    } else if (msg.method === "textDocument/didOpen") {
      send({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: {
          uri: msg.params.textDocument.uri,
          diagnostics: [
            {
              range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } },
              severity: 1,
              code: "TS2322",
              source: "mock-ts",
              message: "无法将类型 string 分配给类型 number",
            },
          ],
        },
      });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`,
        "utf8",
      );

      const client = new LspClientProcess(dir, {
        id: "mock",
        command: process.execPath,
        args: [mockServerScript],
        extensions: [".ts"],
      });

      const items = await client.diagnoseFile(sampleFile, 3000);
      assert.equal(items.length, 1);
      assert.equal(items[0]?.line, 1);
      assert.equal(items[0]?.col, 7);
      assert.equal(items[0]?.severity, "error");
      assert.equal(items[0]?.code, "TS2322");
      assert.equal(items[0]?.source, "mock-ts");
      assert.ok(items[0]?.message.includes("string"));

      await client.stop();
      assert.equal(client.isRunning, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
