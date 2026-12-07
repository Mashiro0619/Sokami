// The "new session" button at the top of the sidebar: a button for the command `sessions.new`.

import { Button } from "@sokami/ui-desktop/components/button";
import { Kbd, KbdGroup } from "@sokami/ui-desktop/components/kbd";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Plus } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import type { NewSessionProps } from "../entries.ts";

/** Shows as selected while the current place is a "new session" place: then no session row is. */
export function NewSessionButton({
  dismissSidebar,
  t,
  useCurrent,
  useViewMode,
  useCommand,
  useStore,
  actions,
  onNew,
}: NewSessionProps) {
  const viewMode = useViewMode();
  const isNew = useCurrent((state) => state.current?.kind === "new");
  const selected = viewMode === "chat" && isNew;
  const [key] = useCommand((command) => command.keys);
  const focusRequested = useStore((state) => state.pendingFocus === "new");
  const button = useRef<HTMLButtonElement>(null);

  // Focus is the browser's: taken when the list asks for it, after its last row is gone.
  const consumeFocus = actions.consumeFocus;
  useLayoutEffect(() => {
    if (!focusRequested) return;
    button.current?.focus();
    consumeFocus();
  }, [focusRequested, consumeFocus]);

  return (
    <Button
      ref={button}
      variant="ghost"
      aria-current={selected ? "page" : undefined}
      className={cn(
        "group/new h-8 w-full justify-start gap-2 rounded-lg px-2 text-ui-sm font-normal focus-visible:ring-inset focus-visible:ring-sidebar-ring/35",
        selected
          ? "bg-sidebar-accent text-sidebar-accent-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground dark:hover:bg-sidebar-accent"
          : "text-sidebar-foreground hover:bg-sidebar-accent/55 hover:text-sidebar-foreground dark:hover:bg-sidebar-accent/55",
      )}
      onClick={() => {
        onNew();
        dismissSidebar();
      }}
    >
      <Plus className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate text-left">{t("sessions.sidebar.new")}</span>
      {key === undefined ? null : (
        <KbdGroup className="shrink-0 opacity-0 transition-opacity duration-100 group-hover/new:opacity-100 group-focus-visible/new:opacity-100">
          {key.split("+").map((part) => (
            <Kbd key={part}>{part}</Kbd>
          ))}
        </KbdGroup>
      )}
    </Button>
  );
}
