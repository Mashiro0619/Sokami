// Shared high-risk permission mode confirmation dialog (`auto_review` / `full_access`).

import type { Translate } from "@sokami/desktop-i18n";
import type { SlotComponentProps } from "@sokami/desktop-slots";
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
import { Checkbox } from "@sokami/ui-desktop/components/checkbox";
import { Label } from "@sokami/ui-desktop/components/label";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { useId, useRef, useState } from "react";
import type { PermissionsStore } from "../store.ts";

export type HighRiskPermissionMode = "auto_review" | "full_access";

export function RiskOverlay({
  useStore,
  t,
}: SlotComponentProps<"shell.overlay", Record<never, never>, PermissionsStore>) {
  const confirm = useStore((s) => s.confirm);
  return (
    <RiskConfirmDialog
      mode={confirm?.mode ?? null}
      t={t}
      onClose={() => confirm?.finish(false)}
      onConfirm={() => confirm?.finish(true)}
    />
  );
}

interface RiskConfirmDialogProps {
  readonly mode: HighRiskPermissionMode | null;
  readonly busy?: boolean;
  readonly t: Translate;
  readonly onClose: () => void;
  readonly onConfirm: (mode: HighRiskPermissionMode) => unknown;
}

/** Confirmation AlertDialog requiring explicit checkbox acknowledgement before enabling a high-risk mode. */
export function RiskConfirmDialog({ mode, busy = false, t, onClose, onConfirm }: RiskConfirmDialogProps) {
  const [checked, setChecked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [prevMode, setPrevMode] = useState(mode);
  const [shownMode, setShownMode] = useState<HighRiskPermissionMode>(mode ?? "auto_review");
  if (prevMode !== mode) {
    setPrevMode(mode);
    if (mode !== null) setShownMode(mode);
    if (checked) setChecked(false);
  }
  const cancelRef = useRef<HTMLButtonElement>(null);
  const checkboxId = useId();
  const isBusy = busy || submitting;
  const showSpinner = useLasting(isBusy);

  const close = (): void => {
    setChecked(false);
    onClose();
  };

  const handleConfirm = (): void => {
    if (mode === null || !checked || isBusy) return;
    const chosen = mode;
    const result = onConfirm(chosen);
    if (
      result !== null &&
      (typeof result === "object" || typeof result === "function") &&
      typeof (result as PromiseLike<unknown>).then === "function"
    ) {
      setSubmitting(true);
      void Promise.resolve(result).then(
        () => {
          setSubmitting(false);
          close();
        },
        () => {
          setSubmitting(false);
        },
      );
      return;
    }
    close();
  };

  return (
    <AlertDialog
      open={mode !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !isBusy) close();
      }}
    >
      <AlertDialogContent initialFocus={cancelRef}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {shownMode === "full_access"
              ? t("permissions.risk.title.full_access")
              : t("permissions.risk.title.auto_review")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {shownMode === "full_access"
              ? t("permissions.risk.body.full_access")
              : t("permissions.risk.body.auto_review")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="flex items-center gap-2.5 rounded-lg border border-border bg-muted px-3 py-2.5">
          <Checkbox
            id={checkboxId}
            checked={checked}
            disabled={isBusy}
            onCheckedChange={(val) => setChecked(val === true)}
          />
          <Label htmlFor={checkboxId} className="cursor-pointer text-xs leading-snug font-normal text-foreground">
            {t("permissions.risk.checkbox")}
          </Label>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel ref={cancelRef} disabled={isBusy}>
            {t("permissions.risk.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            variant={shownMode === "full_access" ? "destructive-solid" : "default"}
            disabled={!checked || isBusy}
            onClick={handleConfirm}
          >
            {showSpinner ? <Spinner className="size-3.5" /> : null}
            <span>{t("permissions.risk.confirm")}</span>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
