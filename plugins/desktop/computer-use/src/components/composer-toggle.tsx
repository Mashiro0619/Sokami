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

import type { ComputerUseDoctorStoreState } from "./settings-page.tsx";

export interface ComputerUseGrantMap {
  readonly grants: Readonly<Record<string, ComputerUseGrantState>>;
}

export interface ComputerUseToggleInjected {
  sources: {
    connection: Source<ConnectionState>;
    grants: Source<ComputerUseGrantMap>;
    doctor: Source<ComputerUseDoctorStoreState>;
  };
  onEnsureLoaded(sessionId: SessionId): void;
  onEnsureDoctorLoaded(): void;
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
  useDoctor,
  onEnsureLoaded,
  onEnsureDoctorLoaded,
  onToggleGrant,
  t,
}: ComputerUseToggleProps) {
  const conn = useConnection();
  const state = useGrants();
  const doctor = useDoctor();
  const [busy, setBusy] = useState(false);

  const sessionId = target.kind === "session" ? target.sessionId : null;
  const grant = sessionId !== null ? state.grants[sessionId] : undefined;
  const granted = grant?.granted === true;
  const inherited = grant?.inherited === true;

  useEffect(() => {
    if (sessionId !== null && conn.state === "connected") {
      onEnsureLoaded(sessionId);
      onEnsureDoctorLoaded();
    }
  }, [sessionId, conn.state, onEnsureLoaded, onEnsureDoctorLoaded]);

  // Progressive disclosure (F-P2-36): do not clutter Day-0 new sessions or setups without agent-desktop installed.
  if (sessionId === null) return null;
  if (!granted && doctor.checked && doctor.report?.binarySource === "missing") return null;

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
