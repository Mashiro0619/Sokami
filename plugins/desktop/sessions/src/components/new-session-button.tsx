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
        "group/new h-8 w-full justify-start gap-2 rounded-lg px-2 text-ui-sm font-normal",
        selected
          ? "bg-sidebar-accent text-sidebar-accent-foreground hover:bg-sidebar-accent dark:hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
          : "text-sidebar-foreground hover:bg-muted dark:hover:bg-muted hover:text-sidebar-foreground",
      )}
      onClick={() => {
        onNew();
        dismissSidebar();
      }}
    >
      <Plus className="size-4 text-muted-foreground" />
      <span className="flex-1 text-left">{t("sessions.sidebar.new")}</span>
      {key === undefined ? null : (
        <KbdGroup className="opacity-0 group-hover/new:opacity-100 group-focus-visible/new:opacity-100">
          {key.split("+").map((part) => (
            <Kbd key={part}>{part}</Kbd>
          ))}
        </KbdGroup>
      )}
    </Button>
  );
}
