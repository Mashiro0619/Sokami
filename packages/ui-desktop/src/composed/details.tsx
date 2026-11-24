// Details: an expandable, copyable block of raw monospace text, used for the "details" of an error.

import { Button } from "@sokami/ui-desktop/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { useUiLabels } from "@sokami/ui-desktop/composed/ui-provider";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Check, ChevronRight, Copy } from "lucide-react";
import { useEffect, useState } from "react";

export interface DetailsProps {
  /** The raw text. Shown as is: no Markdown, no truncation. */
  text: string;
  /** Whether it starts expanded. Defaults to false. */
  defaultOpen?: boolean;
  /** Told when the user expands or collapses it, for callers that remember the state. */
  onOpenChange?: (open: boolean) => void;
  /** When given, called on a failed copy instead of showing a toast. */
  onCopyFailed?: () => void;
  className?: string;
}

const COPIED_FEEDBACK_MS = 2000;

/** Renders the trigger and, when open, the text with a copy button. Does not redact; callers do. */
export function Details({ text, defaultOpen = false, onOpenChange, onCopyFailed, className }: DetailsProps) {
  const labels = useUiLabels("Details");
  const [copied, setCopied] = useState(false);

  // The timer belongs to the browser, not to React state: clear it when the flag flips or on unmount.
  useEffect(() => {
    if (!copied) {
      return;
    }
    const timer = setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = (): void => {
    navigator.clipboard.writeText(text).then(
      () => setCopied(true),
      () => {
        if (onCopyFailed === undefined) {
          toast(labels.copyFailed);
        } else {
          onCopyFailed();
        }
      },
    );
  };

  const copyLabel = copied ? labels.copied : labels.copy;

  return (
    <Collapsible
      defaultOpen={defaultOpen}
      {...(onOpenChange === undefined ? {} : { onOpenChange: (open: boolean) => onOpenChange(open) })}
      className={cn("flex flex-col items-start gap-1", className)}
    >
      <CollapsibleTrigger render={<Button variant="ghost" size="xs" className="group/details" />}>
        <ChevronRight className="transition-transform duration-150 ease-out group-data-panel-open/details:rotate-90" />
        {labels.details}
      </CollapsibleTrigger>
      <CollapsibleContent className="relative w-full">
        <pre className="max-h-60 overflow-y-auto rounded-md bg-muted p-2 pr-9 font-mono text-code break-all whitespace-pre-wrap select-text">
          {text}
        </pre>
        <Tooltip>
          <TooltipTrigger
            render={<Button variant="ghost" size="icon-xs" className="absolute top-1 right-1" aria-label={copyLabel} />}
            onClick={copy}
          >
            {copied ? <Check /> : <Copy />}
          </TooltipTrigger>
          <TooltipContent>{copyLabel}</TooltipContent>
        </Tooltip>
      </CollapsibleContent>
    </Collapsible>
  );
}
