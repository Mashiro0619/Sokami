// The error placeholder: one row that stands where a registered component threw.

import { Button } from "@sokami/ui-desktop/components/button";
import { CodeBlock, CodeBlockContent } from "@sokami/ui-desktop/components/code-block";
import { Popover, PopoverContent, PopoverTrigger } from "@sokami/ui-desktop/components/popover";

export interface ErrorPlaceholderProps {
  title: string;
  detailsLabel: string;
  retryLabel: string;
  /** The error's name and message as they are; not translated. */
  errorText: string;
  /** Where the component came from: plugin, slot and entry. */
  source: string;
  onRetry(): void;
}

/** As high as a compact control, so that it fits into a row of controls without making it taller. */
export function ErrorPlaceholder({
  title,
  detailsLabel,
  retryLabel,
  errorText,
  source,
  onRetry,
}: ErrorPlaceholderProps) {
  return (
    <div role="alert" className="flex h-7 min-w-0 items-center gap-2 px-2 text-xs text-muted-foreground">
      <span className="min-w-0 truncate">{title}</span>
      <Popover>
        <PopoverTrigger render={<Button variant="ghost" size="xs" className="shrink-0" />}>
          {detailsLabel}
        </PopoverTrigger>
        <PopoverContent align="start" className="w-80 gap-2">
          <CodeBlock size="sm" variant="destructive">
            <CodeBlockContent wrap className="max-h-40">
              {errorText}
            </CodeBlockContent>
          </CodeBlock>
          <p className="text-xs text-muted-foreground">{source}</p>
        </PopoverContent>
      </Popover>
      <Button variant="ghost" size="xs" className="shrink-0" onClick={onRetry}>
        {retryLabel}
      </Button>
    </div>
  );
}
