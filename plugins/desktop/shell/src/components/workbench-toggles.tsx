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
                "text-muted-foreground hover:text-foreground aria-expanded:bg-transparent aria-expanded:hover:bg-muted",
                bottomActive && bottomCmd.enabled
                  ? "text-foreground aria-expanded:text-foreground"
                  : "aria-expanded:text-muted-foreground",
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
                "text-muted-foreground hover:text-foreground aria-expanded:bg-transparent aria-expanded:hover:bg-muted",
                asideOpen && asideCmd.enabled
                  ? "text-foreground aria-expanded:text-foreground"
                  : "aria-expanded:text-muted-foreground",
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
