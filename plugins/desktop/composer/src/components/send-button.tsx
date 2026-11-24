// The send button: sends, stops, or says why it can do neither. One button that keeps its size and place.

import type { Translate } from "@sokami/desktop-i18n";
import { Button } from "@sokami/ui-desktop/components/button";
import { Kbd } from "@sokami/ui-desktop/components/kbd";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { ArrowUp, Square } from "lucide-react";
import { SEND_KEY } from "../commands.ts";
import type { SendState } from "../send-state.ts";

export interface SendButtonProps {
  state: SendState;
  /** The key binding of `composer.stop`; `undefined` when it has none. */
  stopKey: string | undefined;
  t: Translate;
  onSend(): void;
  onStop(): void;
}

/** The same elements in every state: a change of state never mounts the button anew, so it keeps the focus. */
export function SendButton({ state, stopKey, t, onSend, onStop }: SendButtonProps) {
  // A send that is accepted at once shows no progress.
  const sendingSlow = useLasting(state.kind === "sending");
  const label =
    state.kind === "stop"
      ? t("composer.send.stop")
      : state.kind === "stopping"
        ? t("composer.send.stopping")
        : state.kind === "sending"
          ? t("composer.send.sending")
          : t("composer.send.send");
  // Unavailable, the tooltip gives the reason, if there is one; otherwise it names what the button does.
  const tip = state.kind !== "unavailable" ? label : state.reason === null ? null : t(state.reason);
  const key = state.kind === "send" ? SEND_KEY : state.kind === "stop" ? stopKey : undefined;
  const pressable = state.kind === "send" || state.kind === "stop";
  // Unavailable without a reason there is nothing to read: the button leaves the Tab order.
  const focusable = !(state.kind === "unavailable" && state.reason === null);

  return (
    <Tooltip disabled={tip === null}>
      {/* The trigger is a wrapper: a disabled button does not report the pointer. */}
      <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
        <Button
          size="icon"
          className="rounded-full"
          aria-label={label}
          disabled={!pressable}
          focusableWhenDisabled={focusable}
          onClick={state.kind === "stop" ? onStop : onSend}
        >
          {state.kind === "stopping" || sendingSlow ? (
            <Spinner />
          ) : state.kind === "stop" ? (
            <Square className="fill-current" />
          ) : (
            <ArrowUp />
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {tip}
        {key === undefined ? null : <Kbd>{key}</Kbd>}
      </TooltipContent>
    </Tooltip>
  );
}
