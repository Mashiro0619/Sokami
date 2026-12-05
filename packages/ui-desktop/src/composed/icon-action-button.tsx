// Compact icon button wrapped in a Tooltip with automatic `aria-label` forwarding.

import { Button } from "@sokami/ui-desktop/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import type { ComponentProps, ReactNode } from "react";

interface IconActionButtonBaseProps extends Omit<ComponentProps<typeof Button>, "children"> {
  /** Tooltip side (defaults to `"top"`). */
  readonly side?: ComponentProps<typeof TooltipContent>["side"] | undefined;
  readonly sideOffset?: number | undefined;
  readonly tooltipClassName?: string | undefined;
  /** Wrap `<Button>` in a `<span>` when disabled so hover tooltips still fire (set `false` inside `<ButtonGroup>`). */
  readonly wrapDisabledTooltip?: boolean | undefined;
  readonly children: ReactNode;
}

export type IconActionButtonProps =
  | (IconActionButtonBaseProps & {
      /** Plain string tooltip (reused automatically as `aria-label` when `aria-label`/`label` is omitted). */
      readonly tooltip: string;
      readonly label?: string | undefined;
    })
  | (IconActionButtonBaseProps & {
      /** Rich tooltip content: requires an explicit `label` or `aria-label` for accessibility. */
      readonly tooltip: ReactNode;
      readonly label: string;
    })
  | (IconActionButtonBaseProps & {
      readonly tooltip: ReactNode;
      readonly label?: string | undefined;
      readonly "aria-label": string;
    });

export function IconActionButton({
  tooltip,
  label,
  side,
  sideOffset,
  tooltipClassName,
  wrapDisabledTooltip = true,
  size = "icon-sm",
  variant = "ghost",
  type = "button",
  "aria-label": ariaLabel,
  children,
  ...buttonProps
}: IconActionButtonProps) {
  const resolvedLabel = ariaLabel ?? label ?? (typeof tooltip === "string" ? tooltip : undefined);
  const button = (
    <Button type={type} variant={variant} size={size} aria-label={resolvedLabel} {...buttonProps}>
      {children}
    </Button>
  );
  // When `focusableWhenDisabled` is set, `<Button>` keeps DOM pointer/focus events without swapping to a wrapper `<span>`
  // (swapping unmounts `<button>`, drops keyboard focus, and moves `aria-describedby` off the focused button).
  const shouldWrapDisabled =
    wrapDisabledTooltip && buttonProps.disabled === true && buttonProps.focusableWhenDisabled !== true;
  return (
    <Tooltip>
      {shouldWrapDisabled ? (
        <TooltipTrigger render={<span className="inline-flex shrink-0" />}>{button}</TooltipTrigger>
      ) : (
        <TooltipTrigger render={button} />
      )}
      <TooltipContent
        {...(side === undefined ? {} : { side })}
        {...(sideOffset === undefined ? {} : { sideOffset })}
        {...(tooltipClassName === undefined ? {} : { className: tooltipClassName })}
      >
        {tooltip}
      </TooltipContent>
    </Tooltip>
  );
}
