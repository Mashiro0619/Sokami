// The input area: notices, pending Steer/Queue strip, floating `@` mention popover, attachments bar, context shelf, and elevated InputGroup card.

import type { UserAttachment } from "@sokami/host-sessions/protocol";
import { Alert, AlertAction, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Button } from "@sokami/ui-desktop/components/button";
import { InputGroup, InputGroupAddon, InputGroupTextarea } from "@sokami/ui-desktop/components/input-group";
import { Popover, PopoverContent } from "@sokami/ui-desktop/components/popover";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Details } from "@sokami/ui-desktop/composed/details";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { readTextPages } from "@sokami/ui-desktop/lib/text-pages";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { CircleAlert, CornerDownLeft, ListPlus, Plus, Upload, X } from "lucide-react";
import {
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { type ComposerProps, INPUT_MAX_LENGTH, MAX_ATTACHMENTS_PER_PLACE } from "../entries.ts";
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
import { type ComposerQuote, composedLength, type SlashCommandItem } from "../types.ts";
import { placeKey } from "../view-store.ts";
import { AttachmentsBar } from "./attachments-bar.tsx";
import { type MentionCandidate, MentionPopover, type MentionResults } from "./mention-popover.tsx";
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
  const hasExternalExecutor = props.useSessions(
    (list) => target.kind === "session" && list.find((s) => s.id === target.sessionId)?.executor != null,
  );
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
  const dockRef = useRef<HTMLDivElement>(null);
  const dragDepthRef = useRef(0);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const composing = useRef(false);
  const latestKeyRef = useRef(key);
  latestKeyRef.current = key;
  const mentionListId = useId();
  const slashListId = useId();

  const [activeMention, setActiveMention] = useState<ActiveMention | null>(null);
  const [dirPrefix, setDirPrefix] = useState<string | null>(null);
  const [mentionRetry, retryMentions] = useState(0);
  const previousRetry = useRef(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissedSpan, setDismissedSpan] = useState<string | null>(null);

  const [activeSlash, setActiveSlash] = useState<ActiveSlash | null>(null);
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const [dismissedSlashSpan, setDismissedSlashSpan] = useState<string | null>(null);

  const hasImageAttachments = attachments.some((item) => item.kind === "image");
  const imagesUnsupported =
    !hasExternalExecutor && hasImageAttachments && selection.state === "ok" && !selection.model.input.includes("image");

  const length = composedLength(quotes, place?.text ?? "");
  const overBudget = length > INPUT_MAX_LENGTH;
  const input = {
    overBudget,
    place,
    connected,
    running,
    contentReady: ready,
    modelsStatus,
    selection,
    attachmentsCount: attachments.length,
    quotesCount: quotes.length,
    hasImageAttachments,
    hasExternalExecutor,
  };
  const state = sendState(input);
  const enqueueable = target.kind === "session" && canEnqueue(input);
  const text = place?.text ?? "";
  const error = place?.error ?? null;
  const inputBlocked = place?.sending === true;

  const mentionSpanKey = activeMention === null ? null : `${activeMention.start}:${activeMention.query}`;
  const mentionOpen = activeMention !== null && mentionSpanKey !== dismissedSpan;
  const slashSpanKey = activeSlash === null ? null : `${activeSlash.start}:${activeSlash.query}`;
  const slashOpen = !mentionOpen && activeSlash !== null && slashSpanKey !== dismissedSlashSpan;

  // Reset mention and slash popover state when switching places.
  // biome-ignore lint/correctness/useExhaustiveDependencies: switching place resets active popovers.
  useEffect(() => {
    setActiveMention(null);
    setDirPrefix(null);
    setDismissedSpan(null);
    setActiveSlash(null);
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

  // Hide the previous selection synchronously, including before the next debounce and across A → B → A.
  const workspace = props.useSessions((list) =>
    target.kind === "session" ? list.find((session) => session.id === target.sessionId)?.worktree?.id : undefined,
  );
  const mentionRequest = useMemo(
    () => (mentionOpen ? { target, workspace, connected, mentionSpanKey, dirPrefix, mentionRetry } : null),
    [target, workspace, connected, mentionOpen, mentionSpanKey, dirPrefix, mentionRetry],
  );
  const [mentions, setMentions] = useState<(MentionResults & { request: typeof mentionRequest }) | null>(null);
  const currentMentions = mentions?.request === mentionRequest ? mentions : null;
  const candidates = currentMentions?.candidates ?? [];
  const loadingMentions = mentionOpen && !currentMentions;
  const mentionQuery = activeMention?.query ?? "";
  useEffect(() => {
    if (!mentionRequest) return;
    const controller = new AbortController();
    const { signal } = controller;
    const publish = (results: MentionResults) => {
      if (signal.aborted) return;
      setMentions({ ...results, request: mentionRequest });
      setActiveIndex((index) => (index < results.candidates.length ? index : 0));
    };
    setActiveIndex(0);
    const timer = setTimeout(() => {
      const refresh = previousRetry.current !== mentionRequest.mentionRetry;
      previousRetry.current = mentionRequest.mentionRetry;
      void props
        .onQueryMentions({
          target: mentionRequest.target,
          query: mentionQuery,
          signal,
          refresh,
          preview: publish,
          ...(mentionRequest.dirPrefix === null ? {} : { dirPrefix: mentionRequest.dirPrefix }),
        })
        .then(publish, () => publish({ candidates: [], failed: true, partial: undefined, truncated: false }));
    }, 25);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [mentionRequest, mentionQuery, props.onQueryMentions]);

  const slashQuery = activeSlash?.query ?? "";
  const slashRequest = useMemo(
    () => (slashOpen ? { target, slashQuery, slashSpanKey } : null),
    [target, slashOpen, slashQuery, slashSpanKey],
  );
  const [slashReply, setSlashReply] = useState<{
    request: typeof slashRequest;
    items: readonly SlashCommandItem[];
    error: string | null;
  } | null>(null);
  const currentSlash = slashReply?.request === slashRequest ? slashReply : null;
  const slashItems = currentSlash?.items ?? [];
  const loadingSlash = slashOpen && !currentSlash;
  const slashError = currentSlash?.error ?? null;
  useEffect(() => {
    if (!slashRequest) return;
    let disposed = false;
    const timer = setTimeout(() => {
      void props.onQuerySlash({ target: slashRequest.target, query: slashRequest.slashQuery }).then(
        (items) => {
          if (disposed) return;
          setSlashReply({ request: slashRequest, items, error: null });
          setSlashActiveIndex(0);
        },
        (error) => {
          if (!disposed)
            setSlashReply({
              request: slashRequest,
              items: [],
              error: error instanceof Error ? error.message : String(error),
            });
        },
      );
    }, 30);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [slashRequest, props.onQuerySlash]);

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
      // Set the return target before dispatch. Modal commands own focus once they open.
      textarea.current?.focus();
      void item.run({ target });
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
      if (event.key === "Tab" && !event.shiftKey && loadingMentions) {
        event.preventDefault();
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
      if (event.key === "Tab" && !event.shiftKey && candidates.length > 0) {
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
        if (loadingMentions || (!candidates.length && (currentMentions?.failed || currentMentions?.partial))) {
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
        ((event.key === "Tab" && !event.shiftKey) ||
          (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey)) &&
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
    if (
      place?.sending !== true &&
      event.key === "Backspace" &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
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
    if (!event.repeat) {
      if (state.kind === "unavailable" && state.reason !== null) {
        if (text.trim() !== "" || attachments.length > 0 || quotes.length > 0) {
          const canConfigureModel =
            props.onOpenModelSettings !== undefined &&
            (state.reason === "composer.send.noModel" || state.reason === "composer.send.modelMissing");
          toast.warning(t(state.reason), {
            id: "composer-send-unavailable",
            ...(canConfigureModel && props.onOpenModelSettings !== undefined
              ? {
                  action: {
                    label: t("composer.send.configureModel"),
                    onClick: props.onOpenModelSettings,
                  },
                }
              : {}),
          });
        }
        return;
      }
      props.onSend(target);
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (event.clipboardData.files.length > 0) {
      event.preventDefault();
      if (!connected) toast.warning(t("composer.send.disconnected"));
      else if (!inputBlocked) {
        void props.onAttachFiles(target, Array.from(event.clipboardData.files));
      }
      return;
    }
    const pasted = event.clipboardData.getData("text/plain");
    if (pasted !== "") {
      const lineCount = pasted.split(/\r?\n/).length;
      if (pasted.length >= largePasteChars || lineCount >= largePasteLines) {
        if (!connected) {
          toast.warning(t("composer.attach.offlinePaste"));
        } else if (attachments.length + (place?.staging?.length ?? 0) >= MAX_ATTACHMENTS_PER_PLACE) {
          toast.warning(t("composer.attach.maxReached", { max: MAX_ATTACHMENTS_PER_PLACE }));
        } else {
          event.preventDefault();
          if (!inputBlocked) void props.onPasteLargeText(target, pasted);
          return;
        }
      }
    }
    const element = event.currentTarget;
    const kept = element.value.length - (element.selectionEnd - element.selectionStart);
    if (kept + pasted.length > INPUT_MAX_LENGTH) toast(t("composer.input.tooLong"));
  };

  const hasFiles = (event: DragEvent<HTMLElement>): boolean => event.dataTransfer.types.includes("Files");
  const fromButton = (run: () => void) => (): void => {
    run();
    textarea.current?.focus();
  };
  const activeListboxId = mentionOpen ? mentionListId : slashOpen ? slashListId : undefined;
  const activeOptionId =
    mentionOpen && candidates.length > 0
      ? `${mentionListId}-opt-${activeIndex}`
      : slashOpen && slashItems.length > 0
        ? `${slashListId}-opt-${slashActiveIndex}`
        : undefined;

  return (
    <div data-composer-session-id={target.kind === "session" ? target.sessionId : undefined} className="flex flex-col">
      <div className="flex flex-col gap-2 not-empty:mb-2.5">
        {props.renderSlot("composer.notice", { target, focusInput: () => textarea.current?.focus() })}
        {target.kind === "session" ? (
          <QueueBar
            key={target.sessionId}
            sessionId={target.sessionId}
            messages={sessionQueue}
            connected={connected}
            running={running !== null}
            t={t}
            onUpdate={props.onUpdateQueued}
            onRemove={props.onRemoveQueued}
            onRestore={props.onRestoreQueued}
            onPromote={props.onPromoteQueued}
          />
        ) : null}
        {place?.conflict && (
          <Alert>
            <AlertDescription className="flex min-w-0 flex-col items-start gap-2">
              <span>{t("composer.draft.conflict")}</span>
              <div className="max-h-24 w-full overflow-auto whitespace-pre-wrap break-words select-text">
                {place.conflict.quotes?.map((q) => (
                  <div key={q.id}>{q.markdown}</div>
                ))}
                {place.conflict.text ||
                  (!place.conflict.quotes?.length && !place.conflict.attachments?.length
                    ? t("composer.draft.empty")
                    : "")}
                {place.conflict.attachments?.map((a) => (
                  <div key={a.resourceId}>{a.filename ?? a.mimeType}</div>
                ))}
              </div>
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" size="sm" onClick={() => props.onResolveDraft(target, "remote")}>
                  {t("composer.draft.remote")}
                </Button>
                <Button variant="outline" size="sm" onClick={() => props.onResolveDraft(target, "local")}>
                  {t("composer.draft.local")}
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        )}
        {error === null ? null : (
          <Alert variant="destructive">
            <CircleAlert aria-hidden="true" />
            <AlertDescription className="flex flex-col items-start gap-1">
              <span>{t(error.message, error.params)}</span>
              {error.details === null ? null : <Details className="w-full" text={error.details} />}
            </AlertDescription>
            <AlertAction>
              <IconActionButton
                tooltip={t("composer.error.dismiss")}
                size="icon-xs"
                onClick={() => props.onDismissError(target)}
              >
                <X />
              </IconActionButton>
            </AlertAction>
          </Alert>
        )}
      </div>

      {/* Two-layer dock with official shadcn Portal Popover anchored above the entire dock (including composer-header). */}
      <div ref={dockRef} className="relative flex flex-col">
        <Popover
          open={mentionOpen || slashOpen}
          onOpenChange={(nextOpen, details) => {
            if (nextOpen) return;
            const rawEvent = details.event as { keyCode?: number; isComposing?: boolean } | undefined;
            if (details.reason === "escape-key" && (rawEvent?.isComposing === true || rawEvent?.keyCode === 229)) {
              details.cancel();
              details.allowPropagation();
              return;
            }
            if (details.reason === "escape-key" || details.reason === "outside-press") {
              if (mentionOpen) {
                setDismissedSpan(mentionSpanKey);
                setDirPrefix(null);
              }
              if (slashOpen) {
                setDismissedSlashSpan(slashSpanKey);
              }
              return;
            }
            details.cancel();
          }}
        >
          <PopoverContent
            anchor={dockRef}
            side="top"
            align="start"
            sideOffset={6}
            initialFocus={false}
            finalFocus={false}
            className="w-(--anchor-width) gap-0 overflow-hidden rounded-xl p-0"
          >
            {mentionOpen ? (
              <MentionPopover
                listboxId={mentionListId}
                candidates={candidates}
                activeIndex={activeIndex}
                dirPrefix={dirPrefix}
                loading={loadingMentions}
                failed={currentMentions?.failed ?? false}
                partial={currentMentions?.partial}
                truncated={currentMentions?.truncated ?? false}
                onRetry={() => retryMentions((count) => count + 1)}
                t={t}
                onHover={setActiveIndex}
                onSelect={applyCandidate}
                onDrillDir={drillIntoDir}
              />
            ) : slashOpen ? (
              <SlashPopover
                listboxId={slashListId}
                items={slashItems}
                activeIndex={slashActiveIndex}
                loading={loadingSlash}
                error={slashError}
                t={t}
                onHover={setSlashActiveIndex}
                onSelect={applySlashItem}
              />
            ) : null}
          </PopoverContent>
        </Popover>

        <div
          data-slot="composer-header"
          className="mx-4.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 overflow-hidden rounded-t-xl border border-b-0 border-foreground/8 bg-secondary/55 px-3 py-1.5 text-xs text-muted-foreground empty:hidden dark:border-foreground/9 dark:bg-muted/40"
        >
          {header !== undefined && header !== null && header !== false ? (
            <div className="flex flex-wrap items-center gap-1">{header}</div>
          ) : null}
          {props.renderSlot("composer.header", { target, layout })}
        </div>

        <InputGroup
          surface="card"
          onDragEnter={(event) => {
            if (!hasFiles(event) || inputBlocked) return;
            event.preventDefault();
            dragDepthRef.current += 1;
            setDraggingFiles(true);
          }}
          onDragOver={(event) => {
            if (!hasFiles(event) || inputBlocked) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
          }}
          onDragLeave={(event) => {
            if (!hasFiles(event)) return;
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
            if (dragDepthRef.current === 0) setDraggingFiles(false);
          }}
          onDrop={(event) => {
            dragDepthRef.current = 0;
            setDraggingFiles(false);
            if (!hasFiles(event)) return;
            event.preventDefault();
            if (inputBlocked) return;
            const files = Array.from(event.dataTransfer.files);
            if (!connected) toast.warning(t("composer.send.disconnected"));
            else if (files.length > 0) void props.onAttachFiles(target, files);
          }}
          className={cn(
            "relative z-10 h-auto flex-col items-stretch rounded-2xl border-foreground/10 shadow-sm transition-[color,background-color,border-color,box-shadow] duration-150 has-[[data-slot=input-group-control]:focus-visible]:border-foreground/20 has-[[data-slot=input-group-control]:focus-visible]:ring-0 has-[[data-slot=input-group-control]:focus-visible]:shadow-md dark:border-foreground/10 dark:has-[[data-slot=input-group-control]:focus-visible]:border-foreground/22",
            draggingFiles && "border-ring/70 ring-2 ring-ring/35",
          )}
        >
          {draggingFiles ? (
            <div className="pointer-events-none absolute inset-1 z-20 flex items-center justify-center gap-1.5 rounded-[calc(var(--radius-2xl)-4px)] border border-dashed border-ring/60 bg-accent/70 text-xs font-normal text-accent-foreground backdrop-blur-[2px]">
              <Upload className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{t("composer.attach.dropHint")}</span>
            </div>
          ) : null}
          <QuotesBar
            quotes={quotes}
            t={t}
            onRemove={(quoteId) => props.onRemoveQuote(target, quoteId)}
            onClearAll={() => props.onClearQuotes(target)}
          />
          {(quotes.length > 0 || length >= INPUT_MAX_LENGTH * 0.9) && (
            <div
              className={cn(
                "flex flex-wrap items-center gap-x-2 px-3 text-xs tabular-nums",
                overBudget ? "text-destructive" : "text-muted-foreground",
              )}
            >
              <span>{t("composer.input.budget", { used: length, max: INPUT_MAX_LENGTH })}</span>
              {overBudget && (
                <>
                  <span role="alert">{t("composer.input.overBudget")}</span>
                  {quotes.length > 0 && (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={
                        !connected ||
                        inputBlocked ||
                        !!place?.staging?.length ||
                        attachments.length >= MAX_ATTACHMENTS_PER_PLACE
                      }
                      onClick={() => void props.onAttachQuotes(target)}
                    >
                      {t("composer.input.attachQuotes")}
                    </Button>
                  )}
                </>
              )}
            </div>
          )}
          <AttachmentsBar
            staging={place?.staging ?? []}
            attachments={attachments}
            thumbnails={thumbnails}
            imagesUnsupported={imagesUnsupported}
            t={t}
            onRemove={(resourceId) => props.onRemoveAttachment(target, resourceId)}
            onExpandPaste={async (att) => {
              if (att.sizeBytes > INPUT_MAX_LENGTH * 3) {
                toast(t("composer.attach.pasteTooLong"));
                return;
              }
              const raw = (await readTextPages(att, props.onReadResourceText))?.text;
              if (raw === undefined) {
                toast.error(t("composer.attach.pasteLoadFailed"));
                return;
              }
              const fresh = props.getFreshDraft?.(target) ?? {
                text,
                sending: place?.sending === true,
                attachments,
              };
              if (fresh.sending || !fresh.attachments.some((item) => item.resourceId === att.resourceId)) {
                return;
              }
              const joined =
                fresh.text === "" ? raw : `${fresh.text.endsWith("\n") ? fresh.text : `${fresh.text}\n`}${raw}`;
              if (joined.length > INPUT_MAX_LENGTH) {
                toast(t("composer.attach.pasteTooLong"));
                return;
              }
              props.onChange(target, joined, false);
              props.onRemoveAttachment(target, att.resourceId);
              requestAnimationFrame(() => {
                if (latestKeyRef.current !== key) return;
                const box = textarea.current;
                if (box === null) return;
                box.focus();
                box.setSelectionRange(joined.length, joined.length);
              });
            }}
            onReadResourceText={props.onReadResourceText}
          />
          <div
            role="none"
            className="w-full cursor-text pt-2.5"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) {
                event.preventDefault();
                textarea.current?.focus();
              }
            }}
          >
            <InputGroupTextarea
              ref={textarea}
              value={text}
              maxLength={INPUT_MAX_LENGTH}
              readOnly={place?.sending === true}
              spellCheck={false}
              rows={1}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={mentionOpen || slashOpen}
              aria-controls={activeListboxId}
              aria-activedescendant={activeOptionId}
              placeholder={t("composer.input.placeholder")}
              aria-label={t("composer.input.label")}
              className={cn(
                "max-h-[min(240px,28dvh)] w-full px-3.5 pt-0.5 pb-1 text-prose md:text-prose",
                layout === "hero" ? "min-h-[36px]" : "min-h-[28px]",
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
              onBlur={() => {
                setActiveMention(null);
                setDirPrefix(null);
                setActiveSlash(null);
                props.onBlur(target);
              }}
            />
          </div>
          <InputGroupAddon
            align="block-end"
            className="w-full flex-wrap items-end justify-between gap-1.5 px-2.5 pt-1 pb-2.5 font-normal"
          >
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
              <IconActionButton
                tooltip={t("composer.attach.button")}
                variant="ghost"
                size="icon-sm"
                className="rounded-full text-muted-foreground hover:bg-secondary/85 hover:text-foreground dark:hover:bg-secondary/70"
                disabled={inputBlocked || !connected}
                onClick={() => void props.onPickFiles(target)}
              >
                <Plus className="size-4" />
              </IconActionButton>
              {props.renderSlot("composer.controls", { target })}
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              {enqueueable ? (
                <IconActionButton
                  tooltip={midTurnSendMode === "steer" ? t("composer.queue.sendSteer") : t("composer.queue.sendQueue")}
                  size="icon-sm"
                  variant="secondary"
                  className="rounded-full"
                  onClick={fromButton(() => props.onEnqueue(target))}
                >
                  {midTurnSendMode === "steer" ? (
                    <CornerDownLeft className="size-3.5" />
                  ) : (
                    <ListPlus className="size-3.5" />
                  )}
                </IconActionButton>
              ) : null}
              <SendButton
                state={state}
                sendKey={sendKey}
                stopKey={stopKey}
                t={t}
                onSend={fromButton(() => props.onSend(target))}
                onStop={fromButton(() => props.onStop(target))}
              />
            </div>
          </InputGroupAddon>
        </InputGroup>
      </div>
    </div>
  );
}
