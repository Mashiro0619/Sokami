// Pure folder-tree builder for changed files (follows shadcn AI Elements File Tree with single-child compaction).

export interface FileTreeFileNode<T> {
  readonly kind: "file";
  readonly name: string;
  readonly path: string;
  readonly data: T;
}

export interface FileTreeFolderNode<T> {
  readonly kind: "folder";
  readonly name: string;
  readonly path: string;
  readonly children: readonly FileTreeNode<T>[];
}

export type FileTreeNode<T> = FileTreeFileNode<T> | FileTreeFolderNode<T>;

interface MutableFolder<T> {
  name: string;
  path: string;
  folders: Map<string, MutableFolder<T>>;
  files: FileTreeFileNode<T>[];
}

function splitSegments(display: string): string[] {
  return display
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
}

function compareNames(a: string, b: string): number {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (la < lb) return -1;
  if (la > lb) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function finalizeFolder<T>(folder: MutableFolder<T>): FileTreeFolderNode<T> {
  // Compact chains of single-child folders (e.g. `packages` -> `ui-desktop` -> `src` becomes `packages/ui-desktop/src`).
  let current = folder;
  let label = folder.name;
  while (current.files.length === 0 && current.folders.size === 1) {
    const only = current.folders.values().next().value;
    if (only === undefined) break;
    label = `${label}/${only.name}`;
    current = only;
  }

  const subFolders = [...current.folders.values()].map(finalizeFolder).sort((a, b) => compareNames(a.name, b.name));
  const files = [...current.files].sort((a, b) => compareNames(a.name, b.name));
  return {
    kind: "folder",
    name: label,
    path: current.path,
    children: [...subFolders, ...files],
  };
}

/** Returns `true` when at least one item resides inside a subdirectory. */
export function hasNestedFolders<T>(items: readonly T[], getDisplay: (item: T) => string): boolean {
  return items.some((item) => splitSegments(getDisplay(item)).length > 1);
}

/** Builds a deterministic, single-child-compacted folder tree with folders ordered before files. */
export function buildFileTree<T>(items: readonly T[], getDisplay: (item: T) => string): readonly FileTreeNode<T>[] {
  const root: MutableFolder<T> = { name: "", path: "", folders: new Map(), files: [] };

  for (const item of items) {
    const rawDisplay = getDisplay(item);
    const segments = splitSegments(rawDisplay);
    if (segments.length === 0) {
      root.files.push({ kind: "file", name: rawDisplay, path: rawDisplay, data: item });
      continue;
    }

    let cursor = root;
    let prefix = "";
    for (let i = 0; i < segments.length - 1; i++) {
      const segment = segments[i] as string;
      prefix = prefix === "" ? segment : `${prefix}/${segment}`;
      let child = cursor.folders.get(segment);
      if (child === undefined) {
        child = { name: segment, path: prefix, folders: new Map(), files: [] };
        cursor.folders.set(segment, child);
      }
      cursor = child;
    }

    const leaf = segments[segments.length - 1] as string;
    const leafPath = prefix === "" ? leaf : `${prefix}/${leaf}`;
    cursor.files.push({ kind: "file", name: leaf, path: leafPath, data: item });
  }

  const subFolders = [...root.folders.values()].map(finalizeFolder).sort((a, b) => compareNames(a.name, b.name));
  const files = [...root.files].sort((a, b) => compareNames(a.name, b.name));
  return [...subFolders, ...files];
}
