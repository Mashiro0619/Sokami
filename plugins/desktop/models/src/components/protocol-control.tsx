// The protocol control of the input area: shown only when the current model supports 2+ protocols
// (or when a session records a protocol that was later unchecked on the model).

import type { ModelProtocol } from "@sokami/host-models/protocol";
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
import { ChevronDown, TriangleAlert, Waypoints } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ControlProps } from "../entries.ts";
import type { Notice } from "../errors.ts";
import { levelFor, showsProtocol } from "../picker.ts";
import { placeKey } from "./model-picker.tsx";
import { NoticeText } from "./notice.tsx";

const WARNING = "text-warning hover:text-warning aria-expanded:text-warning";
const NONE = "";

/**
 * Mirrors `ReasoningControl`: stays open while a choice is with the Host and closes when it takes effect.
 * Hidden for single-protocol models so the input bar stays uncluttered.
 */
export function ProtocolControl({ target, t, useConnection, useSelection, onSelect, onFocusInput }: ControlProps) {
  const connected = useConnection((connection) => connection.state === "connected");
  const selection = useSelection(target);
  const place = placeKey(target);
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [pending, setPending] = useState<{ place: string; protocol: ModelProtocol } | null>(null);
  const [failure, setFailure] = useState<{ place: string; notice: Notice } | null>(null);
  const request = useRef(0);
  const busy = useRef<string | null>(null);
  const handOverFor = useRef<string | null>(null);
  const pendingProtocol = pending?.place === place ? pending.protocol : null;
  const slow = useLasting(pendingProtocol !== null);
  const visible = showsProtocol(selection) && selection.state !== "none" && selection.state !== "model_missing";

  // When recovering from `protocol_unsupported` hides this control, hand focus back to the composer instead of dropping it to `body`.
  useEffect(() => {
    if (!visible && handOverFor.current === place) {
      handOverFor.current = null;
      onFocusInput();
    }
  }, [visible, place, onFocusInput]);

  if (!visible) return null;

  const { model, protocol, supportedProtocols, reasoning } = selection;
  const unsupported = selection.state === "protocol_unsupported";
  const fullName = t(`models.protocol.${protocol}`);
  const shortName = t(`models.protocol.short.${protocol}`);
  const shownFailure = failure?.place === place ? failure.notice : null;
  const tip = !connected
    ? t("models.picker.disconnected")
    : unsupported
      ? t("models.protocolControl.unsupported", { protocol: fullName })
      : t("models.protocolControl.label", { protocol: fullName });

  const choose = async (next: ModelProtocol): Promise<void> => {
    if (busy.current === place) return;
    if (!unsupported && next === protocol) {
      setOpenFor(null);
      return;
    }
    request.current += 1;
    const token = request.current;
    busy.current = place;
    setPending({ place, protocol: next });
    setFailure(null);
    // Clamp unsupported reasoning to `off` so recovering protocol never deadlocks with an unsupported reasoning level.
    const nextReasoning = levelFor(model, reasoning);
    const failed = await onSelect(
      target,
      { modelId: model.id, protocol: supportedProtocols.length > 1 ? next : null, reasoning: nextReasoning },
      "protocol",
    );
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
      <Tooltip>
        <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="xs"
                className={
                  unsupported
                    ? `h-7 rounded-lg px-2 text-xs font-normal ${WARNING}`
                    : "h-7 rounded-lg px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
                }
                aria-label={t("models.protocolControl.label", { protocol: fullName })}
                disabled={!connected}
                focusableWhenDisabled
              />
            }
          >
            {unsupported ? (
              <TriangleAlert aria-hidden="true" />
            ) : (
              <Waypoints aria-hidden="true" className="size-3.5 text-muted-foreground" />
            )}
            {shortName}
            <ChevronDown aria-hidden="true" className="text-muted-foreground" />
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>{tip}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        side="top"
        align="start"
        className="w-auto max-w-72 min-w-44"
        finalFocus={() => handOverFor.current !== place}
      >
        <DropdownMenuRadioGroup
          value={unsupported ? NONE : protocol}
          onValueChange={(value: ModelProtocol) => void choose(value)}
        >
          {supportedProtocols.map((item) => (
            <DropdownMenuRadioItem
              key={item}
              value={item}
              closeOnClick={false}
              disabled={pendingProtocol !== null && pendingProtocol !== item}
            >
              {t(`models.protocol.${item}`)}
              {pendingProtocol === item && slow ? <Spinner className="ml-auto" /> : null}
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
