// Title bar buttons on the right: toggle the bottom terminal drawer and the right workbench aside panel.

import { Button } from "@sokami/ui-desktop/components/button";
import { Kbd, KbdGroup } from "@sokami/ui-desktop/components/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { PanelRight, SquareTerminal } from "lucide-react";
import { ASIDE_ID, ASIDE_TOGGLE_ID, BOTTOM_ID, BOTTOM_TOGGLE_ID, type WorkbenchTogglesProps } from "../entries.ts";

/** Renders the bottom drawer & right workbench toggle buttons in `shell.titlebar.end`. */
export function WorkbenchToggles({
  t,
  useAsideCommand,
  useBottomCommand,
  useHasAside,
  useHasBottom,
  useStore,
  onToggleAside,
  onToggleBottom,
}: WorkbenchTogglesProps) {
  const asideCmd = useAsideCommand();
  const bottomCmd = useBottomCommand();
  const hasAside = useHasAside();
  const hasBottom = useHasBottom();
  const asideOpen = useStore((state) => state.asideOpen);
  const bottomOpen = useStore((state) => state.bottomOpen);
  const terminalDock = useStore((state) => state.terminalDock);

  const showBottomButton = hasBottom && terminalDock === "bottom";
  if (!hasAside && !showBottomButton) return null;

  const [asideKey] = asideCmd.keys;
  const [bottomKey] = bottomCmd.keys;
  const asideLabel = t(asideOpen ? "shell.titlebar.closeAside" : "shell.titlebar.openAside");
  const bottomLabel = t(bottomOpen ? "shell.titlebar.closeBottom" : "shell.titlebar.openBottom");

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
              aria-expanded={bottomOpen}
              aria-controls={BOTTOM_ID}
              disabled={!bottomCmd.enabled}
              focusableWhenDisabled
              className={cn(bottomOpen && bottomCmd.enabled && "bg-accent text-accent-foreground")}
              onClick={onToggleBottom}
            >
              <SquareTerminal />
            </Button>
          </TooltipTrigger>
          <TooltipContent>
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
              className={cn(asideOpen && asideCmd.enabled && "bg-accent text-accent-foreground")}
              onClick={onToggleAside}
            >
              <PanelRight />
            </Button>
          </TooltipTrigger>
          <TooltipContent>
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
