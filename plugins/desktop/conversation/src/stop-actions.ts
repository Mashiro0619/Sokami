import type { ExecutionStopReceipt, ExecutionStopRequest } from "@sokami/host-sessions/protocol";
import { isDisconnected } from "./errors.ts";

const key = "sokami.pendingStops";
interface StopActions {
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  send(request: ExecutionStopRequest): Promise<ExecutionStopReceipt>;
  lookup(operationId: string): Promise<ExecutionStopReceipt | null>;
  report(receipt: ExecutionStopReceipt | null): void;
  warn(error: unknown): void;
}

/** Recovery is read-only. Repeating "all" after reconnect could stop unrelated new work. */
export function createStopActions({ storage, send, lookup, report, warn }: StopActions) {
  const outstanding = new Set<string>();
  const checking = new Set<string>();
  let disposed = false;
  let delay = 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const saved = JSON.parse(storage.getItem(key) ?? "[]");
    if (Array.isArray(saved))
      for (const id of saved) if (typeof id === "string" && /^[a-f0-9-]{36}$/i.test(id)) outstanding.add(id);
  } catch (error) {
    warn(error);
  }
  function save() {
    try {
      if (outstanding.size) storage.setItem(key, JSON.stringify([...outstanding]));
      else storage.removeItem(key);
    } catch (error) {
      warn(error);
    }
  }
  function forget(id: string) {
    outstanding.delete(id);
    save();
  }
  function schedule() {
    if (!outstanding.size || timer !== undefined || disposed) return;
    timer = setTimeout(() => {
      timer = undefined;
      delay = Math.min(30000, delay * 2);
      void reconnect();
    }, delay);
  }
  async function reconnect() {
    for (const id of [...outstanding]) {
      if (disposed || checking.has(id)) continue;
      checking.add(id);
      try {
        const receipt = await lookup(id);
        if (disposed || !outstanding.has(id)) continue;
        if (receipt?.status === "stopping") {
          schedule();
          continue;
        }
        forget(id);
        report(receipt);
      } catch (error) {
        if (isDisconnected(error)) return;
        warn(error);
        schedule();
      } finally {
        checking.delete(id);
      }
    }
  }
  return {
    async stop(request: ExecutionStopRequest) {
      const operationId = crypto.randomUUID();
      outstanding.add(operationId);
      checking.add(operationId);
      save();
      try {
        const receipt = await send({ ...request, operationId });
        if (receipt.status === "stopping") {
          delay = 1000;
          schedule();
        } else forget(operationId);
        return receipt;
      } catch (error) {
        if (!isDisconnected(error)) forget(operationId);
        else schedule();
        throw error;
      } finally {
        checking.delete(operationId);
      }
    },
    reconnect,
    dispose() {
      disposed = true;
      clearTimeout(timer);
    },
  };
}
