// 5-mode permission selector registered into `composer.controls` built on official shadcn
// `DropdownMenu` (`DropdownMenuRadioGroup`) + `AlertDialog` + `Checkbox`.

import type { SessionId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { PermissionErrorCode, PermissionMode } from "@sokami/host-permissions/protocol";
import type { Source } from "@sokami/store";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@sokami/ui-desktop/components/alert-dialog";
import { Button } from "@sokami/ui-desktop/components/button";
import { Checkbox } from "@sokami/ui-desktop/components/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@sokami/ui-desktop/components/dropdown-menu";
import { Label } from "@sokami/ui-desktop/components/label";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ChevronDown, ClipboardList, Shield, ShieldAlert, ShieldCheck, ShieldQuestion } from "lucide-react";
import { useId, useState } from "react";
import { draftScopeKey, type PermissionsStore } from "../store.ts";

export interface ModeSelectorInjected {
  sources: {
    connection: Source<ConnectionState>;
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
  onSelectSessionMode,
  onSelectNewSessionMode,
  onAcknowledgeRisk,
}: ModeSelectorProps) {
  const connected = useConnection((c) => c.state === "connected");
  const sessionId = target.kind === "session" ? target.sessionId : undefined;
  const scopeKey = target.kind === "new" ? draftScopeKey(target.projectId) : undefined;
  const activeMode = usePermState((s) =>
    sessionId !== undefined
      ? (s.sessionModes[sessionId] ?? s.defaultMode)
      : ((scopeKey !== undefined ? s.newSessionModes[scopeKey] : undefined) ?? s.defaultMode),
  );
  const ceiling = usePermState((s) => (sessionId !== undefined ? s.sessionCeilings[sessionId] : undefined));
  const acknowledged = usePermState((s) => s.acknowledgedHighRiskModes);

  const [open, setOpen] = useState(false);
  const [confirmMode, setConfirmMode] = useState<"auto_review" | "full_access" | null>(null);
  const [checked, setChecked] = useState(false);
  const [switching, setSwitching] = useState(false);
  const checkboxId = useId();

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
        toast(t("permissions.mode.switchFailed"));
      }
    } finally {
      setSwitching(false);
    }
  };

  const handleChoose = (next: PermissionMode): void => {
    setOpen(false);
    if (next === activeMode || switching) return;
    if ((next === "auto_review" || next === "full_access") && !acknowledged[next]) {
      setChecked(false);
      setConfirmMode(next);
      return;
    }
    void applyMode(next);
  };

  const confirmSwitch = (): void => {
    if (confirmMode === null || !checked || switching) return;
    const chosen = confirmMode;
    setConfirmMode(null);
    setChecked(false);
    void applyMode(chosen, true);
  };

  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!connected || switching}
              aria-label={`${t("permissions.mode.label")}：${t(`permissions.mode.${activeMode}`)}`}
              className={cn("gap-1 px-2 text-xs font-normal", activeMeta.tint)}
            >
              <ModeIcon mode={activeMode} />
              <span>{t(`permissions.mode.${activeMode}.short`)}</span>
              <ChevronDown className="size-3 opacity-60" aria-hidden="true" />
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

      <AlertDialog
        open={confirmMode !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setConfirmMode(null);
            setChecked(false);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmMode === "full_access"
                ? t("permissions.risk.title.full_access")
                : t("permissions.risk.title.auto_review")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmMode === "full_access"
                ? t("permissions.risk.body.full_access")
                : t("permissions.risk.body.auto_review")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="flex items-center gap-2.5 rounded-lg border border-border bg-muted px-3 py-2.5">
            <Checkbox id={checkboxId} checked={checked} onCheckedChange={(val) => setChecked(val === true)} />
            <Label htmlFor={checkboxId} className="cursor-pointer text-xs font-normal leading-snug text-foreground">
              {t("permissions.risk.checkbox")}
            </Label>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("permissions.risk.cancel")}</AlertDialogCancel>
            <AlertDialogAction disabled={!checked || switching} onClick={confirmSwitch}>
              {t("permissions.risk.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
