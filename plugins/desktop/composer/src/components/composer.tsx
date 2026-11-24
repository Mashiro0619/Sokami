// The input area: the notices and its own error above, the text area, and the control row with the send button.

import { Alert, AlertAction, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Button } from "@sokami/ui-desktop/components/button";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { CircleAlert, X } from "lucide-react";
import { type ClipboardEvent, type DragEvent, type KeyboardEvent, useEffect, useRef } from "react";
import { type ComposerProps, INPUT_MAX_LENGTH } from "../entries.ts";
import { contentReady, runningTurn, sendState, waitsForReply } from "../send-state.ts";
import { placeKey } from "../view-store.ts";
import { SendButton } from "./send-button.tsx";

/** Keeps its place in the tree between the new-session view and a session: only `target` and `layout` change. */
export function Composer(props: ComposerProps) {
  const { target, layout, t } = props;
  const key = placeKey(target);
  const place = props.useStore((state) => state.places[key]);
  const focusRequests = props.useStore((state) => state.focusRequests);
  const connected = props.useConnection((connection) => connection.state === "connected");
  const running = props.useCurrent((current) => runningTurn(target, current));
  const ready = props.useCurrent((current) => contentReady(target, current));
  const modelsStatus = props.useModels((models) => models.status);
  const selection = props.useSelection(target);
  const [stopKey] = props.useStopCommand((command) => command.keys);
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
    if (event.key !== "Enter") return;
    // With Ctrl, Alt or the Windows key the key is left to the command system; with Shift it is a new line.
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    // Enter never inserts a line break, whether or not anything can be sent.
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
      <div className="flex flex-col gap-2 not-empty:mb-2">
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
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a pointer shortcut into the text area; the keyboard reaches it with Tab or Ctrl+L. */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: same reason. */}
      <div
        className="cursor-text rounded-2xl border border-border bg-card p-3 focus-within:border-foreground/20"
        onClick={(event) => {
          // Only the blank parts of the container: the controls keep their own clicks.
          if (event.target === event.currentTarget) textarea.current?.focus();
        }}
      >
        <Textarea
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
            "max-h-[min(312px,40vh)] resize-none rounded-none border-0 bg-transparent p-0 text-prose shadow-none",
            "focus-visible:border-0 focus-visible:ring-0 md:text-prose",
            layout === "hero" ? "min-h-[78px]" : "min-h-[26px]",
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
        <div className="mt-2 flex h-8 items-center gap-1">
          {/* Its own width first: the controls that can shorten their text give way before this is cut. */}
          <span className="min-w-0 flex-auto truncate text-xs text-muted-foreground">
            {waitsForReply(input) ? t("composer.send.waitForReply") : null}
          </span>
          {props.renderSlot("composer.controls", { target })}
          <SendButton
            state={state}
            stopKey={stopKey}
            t={t}
            onSend={fromButton(props.onSend)}
            onStop={fromButton(props.onStop)}
          />
        </div>
      </div>
    </div>
  );
}
