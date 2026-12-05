// The confirmation before a model or a model provider is removed.

import type { Translate } from "@sokami/desktop-i18n";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@sokami/ui-desktop/components/alert-dialog";
import { useRef } from "react";
import type { PageHandlers } from "../entries.ts";
import type { RemoveDialog } from "../view-store.ts";
import { NoticeText } from "./notice.tsx";
import { RequestButton } from "./request-button.tsx";

export interface RemoveDialogViewProps {
  open: boolean;
  dialog: RemoveDialog;
  /** The question, with the name of what goes. */
  title: string;
  /** What goes with it. */
  body: string;
  /** The name of the action, on the confirming button. */
  confirmLabel: string;
  connected: boolean;
  t: Translate;
  handlers: PageHandlers;
  onExited?(): void;
}

/** The focus starts on "cancel". While the request runs nothing closes the dialog. */
export function RemoveDialogView({
  open,
  dialog,
  title,
  body,
  confirmLabel,
  connected,
  t,
  handlers,
  onExited,
}: RemoveDialogViewProps) {
  const cancel = useRef<HTMLButtonElement>(null);
  const reason = connected ? null : t("models.common.disconnected");
  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !dialog.busy) handlers.onCloseDialog();
      }}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) onExited?.();
      }}
    >
      {/* Where the focus goes afterwards is the page's: the dialog is gone the moment it closes. */}
      <AlertDialogContent initialFocus={cancel} finalFocus={false}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{body}</AlertDialogDescription>
        </AlertDialogHeader>
        {dialog.error === null ? null : <NoticeText notice={dialog.error} t={t} />}
        {reason === null ? null : (
          <p role="status" className="text-xs text-muted-foreground">
            {reason}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel ref={cancel} disabled={dialog.busy}>
            {t("models.common.cancel")}
          </AlertDialogCancel>
          <RequestButton variant="destructive" reason={reason} busy={dialog.busy} onClick={handlers.onConfirmRemove}>
            {confirmLabel}
          </RequestButton>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
