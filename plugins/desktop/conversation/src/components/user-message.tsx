// A user message: shadcn Message + Bubble on the right, official Attachment strip & Portal image lightbox,
// expandable paste preview via CodeBlock, folded after twelve lines, with its time, "copy" and "rewrite and resend".

import type { ResourceId } from "@sokami/contracts";
import type { UserAttachment } from "@sokami/host-sessions/protocol";
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from "@sokami/ui-desktop/components/attachment";
import { Bubble, BubbleContent } from "@sokami/ui-desktop/components/bubble";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  Carousel,
  type CarouselApi,
  CarouselContent,
  CarouselItem,
  CarouselNext,
  CarouselPrevious,
} from "@sokami/ui-desktop/components/carousel";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockFooter,
} from "@sokami/ui-desktop/components/code-block";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@sokami/ui-desktop/components/context-menu";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@sokami/ui-desktop/components/dialog";
import { InputGroup, InputGroupAddon, InputGroupTextarea } from "@sokami/ui-desktop/components/input-group";
import { Message, MessageContent, MessageFooter } from "@sokami/ui-desktop/components/message";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { useTextPreview } from "@sokami/ui-desktop/hooks/use-text-preview";
import { primaryEnter, shortcutLabel } from "@sokami/ui-desktop/lib/keyboard";
import { readTextPages } from "@sokami/ui-desktop/lib/text-pages";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ClipboardPaste, FileText, ImageIcon, Pencil, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { INPUT_MAX_LENGTH, type UserItemProps } from "../entries.ts";
import type { ShownError } from "../errors.ts";
import { rewriteAction } from "../turn-view.ts";
import { CopyButton } from "./copy-button.tsx";
import { observeTextSize, whenNearViewport } from "./row-observers.ts";
import { useTurnPin } from "./row-pin.ts";
import { useStayInPlace } from "./stay-in-place.ts";

/** Twelve lines of the bubble's 26px line height. */
const FOLDED_HEIGHT = 312;

function UserImageThumbnail({
  attachment,
  recheckLabel,
  onReadImageDataUrl,
  onOpenLightbox,
  altFallback,
}: {
  attachment: UserAttachment;
  recheckLabel: string | undefined;
  onReadImageDataUrl(resourceId: ResourceId, maxDimension?: number): Promise<string | null>;
  onOpenLightbox(resourceId: ResourceId, label: string): void;
  altFallback: string;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const target = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = target.current;
    if (!node || recheckLabel !== undefined) return;
    let active = true;
    const release = whenNearViewport(node, () => {
      void onReadImageDataUrl(attachment.resourceId, 240).then((url) => {
        if (active && url !== null) setSrc(url);
      });
    });
    return () => {
      active = false;
      release();
    };
  }, [attachment.resourceId, onReadImageDataUrl, recheckLabel]);

  const label = attachment.filename ?? altFallback;
  return (
    <Attachment ref={target} orientation="vertical" size="default" className="w-20">
      <AttachmentMedia variant={src !== null ? "image" : "icon"}>
        {src !== null ? <img src={src} alt={label} /> : <ImageIcon />}
      </AttachmentMedia>
      {recheckLabel !== undefined ? <span className="text-center text-xs">{recheckLabel}</span> : null}
      <AttachmentTrigger
        aria-label={recheckLabel ? `${recheckLabel} ${label}` : label}
        onClick={() => onOpenLightbox(attachment.resourceId, label)}
      />
    </Attachment>
  );
}

function PastePreview({
  attachment,
  t,
  onReadResourceText,
  onCopy,
  retryLabel,
  onRetry,
}: Pick<UserItemProps, "t" | "onReadResourceText" | "onCopy"> & {
  attachment: UserAttachment;
  retryLabel: string;
  onRetry(): void;
}) {
  const [copyingPaste, setCopyingPaste] = useState(false);
  const preview = useTextPreview(attachment, onReadResourceText, 32 * 1024);
  const copyPaste = async (): Promise<boolean> => {
    if (copyingPaste || typeof preview !== "object") return false;
    if (preview.shownBytes === preview.totalBytes) return onCopy(preview.text);
    setCopyingPaste(true);
    try {
      const full = await readTextPages(attachment, onReadResourceText);
      if (!full) {
        toast.error(t("conversation.user.pasteLoadFailed"));
        return false;
      }
      return await onCopy(full.text);
    } finally {
      setCopyingPaste(false);
    }
  };

  return (
    <CodeBlock size="sm" variant={preview === "error" ? "destructive" : "default"} className="max-w-lg text-left">
      {typeof preview === "object" ? (
        <>
          {preview.text !== "" ? (
            <CodeBlockActions>
              <CodeBlockCopyButton
                value={preview.text}
                disabled={copyingPaste}
                disabledLabel={t("conversation.user.pasteLoading")}
                copyLabel={t("conversation.user.copyPaste")}
                copiedLabel={t("conversation.status.copied")}
                onCopyText={copyPaste}
              />
            </CodeBlockActions>
          ) : null}
          <CodeBlockContent wrap className="max-h-56">
            {preview.text}
          </CodeBlockContent>
          {preview.shownBytes < preview.totalBytes ? (
            <CodeBlockFooter className="border-t border-border/60 text-xs text-muted-foreground">
              {t("conversation.user.pasteTruncated", { shown: preview.shownBytes, total: preview.totalBytes })}
            </CodeBlockFooter>
          ) : null}
        </>
      ) : preview === "error" ? (
        <div className="flex flex-wrap items-center gap-2 px-2.5 py-2 text-xs">
          <span role="alert" className="text-destructive">
            {t("conversation.user.pasteLoadFailed")}
          </span>
          <Button type="button" variant="outline" size="xs" onClick={onRetry}>
            {retryLabel}
          </Button>
        </div>
      ) : (
        <div className="flex items-center gap-1.5 px-2.5 py-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>{t("conversation.user.pasteLoading")}</span>
        </div>
      )}
    </CodeBlock>
  );
}

/** Plain text: line breaks and spaces are kept, nothing is rendered as Markdown. */
export function UserMessage({
  sessionId,
  item,
  turn,
  t,
  useStore,
  useConnection,
  useSessions,
  useEditMessageMode,
  actions,
  formatRelativeTime,
  onCopy,
  onEdit,
  onRewrite,
  onReadImageDataUrl,
  onReadResourceText,
}: UserItemProps) {
  const open = useStore((state) => state.sessions[sessionId]?.userMessages.includes(item.id) ?? false);
  const fork = useStore((state) => state.sessions[sessionId]?.fork ?? null);
  const connected = useConnection((connection) => connection.state === "connected");
  const sessionRunning = useSessions((list) => list.find((s) => s.id === sessionId)?.lastTurn?.status === "running");
  const editMessageMode = useEditMessageMode() ?? "in_place";
  const rewrite = rewriteAction(fork, turn.id, connected);
  // A request that answers at once shows no progress.
  const rewriteSlow = useLasting(rewrite.pending);
  // Whether the text is longer than what a folded bubble shows. Measured: it depends on the width.
  const [long, setLong] = useState(false);
  const [selection, setSelection] = useState("");
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [editAttachments, setEditAttachments] = useState<readonly UserAttachment[]>([]);
  const [editSubmitting, setEditSubmitting] = useState(false);
  const [editError, setEditError] = useState<ShownError | null>(null);
  const editSlow = useLasting(editSubmitting);
  const [lightbox, setLightbox] = useState<{
    resourceId: ResourceId;
    label: string;
    openSeq: number;
  } | null>(null);
  useTurnPin(turn.id, editing || lightbox !== null || editSubmitting);
  const lightboxSeqRef = useRef(0);
  const [expandedPasteId, setExpandedPasteId] = useState<ResourceId | null>(null);
  const [pasteAttempt, setPasteAttempt] = useState(0);
  const text = useRef<HTMLDivElement>(null);
  const editTextarea = useRef<HTMLTextAreaElement>(null);
  const place = useStayInPlace<HTMLButtonElement>(open);

  useLayoutEffect(() => {
    if (editing) return;
    const element = text.current;
    if (element === null) return;
    const measure = (): void => setLong(element.scrollHeight > FOLDED_HEIGHT);
    measure();
    return observeTextSize(element, measure);
  }, [editing]);

  useEffect(() => {
    if (!editing) return;
    const element = editTextarea.current;
    if (element === null) return;
    element.focus();
    element.setSelectionRange(element.value.length, element.value.length);
  }, [editing]);

  const attachments = item.type === "userMessage" ? (item.attachments ?? []) : [];
  const expandedPaste =
    expandedPasteId === null
      ? undefined
      : attachments.find((a) => a.resourceId === expandedPasteId && a.kind === "paste");
  if (item.type !== "userMessage") return null;
  const editLabel = t("conversation.user.edit");
  const rewriteLabel = t("conversation.user.rewrite");
  const canEditInPlace = !turn.superseded && turn.executor === undefined;
  const inlineEditDisabled = !connected || sessionRunning || rewrite.pending;
  const primaryUsesInPlace = (editMessageMode === "in_place" || item.delivery === "steer") && canEditInPlace;
  const primaryActionLabel = primaryUsesInPlace ? editLabel : rewriteLabel;
  const primaryActionDisabled = primaryUsesInPlace ? inlineEditDisabled : rewrite.disabled || item.delivery === "steer";

  const startInlineEdit = (): void => {
    if (!canEditInPlace || inlineEditDisabled) return;
    setEditDraft(item.text);
    setEditAttachments(attachments);
    setEditError(null);
    setEditing(true);
  };

  const cancelInlineEdit = (): void => {
    if (editSubmitting) return;
    setEditing(false);
    setEditError(null);
  };

  const normalizedDraft = editDraft.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();
  const canSubmitEdit =
    connected && !sessionRunning && !editSubmitting && (normalizedDraft !== "" || editAttachments.length > 0);
  const attachmentsChanged =
    editAttachments.length !== attachments.length ||
    editAttachments.some((att, idx) => att.resourceId !== attachments[idx]?.resourceId);

  const submitInlineEdit = async (): Promise<void> => {
    if (!canSubmitEdit) return;
    setEditSubmitting(true);
    setEditError(null);
    const outcome = await onEdit(
      sessionId,
      turn.id,
      item.id,
      normalizedDraft,
      attachmentsChanged ? editAttachments : undefined,
    );
    setEditSubmitting(false);
    if (outcome === null) {
      setEditing(false);
      return;
    }
    if (outcome !== "disconnected") {
      setEditError(outcome);
    }
  };

  const contextMenuContent = (
    <ContextMenuContent className="w-auto min-w-44">
      {selection === "" ? null : (
        <ContextMenuItem onClick={() => void onCopy(selection)}>{t("conversation.user.copySelection")}</ContextMenuItem>
      )}
      {item.text !== "" ? (
        <ContextMenuItem onClick={() => void onCopy(item.text)}>{t("conversation.user.copyMessage")}</ContextMenuItem>
      ) : null}
      {primaryUsesInPlace ? (
        <>
          <ContextMenuItem disabled={inlineEditDisabled} onClick={startInlineEdit}>
            {editLabel}
          </ContextMenuItem>
          {item.delivery === "steer" ? null : (
            <ContextMenuItem disabled={rewrite.disabled} onClick={() => onRewrite(sessionId, turn.id)}>
              {rewriteLabel}
            </ContextMenuItem>
          )}
        </>
      ) : (
        <>
          {item.delivery === "steer" ? null : (
            <ContextMenuItem disabled={rewrite.disabled} onClick={() => onRewrite(sessionId, turn.id)}>
              {rewriteLabel}
            </ContextMenuItem>
          )}
          {canEditInPlace ? (
            <ContextMenuItem disabled={inlineEditDisabled} onClick={startInlineEdit}>
              {editLabel}
            </ContextMenuItem>
          ) : null}
        </>
      )}
    </ContextMenuContent>
  );

  const unavailable = item.missingResourceIds;
  const recheck = t("conversation.user.recheck");
  const pasteLabel = (att: UserAttachment) => {
    const name = t("conversation.user.attachmentPaste", { count: att.lineCount ?? 0 });
    return unavailable?.includes(att.resourceId) && expandedPasteId !== att.resourceId
      ? t("conversation.user.recheckAttachment", { name })
      : name;
  };
  const attachmentStrip =
    attachments.length > 0 && !editing ? (
      <div className="mb-1.5 flex max-w-[85%] flex-col items-end gap-2">
        <div className="flex flex-wrap justify-end gap-2">
          {attachments.map((att) =>
            att.kind === "image" ? (
              <UserImageThumbnail
                key={att.resourceId}
                attachment={att}
                recheckLabel={unavailable?.includes(att.resourceId) ? recheck : undefined}
                onReadImageDataUrl={onReadImageDataUrl}
                altFallback={t("conversation.user.imageAlt")}
                onOpenLightbox={(resourceId, label) => {
                  lightboxSeqRef.current += 1;
                  setLightbox({ resourceId, label, openSeq: lightboxSeqRef.current });
                }}
              />
            ) : att.kind === "paste" ? (
              <Attachment key={att.resourceId} size="xs" className="min-w-0">
                <AttachmentMedia>
                  <ClipboardPaste />
                </AttachmentMedia>
                <AttachmentContent>
                  <AttachmentTitle>{pasteLabel(att)}</AttachmentTitle>
                </AttachmentContent>
                <AttachmentTrigger
                  aria-expanded={expandedPasteId === att.resourceId}
                  aria-label={pasteLabel(att)}
                  onClick={() => setExpandedPasteId(expandedPasteId === att.resourceId ? null : att.resourceId)}
                />
              </Attachment>
            ) : (
              <Attachment key={att.resourceId} size="xs" className="max-w-56 min-w-0">
                <AttachmentMedia>
                  <FileText />
                </AttachmentMedia>
                <AttachmentContent>
                  <AttachmentTitle>{att.filename ?? att.resourceId}</AttachmentTitle>
                </AttachmentContent>
              </Attachment>
            ),
          )}
        </div>
        {unavailable?.length ? (
          <span className="max-w-full text-right text-xs text-muted-foreground wrap-anywhere">
            {t("conversation.history.unavailableNames", {
              names: unavailable.map((id) => attachments.find((a) => a.resourceId === id)?.filename ?? id).join(", "),
            })}
          </span>
        ) : null}
        {expandedPaste ? (
          <PastePreview
            key={`${expandedPaste.resourceId}:${pasteAttempt}`}
            attachment={expandedPaste}
            t={t}
            onReadResourceText={onReadResourceText}
            onCopy={onCopy}
            retryLabel={
              unavailable?.includes(expandedPaste.resourceId) ? recheck : t("conversation.transcript.retryLoad")
            }
            onRetry={() => setPasteAttempt((attempt) => attempt + 1)}
          />
        ) : null}
      </div>
    ) : null;

  return (
    <Message align="end" className="group/user">
      <MessageContent className="relative items-end">
        {attachmentStrip !== null && item.text === "" ? (
          <ContextMenu
            onOpenChange={(next) => {
              if (next) setSelection("");
            }}
          >
            <ContextMenuTrigger render={<div className="flex w-full justify-end" />}>
              {attachmentStrip}
            </ContextMenuTrigger>
            {contextMenuContent}
          </ContextMenu>
        ) : (
          attachmentStrip
        )}

        {editing ? (
          <InputGroup surface="card" className="h-auto w-full max-w-[85%] flex-col items-stretch rounded-2xl shadow-xs">
            {editAttachments.length > 0 ? (
              <InputGroupAddon align="block-start" className="flex-wrap gap-1.5 pb-1">
                {editAttachments.map((att) => (
                  <Attachment key={att.resourceId} size="xs" className="max-w-52 min-w-0">
                    <AttachmentMedia>
                      {att.kind === "image" ? <ImageIcon /> : att.kind === "paste" ? <ClipboardPaste /> : <FileText />}
                    </AttachmentMedia>
                    <AttachmentContent>
                      <AttachmentTitle>
                        {att.kind === "paste"
                          ? t("conversation.user.attachmentPaste", { count: att.lineCount ?? 0 })
                          : (att.filename ?? (att.kind === "image" ? t("conversation.user.imageAlt") : att.resourceId))}
                      </AttachmentTitle>
                    </AttachmentContent>
                    <AttachmentActions>
                      <AttachmentAction
                        aria-label={t("conversation.user.attachmentRemove")}
                        disabled={editSubmitting}
                        onClick={() =>
                          setEditAttachments((prev) => prev.filter((itemAtt) => itemAtt.resourceId !== att.resourceId))
                        }
                      >
                        <X />
                      </AttachmentAction>
                    </AttachmentActions>
                  </Attachment>
                ))}
              </InputGroupAddon>
            ) : null}
            <InputGroupTextarea
              ref={editTextarea}
              value={editDraft}
              maxLength={INPUT_MAX_LENGTH}
              readOnly={editSubmitting}
              spellCheck={false}
              placeholder={t("conversation.user.editPlaceholder")}
              aria-label={t("conversation.user.editLabel")}
              className="min-h-18 max-h-72 px-3 py-2.5 text-prose md:text-prose"
              onChange={(event) => setEditDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  cancelInlineEdit();
                  return;
                }
                if (primaryEnter(event)) {
                  event.preventDefault();
                  if (!event.repeat) void submitInlineEdit();
                }
              }}
            />
            <InputGroupAddon align="block-end" className="flex-col items-stretch gap-2 pt-0">
              <p className="text-xs font-normal text-muted-foreground">
                {t(item.delivery === "steer" ? "conversation.user.editSteerHint" : "conversation.user.editForkHint")}
              </p>
              {editError !== null ? (
                <div className="flex flex-col items-start font-normal">
                  <RowError className="mt-0">{t(editError.message, editError.params)}</RowError>
                  {editError.details === null ? null : <Details className="mt-1" text={editError.details} />}
                </div>
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-normal text-muted-foreground">
                  {shortcutLabel(t("conversation.user.editShortcutHint"))}
                </span>
                <div className="flex items-center gap-1.5">
                  <Button type="button" variant="ghost" size="xs" disabled={editSubmitting} onClick={cancelInlineEdit}>
                    {t("conversation.user.editCancel")}
                  </Button>
                  <Button type="button" size="xs" disabled={!canSubmitEdit} onClick={() => void submitInlineEdit()}>
                    {editSlow ? <Spinner className="size-3" /> : null}
                    {editSlow ? t("conversation.user.editSaving") : t("conversation.user.editSave")}
                  </Button>
                </div>
              </div>
            </InputGroupAddon>
          </InputGroup>
        ) : item.text !== "" || attachments.length === 0 ? (
          <ContextMenu
            onOpenChange={(next) => {
              // What is selected inside the bubble when the menu opens is what "copy selection" copies.
              if (!next) return;
              const selected = window.getSelection();
              const inside =
                selected !== null && text.current?.contains(selected.anchorNode) === true ? selected.toString() : "";
              setSelection(inside);
            }}
          >
            <ContextMenuTrigger render={<Bubble variant="secondary" align="end" />}>
              <BubbleContent
                tabIndex={0}
                className="outline-none select-text focus-visible:ring-2 focus-visible:ring-ring/25"
              >
                <div
                  ref={text}
                  className={cn(
                    "text-prose wrap-anywhere whitespace-pre-wrap",
                    long &&
                      !open &&
                      "max-h-[312px] overflow-hidden [mask-image:linear-gradient(to_bottom,black_calc(100%-36px),transparent)]",
                  )}
                >
                  {item.text}
                </div>
                {long ? (
                  <Button
                    ref={place.ref}
                    variant="link"
                    size="xs"
                    className="mt-1 -ml-2"
                    aria-expanded={open}
                    onClick={() => {
                      place.mark();
                      actions.setUserMessageOpen(sessionId, item.id, !open);
                    }}
                  >
                    {open ? t("conversation.user.collapse") : t("conversation.user.expand")}
                  </Button>
                ) : null}
              </BubbleContent>
            </ContextMenuTrigger>
            {contextMenuContent}
          </ContextMenu>
        ) : null}

        {/* Portal-backed image lightbox with official shadcn Carousel when multiple images are attached. */}
        <ImageLightboxDialog
          lightbox={lightbox}
          images={attachments.filter((att) => att.kind === "image")}
          unavailable={unavailable}
          onReadImageDataUrl={onReadImageDataUrl}
          onClose={() => setLightbox(null)}
          fallbackAlt={t("conversation.user.imageAlt")}
          closeLabel={t("conversation.user.lightboxClose")}
          prevLabel={t("conversation.user.lightboxPrev")}
          nextLabel={t("conversation.user.lightboxNext")}
          failedLabel={t("conversation.user.lightboxFailed")}
          retryLabel={(id) => (unavailable?.includes(id) ? recheck : t("conversation.transcript.retryLoad"))}
        />

        {rewrite.error === null ? null : (
          <div className="flex max-w-[80%] flex-col items-end">
            <RowError className="mt-0">{t(rewrite.error.message)}</RowError>
            {rewrite.error.details === null ? null : <Details className="mt-1" text={rewrite.error.details} />}
          </div>
        )}
        {/* Laid over the gap below the bubble, so that showing it moves nothing. It stays while its request runs. */}
        {editing ? null : (
          <MessageFooter
            className={cn(
              "absolute top-full right-0 z-10 mt-0.5 h-6 gap-0.5 px-0.5 text-xs font-normal text-muted-foreground transition-opacity pointer-coarse:static",
              !rewrite.pending &&
                "pointer-events-none opacity-0 group-focus-within/user:pointer-events-auto group-focus-within/user:opacity-100 group-hover/user:pointer-events-auto group-hover/user:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
            )}
          >
            <time className="mr-1" dateTime={new Date(item.startedAt).toISOString()}>
              {formatRelativeTime(item.startedAt)}
            </time>
            {item.text !== "" ? (
              <CopyButton
                label={t("conversation.user.copy")}
                copiedLabel={t("conversation.status.copied")}
                variant="icon"
                onCopy={() => onCopy(item.text)}
              />
            ) : null}
            <Tooltip>
              <TooltipTrigger render={<span className="inline-flex" />}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="rounded-full text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
                  aria-label={primaryActionLabel}
                  disabled={primaryActionDisabled}
                  // The focus stays on the button while its request runs.
                  focusableWhenDisabled={rewrite.pending}
                  onClick={() => {
                    if (primaryUsesInPlace) startInlineEdit();
                    else onRewrite(sessionId, turn.id);
                  }}
                >
                  {!primaryUsesInPlace && rewriteSlow ? <Spinner className="size-3.5" /> : <Pencil />}
                </Button>
              </TooltipTrigger>
              <TooltipContent>{primaryActionLabel}</TooltipContent>
            </Tooltip>
          </MessageFooter>
        )}
      </MessageContent>
    </Message>
  );
}

function LightboxSlideImage({
  resourceId,
  label,
  active,
  single = false,
  onReadImageDataUrl,
  failedLabel,
  retryLabel,
}: {
  readonly resourceId: ResourceId;
  readonly label: string;
  readonly active: boolean;
  readonly single?: boolean;
  readonly onReadImageDataUrl: (resourceId: ResourceId, maxDimension?: number) => Promise<string | null>;
  readonly failedLabel: string;
  readonly retryLabel: string;
}) {
  const [activated, setActivated] = useState(active);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ status: "idle" | "loading" | "ready" | "error"; src: string | null }>({
    status: active ? "loading" : "idle",
    src: null,
  });

  useEffect(() => {
    if (active && !activated) setActivated(true);
  }, [active, activated]);

  useEffect(() => {
    if (!activated || attempt < 0) return;
    let alive = true;
    setState({ status: "loading", src: null });
    void onReadImageDataUrl(resourceId)
      .then((url) => {
        if (!alive) return;
        setState(url !== null ? { status: "ready", src: url } : { status: "error", src: null });
      })
      .catch(() => {
        if (alive) setState({ status: "error", src: null });
      });
    return () => {
      alive = false;
    };
  }, [activated, attempt, onReadImageDataUrl, resourceId]);

  if (state.status === "ready" && state.src !== null) {
    return (
      <img
        src={state.src}
        alt={label}
        className={
          single
            ? "max-h-[80vh] max-w-[86vw] rounded-2xl object-contain select-none"
            : "mx-auto max-h-[76vh] max-w-full rounded-2xl object-contain select-none"
        }
      />
    );
  }
  if (state.status === "error") {
    return (
      <div className="flex min-h-40 max-w-sm flex-col items-center justify-center gap-2.5 px-6 text-center text-xs text-destructive">
        <span>{failedLabel}</span>
        <Button type="button" variant="outline" size="xs" onClick={() => setAttempt((n) => n + 1)}>
          {retryLabel}
        </Button>
      </div>
    );
  }
  return (
    <div className={single ? "flex size-32 items-center justify-center" : "flex min-h-40 items-center justify-center"}>
      {activated ? <Spinner className="size-6" /> : null}
    </div>
  );
}

const LIGHTBOX_INTERACTIVE_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"], [role="slider"], [role="spinbutton"]';

function ImageLightboxDialog({
  lightbox,
  images,
  unavailable,
  onReadImageDataUrl,
  onClose,
  fallbackAlt,
  closeLabel,
  prevLabel,
  nextLabel,
  failedLabel,
  retryLabel,
}: {
  readonly lightbox: {
    readonly resourceId: ResourceId;
    readonly label: string;
    readonly openSeq: number;
  } | null;
  readonly images: readonly UserAttachment[];
  readonly unavailable: readonly ResourceId[] | undefined;
  readonly onReadImageDataUrl: (resourceId: ResourceId, maxDimension?: number) => Promise<string | null>;
  readonly onClose: () => void;
  readonly fallbackAlt: string;
  readonly closeLabel: string;
  readonly prevLabel: string;
  readonly nextLabel: string;
  readonly failedLabel: string;
  readonly retryLabel: (resourceId: ResourceId) => string;
}) {
  // Retain last open snapshot during the Dialog exit transition so closing never flashes a spinner.
  const [snapshot, setSnapshot] = useState(lightbox);
  useEffect(() => {
    if (lightbox !== null) setSnapshot(lightbox);
  }, [lightbox]);

  const activeLightbox = lightbox ?? snapshot;
  const isMulti = images.length > 1 && activeLightbox !== null;
  const startIndex =
    activeLightbox === null
      ? 0
      : Math.max(
          0,
          images.findIndex((att) => att.resourceId === activeLightbox.resourceId),
        );
  const [api, setApi] = useState<CarouselApi>();
  const [currentIndex, setCurrentIndex] = useState(startIndex);

  useEffect(() => {
    if (lightbox !== null) {
      setCurrentIndex(startIndex);
    }
  }, [lightbox, startIndex]);

  useEffect(() => {
    if (api === undefined) return;
    const sync = () => setCurrentIndex(api.selectedScrollSnap());
    sync();
    api.on("select", sync);
    api.on("reInit", sync);
    return () => {
      api.off("select", sync);
      api.off("reInit", sync);
    };
  }, [api]);

  const activeImage = isMulti ? images[currentIndex] : undefined;
  const activeLabel = activeImage?.filename ?? (isMulti ? fallbackAlt : (activeLightbox?.label ?? fallbackAlt));

  return (
    <Dialog
      open={lightbox !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) setSnapshot(null);
      }}
    >
      <DialogContent
        showCloseButton
        closeLabel={closeLabel}
        onKeyDown={(event) => {
          if (
            !isMulti ||
            api === undefined ||
            event.defaultPrevented ||
            event.nativeEvent.isComposing ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey
          ) {
            return;
          }
          if (event.target instanceof Element && event.target.closest(LIGHTBOX_INTERACTIVE_SELECTOR) !== null) {
            return;
          }
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            api.scrollPrev();
          } else if (event.key === "ArrowRight") {
            event.preventDefault();
            api.scrollNext();
          }
        }}
        className="flex max-h-[90vh] w-auto max-w-[92vw] flex-col items-center gap-3 bg-popover p-4 sm:max-w-[92vw]"
      >
        <DialogTitle className="flex w-full items-center gap-2 truncate pr-10 text-xs font-medium text-muted-foreground">
          <span className="truncate">{activeLabel}</span>
          {isMulti ? (
            <span className="shrink-0 font-mono text-xs tabular-nums">
              {currentIndex + 1} / {images.length}
            </span>
          ) : null}
        </DialogTitle>
        <DialogDescription className="sr-only">{activeLabel}</DialogDescription>
        {isMulti && activeLightbox !== null ? (
          <Carousel
            key={`${activeLightbox.resourceId}:${activeLightbox.openSeq}`}
            setApi={setApi}
            opts={{ startIndex, loop: false }}
            className="w-[min(78vw,900px)] px-10"
          >
            <CarouselContent>
              {images.map((att, index) => (
                <CarouselItem key={att.resourceId} className="flex items-center justify-center">
                  <LightboxSlideImage
                    resourceId={att.resourceId}
                    label={att.filename ?? fallbackAlt}
                    active={
                      index === currentIndex ||
                      (!unavailable?.includes(att.resourceId) && Math.abs(index - currentIndex) === 1)
                    }
                    onReadImageDataUrl={onReadImageDataUrl}
                    failedLabel={failedLabel}
                    retryLabel={retryLabel(att.resourceId)}
                  />
                </CarouselItem>
              ))}
            </CarouselContent>
            <CarouselPrevious label={prevLabel} focusableWhenDisabled className="left-0" />
            <CarouselNext label={nextLabel} focusableWhenDisabled className="right-0" />
          </Carousel>
        ) : activeLightbox !== null ? (
          <LightboxSlideImage
            key={`${activeLightbox.resourceId}:${activeLightbox.openSeq}`}
            resourceId={activeLightbox.resourceId}
            label={activeLightbox.label}
            active
            single
            onReadImageDataUrl={onReadImageDataUrl}
            failedLabel={failedLabel}
            retryLabel={retryLabel(activeLightbox.resourceId)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
