// Dual head+tail UTF-8 output buffer for `@sokami/host-tool-shell` (F-P1-36):
// Preserves BOTH the first 25% (up to 128 KiB) head root-cause errors AND the trailing 75% tail ring,
// never splitting multi-byte UTF-8 code points at either boundary and never exceeding `capacity` retained bytes.

const MAX_HEAD_CAP_BYTES = 128 * 1024;

function trimUtf8End(buf: Buffer, maxLen: number): number {
  let len = Math.min(buf.length, maxLen);
  if (len <= 0) return 0;
  // Walk back past any trailing continuation bytes (10xxxxxx) to locate the start byte of the final code point.
  let start = len - 1;
  while (start > 0 && ((buf[start] ?? 0) & 0xc0) === 0x80) {
    start -= 1;
  }
  const lead = buf[start] ?? 0;
  const expected =
    (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
  if (start + expected > len) {
    len = start;
  }
  return len;
}

/** A grow-on-demand head+tail UTF-8 buffer. Reads never split code points and preserve root-cause errors at byte 0. */
export class ShellOutput {
  private readonly capacity: number;
  private readonly headCap: number;
  private readonly tailCap: number;

  private headData = Buffer.alloc(0);
  private headLen = 0;

  private tailData = Buffer.alloc(0);
  private tailNext = 0;
  private tailCount = 0;

  private count = 0;

  constructor(capacity: number) {
    this.capacity = Math.max(0, Math.floor(capacity));
    this.headCap = this.capacity >= 64 ? Math.min(MAX_HEAD_CAP_BYTES, Math.floor(this.capacity * 0.25)) : 0;
    this.tailCap = this.capacity - this.headCap;
  }

  get totalBytes(): number {
    return this.count;
  }

  get retainedBytes(): number {
    if (this.count <= this.capacity) {
      return this.headLen + this.tailCount;
    }
    return this.validHeadLength(this.headLen) + this.availableTail(this.tailCap);
  }

  append(text: string): void {
    if (text === "" || this.capacity === 0) return;
    const bytes = Buffer.from(text);
    this.count += bytes.length;
    let offset = 0;

    // 1. Fill the head buffer once up to `headCap` (never overwritten by trailing logs).
    if (this.headLen < this.headCap) {
      const take = Math.min(this.headCap - this.headLen, bytes.length);
      const needed = this.headLen + take;
      if (needed > this.headData.length) {
        const grown = Buffer.allocUnsafe(Math.min(this.headCap, Math.max(needed, 4096, this.headData.length * 2)));
        if (this.headLen > 0) this.headData.copy(grown, 0, 0, this.headLen);
        this.headData = grown;
      }
      bytes.copy(this.headData, this.headLen, 0, take);
      this.headLen += take;
      offset += take;
    }

    // 2. Append remaining bytes into the bounded tail ring (`tailCap`).
    if (offset >= bytes.length || this.tailCap === 0) return;
    const tailSlice = offset === 0 ? bytes : bytes.subarray(offset);
    const required = Math.min(this.tailCap, this.tailCount + tailSlice.length);
    if (required > this.tailData.length) {
      const grown = Buffer.allocUnsafe(Math.min(this.tailCap, Math.max(required, 4096, this.tailData.length * 2)));
      if (this.tailCount > 0) this.tailData.copy(grown, 0, 0, this.tailCount);
      this.tailNext = this.tailCount;
      this.tailData = grown;
    }
    this.tailCount += tailSlice.length;
    if (tailSlice.length >= this.tailCap) {
      tailSlice.copy(this.tailData, 0, tailSlice.length - this.tailCap);
      this.tailNext = 0;
      return;
    }
    const copied = tailSlice.copy(this.tailData, this.tailNext);
    if (copied < tailSlice.length) tailSlice.copy(this.tailData, 0, copied);
    this.tailNext = (this.tailNext + tailSlice.length) % this.tailData.length;
  }

  /** Reads the trailing UTF-8 suffix of up to `limit` bytes (never splits a multi-byte character). */
  readTail(limit = this.capacity): string {
    if (limit <= 0 || this.count === 0) return "";
    if (this.count <= this.capacity) {
      const full = this.concatLossless();
      if (full.length <= limit) return full.toString("utf8");
      let start = full.length - limit;
      while (start < full.length && ((full[start] ?? 0) & 0xc0) === 0x80) start += 1;
      return full.toString("utf8", start);
    }
    const size = this.availableTail(limit);
    return this.readTailRaw(size);
  }

  /**
   * Reads retained output. When `totalBytes <= capacity`, returns the exact trailing suffix up to `limit` bytes.
   * When output overflowed `capacity`, preserves BOTH the head (root-cause errors at byte 0) AND the tail separated
   * by an explicit omission marker (respecting `limit` if smaller than `capacity`).
   */
  read(limit = this.capacity): string {
    if (limit <= 0 || this.count === 0) return "";
    if (this.count <= this.capacity) {
      return this.readTail(limit);
    }
    if (this.headCap === 0 || limit < 128) {
      return this.readTail(limit);
    }
    const headBudget = Math.min(this.headLen, Math.floor(limit * 0.25));
    const headSize = this.validHeadLength(headBudget);
    const tailSize = this.availableTail(Math.max(0, limit - headSize));
    const omitted = Math.max(0, this.count - headSize - tailSize);
    if (headSize === 0) return this.readTailRaw(tailSize);
    const headStr = this.headData.toString("utf8", 0, headSize);
    const tailStr = this.readTailRaw(tailSize);
    return `${headStr}\n...[omitted ${omitted} bytes of shell output]...\n${tailStr}`;
  }

  private concatLossless(): Buffer {
    if (this.tailCount === 0) return this.headData.subarray(0, this.headLen);
    if (this.headLen === 0) return this.tailData.subarray(0, this.tailCount);
    return Buffer.concat([this.headData.subarray(0, this.headLen), this.tailData.subarray(0, this.tailCount)]);
  }

  private validHeadLength(maxBytes: number): number {
    return trimUtf8End(this.headData.subarray(0, this.headLen), maxBytes);
  }

  private availableTail(limit: number): number {
    let size = Math.min(this.tailCount, this.tailCap, limit);
    if (size === 0 || this.tailData.length === 0) return 0;
    while (size > 0) {
      const byte = this.tailData[(this.tailData.length + this.tailNext - size) % this.tailData.length];
      if (byte === undefined || (byte & 0xc0) !== 0x80) break;
      size -= 1;
    }
    return size;
  }

  private readTailRaw(size: number): string {
    if (size <= 0 || this.tailData.length === 0) return "";
    if (this.tailNext >= size) return this.tailData.toString("utf8", this.tailNext - size, this.tailNext);
    const head = this.tailData.subarray(this.tailData.length + this.tailNext - size);
    return Buffer.concat([head, this.tailData.subarray(0, this.tailNext)], size).toString("utf8");
  }
}
