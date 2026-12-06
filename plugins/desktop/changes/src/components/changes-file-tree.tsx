// Official shadcn AI Elements `File Tree` composition (`Collapsible` + `Button` + rotating chevron).

import { Button } from "@sokami/ui-desktop/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ChevronRight, Folder } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { FileTreeFolderNode, FileTreeNode } from "../file-tree.ts";

export interface ChangesFileTreeProps<T> {
  readonly nodes: readonly FileTreeNode<T>[];
  readonly getKey: (item: T) => string;
  readonly activeKey?: string | null | undefined;
  readonly registerFileRef?: ((key: string, node: HTMLButtonElement | null) => void) | undefined;
  readonly onSelect: (item: T) => void;
  readonly renderFileContent: (item: T, basename: string) => ReactNode;
  readonly className?: string;
}

interface TreeNodeProps<T> extends Omit<ChangesFileTreeProps<T>, "nodes" | "className"> {
  readonly node: FileTreeNode<T>;
}

function folderContainsKey<T>(
  folder: FileTreeFolderNode<T>,
  getKey: (item: T) => string,
  activeKey: string | null | undefined,
): boolean {
  if (activeKey === undefined || activeKey === null) return false;
  for (const child of folder.children) {
    if (child.kind === "file") {
      if (getKey(child.data) === activeKey) return true;
    } else if (folderContainsKey(child, getKey, activeKey)) {
      return true;
    }
  }
  return false;
}

function nodeReactKey<T>(node: FileTreeNode<T>, getKey: (item: T) => string): string {
  return node.kind === "folder" ? `folder:${node.path}` : `file:${getKey(node.data)}`;
}

function FolderNode<T>({
  node,
  getKey,
  activeKey,
  registerFileRef,
  onSelect,
  renderFileContent,
}: Omit<TreeNodeProps<T>, "node"> & { readonly node: FileTreeFolderNode<T> }) {
  const containsActive = folderContainsKey(node, getKey, activeKey);
  const [open, setOpen] = useState(true);
  const lastActiveRef = useRef<string | null | undefined>(activeKey);

  // Auto-expand collapsed ancestor folder whenever `activeKey` jumps to a file inside it.
  useEffect(() => {
    if (activeKey !== lastActiveRef.current) {
      lastActiveRef.current = activeKey;
      if (containsActive) setOpen(true);
    }
  }, [activeKey, containsActive]);

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className={cn(
              "h-7 w-full justify-start gap-1.5 rounded-xl px-2 text-xs font-normal aria-expanded:bg-transparent aria-expanded:hover:bg-muted",
              !open && containsActive
                ? "bg-accent/60 font-medium text-accent-foreground hover:bg-accent"
                : "text-muted-foreground hover:text-foreground",
            )}
          />
        }
      >
        <ChevronRight
          aria-hidden="true"
          className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open/button:rotate-90"
        />
        <Folder
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0",
            !open && containsActive ? "text-accent-foreground" : "text-muted-foreground",
          )}
        />
        <span className="min-w-0 truncate font-mono">{node.name}</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="ml-3.5 flex flex-col gap-0.5 border-l border-border/60 pl-1.5">
          {node.children.map((child) => (
            <TreeNode
              key={nodeReactKey(child, getKey)}
              node={child}
              getKey={getKey}
              activeKey={activeKey}
              registerFileRef={registerFileRef}
              onSelect={onSelect}
              renderFileContent={renderFileContent}
            />
          ))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function TreeNode<T>({ node, getKey, activeKey, registerFileRef, onSelect, renderFileContent }: TreeNodeProps<T>) {
  if (node.kind === "folder") {
    return (
      <FolderNode
        node={node}
        getKey={getKey}
        activeKey={activeKey}
        registerFileRef={registerFileRef}
        onSelect={onSelect}
        renderFileContent={renderFileContent}
      />
    );
  }

  const key = getKey(node.data);
  const isActive = activeKey !== undefined && activeKey !== null && key === activeKey;
  return (
    <Button
      ref={registerFileRef === undefined ? undefined : (el) => registerFileRef(key, el)}
      type="button"
      variant="ghost"
      size="xs"
      aria-current={isActive ? "true" : undefined}
      className={cn(
        "h-7 w-full justify-start gap-1.5 rounded-xl px-2 text-left text-xs font-normal",
        isActive ? "bg-accent font-medium text-accent-foreground hover:bg-accent" : "text-foreground hover:bg-muted",
      )}
      onClick={() => onSelect(node.data)}
    >
      {renderFileContent(node.data, node.name)}
    </Button>
  );
}

/** Renders changed files as collapsible directory folders backed by shadcn `Collapsible` and `Button`. */
export function ChangesFileTree<T>({
  nodes,
  getKey,
  activeKey,
  registerFileRef,
  onSelect,
  renderFileContent,
  className,
}: ChangesFileTreeProps<T>) {
  return (
    <div data-slot="file-tree" className={cn("flex min-w-0 flex-col gap-0.5", className)}>
      {nodes.map((node) => (
        <TreeNode
          key={nodeReactKey(node, getKey)}
          node={node}
          getKey={getKey}
          activeKey={activeKey}
          registerFileRef={registerFileRef}
          onSelect={onSelect}
          renderFileContent={renderFileContent}
        />
      ))}
    </div>
  );
}
