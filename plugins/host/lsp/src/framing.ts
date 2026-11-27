// Byte-accurate LSP stdio Content-Length framing (safe for multi-byte UTF-8 split across arbitrary chunks).

const HEADER_DELIMITER = Buffer.from("\r\n\r\n", "ascii");
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024; // 16 MiB safety cap

/** Encodes one JSON-RPC payload with its exact UTF-8 byte `Content-Length` header. */
export function encodeLspMessage(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
  return Buffer.concat([header, body]);
}

/**
 * Incremental byte buffer parser for LSP JSON-RPC messages over stdio.
 * Tolerates arbitrary TCP/pipe chunk boundaries inside headers or multi-byte UTF-8 sequences.
 */
export class LspMessageParser {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): unknown[] {
    if (chunk.length === 0) return [];
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];

    while (true) {
      const headerEnd = this.buffer.indexOf(HEADER_DELIMITER);
      if (headerEnd === -1) break;

      const headerText = this.buffer.subarray(0, headerEnd).toString("ascii");
      const contentLength = parseContentLength(headerText);
      const bodyStart = headerEnd + HEADER_DELIMITER.length;

      if (contentLength === null || contentLength < 0 || contentLength > MAX_MESSAGE_BYTES) {
        // Drop malformed framing header to avoid permanent stall.
        this.buffer = this.buffer.subarray(bodyStart);
        continue;
      }

      if (this.buffer.length < bodyStart + contentLength) {
        // Wait for more bytes.
        break;
      }

      const bodySlice = this.buffer.subarray(bodyStart, bodyStart + contentLength);
      this.buffer = this.buffer.subarray(bodyStart + contentLength);

      try {
        messages.push(JSON.parse(bodySlice.toString("utf8")));
      } catch {
        // Ignore unparseable JSON frame rather than crashing the host process.
      }
    }

    return messages;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}

function parseContentLength(headerText: string): number | null {
  for (const line of headerText.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    if (key === "content-length") {
      const value = Number.parseInt(line.slice(colon + 1).trim(), 10);
      return Number.isFinite(value) ? value : null;
    }
  }
  return null;
}
