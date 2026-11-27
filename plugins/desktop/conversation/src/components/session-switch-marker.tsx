// Visual timeline divider for model, protocol, reasoning level, and permission mode switches.
// Uses the same `@sokami/ui-desktop` `Marker` (`variant="separator"`) visual language as `ForkBoundary`.

import type { Translate } from "@sokami/desktop-i18n";
import type { SessionMarker } from "@sokami/host-sessions/protocol";
import { Marker, MarkerContent, MarkerIcon } from "@sokami/ui-desktop/components/marker";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import {
  Brain,
  ClipboardList,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import { formatSwitchMarker, type SwitchMarkerIconKind } from "../turn-view.ts";

export interface SessionSwitchMarkerProps {
  readonly marker: SessionMarker;
  readonly t: Translate;
}

function SwitchIcon({ kind }: { readonly kind: SwitchMarkerIconKind }) {
  switch (kind) {
    case "model":
      return <Sparkles />;
    case "reasoning":
      return <Brain />;
    case "protocol":
      return <SlidersHorizontal />;
    case "plan":
      return <ClipboardList />;
    case "ask":
      return <ShieldQuestion />;
    case "workspace_auto":
      return <Shield />;
    case "auto_review":
      return <ShieldCheck />;
    case "full_access":
      return <ShieldAlert />;
    case "permission_other":
      return <Shield />;
  }
}

/** Single-line centered timeline separator displaying a configuration switch with full before/after tooltip detail. */
export function SessionSwitchMarker({ marker, t }: SessionSwitchMarkerProps) {
  const formatted = formatSwitchMarker(marker, t);
  return (
    <Marker variant="separator" role="separator" aria-label={formatted.detail} className="min-w-0 shrink-0">
      <Tooltip>
        <TooltipTrigger
          render={
            // Explicit `shrink` overrides `MarkerContent`'s `group-data-[variant=separator]/marker:flex-none` so long
            // model names truncate cleanly with ellipsis inside 432px narrow columns / 720px minimum windows.
            <MarkerContent className="inline-flex min-w-0 shrink cursor-default items-center gap-1.5">
              <MarkerIcon>
                <SwitchIcon kind={formatted.icon} />
              </MarkerIcon>
              <span className="min-w-0 truncate">{formatted.label}</span>
            </MarkerContent>
          }
        />
        <TooltipContent side="top">{formatted.detail}</TooltipContent>
      </Tooltip>
    </Marker>
  );
}

/** Renders one or more consecutive switch dividers snugly grouped so back-to-back switches don't sprawl vertically. */
export function SessionSwitchMarkerGroup({
  markers,
  t,
}: {
  readonly markers: readonly SessionMarker[];
  readonly t: Translate;
}) {
  if (markers.length === 0) return null;
  if (markers.length === 1) {
    const single = markers[0];
    return single === undefined ? null : <SessionSwitchMarker marker={single} t={t} />;
  }
  return (
    <div className="flex min-w-0 shrink-0 flex-col gap-2">
      {markers.map((marker) => (
        <SessionSwitchMarker key={`${marker.kind}:${marker.seq}`} marker={marker} t={t} />
      ))}
    </div>
  );
}
