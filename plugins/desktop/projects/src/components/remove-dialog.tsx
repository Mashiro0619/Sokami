// The confirmation before a project is removed.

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
import { isDisconnected, type Outcome, removeError } from "../errors.ts";
import type { RowErrorState } from "../view-store.ts";

export interface RemoveDialogProps {
  /** The name of the project the dialog is open for. */
  name: string;
  connected: boolean;
  t: Translate;
  /** Sends the removal. On success the dialog is closed from outside. */
  onConfirm(): Promise<Outcome>;
  onClose(): void;
}

/** Mounted for one project: the request's state and its failure go away with the dialog. */
export function RemoveDialog({ name, connected, t, onConfirm, onClose }: RemoveDialogProps) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<RowErrorState | null>(null);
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
          <AlertDialogTitle>{t("projects.remove.title", { name })}</AlertDialogTitle>
          <AlertDialogDescription>{t("projects.remove.body")}</AlertDialogDescription>
        </AlertDialogHeader>
        {failure === null ? null : (
          <div>
            <RowError className="mt-0">{t(failure.message, failure.params)}</RowError>
            {failure.details === null ? null : <Details className="mt-1" text={failure.details} />}
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel ref={cancel} disabled={pending}>
            {t("projects.remove.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={pending || !connected} onClick={confirm}>
            {showSpinner ? <Spinner /> : null}
            {t("projects.remove.confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
