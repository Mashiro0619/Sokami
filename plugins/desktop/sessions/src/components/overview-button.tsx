// Sidebar top entry toggling the Multi-Session Overview grid view (`Ctrl+Shift+O`).

import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Kbd, KbdGroup } from "@sokami/ui-desktop/components/kbd";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { LayoutGrid } from "lucide-react";
import type { OverviewButtonProps } from "../entries.ts";
import { countRunningRootSessions } from "../rows.ts";

export function OverviewButton({
  dismissSidebar,
  t,
  useViewMode,
  useSessions,
  useListState,
  useCommand,
  onToggleOverview,
}: OverviewButtonProps) {
  const mode = useViewMode();
  const sessions = useSessions();
  const unread = useListState((state) => state.unread);
  const [key] = useCommand((command) => command.keys);

  const runningCount = countRunningRootSessions(sessions);
  const unreadCount = sessions.filter(
    (s) => s.archivedAt === undefined && s.kind !== "subagent" && unread.includes(s.id),
  ).length;

  return (
    <Button
      type="button"
      variant="ghost"
      aria-current={mode === "overview" ? "page" : undefined}
      className={cn(
        "group/overview h-8 w-full justify-start gap-2 rounded-lg px-2 text-ui-sm font-normal",
        mode === "overview"
          ? "bg-sidebar-accent text-sidebar-accent-foreground hover:bg-sidebar-accent dark:hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
          : "text-sidebar-foreground hover:bg-muted dark:hover:bg-muted hover:text-sidebar-foreground",
      )}
      onClick={() => {
        dismissSidebar();
        onToggleOverview();
      }}
    >
      <LayoutGrid className="size-4 shrink-0 text-muted-foreground" />
      <span className="flex-1 truncate text-left">{t("sessions.sidebar.overview")}</span>
      {key === undefined ? null : (
        <KbdGroup className="hidden shrink-0 group-hover/overview:inline-flex group-focus-visible/overview:inline-flex">
          {key.split("+").map((part) => (
            <Kbd key={part}>{part}</Kbd>
          ))}
        </KbdGroup>
      )}
      {runningCount > 0 ? (
        <Badge variant="secondary" className="shrink-0 px-1.5 tabular-nums">
          {runningCount}
        </Badge>
      ) : unreadCount > 0 ? (
        <span
          role="img"
          aria-label={t("sessions.row.unread")}
          className="mr-1 size-1.5 shrink-0 rounded-full bg-primary"
        />
      ) : null}
    </Button>
  );
}
