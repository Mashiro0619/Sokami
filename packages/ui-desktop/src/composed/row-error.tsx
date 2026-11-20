// RowError: the error text below a row, for operations that are not form fields.

import { Button } from "@sokami/ui-desktop/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { CircleAlert, X } from "lucide-react";
import type { ReactNode } from "react";

interface RowErrorBaseProps {
  /** The error text. */
  children: ReactNode;
  /** When given, the control that failed points here with aria-describedby. */
  id?: string;
  className?: string;
}

export type RowErrorProps = RowErrorBaseProps &
  (
    | { onDismiss?: undefined; dismissLabel?: undefined }
    | {
        /** Called when the user closes the error; a close button appears at the end of the row. */
        onDismiss: () => void;
        /** The accessible name and tooltip of the close button. */
        dismissLabel: string;
      }
  );

/** Has no state and does not go away by itself: callers render it for as long as the error stands. */
export function RowError({ children, id, className, onDismiss, dismissLabel }: RowErrorProps) {
  return (
    <div id={id} role="alert" className={cn("mt-1.5 flex items-start gap-1 text-xs text-destructive", className)}>
      <CircleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{children}</span>
      {onDismiss === undefined ? null : (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                className="-my-1 shrink-0"
                aria-label={dismissLabel}
                onClick={onDismiss}
              />
            }
          >
            <X />
          </TooltipTrigger>
          <TooltipContent>{dismissLabel}</TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}
