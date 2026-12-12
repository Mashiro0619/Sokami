import type { ParamsOf } from "@sokami/contracts";
import type { ConnectionId } from "@sokami/host-rpc";

type Snapshot = ParamsOf<"workspace/setDocumentClaims">;

/** Renderer identity survives transport reconnects. A disconnected editor may still contain unsaved work. */
export class DocumentClaims {
  private readonly windows = new Map<
    string,
    { connection: ConnectionId | null; paths: readonly string[]; recovery: boolean }
  >();

  update(connection: ConnectionId, { owner, paths, recovery }: Snapshot) {
    if (paths.length === 0) this.windows.delete(owner);
    else this.windows.set(owner, { connection, paths, recovery });
  }

  disconnect(connection: ConnectionId) {
    for (const window of this.windows.values()) {
      if (window.connection === connection) window.connection = null;
    }
  }

  blocks(contains: (path: string) => boolean) {
    for (const window of this.windows.values()) if (window.paths.some(contains)) return true;
    return false;
  }

  blockers(contains: (path: string) => boolean) {
    const found: string[] = [];
    for (const window of this.windows.values()) {
      const state = window.recovery
        ? "pending recovery"
        : window.connection === null
          ? "offline editor"
          : "unsaved editor";
      for (const path of window.paths) if (contains(path)) found.push(`${state} (${path})`);
    }
    return found;
  }
}
