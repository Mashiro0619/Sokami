// The project group of the sidebar: the tree of projects, the "add project" row, and the states of the list.

import { Button } from "@sokami/ui-desktop/components/button";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { FolderPlus, Plus } from "lucide-react";
import { type FocusEvent, type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import type { SectionProps } from "../entries.ts";
import { ProjectRow } from "./project-row.tsx";
import { RemoveDialog } from "./remove-dialog.tsx";

const TREE_ITEM = '[role="treeitem"]';

function isTreeItem(target: EventTarget): target is HTMLElement {
  return target instanceof HTMLElement && target.getAttribute("role") === "treeitem";
}

/** One Tab stop for the whole tree; the arrow keys move between the visible rows in document order. */
export function ProjectsSection({
  dismissSidebar,
  t,
  useProjects,
  useModel,
  useConnection,
  useStore,
  actions,
  renderSlot,
  useNewSessionCommand,
  onNewSession,
  onAdd,
  onRename,
  onReveal,
  onRelocate,
  onRemove,
  onSubmitRename,
  onConfirmRemove,
  onRetry,
  onDismissError,
}: SectionProps) {
  const projects = useProjects();
  const model = useModel();
  const connected = useConnection((connection) => connection.state === "connected");
  const canNewSession = useNewSessionCommand((command) => command.registered);
  const view = useStore();
  const tree = useRef<HTMLDivElement>(null);
  const addRow = useRef<HTMLButtonElement>(null);
  // Whether the focus is inside the tree: then the container itself is not a Tab stop, so Shift+Tab can leave.
  const [inside, setInside] = useState(false);

  const loading = model.status === "loading" || !view.collapsedLoaded;
  const loadingSlow = useLasting(loading);
  const addingSlow = useLasting(model.adding);
  const drawn = model.status === "ready" && view.collapsedLoaded;

  // Scrolling and focus are the browser's: carried out once the row the request names is in the document.
  const reveal = view.pendingReveal;
  const consumeReveal = actions.consumeReveal;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `projects` is what puts the awaited row into the document.
  useLayoutEffect(() => {
    if (reveal === null || !drawn) return;
    const target =
      reveal.target === "add"
        ? addRow.current
        : (tree.current?.querySelector<HTMLElement>(`[data-project-id="${reveal.target}"]`) ?? null);
    if (target === null) return;
    target.scrollIntoView({ block: "nearest" });
    if (reveal.focus) target.focus();
    consumeReveal();
  }, [reveal, drawn, projects, consumeReveal]);

  if (model.status === "error") {
    return (
      <div className="px-1.5">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <span className="min-w-0 flex-1">{t("projects.sidebar.loadFailed")}</span>
          <Button variant="outline" size="xs" onClick={onRetry}>
            {t("projects.sidebar.retry")}
          </Button>
        </div>
        {model.error === null ? null : <Details className="mt-1" text={model.error.message} />}
      </div>
    );
  }
  if (!drawn) {
    return loading && loadingSlow ? (
      <div className="flex h-8 items-center gap-2 px-1.5 text-sm text-muted-foreground">
        <Spinner />
        {t("projects.sidebar.loading")}
      </div>
    ) : null;
  }

  const onTreeFocus = (event: FocusEvent<HTMLDivElement>): void => {
    setInside(true);
    if (event.target !== event.currentTarget) return;
    // The container only passes the focus on: to the current row, or the first one.
    const container = event.currentTarget;
    const target =
      container.querySelector<HTMLElement>(`${TREE_ITEM}[aria-current="true"]`) ??
      container.querySelector<HTMLElement>(TREE_ITEM);
    target?.focus();
  };
  const onTreeKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const current = event.target;
    // Keys on a button or an input inside a row are theirs.
    if (!isTreeItem(current) || event.altKey || event.ctrlKey || event.metaKey) return;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>(TREE_ITEM)];
    const index = items.indexOf(current);
    const projectId = projects.find((project) => project.id === current.dataset.projectId)?.id;
    let target: HTMLElement | undefined;
    switch (event.key) {
      case "ArrowDown":
        target = items[index + 1];
        break;
      case "ArrowUp":
        target = index > 0 ? items[index - 1] : undefined;
        break;
      case "Home":
        target = items[0];
        break;
      case "End":
        target = items[items.length - 1];
        break;
      case "ArrowRight": {
        if (projectId === undefined) return;
        if (view.collapsed.includes(projectId)) actions.setCollapsed(projectId, false);
        else {
          // Into the group: the next row, when it belongs to this project.
          const next = items[index + 1];
          if (next !== undefined && next.dataset.projectId === undefined) target = next;
        }
        break;
      }
      case "ArrowLeft": {
        if (projectId === undefined) {
          // From a row of the group to the project row that owns it.
          target =
            current.closest("[data-project-group]")?.querySelector<HTMLElement>("[data-project-id]") ?? undefined;
        } else if (!view.collapsed.includes(projectId)) actions.setCollapsed(projectId, true);
        break;
      }
      default:
        return;
    }
    // Handled here: the key neither scrolls the sidebar nor is dispatched as a command.
    event.preventDefault();
    target?.focus();
  };

  const removing = projects.find((project) => project.id === view.removingId);
  const addError = view.rowErrors.add;
  const addDisabled = !connected || model.adding;

  return (
    <div className="flex flex-col">
      <div className="mb-0.5 flex h-6 items-center justify-between px-2">
        <h2 className="text-[11px] font-normal text-muted-foreground">{t("projects.sidebar.label")}</h2>
        {projects.length > 0 ? (
          <Tooltip>
            <TooltipTrigger render={<span className="inline-flex" />}>
              <Button
                ref={addRow}
                variant="ghost"
                size="icon-xs"
                aria-label={t("projects.sidebar.add")}
                disabled={addDisabled}
                focusableWhenDisabled
                className="text-muted-foreground hover:bg-sidebar-accent/70 hover:text-sidebar-foreground dark:hover:bg-sidebar-accent/70"
                onClick={onAdd}
              >
                {addingSlow ? <Spinner className="size-3.5" /> : <Plus className="size-3.5" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="right">
              {connected ? t("projects.sidebar.add") : t("projects.sidebar.disconnected")}
            </TooltipContent>
          </Tooltip>
        ) : null}
      </div>
      {projects.length === 0 ? (
        <Tooltip disabled={connected}>
          <TooltipTrigger render={<span className="block" />}>
            <Button
              ref={addRow}
              type="button"
              variant="ghost"
              size="sm"
              disabled={addDisabled}
              focusableWhenDisabled
              onClick={onAdd}
              className="h-8 w-full justify-start gap-2 rounded-lg px-2 text-left text-ui-sm font-normal text-muted-foreground hover:bg-sidebar-accent/55 hover:text-sidebar-foreground dark:hover:bg-sidebar-accent/55"
            >
              {addingSlow ? (
                <Spinner className="size-3.5 shrink-0" />
              ) : (
                <FolderPlus className="size-3.5 shrink-0" aria-hidden="true" />
              )}
              <span className="truncate">{t("projects.sidebar.emptyAdd")}</span>
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">{t("projects.sidebar.disconnected")}</TooltipContent>
        </Tooltip>
      ) : (
        <div
          ref={tree}
          role="tree"
          aria-label={t("projects.sidebar.label")}
          tabIndex={inside ? -1 : 0}
          className="flex flex-col gap-0.5 outline-none"
          onFocus={onTreeFocus}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setInside(false);
          }}
          onKeyDown={onTreeKeyDown}
        >
          {projects.map((project) => {
            const collapsed = view.collapsed.includes(project.id);
            return (
              <ProjectRow
                key={project.id}
                project={project}
                collapsed={collapsed}
                renaming={view.renamingId === project.id}
                relocating={view.relocatingId === project.id}
                error={view.rowErrors[project.id]}
                connected={connected}
                canNewSession={canNewSession}
                groupId={`sokami-project-group-${project.id}`}
                t={t}
                onToggle={() => actions.setCollapsed(project.id, !collapsed)}
                onFocusChange={(focused) => {
                  if (focused) actions.setFocusedProject(project.id);
                  else if (view.focusedProjectId === project.id) actions.setFocusedProject(null);
                }}
                onNewSession={() => {
                  onNewSession(project.id);
                  // An overlay sidebar goes away once its job is done; a docked one stays.
                  dismissSidebar();
                }}
                onRename={() => onRename(project.id)}
                onReveal={() => onReveal(project.id)}
                onRelocate={() => onRelocate(project.id)}
                onRemove={() => onRemove(project.id)}
                onSubmitRename={(name) => onSubmitRename(project.id, name)}
                onRenameEnd={(refocus) => {
                  actions.endRename();
                  if (refocus) actions.requestReveal(project.id, true);
                }}
                onDismissError={() => onDismissError(project.id)}
              >
                {collapsed ? null : renderSlot("projects.group.sessions", { projectId: project.id, dismissSidebar })}
              </ProjectRow>
            );
          })}
        </div>
      )}
      {addError === undefined ? null : (
        <div className="px-1.5 pt-1 pb-1">
          <RowError onDismiss={() => onDismissError("add")} dismissLabel={t("projects.row.dismissError")}>
            {t(addError.message, addError.params)}
          </RowError>
          {addError.details === null ? null : <Details className="mt-1" text={addError.details} />}
        </div>
      )}
      {removing === undefined ? null : (
        <RemoveDialog
          key={removing.id}
          name={removing.name}
          connected={connected}
          t={t}
          onConfirm={() => onConfirmRemove(removing.id)}
          onClose={() => {
            actions.closeRemove();
            // Cancelled: back to the row the dialog was about.
            actions.requestReveal(removing.id, true);
          }}
        />
      )}
    </div>
  );
}
