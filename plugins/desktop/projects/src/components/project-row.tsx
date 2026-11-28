// One project row of the tree: the arrow, the name (or the rename input), the warning, the menu, and its error.

import type { ProjectId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { Project } from "@sokami/host-projects/protocol";
import { Button } from "@sokami/ui-desktop/components/button";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@sokami/ui-desktop/components/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@sokami/ui-desktop/components/dropdown-menu";
import { Input } from "@sokami/ui-desktop/components/input";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ChevronRight, Ellipsis, Folder, FolderOpen, Plus, TriangleAlert } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { NAME_MAX_LENGTH } from "../entries.ts";
import type { Outcome } from "../errors.ts";
import type { RowErrorState } from "../view-store.ts";
import { ContextEntries, DropdownEntries, menuEntries } from "./project-menu.tsx";

export interface ProjectRowProps {
  project: Project;
  collapsed: boolean;
  renaming: boolean;
  /** The relocation request of this project is under way. */
  relocating: boolean;
  /** The error below the row from a relocation or "show in file manager". */
  error: RowErrorState | undefined;
  connected: boolean;
  /** The command that starts a session is registered: the row offers it. */
  canNewSession: boolean;
  /** The `id` of the group element below the row. */
  groupId: string;
  t: Translate;
  onToggle(): void;
  onFocusChange(focused: boolean): void;
  onNewSession(): void;
  onRename(): void;
  onReveal(): void;
  onRelocate(): void;
  onRemove(): void;
  onSubmitRename(name: string): Promise<Outcome>;
  /** The rename is over; `refocus` when the keyboard ended it and the focus belongs on the row again. */
  onRenameEnd(refocus: boolean): void;
  onDismissError(): void;
  /** The project's sessions, when expanded. */
  children: ReactNode;
}

interface RenameInputProps {
  projectId: ProjectId;
  name: string;
  t: Translate;
  onSubmit(name: string): Promise<Outcome>;
  onEnd(refocus: boolean): void;
}

/** The name as an input. Mounted for one rename: the request's state and its failure go away with it. */
function RenameInput({ projectId, name, t, onSubmit, onEnd }: RenameInputProps) {
  const [value, setValue] = useState(name);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<RowErrorState | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const errorId = `sokami-project-rename-error-${projectId}`;
  // Focus and selection are the browser's: taken once, when the input appears.
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  const confirm = (refocus: boolean): void => {
    if (pending) return;
    const trimmed = value.trim();
    if (trimmed === "" || trimmed === name) {
      onEnd(refocus);
      return;
    }
    setPending(true);
    onSubmit(trimmed).then((outcome) => {
      setPending(false);
      if (outcome === null) onEnd(refocus);
      // The connection ended: the input stays open with its text, unmarked.
      else if (outcome === "disconnected") setFailure(null);
      else setFailure(outcome);
    });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    // Keys typed here are text editing: neither the tree nor the row acts on them.
    event.stopPropagation();
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      confirm(true);
    } else if (event.key === "Escape") {
      // Only the rename is cancelled: nothing behind it reacts to this Esc.
      event.preventDefault();
      if (!pending) onEnd(true);
    }
  };
  return (
    <div className="min-w-0 flex-1">
      <Input
        ref={input}
        value={value}
        maxLength={NAME_MAX_LENGTH}
        readOnly={pending}
        aria-label={t("projects.rename.label")}
        aria-invalid={failure !== null}
        aria-describedby={failure === null ? undefined : errorId}
        className="h-6 px-1.5 text-sm"
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={onKeyDown}
        onClick={(event) => event.stopPropagation()}
        // After a failure leaving the input no longer confirms: the text stays for another try, Esc gives up.
        onBlur={() => {
          if (failure === null) confirm(false);
        }}
      />
      {failure === null ? null : (
        <>
          <RowError id={errorId}>{t(failure.message, failure.params)}</RowError>
          {failure.details === null ? null : <Details className="mt-1" text={failure.details} />}
        </>
      )}
    </div>
  );
}

// The buttons at the end of a row show when the pointer is on the row, the focus is inside it, the row's menu
// is open, or the device cannot hover. Their place is always taken.
const ROW_BUTTON =
  "opacity-0 hover:bg-foreground/10 group-focus-within/row:opacity-100 group-hover/row:opacity-100 group-has-aria-expanded/row:opacity-100 [@media(hover:none)]:opacity-100";

/** A tree item with `aria-expanded`. It has no selected state: only hover, press and keyboard focus. */
export function ProjectRow(props: ProjectRowProps) {
  const { project, collapsed, renaming, error, connected, t } = props;
  const [menuOpen, setMenuOpen] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  const missing = project.folderStatus === "missing";
  const relocatingSlow = useLasting(props.relocating);
  // A chosen item acts once its menu has closed and given the focus back to the row: the rename input and
  // the removal dialog take the focus themselves, and a menu that is still closing would take it away again.
  const chosen = useRef<(() => void) | null>(null);
  const afterClose = (action: () => void): void => {
    chosen.current = action;
  };
  const onMenuClosed = (open: boolean): void => {
    if (open) return;
    // The focus belongs on the row again, whichever way the menu was opened and closed.
    row.current?.focus();
    const action = chosen.current;
    chosen.current = null;
    action?.();
  };
  const entries = menuEntries({
    t,
    connected,
    folderMissing: missing,
    onNewSession: props.canNewSession ? () => afterClose(props.onNewSession) : null,
    onRename: () => afterClose(props.onRename),
    onReveal: () => afterClose(props.onReveal),
    onRelocate: () => afterClose(props.onRelocate),
    onRemove: () => afterClose(props.onRemove),
  });
  const missingLabel = t("projects.row.folderMissing", { path: project.path });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    // Keys on the buttons inside the row are theirs.
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      props.onToggle();
    } else if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      event.preventDefault();
      setMenuOpen(true);
    }
  };

  return (
    <div data-project-group={project.id}>
      <ContextMenu onOpenChangeComplete={onMenuClosed}>
        <ContextMenuTrigger
          render={
            <div
              ref={row}
              role="treeitem"
              tabIndex={-1}
              aria-expanded={!collapsed}
              aria-owns={collapsed ? undefined : props.groupId}
              aria-selected={false}
              data-project-id={project.id}
            />
          }
          className={cn(
            "group/row flex min-h-8 cursor-default items-center gap-1.5 rounded-lg pr-1 pl-1.5 text-[13px] text-sidebar-foreground/90 outline-none",
            "hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring active:bg-sidebar-accent",
            renaming && "items-start py-1",
          )}
          onClick={(event) => {
            // A click on an item of the "more" menu arrives here through React's tree, though the menu is not
            // inside the row in the document: it is not a click on the row.
            if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
            if (!renaming) props.onToggle();
          }}
          onKeyDown={onKeyDown}
          onFocus={() => props.onFocusChange(true)}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) props.onFocusChange(false);
          }}
        >
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-150 ease-out",
              !collapsed && "rotate-90",
              renaming && "mt-1",
            )}
          />
          {collapsed ? (
            <Folder aria-hidden="true" className={cn("size-3.5 shrink-0 text-muted-foreground", renaming && "mt-1")} />
          ) : (
            <FolderOpen
              aria-hidden="true"
              className={cn("size-3.5 shrink-0 text-muted-foreground", renaming && "mt-1")}
            />
          )}
          {renaming ? (
            <RenameInput
              projectId={project.id}
              name={project.name}
              t={t}
              onSubmit={props.onSubmitRename}
              onEnd={props.onRenameEnd}
            />
          ) : (
            <Tooltip>
              <TooltipTrigger render={<span className="min-w-0 truncate" />}>{project.name}</TooltipTrigger>
              <TooltipContent side="right">{project.path}</TooltipContent>
            </Tooltip>
          )}
          {relocatingSlow ? (
            <Spinner className="shrink-0 text-muted-foreground" />
          ) : missing ? (
            <Tooltip>
              <TooltipTrigger render={<span role="img" aria-label={missingLabel} className="shrink-0 text-warning" />}>
                <TriangleAlert aria-hidden="true" className="size-4" />
              </TooltipTrigger>
              <TooltipContent side="right">{missingLabel}</TooltipContent>
            </Tooltip>
          ) : null}
          {renaming ? null : (
            // Always takes its place, so that showing it neither widens the row nor moves where the name is cut.
            <span className="ml-auto flex shrink-0 items-center">
              {props.canNewSession ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t("projects.row.newSession")}
                        // The tree is one Tab stop: from the keyboard the action is in the row's menu.
                        tabIndex={-1}
                        className={ROW_BUTTON}
                        onClick={(event) => {
                          // The button's click is not the row's: it does not collapse the group.
                          event.stopPropagation();
                          props.onNewSession();
                        }}
                      />
                    }
                  >
                    <Plus />
                  </TooltipTrigger>
                  <TooltipContent>{t("projects.row.newSession")}</TooltipContent>
                </Tooltip>
              ) : null}
              <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen} onOpenChangeComplete={onMenuClosed}>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <DropdownMenuTrigger
                        render={
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={t("projects.row.more")}
                            // The tree is one Tab stop: from the keyboard the menu opens with Shift+F10.
                            tabIndex={-1}
                            className={ROW_BUTTON}
                            // The button's click is not the row's: it does not collapse the group.
                            onClick={(event) => event.stopPropagation()}
                          />
                        }
                      />
                    }
                  >
                    <Ellipsis />
                  </TooltipTrigger>
                  <TooltipContent>{t("projects.row.more")}</TooltipContent>
                </Tooltip>
                <DropdownMenuContent align="start" className="w-auto min-w-44" finalFocus={row}>
                  <DropdownEntries entries={entries} />
                </DropdownMenuContent>
              </DropdownMenu>
            </span>
          )}
        </ContextMenuTrigger>
        <ContextMenuContent className="w-auto min-w-44" finalFocus={row}>
          <ContextEntries entries={entries} />
        </ContextMenuContent>
      </ContextMenu>
      {error === undefined ? null : (
        <div className="px-1.5 pb-1">
          <RowError onDismiss={props.onDismissError} dismissLabel={t("projects.row.dismissError")}>
            {t(error.message, error.params)}
          </RowError>
          {error.details === null ? null : <Details className="mt-1" text={error.details} />}
        </div>
      )}
      {collapsed ? null : (
        // biome-ignore lint/a11y/useSemanticElements: the group of a tree item; `fieldset` is for form controls.
        <div id={props.groupId} role="group" className="empty:hidden">
          {props.children}
        </div>
      )}
    </div>
  );
}
