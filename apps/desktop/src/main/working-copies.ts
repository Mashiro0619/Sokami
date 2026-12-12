// Window-wide close gate. The renderer owns document text and revisions. Main only sees display paths and decisions.
import { randomUUID } from "node:crypto";
import type { DocumentCloseReply, DocumentCloseRequest, DocumentCloseScope } from "@sokami/desktop-native/bridge";

type Decision = "save" | "discard" | "cancel";
interface CloseOptions {
  send(windowId: number, request: DocumentCloseRequest): void;
  choose(paths: readonly string[], windowId: number | undefined): Promise<Decision>;
  failed(error: unknown): void;
  timeoutMs?: number;
}

export class DocumentCloseCoordinator {
  private readonly options: CloseOptions;
  private readonly dirty = new Set<number>();
  private readonly waiting = new Map<number, { id: string; finish(reply: DocumentCloseReply | null): void }>();
  private busy = false;
  constructor(options: CloseOptions) {
    this.options = options;
  }
  setDirty(windowId: number, dirty: boolean) {
    if (dirty) this.dirty.add(windowId);
    else this.dirty.delete(windowId);
  }
  remove(windowId: number) {
    this.dirty.delete(windowId);
    this.waiting.get(windowId)?.finish(null);
  }
  needsCheck(windowId?: number) {
    return windowId === undefined ? this.dirty.size > 0 : this.dirty.has(windowId);
  }
  acknowledge(windowId: number, reply: DocumentCloseReply) {
    const pending = this.waiting.get(windowId);
    if (pending?.id === reply.id) pending.finish(reply);
  }
  private ask(windowId: number, request: DocumentCloseRequest): Promise<readonly string[]> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => finish(null), this.options.timeoutMs ?? 30000);
      const finish = (reply: DocumentCloseReply | null) => {
        clearTimeout(timeout);
        this.waiting.delete(windowId);
        if (reply?.ok) resolve(reply.paths);
        else reject(new Error("Document changes were not confirmed"));
      };
      this.waiting.set(windowId, { id: request.id, finish });
      try {
        this.options.send(windowId, request);
      } catch {
        finish(null);
      }
    });
  }
  async prepare(windowId?: number, scope?: DocumentCloseScope): Promise<boolean> {
    if (this.busy) return false;
    const ids = Array.from(this.dirty).filter((id) => windowId === undefined || id === windowId);
    if (!ids.length) return true;
    this.busy = true;
    try {
      const ticket = randomUUID();
      const askAll = async (action: DocumentCloseRequest["action"]) => {
        const results = await Promise.allSettled(
          ids.map((id) => this.ask(id, { id: randomUUID(), action, ticket, ...(scope ? { scope } : {}) })),
        );
        return results.flatMap((result) => {
          if (result.status === "rejected") throw result.reason;
          return result.value;
        });
      };
      const paths = await askAll("inspect");
      if (paths.length) {
        const decision =
          scope && "saveOnly" in scope && scope.saveOnly ? "save" : await this.options.choose(paths, windowId);
        if (decision === "cancel") return false;
        const remaining = await askAll(decision);
        if (remaining.length) throw new Error("Unresolved documents");
      }
      // Never let a newly dirty window slip through a global or scoped operation.
      if (windowId === undefined && Array.from(this.dirty).some((id) => !ids.includes(id))) return false;
      return scope !== undefined || !this.needsCheck(windowId);
    } catch (error) {
      this.options.failed(error);
      return false;
    } finally {
      this.busy = false;
    }
  }
}
