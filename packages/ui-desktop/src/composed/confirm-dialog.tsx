// ConfirmDialog: reusable destructive/irreversible confirmation built on official shadcn `AlertDialog`.
// Always places initial focus on Cancel, blocks dismissal while busy, and delays the spinner by 300ms via `useLasting`.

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
import type { Button } from "@sokami/ui-desktop/components/button";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from "react";

export interface ConfirmDialogProps {
  readonly open: boolean;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly cancelLabel: string;
  readonly confirmLabel: string;
  readonly confirmVariant?: ComponentProps<typeof Button>["variant"];
  readonly busy?: boolean;
  readonly confirmDisabled?: boolean;
  readonly className?: string;
  readonly children?: ReactNode;
  readonly onOpenChange: (open: boolean) => void;
  readonly onConfirm: () => unknown;
}

/**
 * Confirmation dialog built strictly on `AlertDialog`. If `onConfirm` returns a Promise, the dialog stays
 * locked open until it settles (closing automatically when it resolves, staying open on rejection if caller throws).
 */
export function ConfirmDialog({
  open,
  title,
  description,
  cancelLabel,
  confirmLabel,
  confirmVariant = "destructive",
  busy = false,
  confirmDisabled = false,
  className,
  children,
  onOpenChange,
  onConfirm,
}: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const submittingRef = useRef(false);
  const attemptRef = useRef(0);
  const mountedRef = useRef(true);
  const [submitting, setSubmitting] = useState(false);
  const isBusy = busy || submitting;
  const showSpinner = useLasting(isBusy);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      attemptRef.current += 1;
      submittingRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      attemptRef.current += 1;
      submittingRef.current = false;
      setSubmitting(false);
    }
  }, [open]);

  const handleConfirm = (): void => {
    if (isBusy || submittingRef.current || confirmDisabled) return;
    const result = onConfirm();
    if (
      result !== null &&
      (typeof result === "object" || typeof result === "function") &&
      typeof (result as PromiseLike<unknown>).then === "function"
    ) {
      const attempt = ++attemptRef.current;
      submittingRef.current = true;
      setSubmitting(true);
      void Promise.resolve(result).then(
        () => {
          if (!mountedRef.current || attemptRef.current !== attempt) return;
          submittingRef.current = false;
          setSubmitting(false);
          onOpenChange(false);
        },
        () => {
          if (!mountedRef.current || attemptRef.current !== attempt) return;
          submittingRef.current = false;
          setSubmitting(false);
        },
      );
      return;
    }
    onOpenChange(false);
  };

  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && isBusy) return;
        onOpenChange(nextOpen);
      }}
    >
      <AlertDialogContent initialFocus={cancelRef} {...(className === undefined ? {} : { className })}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description === undefined ? null : <AlertDialogDescription>{description}</AlertDialogDescription>}
        </AlertDialogHeader>
        {children}
        <AlertDialogFooter>
          <AlertDialogCancel ref={cancelRef} disabled={isBusy}>
            {cancelLabel}
          </AlertDialogCancel>
          <AlertDialogAction variant={confirmVariant} disabled={isBusy || confirmDisabled} onClick={handleConfirm}>
            {showSpinner ? <Spinner className="size-3.5" /> : null}
            <span>{confirmLabel}</span>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
