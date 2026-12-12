// Shared conflict confirmation dialog for undo/redo when files were modified externally after the turn.

import type { Translate } from "@sokami/desktop-i18n";
import type { ChangeActionItemResult } from "@sokami/host-changes/protocol";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@sokami/ui-desktop/components/alert-dialog";
import { Button } from "@sokami/ui-desktop/components/button";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { AlertTriangle } from "lucide-react";

export interface ConflictDialogState {
  readonly mode: "undo" | "redo";
  readonly items: readonly ChangeActionItemResult[];
  readonly paths?: string[];
  readonly checkpoint?: boolean;
}

export interface ConflictDialogProps {
  readonly state: ConflictDialogState | null;
  readonly busy: boolean;
  readonly t: Translate;
  onClose(): void;
  onViewDiff?(filePath: string): void;
  onForceConfirm(): void;
  readonly fallbackLabel?: string;
  onFallbackConfirm?(): void;
}

function localizeConflictReason(t: Translate, reason?: string): string {
  if (reason === undefined || reason === "") return t("changes.conflict.reasonChanged");
  if (reason === "intervening") return t("changes.checkpoint.intervening");
  const lower = reason.toLowerCase();
  if (lower.includes("deleted")) return t("changes.conflict.reasonDeleted");
  if (lower.includes("created") || lower.includes("exists")) return t("changes.conflict.reasonCreated");
  if (lower.includes("modified") || lower.includes("mismatch")) return t("changes.conflict.reasonModified");
  return t("changes.conflict.reasonChanged");
}

export function ConflictDialog({
  state,
  busy,
  t,
  onClose,
  onViewDiff,
  onForceConfirm,
  fallbackLabel,
  onFallbackConfirm,
}: ConflictDialogProps) {
  const firstConflict = state?.items[0];
  const busySlow = useLasting(busy);

  return (
    <AlertDialog
      open={state !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <AlertDialogContent className="sm:max-w-md">
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-warning/15 text-warning">
            <AlertTriangle />
          </AlertDialogMedia>
          <AlertDialogTitle>
            {state?.mode === "redo" ? t("changes.conflict.redoTitle") : t("changes.conflict.undoTitle")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {state?.checkpoint
              ? t("changes.checkpoint.forceDesc")
              : state?.mode === "redo"
                ? t("changes.conflict.redoDescription")
                : t("changes.conflict.undoDescription")}
          </AlertDialogDescription>
        </AlertDialogHeader>

        {state !== null ? (
          <ul className="max-h-40 space-y-1 overflow-y-auto rounded-lg border border-border bg-muted/40 px-2.5 py-2 font-mono text-xs">
            {state.items.map((item) => (
              <li key={item.path} className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate text-foreground">{item.display}</span>
                <span className="shrink-0 font-sans text-xs text-muted-foreground">
                  {localizeConflictReason(t, item.reason)}
                </span>
              </li>
            ))}
          </ul>
        ) : null}

        <AlertDialogFooter className="sm:flex-wrap">
          <AlertDialogCancel disabled={busy}>{t("changes.conflict.cancel")}</AlertDialogCancel>
          {onViewDiff !== undefined && firstConflict !== undefined ? (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                onClose();
                onViewDiff(firstConflict.path);
              }}
            >
              {t("changes.conflict.viewDiff")}
            </Button>
          ) : null}
          {onFallbackConfirm !== undefined && fallbackLabel !== undefined ? (
            <Button type="button" variant="outline" disabled={busy} onClick={onFallbackConfirm}>
              {fallbackLabel}
            </Button>
          ) : null}
          <AlertDialogAction variant="destructive" disabled={busy} onClick={onForceConfirm}>
            {busySlow ? <Spinner className="size-3.5" /> : null}
            <span>
              {state?.checkpoint
                ? t("changes.checkpoint.force")
                : state?.mode === "redo"
                  ? t("changes.conflict.forceRedo")
                  : t("changes.conflict.forceUndo")}
            </span>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
