// Keep xterm's view and input limits aligned with the Host without importing a Host implementation.
import type { TerminalId } from "@sokami/contracts";
import type { TerminalLimits } from "@sokami/host-terminals/protocol";

const limits = {
  minCols: 20,
  maxCols: 400,
  minRows: 5,
  maxRows: 120,
  maxWriteChars: 65_536,
} satisfies Pick<typeof TerminalLimits, "minCols" | "maxCols" | "minRows" | "maxRows" | "maxWriteChars">;

export function terminalSize(cols: number, rows: number) {
  return {
    cols: Math.max(limits.minCols, Math.min(limits.maxCols, Math.trunc(cols))),
    rows: Math.max(limits.minRows, Math.min(limits.maxRows, Math.trunc(rows))),
  };
}

/** Pasting is one ordered operation. A later Enter must never race the remainder of a paste. */
export function createTerminalWriter(send: (terminalId: TerminalId, data: string) => Promise<void>) {
  const pending = new Map<TerminalId, Promise<void>>();
  return (id: TerminalId, data: string): Promise<void> => {
    const task = (pending.get(id) ?? Promise.resolve()).then(async () => {
      for (let start = 0; start < data.length; ) {
        let end = Math.min(start + limits.maxWriteChars, data.length);
        if (end < data.length && /[\uD800-\uDBFF]/u.test(data.charAt(end - 1))) end--;
        await send(id, data.slice(start, end));
        start = end;
      }
    });
    pending.set(id, task);
    return task.finally(() => {
      if (pending.get(id) === task) pending.delete(id);
    });
  };
}

/** Bound the attach race buffer and stop at the first missing frame until a fresh snapshot arrives. */
export function createTerminalStream(write: (text: string) => void, onGap: () => void) {
  let cursor: number | null = null;
  let stopped = false;
  let pendingChars = 0;
  const pending: { data: string; seq: number }[] = [];
  function stop() {
    stopped = true;
    pending.length = 0;
    onGap();
  }
  function receive(data: string, seq: number): void {
    if (stopped) return;
    if (cursor === null) {
      pendingChars += data.length;
      if (pendingChars > 256 * 1024 || pending.length >= 256) {
        stop();
        return;
      }
      pending.push({ data, seq });
      return;
    }
    if (seq <= cursor) return;
    if (seq !== cursor + 1) {
      stop();
      return;
    }
    cursor = seq;
    write(data);
  }
  return {
    receive,
    start(snapshot: string, seq: number) {
      if (stopped) return;
      cursor = seq;
      if (snapshot !== "") write(snapshot);
      for (const frame of pending) receive(frame.data, frame.seq);
      pending.length = 0;
    },
  };
}
