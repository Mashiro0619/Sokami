// TrustBanner: unified Trust-by-Digest security gate Alert shared across Skills, MCP, Hooks, and Diagnostics.
// Built strictly on official shadcn `Alert`, `Badge`, `Button`, and `Spinner` with responsive non-clipping action layout.

import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import type { ReactNode } from "react";

export interface TrustBannerProps {
  /** Whether the project item is already trusted (`default` info style) or requires approval (`warning` style). */
  readonly trusted?: boolean;
  /** Primary description text. */
  readonly message: ReactNode;
  /** Optional secondary monospace detail (e.g. target command/URL). */
  readonly detail?: string;
  /** Optional raw SHA-256 digest shown as a compact 10-char monospace chip when not already embedded in `message`. */
  readonly digest?: string;
  /** Button label (e.g. "信任项目" / "撤销信任" / "信任并检查"). */
  readonly actionLabel: string;
  /** Optional button variant override (defaults to `outline-solid` when untrusted, `outline` when trusted). */
  readonly actionVariant?: "default" | "outline" | "outline-solid" | "secondary";
  readonly actionDisabled?: boolean;
  readonly busy?: boolean;
  readonly className?: string;
  readonly onAction: () => void;
}

/** Responsive Trust-by-Digest banner whose action wraps gracefully on narrow panels instead of overlapping text. */
export function TrustBanner({
  trusted = false,
  message,
  detail,
  digest,
  actionLabel,
  actionVariant,
  actionDisabled = false,
  busy = false,
  className,
  onAction,
}: TrustBannerProps) {
  const showSpinner = useLasting(busy);
  return (
    <Alert role={trusted ? "status" : "alert"} variant={trusted ? "default" : "warning"} className={cn(className)}>
      {trusted ? <ShieldCheck aria-hidden="true" /> : <ShieldAlert aria-hidden="true" />}
      <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="min-w-[min(14rem,100%)] flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5 text-foreground">
            <span>{message}</span>
            {digest !== undefined && digest !== "" ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Badge variant="outline" className="font-mono text-xs font-normal text-muted-foreground">
                      sha256:{digest.slice(0, 10)}
                    </Badge>
                  }
                />
                <TooltipContent className="max-w-sm font-mono break-all">SHA-256: {digest}</TooltipContent>
              </Tooltip>
            ) : null}
          </div>
          {detail !== undefined && detail !== "" ? (
            <p className="truncate font-mono text-xs text-muted-foreground">{detail}</p>
          ) : null}
        </div>
        <Button
          type="button"
          size="xs"
          variant={actionVariant ?? (trusted ? "outline" : "outline-solid")}
          className="shrink-0"
          disabled={actionDisabled || busy}
          onClick={onAction}
        >
          {showSpinner ? (
            <Spinner className="size-3" />
          ) : !trusted ? (
            <ShieldCheck className="size-3.5" aria-hidden="true" />
          ) : null}
          <span>{actionLabel}</span>
        </Button>
      </AlertDescription>
    </Alert>
  );
}
