// Compact status pill in `composer.header` whenever a pane's session belongs to a Swarm team (Split View aware).

import type { SessionId } from "@sokami/contracts";
import type { ComposerHeaderProps } from "@sokami/desktop-composer";
import type { Translate } from "@sokami/desktop-i18n";
import type { SourceHook } from "@sokami/desktop-slots";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { SwarmSnapshot } from "@sokami/host-swarm/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { resolveRootSessionId } from "@sokami/ui-desktop/lib/format";
import { Users } from "lucide-react";
import type { SwarmViewState } from "../store.ts";

export interface SwarmComposerBadgeProps extends ComposerHeaderProps {
  readonly t: Translate;
  readonly useView: SourceHook<SwarmViewState>;
  readonly useSessions: SourceHook<readonly SessionSummary[]>;
  readonly onOpen: (sessionId: SessionId) => void;
}

function findMatchingSnapshot(
  sessionId: SessionId,
  targetRoot: SessionId | null,
  view: SwarmViewState,
): SwarmSnapshot | null {
  if (targetRoot !== null) {
    const cached = view.snapshotsByRoot[targetRoot];
    if (cached !== undefined && cached !== null) return cached;
  }
  const direct = view.snapshotsByRoot[sessionId];
  if (direct !== undefined && direct !== null) return direct;

  // Fallback when viewing a worker session before its parent summary arrives in `listSource`.
  for (const snap of Object.values(view.snapshotsByRoot)) {
    if (snap === null) continue;
    if (snap.team.rootSessionId === sessionId || snap.members.some((m) => m.sessionId === sessionId)) {
      return snap;
    }
  }
  return null;
}

export function SwarmComposerBadge({ target, t, useView, useSessions, onOpen }: SwarmComposerBadgeProps) {
  const view = useView();
  const sessions = useSessions();
  if (target.kind !== "session") return null;

  const targetRoot = resolveRootSessionId(target.sessionId, sessions);
  const snap = findMatchingSnapshot(target.sessionId, targetRoot, view);
  if (snap === null) return null;

  let pendingApprovals = 0;
  for (const member of snap.members) {
    pendingApprovals += member.pendingApprovalCount;
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-swarm-composer-badge="true"
            onClick={() => onOpen(target.sessionId)}
            className="h-6 gap-1.5 rounded-md px-1.5 text-xs font-normal text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Users className="size-3.5 text-muted-foreground" aria-hidden="true" />
            <span className="tabular-nums">{t("swarm.badge.summary", { members: snap.stats.totalMembers })}</span>
            {snap.team.status === "closed" ? (
              <Badge variant="secondary" className="h-5 px-1.5 text-[11px] leading-none font-normal tabular-nums">
                {t("swarm.badge.closed")}
              </Badge>
            ) : snap.stats.workingCount > 0 ? (
              <Badge
                variant="secondary"
                className="h-5 px-1.5 text-[11px] leading-none font-normal text-foreground tabular-nums"
              >
                {t("swarm.badge.working", { count: snap.stats.workingCount })}
              </Badge>
            ) : null}
            {pendingApprovals > 0 ? (
              <Badge variant="destructive" className="h-5 px-1.5 text-[11px] leading-none font-normal tabular-nums">
                {t("swarm.badge.approvals", { count: pendingApprovals })}
              </Badge>
            ) : null}
          </Button>
        }
      />
      <TooltipContent>{t("swarm.badge.tooltip")}</TooltipContent>
    </Tooltip>
  );
}
