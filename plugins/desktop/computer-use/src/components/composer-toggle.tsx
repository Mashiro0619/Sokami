// Composer toolbar toggle pill for per-session memory-only Computer Use grant.

import type { SessionId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { ComputerUseGrantState } from "@sokami/host-computer-use/protocol";
import type { Source } from "@sokami/store";
import { Button } from "@sokami/ui-desktop/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Monitor } from "lucide-react";
import { useEffect, useState } from "react";

export interface ComputerUseGrantMap {
  readonly grants: Readonly<Record<string, ComputerUseGrantState>>;
}

export interface ComputerUseToggleInjected {
  sources: {
    connection: Source<ConnectionState>;
    grants: Source<ComputerUseGrantMap>;
  };
  onEnsureLoaded(sessionId: SessionId): void;
  onToggleGrant(sessionId: SessionId, next: boolean): Promise<void>;
}

export type ComputerUseToggleProps = SlotComponentProps<
  "composer.controls",
  // biome-ignore lint/complexity/noBannedTypes: no child slots.
  {},
  undefined,
  ComputerUseToggleInjected
>;

export function ComputerUseToggle({
  target,
  useConnection,
  useGrants,
  onEnsureLoaded,
  onToggleGrant,
  t,
}: ComputerUseToggleProps) {
  const conn = useConnection();
  const state = useGrants();
  const [busy, setBusy] = useState(false);

  const sessionId = target.kind === "session" ? target.sessionId : null;
  const grant = sessionId !== null ? state.grants[sessionId] : undefined;
  const granted = grant?.granted === true;
  const inherited = grant?.inherited === true;

  useEffect(() => {
    if (sessionId !== null && conn.state === "connected") {
      onEnsureLoaded(sessionId);
    }
  }, [sessionId, conn.state, onEnsureLoaded]);

  const disabled = conn.state !== "connected" || sessionId === null || busy;
  const tooltipKey =
    sessionId === null
      ? "computer-use.toggle.tooltipNewSession"
      : granted
        ? inherited
          ? "computer-use.toggle.tooltipInherited"
          : "computer-use.toggle.tooltipOn"
        : "computer-use.toggle.tooltipOff";

  const handleClick = (): void => {
    if (sessionId === null || disabled) return;
    setBusy(true);
    void onToggleGrant(sessionId, !granted).finally(() => setBusy(false));
  };

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            focusableWhenDisabled
            aria-pressed={granted}
            data-testid="composer-computer-use-toggle"
            className={cn(
              "h-7 gap-1.5 rounded-md px-2 text-xs font-medium",
              granted
                ? "bg-amber-500/15 text-amber-600 hover:bg-amber-500/20 dark:text-amber-400"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={handleClick}
          >
            <Monitor className="size-3.5" />
            <span>{t("computer-use.toggle.label")}</span>
          </Button>
        }
      />
      <TooltipContent side="top" className="max-w-xs">
        {t(tooltipKey)}
      </TooltipContent>
    </Tooltip>
  );
}
