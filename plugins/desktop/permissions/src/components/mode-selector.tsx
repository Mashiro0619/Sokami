// 5-mode permission selector registered into `composer.controls` built on official shadcn
// `DropdownMenu` (`DropdownMenuRadioGroup`) + `AlertDialog` + `Checkbox`.

import type { SessionId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { PermissionMode } from "@sokami/host-permissions/protocol";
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
import type { PermissionsStore } from "../store.ts";

export interface ModeSelectorInjected {
  sources: {
    connection: Source<ConnectionState>;
  };
  onSelectSessionMode(mode: PermissionMode, sessionId: SessionId): Promise<void>;
  onSelectNewSessionMode(mode: PermissionMode): void;
  onAcknowledgeRisk(mode: PermissionMode): void;
}

export type ModeSelectorProps = SlotComponentProps<
  "composer.controls",
  // biome-ignore lint/complexity/noBannedTypes: no child slots.
  {},
  PermissionsStore,
  ModeSelectorInjected
>;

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
  const activeMode = usePermState((s) =>
    sessionId !== undefined ? (s.sessionModes[sessionId] ?? s.defaultMode) : (s.newSessionMode ?? s.defaultMode),
  );
  const acknowledged = usePermState((s) => s.acknowledgedHighRiskModes);

  const [open, setOpen] = useState(false);
  const [confirmMode, setConfirmMode] = useState<"auto_review" | "full_access" | null>(null);
  const [checked, setChecked] = useState(false);
  const [switching, setSwitching] = useState(false);
  const checkboxId = useId();

  const activeMeta = MODES.find((m) => m.mode === activeMode) ?? { mode: "workspace_auto", tint: "text-foreground" };

  const applyMode = async (next: PermissionMode, acknowledgeAfter = false): Promise<void> => {
    if (sessionId === undefined) {
      onSelectNewSessionMode(next);
      if (acknowledgeAfter) onAcknowledgeRisk(next);
      return;
    }
    setSwitching(true);
    try {
      await onSelectSessionMode(next, sessionId);
      if (acknowledgeAfter) onAcknowledgeRisk(next);
    } catch {
      toast(t("permissions.mode.switchFailed"));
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
              size="xs"
              disabled={!connected || switching}
              aria-label={`${t("permissions.mode.label")}：${t(`permissions.mode.${activeMode}`)}`}
              className={cn("h-7 gap-1 px-2 text-xs font-normal", activeMeta.tint)}
            >
              <ModeIcon mode={activeMode} />
              <span>{t(`permissions.mode.${activeMode}.short`)}</span>
              <ChevronDown className="size-3 opacity-60" aria-hidden="true" />
            </Button>
          }
        />
        <DropdownMenuContent align="start" side="top" className="w-76">
          <DropdownMenuRadioGroup
            aria-label={t("permissions.mode.label")}
            value={activeMode}
            onValueChange={(value) => {
              const chosen = MODES.find((m) => m.mode === value)?.mode;
              if (chosen !== undefined) handleChoose(chosen);
            }}
          >
            {MODES.map((entry) => (
              <DropdownMenuRadioItem key={entry.mode} value={entry.mode} closeOnClick className="items-start py-2">
                <ModeIcon mode={entry.mode} className={cn("mt-0.5", entry.tint)} />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-xs font-medium text-foreground">{t(`permissions.mode.${entry.mode}`)}</span>
                  <span className="text-xs leading-snug text-muted-foreground">
                    {t(`permissions.mode.${entry.mode}.desc`)}
                  </span>
                </div>
              </DropdownMenuRadioItem>
            ))}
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
