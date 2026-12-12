// The confirmation before a session is deleted.

import type { SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { SessionDeletionPreview } from "@sokami/host-sessions/protocol";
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
import { Label } from "@sokami/ui-desktop/components/label";
import { RadioGroup, RadioGroupItem } from "@sokami/ui-desktop/components/radio-group";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { WorkspaceDecision } from "../entries.ts";
import { isDisconnected, type Outcome, removeError, type ShownError } from "../errors.ts";

export interface DeleteDialogProps {
  /** The title of the session the dialog is open for, as its row shows it. */
  title: string;
  /** The session's last turn is running: deleting stops it first, and the dialog says so. */
  running: boolean;
  connected: boolean;
  t: Translate;
  /** Sends the deletion. On success the dialog is closed from outside. */
  sessionId: SessionId;
  onPrepare(id: SessionId, signal: AbortSignal): Promise<SessionDeletionPreview | null>;
  onConfirm(decision?: WorkspaceDecision): Promise<Outcome>;
  onClose(): void;
}

/** Mounted for one session: the request's state and its failure go away with the dialog. */
export function DeleteDialog({
  sessionId,
  title,
  running,
  connected,
  t,
  onPrepare,
  onConfirm,
  onClose,
}: DeleteDialogProps) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ShownError | null>(null);
  const showSpinner = useLasting(pending);
  const cancel = useRef<HTMLButtonElement>(null);

  const prefix = useId();
  const [workspace, setWorkspace] = useState<SessionDeletionPreview | null>();
  const [choice, setChoice] = useState<WorkspaceDecision["action"]>("keep");
  const review = useRef<AbortController | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const refresh = useCallback(() => {
    review.current?.abort();
    if (!connected) {
      setWorkspace(undefined);
      setLoadFailed(true);
      return;
    }
    setLoadFailed(false);
    setWorkspace(undefined);
    setChoice("keep");
    const request = new AbortController();
    review.current = request;
    void onPrepare(sessionId, request.signal).then(
      (result) => {
        if (!request.signal.aborted) setWorkspace(result);
      },
      (error: unknown) => {
        if (request.signal.aborted) return;
        setLoadFailed(true);
        setFailure(removeError(error) ?? { message: "sessions.error.notFound", details: null });
      },
    );
  }, [sessionId, connected, onPrepare]);
  useEffect(() => {
    refresh();
    return () => {
      review.current?.abort();
    };
  }, [refresh]);
  const options = [
    { action: "keep", label: t("sessions.delete.keep"), hint: t("sessions.delete.keepHint") },
    { action: "export", label: t("sessions.delete.export"), hint: t("sessions.delete.exportHint") },
    { action: "discard", label: t("sessions.delete.discard"), hint: t("sessions.delete.discardHint") },
  ] as const;

  const confirm = (): void => {
    if (pending || !connected || workspace === undefined) return;
    setPending(true);
    setFailure(null);
    onConfirm(workspace === null ? undefined : { action: choice, version: workspace.version }).then(
      (outcome) => {
        // Success unmounts the dialog; there is nothing left to update.
        if (outcome === null) return;
        setPending(false);
        if (outcome !== "disconnected") {
          setFailure(outcome);
          if (outcome.message === "sessions.delete.changed") refresh();
        }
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
      <AlertDialogContent
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg"
        initialFocus={cancel}
        finalFocus={false}
      >
        <AlertDialogHeader>
          <AlertDialogTitle className="line-clamp-2 break-all">
            {t("sessions.delete.title", { title })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {workspace === undefined
              ? t(loadFailed ? "sessions.delete.inspectFailed" : "sessions.delete.inspect")
              : workspace === null
                ? t("sessions.delete.body")
                : t("sessions.delete.summary", {
                    files: workspace.files,
                    directories: workspace.directories,
                    bytes: workspace.bytes,
                  })}
            {workspace !== undefined && running ? ` ${t("sessions.delete.running")}` : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {workspace ? (
          <RadioGroup
            aria-label={t("sessions.delete.options")}
            className="gap-1"
            disabled={pending}
            value={choice}
            onValueChange={(value) => {
              const next = options.find((item) => item.action === value);
              if (next) setChoice(next.action);
            }}
          >
            {options.map(({ action, label, hint }) => (
              <Label
                key={action}
                htmlFor={prefix + action}
                className="flex cursor-pointer items-start gap-3 rounded-md px-3 py-2 hover:bg-muted has-[[data-checked]]:bg-muted"
              >
                <RadioGroupItem className="mt-0.5" id={prefix + action} value={action} />
                <span className="grid gap-1">
                  <span className={action === "discard" ? "text-destructive" : undefined}>{label}</span>
                  <span className="text-xs font-normal leading-relaxed text-muted-foreground">{hint}</span>
                </span>
              </Label>
            ))}
          </RadioGroup>
        ) : null}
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
          {loadFailed ? (
            <Button
              disabled={!connected}
              onClick={() => {
                setFailure(null);
                refresh();
              }}
            >
              {t("sessions.delete.review")}
            </Button>
          ) : (
            <AlertDialogAction
              variant={workspace === null || choice === "discard" ? "destructive" : "default"}
              disabled={pending || !connected || workspace === undefined}
              onClick={confirm}
            >
              {showSpinner ? <Spinner /> : null}
              {workspace === undefined
                ? t("sessions.delete.inspect")
                : workspace === null
                  ? t("sessions.delete.confirm")
                  : options.find((o) => o.action === choice)?.label}
            </AlertDialogAction>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
