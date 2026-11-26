// The input area: notices and send errors above, an attached context shelf, and an elevated InputGroup card.

import { Alert, AlertAction, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Button } from "@sokami/ui-desktop/components/button";
import { InputGroup, InputGroupAddon, InputGroupTextarea } from "@sokami/ui-desktop/components/input-group";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { CircleAlert, X } from "lucide-react";
import { type ClipboardEvent, type DragEvent, type KeyboardEvent, useEffect, useRef } from "react";
import { type ComposerProps, INPUT_MAX_LENGTH } from "../entries.ts";
import { contentReady, runningTurn, sendState, waitsForReply } from "../send-state.ts";
import { shouldSendOnKeyDown } from "../settings.ts";
import { placeKey } from "../view-store.ts";
import { SendButton } from "./send-button.tsx";

/** Keeps its place in the tree between the new-session view and a session: only `target`, `layout` and `header` change. */
export function Composer(props: ComposerProps) {
  const { target, layout, header, t } = props;
  const key = placeKey(target);
  const place = props.useStore((state) => state.places[key]);
  const focusRequests = props.useStore((state) => state.focusRequests);
  const connected = props.useConnection((connection) => connection.state === "connected");
  const running = props.useCurrent((current) => runningTurn(target, current));
  const ready = props.useCurrent((current) => contentReady(target, current));
  const modelsStatus = props.useModels((models) => models.status);
  const selection = props.useSelection(target);
  const [stopKey] = props.useStopCommand((command) => command.keys);
  const sendKey = props.useSendKey() ?? "enter";
  const textarea = useRef<HTMLTextAreaElement>(null);
  // An input method has unconfirmed input. Read in handlers only; nothing is drawn from it.
  const composing = useRef(false);

  const input = { place, connected, running, contentReady: ready, modelsStatus, selection };
  const state = sendState(input);
  const text = place?.text ?? "";
  const error = place?.error ?? null;

  // Focus is the browser's: taken on entering a place and whenever `composer.focus` asks, the caret at the end.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the place and the request count are what trigger it.
  useEffect(() => {
    const element = textarea.current;
    if (element === null) return;
    element.focus();
    element.setSelectionRange(element.value.length, element.value.length);
  }, [key, focusRequests]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    // While composing, Enter and Esc are the input method's. Some input methods mark the key that confirms
    // a candidate only with the key code, so both are checked.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (!shouldSendOnKeyDown(event, sendKey)) return;
    // The configured submit shortcut never inserts a line break, whether or not anything can be sent.
    event.preventDefault();
    // Holding the key down sends once.
    if (!event.repeat) props.onSend();
  };
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const pasted = event.clipboardData.getData("text/plain");
    if (pasted === "" && event.clipboardData.files.length > 0) {
      event.preventDefault();
      toast(t("composer.input.noFiles"));
      return;
    }
    const element = event.currentTarget;
    const kept = element.value.length - (element.selectionEnd - element.selectionStart);
    // The text area cuts what does not fit; the user is told that it did.
    if (kept + pasted.length > INPUT_MAX_LENGTH) toast(t("composer.input.tooLong"));
  };
  const hasFiles = (event: DragEvent<HTMLTextAreaElement>): boolean => event.dataTransfer.types.includes("Files");
  // A press of the button hands the focus to the text area: with nothing left to send, or with the turn
  // stopped, the button becomes unavailable at once, and a disabled button cannot keep the focus.
  const fromButton = (run: () => void) => (): void => {
    run();
    textarea.current?.focus();
  };

  return (
    <div className="flex flex-col">
      <div className="flex flex-col gap-2 not-empty:mb-2.5">
        {props.renderSlot("composer.notice", { target, focusInput: () => textarea.current?.focus() })}
        {error === null ? null : (
          <Alert variant="destructive">
            <CircleAlert aria-hidden="true" />
            <AlertDescription className="flex flex-col items-start gap-1">
              <span>{t(error.message)}</span>
              {error.details === null ? null : <Details className="w-full" text={error.details} />}
            </AlertDescription>
            <AlertAction>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("composer.error.dismiss")}
                      onClick={() => props.onDismissError(target)}
                    />
                  }
                >
                  <X />
                </TooltipTrigger>
                <TooltipContent>{t("composer.error.dismiss")}</TooltipContent>
              </Tooltip>
            </AlertAction>
          </Alert>
        )}
      </div>

      {/* Two-layer dock: optional stepped context shelf resting flush atop the elevated InputGroup card. */}
      <div className="flex flex-col">
        <div className="mx-4 flex flex-wrap items-center gap-1 rounded-t-xl border border-b-0 border-border/80 bg-muted/45 px-2.5 py-1.5 text-xs text-muted-foreground empty:hidden">
          {header}
          {props.renderSlot("composer.header", { target })}
        </div>

        <InputGroup
          className={cn(
            "relative z-10 h-auto flex-col items-stretch rounded-2xl border-border/90 bg-card shadow-sm transition-colors",
            "focus-within:border-foreground/25 has-[[data-slot=input-group-control]:focus-visible]:border-foreground/25 has-[[data-slot=input-group-control]:focus-visible]:ring-0",
          )}
        >
          <InputGroupTextarea
            ref={textarea}
            value={text}
            maxLength={INPUT_MAX_LENGTH}
            // Read-only only while its send is under way.
            readOnly={place?.sending === true}
            spellCheck={false}
            rows={1}
            placeholder={t("composer.input.placeholder")}
            aria-label={t("composer.input.label")}
            className={cn(
              "max-h-[min(300px,38vh)] w-full px-3.5 pt-3 pb-1 text-prose md:text-prose",
              layout === "hero" ? "min-h-[40px]" : "min-h-[32px]",
            )}
            onChange={(event) => props.onChange(target, event.target.value, composing.current)}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={(event) => {
              composing.current = false;
              // The confirmed text is a draft from here on: the debounce starts now.
              props.onChange(target, event.currentTarget.value, false);
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onDragOver={(event) => {
              // Lets the drop arrive here instead of the window navigating to the file.
              if (hasFiles(event)) event.preventDefault();
            }}
            onDrop={(event) => {
              if (!hasFiles(event)) return;
              event.preventDefault();
              toast(t("composer.input.noFiles"));
            }}
            onBlur={() => props.onBlur(target)}
          />
          <InputGroupAddon align="block-end" className="w-full items-center gap-1 px-2.5 pt-1 pb-2.5 font-normal">
            <div className="flex min-w-0 items-center gap-0.5">{props.renderSlot("composer.controls", { target })}</div>
            <span className="min-w-0 flex-1 truncate px-1.5 text-xs text-muted-foreground">
              {waitsForReply(input) ? t("composer.send.waitForReply") : null}
            </span>
            <SendButton
              state={state}
              sendKey={sendKey}
              stopKey={stopKey}
              t={t}
              onSend={fromButton(props.onSend)}
              onStop={fromButton(props.onStop)}
            />
          </InputGroupAddon>
        </InputGroup>
      </div>
    </div>
  );
}
