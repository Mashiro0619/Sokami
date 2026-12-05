// The confirmation before a session is deleted.

import type { Translate } from "@sokami/desktop-i18n";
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
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { useRef, useState } from "react";
import { isDisconnected, type Outcome, removeError, type ShownError } from "../errors.ts";

export interface DeleteDialogProps {
  /** The title of the session the dialog is open for, as its row shows it. */
  title: string;
  /** The session's last turn is running: deleting stops it first, and the dialog says so. */
  running: boolean;
  connected: boolean;
  t: Translate;
  /** Sends the deletion. On success the dialog is closed from outside. */
  onConfirm(): Promise<Outcome>;
  onClose(): void;
}

/** Mounted for one session: the request's state and its failure go away with the dialog. */
export function DeleteDialog({ title, running, connected, t, onConfirm, onClose }: DeleteDialogProps) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ShownError | null>(null);
  const showSpinner = useLasting(pending);
  const cancel = useRef<HTMLButtonElement>(null);

  const confirm = (): void => {
    if (pending) return;
    setPending(true);
    setFailure(null);
    onConfirm().then(
      (outcome) => {
        // Success unmounts the dialog; there is nothing left to update.
        if (outcome === null) return;
        setPending(false);
        if (outcome !== "disconnected") setFailure(outcome);
      },
      (error: unknown) => {
        setPending(false);
        if (!isDisconnected(error)) {
          const shown = removeError(error);
          if (shown !== null) setFailure(shown);
        }
      },
    );
  };
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        // While the request runs neither Esc nor anything else closes the dialog.
        if (!open && !pending) onClose();
      }}
    >
      {/* Where the focus goes afterwards is the caller's: the dialog is gone the moment it closes. */}
      <AlertDialogContent initialFocus={cancel} finalFocus={false}>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("sessions.delete.title", { title })}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("sessions.delete.body")}
            {running ? t("sessions.delete.running") : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {failure === null ? null : (
          <div>
            <RowError className="mt-0">{t(failure.message)}</RowError>
            {failure.details === null ? null : <Details className="mt-1" text={failure.details} />}
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel ref={cancel} disabled={pending}>
            {t("sessions.delete.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={pending || !connected} onClick={confirm}>
            {showSpinner ? <Spinner /> : null}
            {t("sessions.delete.confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
