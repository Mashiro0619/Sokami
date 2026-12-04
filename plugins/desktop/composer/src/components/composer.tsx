// The input area: notices, pending Steer/Queue strip, floating `@` mention popover, attachments bar, context shelf, and elevated InputGroup card.

import type { UserAttachment } from "@sokami/host-sessions/protocol";
import { Alert, AlertAction, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Button } from "@sokami/ui-desktop/components/button";
import { InputGroup, InputGroupAddon, InputGroupTextarea } from "@sokami/ui-desktop/components/input-group";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ArrowUp, CircleAlert, Paperclip, X } from "lucide-react";
import { type ClipboardEvent, type DragEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";
import { type ComposerProps, INPUT_MAX_LENGTH } from "../entries.ts";
import {
  type ActiveMention,
  applyMentionReplacement,
  detectMentionAtCursor,
  findSessionMentionBeforeCursor,
  formatExternalMention,
  formatPathMention,
  formatSessionMention,
} from "../mention.ts";
import { canEnqueue, contentReady, runningTurn, sendState } from "../send-state.ts";
import { DEFAULT_LARGE_PASTE_CHARS, DEFAULT_LARGE_PASTE_LINES, shouldSendOnKeyDown } from "../settings.ts";
import { type ActiveSlash, applySlashReplacement, detectSlashAtCursor } from "../slash.ts";
import type { ComposerQuote, SlashCommandItem } from "../types.ts";
import { placeKey } from "../view-store.ts";
import { AttachmentsBar } from "./attachments-bar.tsx";
import { type MentionCandidate, MentionPopover } from "./mention-popover.tsx";
import { QueueBar } from "./queue-bar.tsx";
import { QuotesBar } from "./quotes-bar.tsx";
import { SendButton } from "./send-button.tsx";
import { SlashPopover } from "./slash-popover.tsx";

const EMPTY_QUEUE: readonly never[] = [];
const EMPTY_ATTACHMENTS: readonly UserAttachment[] = [];
const EMPTY_QUOTES: readonly ComposerQuote[] = [];

/** Keeps its place in the tree between the new-session view and a session: only `target`, `layout` and `header` change. */
export function Composer(props: ComposerProps) {
  const { target, layout, header, t } = props;
  const key = placeKey(target);
  const place = props.useStore((state) => state.places[key]);
  const attachments = props.useStore((state) => state.attachmentsByPlace[key] ?? EMPTY_ATTACHMENTS);
  const quotes = props.useStore((state) => state.quotesByPlace[key] ?? EMPTY_QUOTES);
  const thumbnails = props.useStore((state) => state.thumbnails);
  const focusRequests = props.useStore((state) => state.focusRequests);
  const midTurnSendMode = props.useMidTurnSendMode() ?? "steer";
  const sessionQueue = props.useStore((state) =>
    target.kind === "session" ? (state.queues[target.sessionId] ?? EMPTY_QUEUE) : EMPTY_QUEUE,
  );
  const connected = props.useConnection((connection) => connection.state === "connected");
  const paneView = props.usePanes((panes) => {
    if (target.kind !== "session") return null;
    if (panes.primary.view?.sessionId === target.sessionId) return panes.primary.view;
    if (panes.secondary?.view?.sessionId === target.sessionId) return panes.secondary.view;
    if (panes.aside?.view?.sessionId === target.sessionId) return panes.aside.view;
    return null;
  });
  const isActive = props.active ?? true;
  const running = runningTurn(target, { view: paneView });
  const ready = contentReady(target, { view: paneView });
  const modelsStatus = props.useModels((models) => models.status);
  const selection = props.useSelection(target);
  const [stopKey] = props.useStopCommand((command) => command.keys);
  const sendKey = props.useSendKey() ?? "enter";
  const largePasteChars = props.useLargePasteChars() ?? DEFAULT_LARGE_PASTE_CHARS;
  const largePasteLines = props.useLargePasteLines() ?? DEFAULT_LARGE_PASTE_LINES;
  const textarea = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);

  const [activeMention, setActiveMention] = useState<ActiveMention | null>(null);
  const [dirPrefix, setDirPrefix] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<readonly MentionCandidate[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [loadingMentions, setLoadingMentions] = useState(false);
  const [dismissedSpan, setDismissedSpan] = useState<string | null>(null);
  const querySeq = useRef(0);

  const [activeSlash, setActiveSlash] = useState<ActiveSlash | null>(null);
  const [slashItems, setSlashItems] = useState<readonly SlashCommandItem[]>([]);
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const [loadingSlash, setLoadingSlash] = useState(false);
  const [dismissedSlashSpan, setDismissedSlashSpan] = useState<string | null>(null);
  const slashSeq = useRef(0);

  const hasImageAttachments = attachments.some((item) => item.kind === "image");
  const imagesUnsupported = hasImageAttachments && selection.state === "ok" && !selection.model.input.includes("image");

  const input = {
    place,
    connected,
    running,
    contentReady: ready,
    modelsStatus,
    selection,
    attachmentsCount: attachments.length,
    quotesCount: quotes.length,
    hasImageAttachments,
  };
  const state = sendState(input);
  const enqueueable = target.kind === "session" && canEnqueue(input);
  const text = place?.text ?? "";
  const error = place?.error ?? null;
  const inputBlocked = !connected || place?.sending === true;

  const mentionSpanKey = activeMention === null ? null : `${activeMention.start}:${activeMention.query}`;
  const mentionOpen = activeMention !== null && mentionSpanKey !== dismissedSpan;
  const slashSpanKey = activeSlash === null ? null : `${activeSlash.start}:${activeSlash.query}`;
  const slashOpen = !mentionOpen && activeSlash !== null && slashSpanKey !== dismissedSlashSpan;

  // Reset mention and slash popover state when switching places.
  // biome-ignore lint/correctness/useExhaustiveDependencies: switching place resets active popovers.
  useEffect(() => {
    setActiveMention(null);
    setDirPrefix(null);
    setCandidates([]);
    setDismissedSpan(null);
    setActiveSlash(null);
    setSlashItems([]);
    setDismissedSlashSpan(null);
  }, [key]);

  const prevKeyRef = useRef<string | null>(null);
  const prevFocusSeqRef = useRef<number>(focusRequests);
  // Only focus this pane's textarea when this pane is active AND either its place changed or an explicit focus request arrived.
  useEffect(() => {
    const keyChanged = prevKeyRef.current !== key;
    const focusRequested = prevFocusSeqRef.current !== focusRequests;
    prevKeyRef.current = key;
    prevFocusSeqRef.current = focusRequests;
    if (!isActive || (!keyChanged && !focusRequested)) return;
    const element = textarea.current;
    if (element === null) return;
    element.focus();
    element.setSelectionRange(element.value.length, element.value.length);
  }, [key, focusRequests, isActive]);

  // Fetch fuzzy `@` mention candidates when an active mention is open.
  const mentionQuery = activeMention?.query ?? "";
  useEffect(() => {
    if (!mentionOpen) return;
    const seq = ++querySeq.current;
    setLoadingMentions(true);
    const timer = setTimeout(() => {
      void props
        .onQueryMentions({
          target,
          query: mentionQuery,
          ...(dirPrefix === null ? {} : { dirPrefix }),
        })
        .then((next) => {
          if (querySeq.current !== seq) return;
          setCandidates(next);
          setActiveIndex(0);
          setLoadingMentions(false);
        })
        .catch(() => {
          if (querySeq.current !== seq) return;
          setCandidates([]);
          setLoadingMentions(false);
        });
    }, 50);
    return () => clearTimeout(timer);
  }, [mentionOpen, mentionQuery, dirPrefix, target, props.onQueryMentions]);

  // Fetch unified `/` slash items when slash popover is open.
  const slashQuery = activeSlash?.query ?? "";
  useEffect(() => {
    if (!slashOpen) return;
    const seq = ++slashSeq.current;
    setLoadingSlash(true);
    const timer = setTimeout(() => {
      void props
        .onQuerySlash({ target, query: slashQuery })
        .then((next) => {
          if (slashSeq.current !== seq) return;
          setSlashItems(next);
          setSlashActiveIndex(0);
          setLoadingSlash(false);
        })
        .catch(() => {
          if (slashSeq.current !== seq) return;
          setSlashItems([]);
          setLoadingSlash(false);
        });
    }, 30);
    return () => clearTimeout(timer);
  }, [slashOpen, slashQuery, target, props.onQuerySlash]);

  const syncMention = (nextText: string, cursor: number): void => {
    if (composing.current) return;
    const detected = detectMentionAtCursor(nextText, cursor);
    if (detected !== null) {
      setActiveMention(detected);
      if (dismissedSpan !== `${detected.start}:${detected.query}`) {
        setDismissedSpan(null);
      }
      setActiveSlash(null);
      setDismissedSlashSpan(null);
      return;
    }
    setActiveMention(null);
    setDirPrefix(null);
    setDismissedSpan(null);

    const detectedSlash = detectSlashAtCursor(nextText, cursor);
    if (detectedSlash === null) {
      setActiveSlash(null);
      setDismissedSlashSpan(null);
      return;
    }
    setActiveSlash(detectedSlash);
    if (dismissedSlashSpan !== `${detectedSlash.start}:${detectedSlash.query}`) {
      setDismissedSlashSpan(null);
    }
  };

  const applySlashItem = (item: SlashCommandItem): void => {
    if (activeSlash === null) return;
    setActiveSlash(null);
    setDismissedSlashSpan(null);
    if (item.run !== undefined) {
      const { text: cleared } = applySlashReplacement(text, activeSlash, "");
      props.onChange(target, cleared.trimStart(), false);
      void item.run({ target });
      requestAnimationFrame(() => textarea.current?.focus());
      return;
    }
    const replacement = item.insertText ?? `/${item.name} `;
    const { text: nextText, cursor } = applySlashReplacement(text, activeSlash, replacement);
    props.onChange(target, nextText, false);
    requestAnimationFrame(() => {
      const el = textarea.current;
      if (el === null) return;
      el.focus();
      el.setSelectionRange(cursor, cursor);
    });
  };

  const applyCandidate = (candidate: MentionCandidate): void => {
    if (activeMention === null) return;
    const replacement =
      candidate.kind === "session"
        ? formatSessionMention(candidate.entry.id, candidate.entry.title)
        : candidate.kind === "external"
          ? formatExternalMention(candidate.entry.token)
          : formatPathMention(candidate.entry.path, candidate.kind === "dir");
    const { text: nextText, cursor } = applyMentionReplacement(text, activeMention, replacement);
    props.onChange(target, nextText, false);
    setActiveMention(null);
    setDirPrefix(null);
    setDismissedSpan(null);
    requestAnimationFrame(() => {
      const el = textarea.current;
      if (el === null) return;
      el.focus();
      el.setSelectionRange(cursor, cursor);
    });
  };

  const drillIntoDir = (dirPath: string): void => {
    if (activeMention === null) return;
    const prefixToken = activeMention.quoted ? `@"` : "@";
    const { text: nextText, cursor } = applyMentionReplacement(text, activeMention, prefixToken);
    props.onChange(target, nextText, false);
    setDirPrefix(dirPath);
    setActiveMention({
      start: activeMention.start,
      end: cursor,
      query: "",
      quoted: activeMention.quoted,
    });
    setActiveIndex(0);
    requestAnimationFrame(() => {
      const el = textarea.current;
      if (el === null) return;
      el.focus();
      el.setSelectionRange(cursor, cursor);
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (mentionOpen) {
      if (event.key === "Escape") {
        // Consume Escape BEFORE global `composer.stop` can fire!
        event.preventDefault();
        event.stopPropagation();
        setDismissedSpan(mentionSpanKey);
        setDirPrefix(null);
        return;
      }
      if (event.key === "ArrowDown" && candidates.length > 0) {
        event.preventDefault();
        setActiveIndex((idx) => (idx + 1) % candidates.length);
        return;
      }
      if (event.key === "ArrowUp" && candidates.length > 0) {
        event.preventDefault();
        setActiveIndex((idx) => (idx - 1 + candidates.length) % candidates.length);
        return;
      }
      if (event.key === "Tab" && candidates.length > 0) {
        event.preventDefault();
        const chosen = candidates[activeIndex] ?? candidates[0];
        if (chosen !== undefined) {
          if (chosen.kind === "dir") {
            drillIntoDir(chosen.entry.path);
          } else {
            applyCandidate(chosen);
          }
        }
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
        if (loadingMentions) {
          // Do not accidentally send raw `@foo` while mention candidates are still loading!
          event.preventDefault();
          return;
        }
        if (candidates.length > 0) {
          event.preventDefault();
          const chosen = candidates[activeIndex] ?? candidates[0];
          if (chosen !== undefined) applyCandidate(chosen);
          return;
        }
      }
      if (event.key === "Backspace" && dirPrefix !== null && activeMention?.query === "") {
        event.preventDefault();
        const slash = dirPrefix.lastIndexOf("/");
        setDirPrefix(slash === -1 ? null : dirPrefix.slice(0, slash));
        return;
      }
    }
    if (slashOpen) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setDismissedSlashSpan(slashSpanKey);
        return;
      }
      if (event.key === "ArrowDown" && slashItems.length > 0) {
        event.preventDefault();
        setSlashActiveIndex((idx) => (idx + 1) % slashItems.length);
        return;
      }
      if (event.key === "ArrowUp" && slashItems.length > 0) {
        event.preventDefault();
        setSlashActiveIndex((idx) => (idx - 1 + slashItems.length) % slashItems.length);
        return;
      }
      if (
        (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey)) &&
        (loadingSlash || slashItems.length > 0)
      ) {
        event.preventDefault();
        if (!loadingSlash) {
          const chosen = slashItems[slashActiveIndex] ?? slashItems[0];
          if (chosen !== undefined) applySlashItem(chosen);
        }
        return;
      }
    }
    if (event.key === "Backspace" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      const el = event.currentTarget;
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;
      if (start === end) {
        const tokenSpan = findSessionMentionBeforeCursor(text, start);
        if (tokenSpan !== null) {
          event.preventDefault();
          const nextText = text.slice(0, tokenSpan.start) + text.slice(tokenSpan.end);
          props.onChange(target, nextText, false);
          syncMention(nextText, tokenSpan.start);
          requestAnimationFrame(() => {
            const box = textarea.current;
            if (box === null) return;
            box.setSelectionRange(tokenSpan.start, tokenSpan.start);
          });
          return;
        }
      }
    }
    if (!shouldSendOnKeyDown(event, sendKey)) return;
    event.preventDefault();
    if (!event.repeat) props.onSend(target);
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (event.clipboardData.files.length > 0) {
      event.preventDefault();
      if (!inputBlocked) {
        void props.onAttachFiles(target, Array.from(event.clipboardData.files));
      }
      return;
    }
    const pasted = event.clipboardData.getData("text/plain");
    if (pasted !== "") {
      const lineCount = pasted.split(/\r?\n/).length;
      if (pasted.length >= largePasteChars || lineCount >= largePasteLines) {
        event.preventDefault();
        if (!inputBlocked) {
          void props.onPasteLargeText(target, pasted);
        }
        return;
      }
    }
    const element = event.currentTarget;
    const kept = element.value.length - (element.selectionEnd - element.selectionStart);
    if (kept + pasted.length > INPUT_MAX_LENGTH) toast(t("composer.input.tooLong"));
  };

  const hasFiles = (event: DragEvent<HTMLTextAreaElement>): boolean => event.dataTransfer.types.includes("Files");
  const fromButton = (run: () => void) => (): void => {
    run();
    textarea.current?.focus();
  };

  return (
    <div data-composer-session-id={target.kind === "session" ? target.sessionId : undefined} className="flex flex-col">
      <div className="flex flex-col gap-2 not-empty:mb-2.5">
        {props.renderSlot("composer.notice", { target, focusInput: () => textarea.current?.focus() })}
        {target.kind === "session" && sessionQueue.length > 0 ? (
          <QueueBar
            sessionId={target.sessionId}
            messages={sessionQueue}
            connected={connected}
            running={running !== null}
            t={t}
            onUpdate={props.onUpdateQueued}
            onRemove={props.onRemoveQueued}
            onPromote={props.onPromoteQueued}
          />
        ) : null}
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

      {/* Two-layer dock with floating MentionPopover anchored cleanly above the input card (zero layout jump). */}
      <div className="relative flex flex-col">
        {mentionOpen ? (
          <div className="absolute right-0 bottom-full left-0 z-30 mb-1.5">
            <MentionPopover
              candidates={candidates}
              activeIndex={activeIndex}
              dirPrefix={dirPrefix}
              loading={loadingMentions}
              t={t}
              onHover={setActiveIndex}
              onSelect={applyCandidate}
              onDrillDir={drillIntoDir}
            />
          </div>
        ) : slashOpen ? (
          <div className="absolute right-0 bottom-full left-0 z-30 mb-1.5">
            <SlashPopover
              items={slashItems}
              activeIndex={slashActiveIndex}
              loading={loadingSlash}
              t={t}
              onHover={setSlashActiveIndex}
              onSelect={applySlashItem}
            />
          </div>
        ) : null}

        <div
          data-slot="composer-header"
          className="mx-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 overflow-hidden rounded-t-xl border border-b-0 border-border/80 bg-muted/45 px-2.5 py-1.5 text-xs text-muted-foreground empty:hidden"
        >
          {header !== undefined && header !== null && header !== false ? (
            <div className="flex flex-wrap items-center gap-1">{header}</div>
          ) : null}
          {props.renderSlot("composer.header", { target, layout })}
        </div>

        <InputGroup className="relative z-10 h-auto flex-col items-stretch rounded-2xl border-border/90 bg-card! shadow-sm transition-colors">
          <QuotesBar
            quotes={quotes}
            t={t}
            onRemove={(quoteId) => props.onRemoveQuote(target, quoteId)}
            onClearAll={() => props.onClearQuotes(target)}
          />
          <AttachmentsBar
            attachments={attachments}
            thumbnails={thumbnails}
            imagesUnsupported={imagesUnsupported}
            t={t}
            onRemove={(resourceId) => props.onRemoveAttachment(target, resourceId)}
            onExpandPaste={async (att) => {
              const raw = att.inlineText ?? (await props.onReadResourceText(att.resourceId));
              if (raw === null) {
                toast(t("composer.attach.pasteLoadFailed"));
                return;
              }
              const joined = text === "" ? raw : `${text.endsWith("\n") ? text : `${text}\n`}${raw}`;
              if (joined.length > INPUT_MAX_LENGTH) {
                toast(t("composer.input.tooLong"));
                return;
              }
              props.onChange(target, joined, false);
              props.onRemoveAttachment(target, att.resourceId);
              requestAnimationFrame(() => {
                const box = textarea.current;
                if (box === null) return;
                box.focus();
                box.setSelectionRange(joined.length, joined.length);
              });
            }}
            onReadResourceText={props.onReadResourceText}
          />
          <InputGroupTextarea
            ref={textarea}
            value={text}
            maxLength={INPUT_MAX_LENGTH}
            readOnly={place?.sending === true}
            spellCheck={false}
            rows={1}
            placeholder={t("composer.input.placeholder")}
            aria-label={t("composer.input.label")}
            className={cn(
              "max-h-[min(300px,38vh)] w-full px-3.5 pt-3 pb-1 text-prose md:text-prose",
              layout === "hero" ? "min-h-[40px]" : "min-h-[32px]",
            )}
            onChange={(event) => {
              const value = event.target.value;
              const cursor = event.target.selectionStart ?? value.length;
              props.onChange(target, value, composing.current);
              syncMention(value, cursor);
            }}
            onClick={(event) => {
              syncMention(event.currentTarget.value, event.currentTarget.selectionStart ?? 0);
            }}
            onKeyUp={(event) => {
              if (
                event.key === "ArrowLeft" ||
                event.key === "ArrowRight" ||
                event.key === "Home" ||
                event.key === "End"
              ) {
                syncMention(event.currentTarget.value, event.currentTarget.selectionStart ?? 0);
              }
            }}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={(event) => {
              composing.current = false;
              const value = event.currentTarget.value;
              props.onChange(target, value, false);
              syncMention(value, event.currentTarget.selectionStart ?? value.length);
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onDragOver={(event) => {
              if (hasFiles(event)) event.preventDefault();
            }}
            onDrop={(event) => {
              if (!hasFiles(event)) return;
              event.preventDefault();
              if (inputBlocked) return;
              const files = Array.from(event.dataTransfer.files);
              if (files.length > 0) void props.onAttachFiles(target, files);
            }}
            onBlur={() => {
              setActiveMention(null);
              setDirPrefix(null);
              setActiveSlash(null);
              props.onBlur(target);
            }}
          />
          <InputGroupAddon align="block-end" className="w-full items-center gap-1 px-2.5 pt-1 pb-2.5 font-normal">
            <div className="flex min-w-0 items-center gap-0.5">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="text-muted-foreground hover:text-foreground"
                      disabled={inputBlocked}
                      aria-label={t("composer.attach.button")}
                      onClick={() => void props.onPickFiles(target)}
                    />
                  }
                >
                  <Paperclip className="size-3.5" />
                </TooltipTrigger>
                <TooltipContent>{t("composer.attach.button")}</TooltipContent>
              </Tooltip>
              {props.renderSlot("composer.controls", { target })}
            </div>
            <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5 px-1">
              {enqueueable ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="icon"
                        variant="secondary"
                        className="rounded-full"
                        aria-label={
                          midTurnSendMode === "steer" ? t("composer.queue.sendSteer") : t("composer.queue.sendQueue")
                        }
                        onClick={fromButton(() => props.onEnqueue(target))}
                      />
                    }
                  >
                    <ArrowUp className="size-4" />
                  </TooltipTrigger>
                  <TooltipContent>
                    {midTurnSendMode === "steer" ? t("composer.queue.sendSteer") : t("composer.queue.sendQueue")}
                  </TooltipContent>
                </Tooltip>
              ) : null}
            </div>
            <SendButton
              state={state}
              sendKey={sendKey}
              stopKey={stopKey}
              t={t}
              onSend={fromButton(() => props.onSend(target))}
              onStop={fromButton(() => props.onStop(target))}
            />
          </InputGroupAddon>
        </InputGroup>
      </div>
    </div>
  );
}
