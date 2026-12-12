import type { DirectoryCursor, WorkspaceEntry } from "@sokami/host-workspace/protocol";

export interface DirCacheEntry {
  readonly status: "loading" | "ready" | "error";
  readonly entries: readonly WorkspaceEntry[];
  readonly next?: DirectoryCursor | null;
  readonly total?: number;
  readonly error?: string;
}

export interface TreeRow {
  readonly key: string;
  readonly parent: string;
  readonly depth: number;
  readonly entry?: WorkspaceEntry;
}

export function visibleDirectories(expanded: readonly string[]): string[] {
  const keys = new Set(expanded);
  return expanded.filter((path) => {
    let slash = path.lastIndexOf("/");
    while (slash > 0) {
      if (!keys.has(path.slice(0, slash))) return false;
      slash = path.lastIndexOf("/", slash - 1);
    }
    return true;
  });
}

export function flattenTree(cache: Readonly<Record<string, DirCacheEntry>>, expanded: ReadonlySet<string>) {
  const rows: TreeRow[] = [];
  const focusable: number[] = [];
  const byKey = new Map<string, number>();
  const visit = (parent: string, depth: number) => {
    const dir = Object.hasOwn(cache, parent) ? cache[parent] : undefined;
    for (const entry of dir?.entries ?? []) {
      byKey.set(entry.relPath, focusable.length);
      focusable.push(rows.length);
      rows.push({ key: entry.relPath, parent, depth, entry });
      if (entry.kind === "dir" && expanded.has(entry.relPath)) visit(entry.relPath, depth + 1);
    }
    if (!dir?.entries.length || dir.next || dir.status === "error") {
      const key = `\0${parent}`;
      if (dir?.status === "error" || dir?.next) {
        byKey.set(key, focusable.length);
        focusable.push(rows.length);
      }
      rows.push({ key, parent, depth });
    }
  };
  visit("", 0);
  return { rows, byKey, focusable };
}

export function nextTreeFocus(tree: ReturnType<typeof flattenTree>, key: string, command: string): number | undefined {
  const position = tree.byKey.get(key);
  if (position === undefined) return;
  const { focusable, rows } = tree;
  const row = rows[focusable[position] ?? -1];
  switch (command) {
    case "ArrowDown":
      return focusable[position + 1];
    case "ArrowUp":
      return focusable[position - 1];
    case "Home":
      return focusable[0];
    case "End":
      return focusable.at(-1);
    case "ArrowLeft":
      return focusable[tree.byKey.get(row?.parent ?? "") ?? -1];
    case "ArrowRight": {
      const child = focusable[position + 1];
      if (child !== undefined && row?.entry?.kind === "dir" && rows[child]?.parent === row.key) return child;
      return;
    }
    default:
      return;
  }
}
