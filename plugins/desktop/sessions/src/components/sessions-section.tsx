// The "sessions" group of the sidebar: the sessions without a project, the states of the list, and the delete dialog.

import { Button } from "@sokami/ui-desktop/components/button";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Details } from "@sokami/ui-desktop/composed/details";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { type FocusEvent, type KeyboardEvent, type ReactNode, useState } from "react";
import type { SectionProps } from "../entries.ts";
import { filterActiveSessions } from "../rows.ts";
import { DeleteDialog } from "./delete-dialog.tsx";
import { SessionList } from "./session-list.tsx";
import { TagsDialog } from "./tags-dialog.tsx";

const TREE_ITEM = '[role="treeitem"]';
const TITLE_ID = "sokami-sessions-section-title";

/** One Tab stop for the list; the arrow keys move between its rows without opening them. */
export function SessionsSection({
  dismissSidebar,
  t,
  useSessions,
  useListState,
  useCurrent,
  usePanes,
  useViewMode,
  useConnection,
  useRenameCommand,
  useDeleteCommand,
  useStore,
  actions,
  onOpen,
  onOpenInSplit,
  onTogglePin,
  onToggleArchive,
  onEditTags,
  onSaveTags,
  onExportMarkdown,
  onRename,
  onDelete,
  onSubmitRename,
  onConfirmDelete,
  onRetry,
}: SectionProps) {
  const sessions = useSessions();
  const listState = useListState();
  const viewMode = useViewMode();
  const activeCurrentId = useCurrent((state) => (state.current?.kind === "session" ? state.current.sessionId : null));
  const activeSplitId = usePanes((panes) => {
    if (panes.secondary === null) return null;
    const other = panes.activePane === "primary" ? panes.secondary.target : panes.primary.target;
    return other?.kind === "session" ? other.sessionId : null;
  });
  const currentId = viewMode === "overview" ? null : activeCurrentId;
  const splitId = viewMode === "overview" ? null : activeSplitId;
  const renameShortcut = useRenameCommand((cmd) => cmd.keys[0] ?? "");
  const deleteShortcut = useDeleteCommand((cmd) => cmd.keys[0] ?? "");
  const connected = useConnection((connection) => connection.state === "connected");
  const view = useStore();
  const loadingSlow = useLasting(listState.status === "loading");
  // Whether the focus is inside the list: then the container itself is not a Tab stop, so Shift+Tab can leave.
  const [inside, setInside] = useState(false);

  const onTreeFocus = (event: FocusEvent<HTMLDivElement>): void => {
    setInside(true);
    if (event.target !== event.currentTarget) return;
    // The container only passes the focus on: to the current session's row, or the first one.
    const container = event.currentTarget;
    const target =
      container.querySelector<HTMLElement>(`${TREE_ITEM}[aria-current="true"]`) ??
      container.querySelector<HTMLElement>(TREE_ITEM);
    target?.focus();
  };
  const onTreeKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const current = event.target;
    // Keys on a button or an input inside a row are theirs.
    if (!(current instanceof HTMLElement) || current.getAttribute("role") !== "treeitem") return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>(TREE_ITEM)];
    const index = items.indexOf(current);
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
      default:
        return;
    }
    // Handled here: the key neither scrolls the sidebar nor is dispatched as a command.
    event.preventDefault();
    target?.focus();
  };

  const title = (
    <h2 id={TITLE_ID} className="mb-0.5 flex h-7 items-center px-2 text-xs font-medium text-muted-foreground/80">
      {t("sessions.sidebar.title")}
    </h2>
  );
  let body: ReactNode = null;
  if (listState.status === "loading") {
    body = loadingSlow ? (
      <div className="flex h-8 items-center gap-2 px-2 text-sm text-muted-foreground">
        <Spinner />
        {t("sessions.sidebar.loading")}
      </div>
    ) : null;
  } else if (listState.status === "error") {
    body = (
      <div className="px-2">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <span className="min-w-0 flex-1">{t("sessions.sidebar.loadFailed")}</span>
          <Button variant="outline" size="xs" onClick={onRetry}>
            {t("sessions.sidebar.retry")}
          </Button>
        </div>
        {listState.error === null ? null : <Details className="mt-1" text={listState.error.message} />}
      </div>
    );
  } else {
    const own = filterActiveSessions(sessions.filter((session) => session.projectId === null));
    // No active standalone sessions: omit the group cleanly without filler copy.
    body =
      own.length === 0 ? null : (
        <div className="flex flex-col">
          {title}
          <div
            role="tree"
            aria-labelledby={TITLE_ID}
            tabIndex={inside ? -1 : 0}
            className="flex flex-col gap-0.5 outline-none"
            onFocus={onTreeFocus}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setInside(false);
            }}
            onKeyDown={onTreeKeyDown}
          >
            <SessionList
              sessions={own}
              listKey="none"
              nested={false}
              currentId={currentId}
              splitId={splitId}
              renameShortcut={renameShortcut}
              deleteShortcut={deleteShortcut}
              unread={listState.unread}
              connected={connected}
              view={view}
              actions={actions}
              t={t}
              onOpen={onOpen}
              onOpenInSplit={onOpenInSplit}
              onTogglePin={onTogglePin}
              onToggleArchive={onToggleArchive}
              onEditTags={onEditTags}
              onExportMarkdown={onExportMarkdown}
              onRename={onRename}
              onDelete={onDelete}
              onSubmitRename={onSubmitRename}
              dismissSidebar={dismissSidebar}
            />
          </div>
        </div>
      );
  }

  // The dialogs of every list are drawn here: this component is there whatever the lists show.
  const removing = view.removing;
  const target = removing === null ? undefined : sessions.find((session) => session.id === removing.id);
  const tagTarget =
    view.editingTagsId === null ? undefined : sessions.find((session) => session.id === view.editingTagsId);
  return (
    <>
      {body}
      {removing === null || target === undefined ? null : (
        <DeleteDialog
          key={target.id}
          title={target.title === "" ? t("sessions.row.untitled") : target.title}
          running={target.lastTurn?.status === "running"}
          connected={connected}
          t={t}
          onConfirm={() => onConfirmDelete(target.id)}
          onClose={() => {
            actions.closeRemove();
            // Cancelled: back to the row the dialog was asked for from.
            if (removing.refocus) actions.requestFocus(target.id);
          }}
        />
      )}
      {tagTarget === undefined ? null : (
        <TagsDialog
          key={tagTarget.id}
          initialTags={tagTarget.tags ?? []}
          connected={connected}
          t={t}
          onSave={(tags) => onSaveTags(tagTarget.id, tags)}
          onClose={() => actions.closeEditTags()}
        />
      )}
    </>
  );
}
