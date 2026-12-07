// The send button: sends, stops, or says why it can do neither. One button that keeps its size and place.

import type { Translate } from "@sokami/desktop-i18n";
import { Button } from "@sokami/ui-desktop/components/button";
import { Kbd, KbdGroup } from "@sokami/ui-desktop/components/kbd";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { ArrowUp, Square } from "lucide-react";
import type { SendState } from "../send-state.ts";
import { type SendKeyMode, sendKeyLabel } from "../settings.ts";

export interface SendButtonProps {
  state: SendState;
  /** Configured send shortcut (`Enter` or `Ctrl+Enter`). */
  sendKey: SendKeyMode;
  /** The key binding of `composer.stop`; `undefined` when it has none. */
  stopKey: string | undefined;
  t: Translate;
  onSend(): void;
  onStop(): void;
}

/** The same elements in every state: a change of state never mounts the button anew, so it keeps the focus. */
export function SendButton({ state, sendKey, stopKey, t, onSend, onStop }: SendButtonProps) {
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
  const key = state.kind === "send" ? sendKeyLabel(sendKey) : state.kind === "stop" ? stopKey : undefined;
  const pressable = state.kind === "send" || state.kind === "stop";
  // Unavailable without a reason there is nothing to read: the button leaves the Tab order.
  const focusable = !(state.kind === "unavailable" && state.reason === null);

  return (
    <Tooltip disabled={tip === null}>
      {/* The trigger is a wrapper: a disabled button does not report the pointer. */}
      <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
        <Button
          size="icon"
          className="rounded-full disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100 data-disabled:bg-muted data-disabled:text-muted-foreground data-disabled:opacity-100"
          aria-label={label}
          disabled={!pressable}
          focusableWhenDisabled={focusable}
          onClick={state.kind === "stop" ? onStop : onSend}
        >
          {state.kind === "stopping" || sendingSlow ? (
            <Spinner />
          ) : state.kind === "stop" ? (
            <Square className="size-3 fill-current" />
          ) : (
            <ArrowUp />
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {tip}
        {key === undefined ? null : (
          <KbdGroup>
            {key.split("+").map((part) => (
              <Kbd key={part}>{part}</Kbd>
            ))}
          </KbdGroup>
        )}
      </TooltipContent>
    </Tooltip>
  );
}
