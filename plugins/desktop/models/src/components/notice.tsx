// A notice with actions: a failed save, a conflict, a removed provider. And one sentence with its raw error below.

import type { Translate } from "@sokami/desktop-i18n";
import { Alert, AlertDescription, AlertTitle } from "@sokami/ui-desktop/components/alert";
import { Details } from "@sokami/ui-desktop/composed/details";
import { CircleAlert, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import type { Notice } from "../errors.ts";

export interface NoticeAlertProps {
  variant: "destructive" | "warning";
  title: string;
  /** More text below the title. */
  children?: ReactNode;
  /** The raw error; nothing is shown for `null` or an empty text. */
  details?: string | null;
  detailsOpen?: boolean;
  /** Buttons below the text. */
  actions?: ReactNode;
  className?: string;
}

/** An error is announced at once; a warning waits for the screen reader's turn. */
export function NoticeAlert({ variant, title, children, details, detailsOpen, actions, className }: NoticeAlertProps) {
  const hasBody = children !== undefined || (details != null && details !== "") || actions !== undefined;
  return (
    <Alert variant={variant} className={className} {...(variant === "warning" ? { role: "status" } : {})}>
      {variant === "warning" ? <TriangleAlert aria-hidden="true" /> : <CircleAlert aria-hidden="true" />}
      <AlertTitle className="font-normal">{title}</AlertTitle>
      {hasBody ? (
        <AlertDescription className="flex flex-col items-start gap-2 text-pretty">
          {children}
          {details != null && details !== "" ? <Details text={details} defaultOpen={detailsOpen === true} /> : null}
          {actions === undefined ? null : <div className="flex flex-wrap gap-2 pt-1">{actions}</div>}
        </AlertDescription>
      ) : null}
    </Alert>
  );
}

export interface NoticeTextProps {
  notice: Notice;
  t: Translate;
  /** Whether it announces itself; `false` inside a region that is live already. Defaults to true. */
  live?: boolean;
  className?: string;
}

/** The sentence of a notice in the colour of an error, with "details" below when there is raw text. */
export function NoticeText({ notice, t, live = true, className }: NoticeTextProps) {
  return (
    <div className={className} {...(live ? { role: "alert" } : {})}>
      <p className="flex items-start gap-1 text-sm text-destructive">
        <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0">{t(notice.message, notice.params)}</span>
      </p>
      {notice.details === null || notice.details === "" ? null : (
        <Details className="mt-1 ml-5" text={notice.details} defaultOpen={notice.detailsOpen === true} />
      )}
    </div>
  );
}
