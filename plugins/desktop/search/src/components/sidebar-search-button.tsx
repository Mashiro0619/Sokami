// Compact sidebar trigger button mounted in `workbench.sidebar.top`.

import type { CommandState } from "@sokami/desktop-commands";
import type { Translate } from "@sokami/desktop-i18n";
import type { SourceHook } from "@sokami/desktop-slots";
import { Button } from "@sokami/ui-desktop/components/button";
import { Kbd, KbdGroup } from "@sokami/ui-desktop/components/kbd";
import { Search } from "lucide-react";

export interface SidebarSearchButtonProps {
  readonly t: Translate;
  readonly dismissSidebar: () => void;
  readonly useOpenCommand: SourceHook<CommandState>;
  onOpen(): void;
}

export function SidebarSearchButton({ t, dismissSidebar, useOpenCommand, onOpen }: SidebarSearchButtonProps) {
  const openCommand = useOpenCommand();
  const shortcut = openCommand.keys[0] ?? "";
  return (
    <Button
      type="button"
      variant="ghost"
      className="group/search h-8 w-full justify-start gap-2 rounded-lg px-2 text-ui-sm font-normal text-sidebar-foreground hover:bg-muted dark:hover:bg-muted hover:text-sidebar-foreground"
      onClick={() => {
        dismissSidebar();
        onOpen();
      }}
    >
      <Search className="size-4 text-muted-foreground" />
      <span className="flex-1 text-left">{t("search.sidebar.button")}</span>
      {shortcut !== "" ? (
        <KbdGroup className="opacity-0 transition-opacity group-hover/search:opacity-100 group-focus-visible/search:opacity-100">
          {shortcut.split("+").map((part) => (
            <Kbd key={part}>{part}</Kbd>
          ))}
        </KbdGroup>
      ) : null}
    </Button>
  );
}
