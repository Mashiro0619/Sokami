/** A grow-on-demand UTF-8 ring. Reads start at a code point and never expose a partial character. */
export class ShellOutput {
  private data = Buffer.alloc(0);
  private next = 0;
  private readonly capacity: number;
  private count = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  get totalBytes(): number {
    return this.count;
  }

  get retainedBytes(): number {
    return this.available(this.capacity);
  }

  append(text: string): void {
    if (text === "") return;
    const bytes = Buffer.from(text);
    const required = Math.min(this.capacity, this.count + bytes.length);
    if (required > this.data.length) {
      // A wrapped ring has already reached its final capacity.
      const grown = Buffer.allocUnsafe(Math.min(this.capacity, Math.max(required, 4096, this.data.length * 2)));
      this.data.copy(grown, 0, 0, this.count);
      this.next = this.count;
      this.data = grown;
    }
    this.count += bytes.length;
    if (bytes.length >= this.capacity) {
      bytes.copy(this.data, 0, bytes.length - this.capacity);
      this.next = 0;
      return;
    }
    const copied = bytes.copy(this.data, this.next);
    if (copied < bytes.length) bytes.copy(this.data, 0, copied);
    this.next = (this.next + bytes.length) % this.data.length;
  }

  read(limit = this.capacity): string {
    const size = this.available(limit);
    if (size === 0) return "";
    if (this.next >= size) return this.data.toString("utf8", this.next - size, this.next);
    const head = this.data.subarray(this.data.length + this.next - size);
    // The ring boundary may itself split a multi-byte character.
    return Buffer.concat([head, this.data.subarray(0, this.next)], size).toString("utf8");
  }

  private available(limit: number): number {
    let size = Math.min(this.count, this.capacity, limit);
    while (size > 0) {
      const byte = this.data[(this.data.length + this.next - size) % this.data.length];
      if (byte === undefined || (byte & 0xc0) !== 0x80) break;
      size--;
    }
    return size;
  }
}
