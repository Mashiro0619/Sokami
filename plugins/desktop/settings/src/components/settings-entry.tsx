// The entry at the bottom of the sidebar that opens the settings view.

import { Button } from "@sokami/ui-desktop/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Settings } from "lucide-react";
import type { SettingsEntryProps } from "../entries.ts";

/** One row; the tooltip is the command's title with its first key. */
export function SettingsEntry({ t, useOpen, onOpen }: SettingsEntryProps) {
  const open = useOpen();
  const [key] = open.keys;
  const title = open.title ?? t("settings.command.open");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            className="w-full justify-start gap-2 px-2 font-normal text-sidebar-foreground/80"
            onClick={onOpen}
          />
        }
      >
        <Settings />
        <span className="min-w-0 truncate">{t("settings.sidebar.open")}</span>
      </TooltipTrigger>
      <TooltipContent side="right">
        {key === undefined ? title : t("settings.view.commandHint", { title, key })}
      </TooltipContent>
    </Tooltip>
  );
}
