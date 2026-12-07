// Main-area header buttons on the right: toggle the bottom terminal drawer and the right workbench aside panel.

import { Button } from "@sokami/ui-desktop/components/button";
import { Kbd, KbdGroup } from "@sokami/ui-desktop/components/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { PanelRight, SquareTerminal } from "lucide-react";
import { ASIDE_ID, ASIDE_TOGGLE_ID, BOTTOM_ID, BOTTOM_TOGGLE_ID, type WorkbenchTogglesProps } from "../entries.ts";

/** Renders the bottom drawer & right workbench toggle buttons in `workbench.main.actions`. */
export function WorkbenchToggles({
  group,
  t,
  useAsideCommand,
  useBottomCommand,
  useAsideOpen,
  useHasAside,
  useHasBottom,
  useAsideTerminalActive,
  useStore,
  onToggleAside,
  onToggleBottom,
}: WorkbenchTogglesProps) {
  const asideCmd = useAsideCommand();
  const bottomCmd = useBottomCommand();
  const asideOpen = useAsideOpen();
  const hasAside = useHasAside();
  const hasBottom = useHasBottom();
  const asideTerminalActive = useAsideTerminalActive();
  const bottomOpen = useStore((state) => state.bottomOpen);
  const terminalDock = useStore((state) => state.terminalDock);

  if (group === "session") return null;

  const showBottomButton = terminalDock === "aside" ? hasAside : hasBottom && terminalDock === "bottom";
  if (!hasAside && !showBottomButton) return null;

  const [asideKey] = asideCmd.keys;
  const [bottomKey] = bottomCmd.keys;
  const asideLabel = t(asideOpen ? "shell.titlebar.closeAside" : "shell.titlebar.openAside");
  const bottomActive = terminalDock === "aside" ? asideOpen && asideTerminalActive : bottomOpen;
  const bottomLabel =
    terminalDock === "aside"
      ? t(bottomActive ? "shell.titlebar.closeTerminal" : "shell.titlebar.openTerminal")
      : t(bottomActive ? "shell.titlebar.closeBottom" : "shell.titlebar.openBottom");

  return (
    <>
      {showBottomButton ? (
        <Tooltip>
          <TooltipTrigger render={<span className="inline-flex" />}>
            <Button
              id={BOTTOM_TOGGLE_ID}
              variant="ghost"
              size="icon-sm"
              aria-label={bottomLabel}
              aria-expanded={bottomActive}
              aria-controls={terminalDock === "aside" ? ASIDE_ID : BOTTOM_ID}
              disabled={!bottomCmd.enabled}
              focusableWhenDisabled
              className={cn(
                "text-muted-foreground hover:bg-secondary/80 hover:text-foreground dark:hover:bg-secondary/70",
                bottomActive && bottomCmd.enabled
                  ? "bg-secondary/80 text-foreground aria-expanded:bg-secondary/80 aria-expanded:text-foreground aria-expanded:hover:bg-secondary dark:bg-secondary/65 dark:aria-expanded:bg-secondary/65"
                  : "aria-expanded:bg-transparent aria-expanded:text-muted-foreground aria-expanded:hover:bg-secondary/80",
              )}
              onClick={onToggleBottom}
            >
              <SquareTerminal />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={6}>
            {bottomCmd.enabled ? bottomLabel : t("shell.titlebar.workbenchUnavailable")}
            {bottomCmd.enabled && bottomKey !== undefined ? (
              <KbdGroup>
                {bottomKey.split("+").map((part) => (
                  <Kbd key={part}>{part}</Kbd>
                ))}
              </KbdGroup>
            ) : null}
          </TooltipContent>
        </Tooltip>
      ) : null}
      {hasAside ? (
        <Tooltip>
          <TooltipTrigger render={<span className="inline-flex" />}>
            <Button
              id={ASIDE_TOGGLE_ID}
              variant="ghost"
              size="icon-sm"
              aria-label={asideLabel}
              aria-expanded={asideOpen}
              aria-controls={ASIDE_ID}
              disabled={!asideCmd.enabled}
              focusableWhenDisabled
              className={cn(
                "text-muted-foreground hover:bg-secondary/80 hover:text-foreground dark:hover:bg-secondary/70",
                asideOpen && asideCmd.enabled
                  ? "bg-secondary/80 text-foreground aria-expanded:bg-secondary/80 aria-expanded:text-foreground aria-expanded:hover:bg-secondary dark:bg-secondary/65 dark:aria-expanded:bg-secondary/65"
                  : "aria-expanded:bg-transparent aria-expanded:text-muted-foreground aria-expanded:hover:bg-secondary/80",
              )}
              onClick={onToggleAside}
            >
              <PanelRight />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={6}>
            {asideCmd.enabled ? asideLabel : t("shell.titlebar.workbenchUnavailable")}
            {asideCmd.enabled && asideKey !== undefined ? (
              <KbdGroup>
                {asideKey.split("+").map((part) => (
                  <Kbd key={part}>{part}</Kbd>
                ))}
              </KbdGroup>
            ) : null}
          </TooltipContent>
        </Tooltip>
      ) : null}
    </>
  );
}
