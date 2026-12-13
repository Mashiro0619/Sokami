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

  *entries() {
    for (const [id, window] of this.windows) {
      const kind = window.recovery
        ? ("recovery" as const)
        : window.connection === null
          ? ("offline" as const)
          : ("editor" as const);
      for (const path of window.paths) yield { kind, id, path };
    }
  }

  blockers(contains: (path: string) => boolean) {
    const found: string[] = [];
    for (const { kind, path } of this.entries()) {
      const state = kind === "recovery" ? "pending recovery" : kind === "offline" ? "offline editor" : "unsaved editor";
      if (contains(path)) found.push(`${state} (${path})`);
    }
    return found;
  }
}
