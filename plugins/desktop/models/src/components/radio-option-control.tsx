// Shared dropdown radio control for composer model option buttons (`ProtocolControl` and `ReasoningControl`).

import { Button } from "@sokami/ui-desktop/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@sokami/ui-desktop/components/dropdown-menu";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { ChevronDown, TriangleAlert } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ControlProps } from "../entries.ts";
import type { Notice } from "../errors.ts";
import { placeKey } from "./model-picker.tsx";
import { NoticeText } from "./notice.tsx";

const WARNING = "text-warning hover:text-warning aria-expanded:text-warning";
const NONE = "";

export interface RadioOptionConfig<T extends string> {
  readonly value: T;
  readonly options: readonly T[];
  readonly unsupported: boolean;
  readonly ariaLabel: string;
  /** Quiet muted prefix rendered before the selected value (e.g. `Effort Medium`, matching shadcn Model Selector). */
  readonly prefixLabel?: string;
  readonly buttonLabel: string;
  readonly tooltip: string;
  readonly icon?: ReactNode;
  readonly menuMinWidthClass: string;
  readonly optionLabel: (item: T) => string;
  readonly onCommit: (next: T) => ReturnType<ControlProps["onSelect"]>;
}

interface RadioOptionControlProps<T extends string> {
  readonly target: ControlProps["target"];
  readonly t: ControlProps["t"];
  readonly useConnection: ControlProps["useConnection"];
  readonly onFocusInput: ControlProps["onFocusInput"];
  readonly config: RadioOptionConfig<T> | null;
}

/** Stays open while a choice is with the Host, hands focus back to the composer when accepted (including if hidden). */
export function RadioOptionControl<T extends string>({
  target,
  t,
  useConnection,
  onFocusInput,
  config,
}: RadioOptionControlProps<T>) {
  const connected = useConnection((connection) => connection.state === "connected");
  const place = placeKey(target);
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [pending, setPending] = useState<{ place: string; value: T } | null>(null);
  const [failure, setFailure] = useState<{ place: string; notice: Notice } | null>(null);
  const request = useRef(0);
  const busy = useRef<string | null>(null);
  const handOverFor = useRef<string | null>(null);
  const pendingValue = pending?.place === place ? pending.value : null;
  const slow = useLasting(pendingValue !== null);
  const visible = config !== null;

  useEffect(() => {
    if (!visible && handOverFor.current === place) {
      handOverFor.current = null;
      onFocusInput();
    }
  }, [visible, place, onFocusInput]);

  if (config === null) return null;

  const shownFailure = failure?.place === place ? failure.notice : null;
  const choose = async (next: T): Promise<void> => {
    if (busy.current === place) return;
    if (!config.unsupported && next === config.value) {
      setOpenFor(null);
      return;
    }
    request.current += 1;
    const token = request.current;
    busy.current = place;
    setPending({ place, value: next });
    setFailure(null);
    const failed = await config.onCommit(next);
    if (busy.current === place) busy.current = null;
    if (token !== request.current) return;
    setPending(null);
    if (failed?.kind === "error") {
      setFailure({ place, notice: failed.notice });
      return;
    }
    if (failed === null) handOverFor.current = place;
    setOpenFor((shown) => (shown === place ? null : shown));
  };

  return (
    <DropdownMenu
      open={openFor === place}
      onOpenChange={(next) => {
        if (!next && busy.current === place) return;
        if (next) {
          handOverFor.current = null;
          setFailure(null);
        }
        setOpenFor(next ? place : null);
      }}
      onOpenChangeComplete={(next) => {
        if (next) return;
        if (handOverFor.current === place) {
          handOverFor.current = null;
          onFocusInput();
        }
      }}
    >
      <Tooltip open={openFor === place ? false : undefined}>
        <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="sm"
                className={
                  config.unsupported
                    ? `gap-1.5 rounded-full bg-warning/10 px-2.5 text-xs font-normal hover:bg-warning/15 aria-expanded:bg-warning/15 dark:hover:bg-warning/20 ${WARNING}`
                    : "gap-1.5 rounded-full px-2.5 text-xs font-normal text-muted-foreground hover:bg-secondary/85 hover:text-foreground aria-expanded:bg-secondary/85 aria-expanded:text-foreground dark:hover:bg-secondary/70"
                }
                aria-label={config.ariaLabel}
                disabled={!connected}
                focusableWhenDisabled
              />
            }
          >
            {config.unsupported ? (
              <TriangleAlert aria-hidden="true" className="size-3.5" />
            ) : config.prefixLabel !== undefined ? (
              <span className="text-muted-foreground">{config.prefixLabel}</span>
            ) : (
              config.icon
            )}
            <span>{config.buttonLabel}</span>
            <ChevronDown aria-hidden="true" className="size-3 text-muted-foreground/80" />
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>{connected ? config.tooltip : t("models.picker.disconnected")}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        side="top"
        align="start"
        className={`w-auto max-w-72 ${config.menuMinWidthClass}`}
        finalFocus={() => handOverFor.current !== place}
      >
        <DropdownMenuRadioGroup
          value={config.unsupported ? NONE : config.value}
          onValueChange={(value: T) => void choose(value)}
        >
          {config.options.map((item) => (
            <DropdownMenuRadioItem
              key={item}
              value={item}
              closeOnClick={false}
              disabled={pendingValue !== null && pendingValue !== item}
            >
              {config.optionLabel(item)}
              {pendingValue === item && slow ? <Spinner className="ml-auto" /> : null}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {shownFailure === null ? null : (
          <>
            <DropdownMenuSeparator />
            <NoticeText notice={shownFailure} t={t} className="px-2 py-1" />
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
