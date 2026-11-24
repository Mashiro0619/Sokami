// The reasoning control of the input area: a button that names the level of the place, and a menu of the levels
// the model supports.

import type { ReasoningLevel } from "@sokami/host-models/protocol";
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
import { useRef, useState } from "react";
import type { ControlProps } from "../entries.ts";
import type { Notice } from "../errors.ts";
import { levelOptions, showsReasoning } from "../picker.ts";
import { placeKey } from "./model-picker.tsx";
import { NoticeText } from "./notice.tsx";

/** The colour of a trigger that asks for a choice, also while it is hovered or its menu is open. */
const WARNING = "text-warning hover:text-warning aria-expanded:text-warning";

/** The value of "no level is the current one" in the radio group; levels never look like this. */
const NONE = "";

/**
 * Like the model picker, the menu stays open while a choice is with the Host and closes when it took effect.
 * A level the model no longer supports is shown as recorded, with a warning, until another one is chosen.
 */
export function ReasoningControl({ target, t, useConnection, useSelection, onSelect, onFocusInput }: ControlProps) {
  const connected = useConnection((connection) => connection.state === "connected");
  const selection = useSelection(target);
  const place = placeKey(target);
  // Each is kept with the place it is about: after a move to another place it no longer shows.
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [pending, setPending] = useState<{ place: string; level: ReasoningLevel } | null>(null);
  const [failure, setFailure] = useState<{ place: string; notice: Notice } | null>(null);
  /** Counts choices: only the answer to the latest one is shown. */
  const request = useRef(0);
  /** The place whose choice is with the Host: its menu does not close meanwhile. */
  const busy = useRef<string | null>(null);
  /**
   * The choice took effect: the menu closes without giving the focus back to the trigger, and the text area
   * takes it once the menu is gone. Stays set until the next opening: whichever of the two happens first.
   */
  const handOver = useRef(false);
  const pendingLevel = pending?.place === place ? pending.level : null;
  const slow = useLasting(pendingLevel !== null);

  if (!showsReasoning(selection) || selection.state === "none" || selection.state === "model_missing") return null;

  const { model, reasoning } = selection;
  const unsupported = selection.state === "reasoning_unsupported";
  const levelName = t(`models.reasoning.${reasoning}`);
  const shownFailure = failure?.place === place ? failure.notice : null;
  const tip = !connected
    ? t("models.picker.disconnected")
    : unsupported
      ? t("models.level.unsupported", { level: levelName })
      : null;

  const choose = async (level: ReasoningLevel): Promise<void> => {
    if (busy.current === place) return;
    if (!unsupported && level === reasoning) {
      setOpenFor(null);
      return;
    }
    request.current += 1;
    const token = request.current;
    busy.current = place;
    setPending({ place, level });
    setFailure(null);
    const failed = await onSelect(target, { modelId: model.id, reasoning: level }, "reasoning");
    if (busy.current === place) busy.current = null;
    if (token !== request.current) return;
    setPending(null);
    if (failed?.kind === "error") {
      setFailure({ place, notice: failed.notice });
      return;
    }
    // Taken: the focus goes on to the text area. Disconnected: the trigger says so by itself.
    if (failed === null) handOver.current = true;
    setOpenFor((shown) => (shown === place ? null : shown));
  };

  return (
    <DropdownMenu
      open={openFor === place}
      onOpenChange={(next) => {
        if (!next && busy.current === place) return;
        if (next) {
          handOver.current = false;
          setFailure(null);
        }
        setOpenFor(next ? place : null);
      }}
      onOpenChangeComplete={(next) => {
        if (next) return;
        if (handOver.current) onFocusInput();
      }}
    >
      <Tooltip disabled={tip === null}>
        {/* The trigger is a wrapper: a disabled button does not report the pointer. */}
        <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="sm"
                className={unsupported ? WARNING : undefined}
                aria-label={t("models.level.label", { level: levelName })}
                disabled={!connected}
                focusableWhenDisabled
              />
            }
          >
            {unsupported ? <TriangleAlert aria-hidden="true" /> : null}
            {t("models.level.button", { level: levelName })}
            <ChevronDown aria-hidden="true" className="text-muted-foreground" />
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>{tip}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        side="top"
        align="end"
        className="w-auto max-w-72 min-w-36"
        finalFocus={() => !handOver.current}
      >
        <DropdownMenuRadioGroup
          value={unsupported ? NONE : reasoning}
          onValueChange={(value: ReasoningLevel) => void choose(value)}
        >
          {levelOptions(model).map((level) => (
            <DropdownMenuRadioItem
              key={level}
              value={level}
              closeOnClick={false}
              disabled={pendingLevel !== null && pendingLevel !== level}
            >
              {t(`models.reasoning.${level}`)}
              {pendingLevel === level && slow ? <Spinner className="ml-auto" /> : null}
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
