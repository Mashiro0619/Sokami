import type { SessionSummary } from "@sokami/host-sessions/protocol";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@sokami/ui-desktop/components/dropdown-menu";
import { Archive, ArchiveRestore, MoreHorizontal, Pin, PinOff, Trash2 } from "lucide-react";
import { useRef } from "react";
import type { createTranslator } from "../i18n.ts";

export function SessionActions({
  session,
  t,
  disabled,
  canUpdate,
  canDelete,
  onUpdate,
  onDelete,
}: {
  session: SessionSummary;
  t: ReturnType<typeof createTranslator>;
  disabled: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  onUpdate: (patch: { pinned?: boolean; archived?: boolean }) => void;
  onDelete: (button: HTMLButtonElement | null) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  if (!canUpdate && !canDelete) return null;
  const archived = session.archivedAt !== undefined;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        ref={trigger}
        data-session-action={session.id}
        disabled={disabled}
        aria-label={t("sidebar.actions", { title: session.title.trim() || t("sidebar.untitled") })}
        className="grid size-10 shrink-0 place-items-center rounded-lg text-muted hover:bg-surface-2 hover:text-fg disabled:opacity-50"
      >
        <MoreHorizontal aria-hidden="true" className="size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48 border border-border bg-surface text-fg">
        {canUpdate &&
          (!archived ? (
            <DropdownMenuItem
              className="min-h-10 data-highlighted:bg-surface-2"
              onClick={() => onUpdate({ pinned: !session.pinned })}
            >
              {session.pinned ? <PinOff /> : <Pin />}
              {t(session.pinned ? "sidebar.unpin" : "sidebar.pin")}
            </DropdownMenuItem>
          ) : null)}
        {canUpdate && (
          <DropdownMenuItem
            className="min-h-10 data-highlighted:bg-surface-2"
            onClick={() => onUpdate({ archived: !archived })}
          >
            {archived ? <ArchiveRestore /> : <Archive />}
            {t(archived ? "sidebar.unarchive" : "sidebar.archive")}
          </DropdownMenuItem>
        )}
        {canDelete && (
          <DropdownMenuItem
            className="min-h-10 text-danger data-highlighted:bg-danger-bg"
            onClick={() => onDelete(trigger.current)}
          >
            <Trash2 />
            {t("sidebar.deleteSession")}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
