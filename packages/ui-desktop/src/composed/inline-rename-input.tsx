// Shared inline rename input mounted for one edit: auto-focuses/selects on mount, submits on Enter/blur, cancels on Esc.

import { Input } from "@sokami/ui-desktop/components/input";
import { Popover, PopoverContent } from "@sokami/ui-desktop/components/popover";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";

export interface InlineRenameFailure {
  readonly text: ReactNode;
  readonly details: string | null;
}

export type InlineRenameOutcome = InlineRenameFailure | "disconnected" | null;

export interface InlineRenameInputProps {
  readonly initialValue: string;
  readonly maxLength: number;
  readonly ariaLabel: string;
  readonly errorId: string;
  readonly connected?: boolean;
  readonly inputClassName?: string;
  readonly containerClassName?: string;
  readonly floatingError?: boolean;
  readonly stopKeyPropagation?: boolean;
  readonly stopClickPropagation?: boolean;
  readonly stopDoubleClickPropagation?: boolean;
  readonly dataOverviewInteractive?: boolean;
  readonly onSubmit: (trimmed: string) => Promise<InlineRenameOutcome>;
  readonly onEnd: (refocus: boolean) => void;
}

export function InlineRenameInput({
  initialValue,
  maxLength,
  ariaLabel,
  errorId,
  connected = true,
  inputClassName = "h-7 px-1.5 py-0.5 text-sm",
  containerClassName,
  floatingError = false,
  stopKeyPropagation = true,
  stopClickPropagation = false,
  stopDoubleClickPropagation = false,
  dataOverviewInteractive = false,
  onSubmit,
  onEnd,
}: InlineRenameInputProps) {
  const [value, setValue] = useState(initialValue);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<InlineRenameFailure | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const submittingRef = useRef(false);
  const cancelledRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const confirm = (refocus: boolean): void => {
    if (submittingRef.current || cancelledRef.current) return;
    const trimmed = value.trim();
    if (trimmed === "" || trimmed === initialValue) {
      cancelledRef.current = true;
      onEnd(refocus);
      return;
    }
    if (!connected) return;
    submittingRef.current = true;
    setPending(true);
    void (async () => {
      try {
        const outcome = await onSubmit(trimmed);
        if (outcome === null) {
          cancelledRef.current = true;
          onEnd(refocus);
        } else if (outcome === "disconnected") {
          setFailure(null);
        } else {
          setFailure(outcome);
        }
      } catch (error) {
        const message = error instanceof Error && error.message !== "" ? error.message : String(error);
        setFailure({ text: message, details: null });
      } finally {
        submittingRef.current = false;
        setPending(false);
      }
    })();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (stopKeyPropagation) event.stopPropagation();
    if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      confirm(true);
    } else if (event.key === "Escape" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      event.stopPropagation();
      if (!submittingRef.current) {
        cancelledRef.current = true;
        onEnd(true);
      }
    }
  };

  const errorBlock =
    failure === null ? null : (
      <>
        <RowError id={errorId} {...(floatingError ? { className: "mt-0" } : {})}>
          {failure.text}
        </RowError>
        {failure.details === null ? null : <Details className="mt-1" text={failure.details} />}
      </>
    );

  return (
    <div
      data-overview-interactive={dataOverviewInteractive ? "true" : undefined}
      className={cn(floatingError ? "relative min-w-0 flex-1" : "min-w-0 flex-1", containerClassName)}
    >
      <Input
        ref={inputRef}
        value={value}
        maxLength={maxLength}
        readOnly={pending}
        aria-label={ariaLabel}
        aria-invalid={failure !== null}
        aria-describedby={failure === null ? undefined : errorId}
        className={inputClassName}
        onChange={(event) => {
          setValue(event.target.value);
          if (failure !== null) setFailure(null);
        }}
        onKeyDown={onKeyDown}
        onClick={stopClickPropagation ? (event) => event.stopPropagation() : undefined}
        onDoubleClick={stopDoubleClickPropagation ? (event) => event.stopPropagation() : undefined}
        onBlur={() => {
          if (!cancelledRef.current && failure === null) confirm(false);
        }}
      />
      {errorBlock === null ? null : floatingError ? (
        <Popover
          open
          onOpenChange={(_next, eventDetails) => {
            if (eventDetails.reason === "escape-key") {
              const rawEvent = eventDetails.event as { isComposing?: boolean; keyCode?: number } | undefined;
              if (rawEvent?.isComposing === true || rawEvent?.keyCode === 229) {
                eventDetails.cancel();
                return;
              }
              if (!submittingRef.current) {
                cancelledRef.current = true;
                onEnd(true);
                return;
              }
            }
            eventDetails.cancel();
            eventDetails.allowPropagation();
          }}
        >
          <PopoverContent
            anchor={inputRef}
            side="bottom"
            align="start"
            initialFocus={false}
            finalFocus={false}
            className="w-(--anchor-width) min-w-52 gap-1 p-2"
          >
            {errorBlock}
          </PopoverContent>
        </Popover>
      ) : (
        errorBlock
      )}
    </div>
  );
}
