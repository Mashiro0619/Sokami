// The error placeholder: one row that stands where a registered component threw.

import { Button } from "@sokami/ui-desktop/components/button";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
} from "@sokami/ui-desktop/components/code-block";
import { Popover, PopoverContent, PopoverTrigger } from "@sokami/ui-desktop/components/popover";
import { RowError } from "@sokami/ui-desktop/composed/row-error";

export interface ErrorPlaceholderProps {
  title: string;
  detailsLabel: string;
  copyLabel: string;
  copiedLabel: string;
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
  copyLabel,
  copiedLabel,
  retryLabel,
  errorText,
  source,
  onRetry,
}: ErrorPlaceholderProps) {
  return (
    <div className="flex h-7 min-w-0 items-center gap-1.5 px-2 text-xs">
      <RowError className="mt-0 min-w-0 items-center gap-1.5 [&>span]:truncate [&>svg]:mt-0">{title}</RowError>
      <Popover>
        <PopoverTrigger render={<Button variant="ghost" size="xs" className="shrink-0" />}>
          {detailsLabel}
        </PopoverTrigger>
        <PopoverContent align="start" className="w-80 gap-2">
          <CodeBlock size="sm" variant="destructive">
            <CodeBlockActions alwaysVisible>
              <CodeBlockCopyButton value={`${errorText}\n${source}`} copyLabel={copyLabel} copiedLabel={copiedLabel} />
            </CodeBlockActions>
            <CodeBlockContent wrap className="max-h-40 pr-10 break-all select-text">
              {errorText}
            </CodeBlockContent>
          </CodeBlock>
          <p className="text-xs text-muted-foreground select-text">{source}</p>
        </PopoverContent>
      </Popover>
      <Button variant="ghost" size="xs" className="shrink-0" onClick={onRetry}>
        {retryLabel}
      </Button>
    </div>
  );
}
