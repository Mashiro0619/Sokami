// Details: an expandable, copyable block of raw monospace text, used for the "details" of an error.

import { Button } from "@sokami/ui-desktop/components/button";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
} from "@sokami/ui-desktop/components/code-block";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { useUiLabels } from "@sokami/ui-desktop/composed/ui-provider";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ChevronRight } from "lucide-react";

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

/** Renders the trigger and, when open, the text inside a compact `CodeBlock` with a copy button. */
export function Details({ text, defaultOpen = false, onOpenChange, onCopyFailed, className }: DetailsProps) {
  const labels = useUiLabels("Details");

  const copyText = (value: string): Promise<boolean> =>
    navigator.clipboard.writeText(value).then(
      () => true,
      () => {
        if (onCopyFailed === undefined) {
          toast(labels.copyFailed);
        } else {
          onCopyFailed();
        }
        return false;
      },
    );

  return (
    <Collapsible
      defaultOpen={defaultOpen}
      {...(onOpenChange === undefined ? {} : { onOpenChange: (open: boolean) => onOpenChange(open) })}
      className={cn("flex flex-col items-start gap-1", className)}
    >
      <CollapsibleTrigger render={<Button variant="ghost" size="xs" className="group/details -ml-2" />}>
        <ChevronRight className="transition-transform duration-150 ease-out group-data-panel-open/details:rotate-90" />
        {labels.details}
      </CollapsibleTrigger>
      <CollapsibleContent className="w-full">
        <CodeBlock size="sm">
          <CodeBlockActions alwaysVisible>
            <CodeBlockCopyButton
              value={text}
              copyLabel={labels.copy}
              copiedLabel={labels.copied}
              onCopyText={copyText}
            />
          </CodeBlockActions>
          <CodeBlockContent wrap className="max-h-60 pr-10 text-code break-all select-text">
            {text}
          </CodeBlockContent>
        </CodeBlock>
      </CollapsibleContent>
    </Collapsible>
  );
}
