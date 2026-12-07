// The sidebar toggle in the title bar: a button for the command `shell.toggleSidebar`.

import { Button } from "@sokami/ui-desktop/components/button";
import { Kbd, KbdGroup } from "@sokami/ui-desktop/components/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { PanelLeft } from "lucide-react";
import { SIDEBAR_ID, SIDEBAR_TOGGLE_ID, type SidebarToggleProps } from "../entries.ts";
import { sidebarMode } from "../model.ts";

/** Always on display. While the command is not available it is disabled, stays focusable and says why. */
export function SidebarToggle({ narrow, t, useToggle, useStore, onToggle }: SidebarToggleProps) {
  const toggle = useToggle();
  const visible = useStore((state) => sidebarMode(narrow, state.sidebarCollapsed, state.overlayOpen) !== "hidden");
  const name = t(visible ? "shell.titlebar.collapseSidebar" : "shell.titlebar.expandSidebar");
  const [key] = toggle.keys;
  return (
    <Tooltip>
      {/* The trigger is a wrapper: a disabled button does not report the pointer. */}
      <TooltipTrigger render={<span className="inline-flex" />}>
        <Button
          id={SIDEBAR_TOGGLE_ID}
          variant="ghost"
          size="icon-sm"
          aria-label={name}
          aria-expanded={visible}
          aria-controls={SIDEBAR_ID}
          disabled={!toggle.enabled}
          focusableWhenDisabled
          className="size-6.5 text-muted-foreground hover:bg-sidebar-accent/70 hover:text-sidebar-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground aria-expanded:hover:bg-sidebar-accent/70 aria-expanded:hover:text-sidebar-foreground dark:hover:bg-sidebar-accent/70 dark:aria-expanded:hover:bg-sidebar-accent/70"
          onClick={onToggle}
        >
          <PanelLeft />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="right" sideOffset={8} collisionPadding={{ top: 4, right: 8, bottom: 8, left: 8 }}>
        {toggle.enabled ? name : t("shell.titlebar.sidebarUnavailable")}
        {toggle.enabled && key !== undefined ? (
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
