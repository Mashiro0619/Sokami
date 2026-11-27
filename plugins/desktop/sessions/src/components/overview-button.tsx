// Sidebar top entry toggling the Multi-Session Overview grid view (`Ctrl+Shift+O`).

import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { LayoutGrid } from "lucide-react";
import type { OverviewButtonProps } from "../entries.ts";

export function OverviewButton({ dismissSidebar, t, useViewMode, useSessions, onToggleOverview }: OverviewButtonProps) {
  const mode = useViewMode();
  const runningCount = useSessions(
    (list) =>
      list.filter((s) => s.archivedAt === undefined && s.kind !== "subagent" && s.lastTurn?.status === "running")
        .length,
  );

  return (
    <Button
      type="button"
      variant="ghost"
      aria-current={mode === "overview" ? "page" : undefined}
      className={cn(
        "h-8 w-full justify-start gap-2 rounded-lg px-2 text-[13px] font-normal hover:bg-sidebar-accent hover:text-sidebar-foreground",
        mode === "overview" ? "bg-sidebar-accent text-sidebar-accent-foreground" : "text-sidebar-foreground/80",
      )}
      onClick={() => {
        dismissSidebar();
        onToggleOverview();
      }}
    >
      <LayoutGrid className="size-4 text-muted-foreground" />
      <span className="flex-1 text-left">{t("sessions.sidebar.overview")}</span>
      {runningCount > 0 ? (
        <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
          {runningCount}
        </Badge>
      ) : null}
    </Button>
  );
}
