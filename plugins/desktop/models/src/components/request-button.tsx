// A button that may be unavailable for a reason the user can read.

import { Button } from "@sokami/ui-desktop/components/button";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import type { ComponentProps } from "react";

export interface RequestButtonProps extends ComponentProps<typeof Button> {
  /** Why the button cannot be used now; `null` when it can. Shown on hover and on keyboard focus. */
  reason: string | null;
  /** What the button does, shown while it can be used. */
  hint?: string;
  /** Its own request is under way: a spinner appears once that has lasted. */
  busy?: boolean;
}

/**
 * A button that cannot be pressed stays focusable: the keyboard reaches the explanation, and the focus is not
 * lost when the press itself is what makes the button unavailable (a save that leaves nothing to save).
 */
export function RequestButton({ reason, hint, busy = false, disabled, children, ...props }: RequestButtonProps) {
  const slow = useLasting(busy);
  const tip = reason ?? hint;
  const button = (
    <Button {...props} disabled={disabled === true || busy || reason !== null} focusableWhenDisabled>
      {slow ? <Spinner /> : null}
      {children}
    </Button>
  );
  return (
    // The same elements with and without a hint: a reason that appears must not mount the button anew, which
    // would take the focus from it.
    <Tooltip disabled={tip === undefined}>
      {/* The trigger is a wrapper: a disabled button does not report the pointer. */}
      <TooltipTrigger render={<span className="inline-flex" />}>{button}</TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
}
