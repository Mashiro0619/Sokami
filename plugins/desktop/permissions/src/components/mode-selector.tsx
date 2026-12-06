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
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@sokami/ui-desktop/components/dropdown-menu";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ChevronDown, ClipboardList, Shield, ShieldAlert, ShieldCheck, ShieldQuestion } from "lucide-react";
import { useState } from "react";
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

const MODES: readonly {
  mode: PermissionMode;
  highRisk?: boolean;
  tint: string;
}[] = [
  { mode: "plan", tint: "text-link" },
  { mode: "ask", tint: "text-muted-foreground" },
  { mode: "workspace_auto", tint: "text-foreground" },
  { mode: "auto_review", highRisk: true, tint: "text-warning" },
  { mode: "full_access", highRisk: true, tint: "text-destructive" },
];

function ModeIcon({ mode, className }: { mode: PermissionMode; className?: string }) {
  const cls = cn("size-3.5 shrink-0", className);
  switch (mode) {
    case "plan":
      return <ClipboardList className={cls} aria-hidden="true" />;
    case "ask":
      return <ShieldQuestion className={cls} aria-hidden="true" />;
    case "workspace_auto":
      return <Shield className={cls} aria-hidden="true" />;
    case "auto_review":
      return <ShieldCheck className={cls} aria-hidden="true" />;
    case "full_access":
      return <ShieldAlert className={cls} aria-hidden="true" />;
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

  const activeMeta = MODES.find((m) => m.mode === activeMode) ?? { mode: "workspace_auto", tint: "text-foreground" };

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
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!connected || switching}
              aria-label={`${t("permissions.mode.label")}: ${t(`permissions.mode.${activeMode}`)}`}
              className={cn(
                "gap-1.5 rounded-full px-3 text-xs font-normal",
                activeMode === "full_access" && "border-destructive/50",
                activeMode === "auto_review" && "border-warning/50",
                activeMeta.tint,
              )}
            >
              <ModeIcon mode={activeMode} />
              <span>{t(`permissions.mode.${activeMode}.short`)}</span>
              <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
            </Button>
          }
        />
        <DropdownMenuContent align="start" side="top" className="w-76">
          {ceiling !== undefined ? (
            <div className="border-b border-border/60 px-2.5 py-1.5 text-xs leading-snug text-muted-foreground">
              {t("permissions.mode.ceilingHint", { mode: t(`permissions.mode.${ceiling}.short`) })}
            </div>
          ) : null}
          <DropdownMenuRadioGroup
            aria-label={t("permissions.mode.label")}
            value={activeMode}
            onValueChange={(value) => {
              const chosen = MODES.find((m) => m.mode === value)?.mode;
              if (chosen !== undefined) handleChoose(chosen);
            }}
          >
            {MODES.map((entry) => {
              const exceedsCeiling = ceiling !== undefined && PERMISSION_RANK[entry.mode] > PERMISSION_RANK[ceiling];
              return (
                <DropdownMenuRadioItem
                  key={entry.mode}
                  value={entry.mode}
                  disabled={exceedsCeiling}
                  closeOnClick
                  className="items-start py-2"
                >
                  <ModeIcon mode={entry.mode} className={cn("mt-0.5", entry.tint)} />
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-xs font-medium text-foreground">{t(`permissions.mode.${entry.mode}`)}</span>
                    <span className="text-xs leading-snug text-muted-foreground">
                      {t(`permissions.mode.${entry.mode}.desc`)}
                    </span>
                  </div>
                </DropdownMenuRadioItem>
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
