// The entry at the bottom of the sidebar that opens the settings modal dialog.

import { Button } from "@sokami/ui-desktop/components/button";
import { Kbd, KbdGroup } from "@sokami/ui-desktop/components/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Settings } from "lucide-react";
import type { SettingsEntryProps } from "../entries.ts";

/** One row; the tooltip is the command's title with its first key. */
export function SettingsEntry({ dismissSidebar, t, useOpen, onOpen }: SettingsEntryProps) {
  const open = useOpen();
  const [key] = open.keys;
  const title = open.title ?? t("settings.command.open");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            className="h-8 w-full justify-start gap-2 rounded-lg px-2 text-ui-sm font-normal text-sidebar-foreground hover:bg-sidebar-accent/55 hover:text-sidebar-foreground focus-visible:ring-inset focus-visible:ring-sidebar-ring/35 dark:hover:bg-sidebar-accent/55"
            onClick={() => {
              dismissSidebar();
              onOpen();
            }}
          />
        }
      >
        <Settings className="size-4 text-muted-foreground" />
        <span className="min-w-0 truncate">{t("settings.sidebar.open")}</span>
      </TooltipTrigger>
      <TooltipContent side="right" className="flex items-center gap-1.5">
        <span>{title}</span>
        {key !== undefined ? (
          <KbdGroup>
            {key.split("+").map((part) => (
              <Kbd key={part}>{part}</Kbd>
            ))}
          </KbdGroup>
        ) : null}
      </TooltipContent>
    </Tooltip>
  );
}
