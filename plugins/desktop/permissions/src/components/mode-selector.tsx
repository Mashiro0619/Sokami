// 5-mode permission selector registered into `composer.controls` built on official shadcn
// `DropdownMenu` (`DropdownMenuRadioGroup`) + `AlertDialog` + `Checkbox`.

import type { SessionId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { PermissionErrorCode, PermissionMode } from "@sokami/host-permissions/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { Source } from "@sokami/store";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@sokami/ui-desktop/components/dropdown-menu";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ChevronDown, Compass, FolderCheck, Hand, Sparkles, Zap } from "lucide-react";
import { Fragment, useState } from "react";
import { draftScopeKey, type PermissionsStore } from "../store.ts";
import { type HighRiskPermissionMode, RiskConfirmDialog } from "./risk-confirm-dialog.tsx";

export interface ModeSelectorInjected {
  sources: {
    connection: Source<ConnectionState>;
    sessions: Source<readonly SessionSummary[]>;
  };
  onSelectSessionMode(mode: PermissionMode, sessionId: SessionId): Promise<void>;
  onSelectNewSessionMode(scopeKey: string, mode: PermissionMode): void;
  onAcknowledgeRisk(mode: PermissionMode): void;
}

export type ModeSelectorProps = SlotComponentProps<
  "composer.controls",
  // biome-ignore lint/complexity/noBannedTypes: no child slots.
  {},
  PermissionsStore,
  ModeSelectorInjected
>;

const PERMISSION_RANK: Record<PermissionMode, number> = {
  plan: 0,
  ask: 1,
  workspace_auto: 2,
  auto_review: 3,
  full_access: 4,
};

const EXCEEDS_CEILING_CODE: PermissionErrorCode = "permission.exceeds_ancestor_ceiling";

function isPermissionMode(value: unknown): value is PermissionMode {
  return (
    value === "plan" ||
    value === "ask" ||
    value === "workspace_auto" ||
    value === "auto_review" ||
    value === "full_access"
  );
}

function extractCeilingError(err: unknown): { isCeiling: boolean; ceiling?: PermissionMode } {
  if (typeof err !== "object" || err === null) return { isCeiling: false };
  const obj = err as {
    code?: unknown;
    details?: { ceiling?: unknown };
    data?: { code?: unknown; details?: { ceiling?: unknown } };
  };
  const code = typeof obj.data?.code === "string" ? obj.data.code : typeof obj.code === "string" ? obj.code : undefined;
  if (code !== EXCEEDS_CEILING_CODE) return { isCeiling: false };
  const rawCeiling = obj.data?.details?.ceiling ?? obj.details?.ceiling;
  return isPermissionMode(rawCeiling) ? { isCeiling: true, ceiling: rawCeiling } : { isCeiling: true };
}

interface ModeMeta {
  readonly mode: PermissionMode;
  readonly highRisk?: boolean;
  /** Icon & label tint when shown as the active composer trigger pill. */
  readonly triggerTint: string;
  /** Restrained menu icon tint: daily modes stay calm monochrome and brighten on active/hover. */
  readonly menuIconTint: string;
  readonly separatorBefore?: boolean;
  readonly tagClassName?: string;
}

const MODES: readonly ModeMeta[] = [
  {
    mode: "plan",
    triggerTint: "text-link",
    menuIconTint: "text-link",
    tagClassName: "bg-link/12 text-link",
  },
  {
    mode: "ask",
    triggerTint: "text-muted-foreground",
    menuIconTint:
      "text-muted-foreground transition-colors group-data-checked/mode:text-foreground group-data-highlighted/mode:text-foreground",
    separatorBefore: true,
  },
  {
    mode: "workspace_auto",
    triggerTint: "text-foreground",
    menuIconTint:
      "text-muted-foreground transition-colors group-data-checked/mode:text-foreground group-data-highlighted/mode:text-foreground",
  },
  {
    mode: "auto_review",
    highRisk: true,
    triggerTint: "text-warning",
    menuIconTint:
      "text-muted-foreground transition-colors group-data-checked/mode:text-foreground group-data-highlighted/mode:text-foreground",
  },
  {
    mode: "full_access",
    highRisk: true,
    triggerTint: "text-destructive",
    menuIconTint: "text-destructive",
    separatorBefore: true,
    tagClassName: "bg-destructive/12 text-destructive",
  },
];

function ModeIcon({ mode, className }: { mode: PermissionMode; className?: string }) {
  const cls = cn("size-3.5 shrink-0", className);
  switch (mode) {
    case "plan":
      return <Compass className={cls} aria-hidden="true" />;
    case "ask":
      return <Hand className={cls} aria-hidden="true" />;
    case "workspace_auto":
      return <FolderCheck className={cls} aria-hidden="true" />;
    case "auto_review":
      return <Sparkles className={cls} aria-hidden="true" />;
    case "full_access":
      return <Zap className={cls} aria-hidden="true" />;
  }
}

export function ModeSelector({
  target,
  t,
  useStore: usePermState,
  useConnection,
  useSessions,
  onSelectSessionMode,
  onSelectNewSessionMode,
  onAcknowledgeRisk,
}: ModeSelectorProps) {
  const connected = useConnection((c) => c.state === "connected");
  const sessionId = target.kind === "session" ? target.sessionId : undefined;
  const hasExternalExecutor = useSessions(
    (list) => sessionId !== undefined && list.find((s) => s.id === sessionId)?.executor != null,
  );
  const scopeKey = target.kind === "new" ? draftScopeKey(target.projectId) : undefined;
  const activeMode = usePermState((s) =>
    sessionId !== undefined
      ? (s.sessionModes[sessionId] ?? s.defaultMode)
      : ((scopeKey !== undefined ? s.newSessionModes[scopeKey] : undefined) ?? s.defaultMode),
  );
  const ceiling = usePermState((s) => (sessionId !== undefined ? s.sessionCeilings[sessionId] : undefined));
  const acknowledged = usePermState((s) => s.acknowledgedHighRiskModes);

  const [open, setOpen] = useState(false);
  const [confirmMode, setConfirmMode] = useState<HighRiskPermissionMode | null>(null);
  const [switching, setSwitching] = useState(false);

  const activeMeta = MODES.find((m) => m.mode === activeMode) ?? {
    mode: "workspace_auto",
    triggerTint: "text-foreground",
    menuIconTint: "text-foreground",
  };

  const applyMode = async (next: PermissionMode, acknowledgeAfter = false): Promise<void> => {
    if (sessionId === undefined) {
      if (scopeKey !== undefined) onSelectNewSessionMode(scopeKey, next);
      if (acknowledgeAfter) onAcknowledgeRisk(next);
      return;
    }
    setSwitching(true);
    try {
      await onSelectSessionMode(next, sessionId);
      if (acknowledgeAfter) onAcknowledgeRisk(next);
    } catch (error) {
      const ceilingErr = extractCeilingError(error);
      if (ceilingErr.isCeiling) {
        const effectiveCeiling = ceilingErr.ceiling ?? ceiling;
        toast(
          effectiveCeiling !== undefined
            ? t("permissions.mode.exceedsCeiling", { mode: t(`permissions.mode.${effectiveCeiling}.short`) })
            : t("permissions.mode.exceedsCeilingGeneric"),
        );
      } else {
        toast.error(t("permissions.mode.switchFailed"));
      }
    } finally {
      setSwitching(false);
    }
  };

  const handleChoose = (next: PermissionMode): void => {
    setOpen(false);
    if (next === activeMode || switching) return;
    if ((next === "auto_review" || next === "full_access") && !acknowledged[next]) {
      setConfirmMode(next);
      return;
    }
    void applyMode(next);
  };

  if (hasExternalExecutor) return null;

  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <Tooltip open={open ? false : undefined}>
          <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={!connected || switching}
                  aria-label={`${t("permissions.mode.label")}: ${t(`permissions.mode.${activeMode}`)}`}
                  className={cn(
                    "gap-1.5 rounded-full px-2.5 text-xs font-normal hover:bg-secondary/85 aria-expanded:bg-secondary/85 dark:hover:bg-secondary/70",
                    activeMode === "full_access" &&
                      "bg-destructive/10 hover:bg-destructive/15 aria-expanded:bg-destructive/15 dark:hover:bg-destructive/20",
                    activeMode === "auto_review" &&
                      "bg-warning/10 hover:bg-warning/15 aria-expanded:bg-warning/15 dark:hover:bg-warning/20",
                    activeMeta.triggerTint,
                  )}
                >
                  <ModeIcon mode={activeMode} />
                  <span>{t(`permissions.mode.${activeMode}.short`)}</span>
                  <ChevronDown
                    className={cn(
                      "size-3 text-muted-foreground/80 transition-transform duration-150",
                      open && "rotate-180",
                    )}
                    aria-hidden="true"
                  />
                </Button>
              }
            />
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={6}>
            {t("permissions.mode.label")}
          </TooltipContent>
        </Tooltip>
        <DropdownMenuContent
          align="start"
          alignOffset={-6}
          side="top"
          sideOffset={8}
          className="w-max min-w-[296px] max-w-[min(23rem,calc(100vw-2rem))] rounded-2xl p-1.5 shadow-xl"
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel className="px-2.5 pt-1.5 pb-1 text-[11px] leading-4 font-normal text-muted-foreground">
              {t("permissions.mode.label")}
            </DropdownMenuLabel>
          </DropdownMenuGroup>
          {ceiling !== undefined ? (
            <div className="mx-1 mb-1.5 w-0 min-w-[calc(100%-0.5rem)] rounded-lg bg-muted/65 px-2.5 py-1.5 text-[11px] leading-snug text-muted-foreground">
              {t("permissions.mode.ceilingHint", { mode: t(`permissions.mode.${ceiling}.short`) })}
            </div>
          ) : null}
          <DropdownMenuRadioGroup
            aria-label={t("permissions.mode.label")}
            className="flex flex-col gap-0.5"
            value={activeMode}
            onValueChange={(value) => {
              const chosen = MODES.find((m) => m.mode === value)?.mode;
              if (chosen !== undefined) handleChoose(chosen);
            }}
          >
            {MODES.map((entry) => {
              const exceedsCeiling = ceiling !== undefined && PERMISSION_RANK[entry.mode] > PERMISSION_RANK[ceiling];
              const isFullAccess = entry.mode === "full_access";
              const tagText =
                entry.mode === "plan"
                  ? t("permissions.mode.plan.tag")
                  : entry.mode === "full_access"
                    ? t("permissions.mode.full_access.tag")
                    : null;
              return (
                <Fragment key={entry.mode}>
                  {entry.separatorBefore ? <DropdownMenuSeparator className="mx-2.5 my-1 bg-border/55" /> : null}
                  <DropdownMenuRadioItem
                    value={entry.mode}
                    disabled={exceedsCeiling}
                    closeOnClick
                    className={cn(
                      "group/mode items-center gap-3 rounded-[12px] py-2 pr-9 pl-2.5",
                      "[&>[data-slot=dropdown-menu-radio-item-indicator]]:top-1/2 [&>[data-slot=dropdown-menu-radio-item-indicator]]:right-3 [&>[data-slot=dropdown-menu-radio-item-indicator]]:-translate-y-1/2",
                      isFullAccess &&
                        "focus:bg-destructive/10 focus:text-foreground data-checked:bg-destructive/10 data-highlighted:bg-destructive/10 data-highlighted:text-foreground dark:focus:bg-destructive/15 dark:data-checked:bg-destructive/15 dark:data-highlighted:bg-destructive/15 [&>[data-slot=dropdown-menu-radio-item-indicator]]:text-destructive",
                    )}
                  >
                    <ModeIcon mode={entry.mode} className={cn("size-4 shrink-0", entry.menuIconTint)} />
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={cn(
                            "text-[13px] leading-[18px] font-normal text-foreground",
                            isFullAccess && "text-destructive",
                          )}
                        >
                          {t(`permissions.mode.${entry.mode}.short`)}
                        </span>
                        {tagText !== null ? (
                          <span
                            className={cn(
                              "inline-flex h-4 shrink-0 items-center rounded-full px-1.5 text-[10px] leading-none font-normal",
                              entry.tagClassName,
                            )}
                          >
                            {tagText}
                          </span>
                        ) : null}
                      </div>
                      <span className="text-xs leading-4 text-muted-foreground">
                        {t(`permissions.mode.${entry.mode}.hint`)}
                      </span>
                    </div>
                  </DropdownMenuRadioItem>
                </Fragment>
              );
            })}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      <RiskConfirmDialog
        mode={confirmMode}
        busy={switching}
        t={t}
        onClose={() => setConfirmMode(null)}
        onConfirm={(chosen) => applyMode(chosen, true)}
      />
    </>
  );
}
