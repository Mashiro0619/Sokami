import type { Translate } from "@sokami/desktop-i18n";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@sokami/ui-desktop/components/alert-dialog";
import { Button } from "@sokami/ui-desktop/components/button";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { useRef, useState } from "react";
import type { BackupRecord } from "../backups.ts";

export type RecoveryAction = "restore" | "export" | "later" | "discard";
export function RecoverEditor({
  t,
  useBackup,
  onResolve,
}: {
  t: Translate;
  useBackup: () => BackupRecord | null;
  onResolve: (row: BackupRecord, action: RecoveryAction) => Promise<void>;
}) {
  const row = useBackup();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const later = useRef<HTMLButtonElement>(null);
  if (!row) return null;
  const run = (action: RecoveryAction) => {
    if (busy) return;
    setBusy(true);
    setConfirm(false);
    setError(null);
    void onResolve(row, action)
      .catch((reason) => setError(reason instanceof Error ? reason.message : String(reason)))
      .finally(() => setBusy(false));
  };
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) run("later");
      }}
    >
      <AlertDialogContent initialFocus={later} className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <AlertDialogHeader>
          <AlertDialogTitle>{t("files.recovery.title")}</AlertDialogTitle>
          <AlertDialogDescription className="break-all">
            {t("files.recovery.message", { path: row.path })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <Textarea className="h-64 resize-none font-mono text-xs" readOnly value={row.content} aria-label={row.path} />
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
        <AlertDialogFooter className="sm:flex-wrap">
          <Button ref={later} type="button" disabled={busy} variant="ghost" onClick={() => run("later")}>
            {t("files.recovery.later")}
          </Button>
          <Button
            type="button"
            variant={confirm ? "destructive" : "outline"}
            disabled={busy}
            onClick={() => {
              if (confirm) run("discard");
              else setConfirm(true);
            }}
          >
            {t(confirm ? "files.recovery.confirm" : "files.recovery.discard")}
          </Button>
          <Button type="button" disabled={busy} variant="outline" onClick={() => run("export")}>
            {t("files.editor.saveAs")}
          </Button>
          <Button type="button" disabled={busy} onClick={() => run("restore")}>
            {t("files.recovery.restore")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
