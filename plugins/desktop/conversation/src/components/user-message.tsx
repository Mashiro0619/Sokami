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
import { Dialog, DialogContent, DialogTitle } from "@sokami/ui-desktop/components/dialog";
import { InputGroup, InputGroupAddon, InputGroupTextarea } from "@sokami/ui-desktop/components/input-group";
import { Message, MessageContent } from "@sokami/ui-desktop/components/message";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ClipboardPaste, FileText, ImageIcon, PencilLine, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { INPUT_MAX_LENGTH, type UserItemProps } from "../entries.ts";
import type { ShownError } from "../errors.ts";
import { rewriteAction } from "../turn-view.ts";
import { CopyButton } from "./copy-button.tsx";
import { useStayInPlace } from "./stay-in-place.ts";

/** Twelve lines of the bubble's 26px line height. */
const FOLDED_HEIGHT = 312;

function UserImageThumbnail({
  attachment,
  onReadImageDataUrl,
  onOpenLightbox,
  altFallback,
}: {
  attachment: UserAttachment;
  onReadImageDataUrl(resourceId: ResourceId, maxDimension?: number): Promise<string | null>;
  onOpenLightbox(resourceId: ResourceId, label: string): void;
  altFallback: string;
}) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void onReadImageDataUrl(attachment.resourceId, 240).then((url) => {
      if (active && url !== null) setSrc(url);
    });
    return () => {
      active = false;
    };
  }, [attachment.resourceId, onReadImageDataUrl]);

  const label = attachment.filename ?? altFallback;
  return (
    <Attachment orientation="vertical" size="default" className="w-20">
      <AttachmentMedia variant={src !== null ? "image" : "icon"}>
        {src !== null ? <img src={src} alt={label} /> : <ImageIcon />}
      </AttachmentMedia>
      <AttachmentTrigger aria-label={label} onClick={() => onOpenLightbox(attachment.resourceId, label)} />
    </Attachment>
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
    status: "loading" | "ready" | "error";
    src: string | null;
  } | null>(null);
  const [expandedPasteId, setExpandedPasteId] = useState<ResourceId | null>(null);
  const [loadedPasteText, setLoadedPasteText] = useState<
    Record<string, { status: "loading" | "ready" | "error"; text?: string }>
  >({});
  const text = useRef<HTMLDivElement>(null);
  const editTextarea = useRef<HTMLTextAreaElement>(null);
  const place = useStayInPlace<HTMLButtonElement>(open);

  useLayoutEffect(() => {
    if (editing) return;
    const element = text.current;
    if (element === null) return;
    const measure = (): void => setLong(element.scrollHeight > FOLDED_HEIGHT);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [editing]);

  useEffect(() => {
    if (!editing) return;
    const element = editTextarea.current;
    if (element === null) return;
    element.focus();
    element.setSelectionRange(element.value.length, element.value.length);
  }, [editing]);

  const lightboxResourceId = lightbox?.resourceId ?? null;
  useEffect(() => {
    if (lightboxResourceId === null) return;
    let active = true;
    void onReadImageDataUrl(lightboxResourceId)
      .then((url) => {
        if (!active) return;
        setLightbox((prev) =>
          prev === null || prev.resourceId !== lightboxResourceId
            ? prev
            : url !== null
              ? { ...prev, status: "ready", src: url }
              : { ...prev, status: "error", src: null },
        );
      })
      .catch(() => {
        if (!active) return;
        setLightbox((prev) =>
          prev === null || prev.resourceId !== lightboxResourceId ? prev : { ...prev, status: "error", src: null },
        );
      });
    return () => {
      active = false;
    };
  }, [lightboxResourceId, onReadImageDataUrl]);

  if (item.type !== "userMessage") return null;
  const editLabel = t("conversation.user.edit");
  const rewriteLabel = t("conversation.user.rewrite");
  const attachments = item.attachments ?? [];
  const canEditInPlace = !turn.superseded && item.delivery !== "steer" && turn.executor === undefined;
  const inlineEditDisabled = !connected || sessionRunning || rewrite.pending;
  const primaryUsesInPlace = editMessageMode === "in_place" && canEditInPlace;
  const primaryActionLabel = primaryUsesInPlace ? editLabel : rewriteLabel;
  const primaryActionDisabled = primaryUsesInPlace ? inlineEditDisabled : rewrite.disabled;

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
    const outcome = await onEdit(sessionId, turn.id, normalizedDraft, attachmentsChanged ? editAttachments : undefined);
    setEditSubmitting(false);
    if (outcome === null) {
      setEditing(false);
      return;
    }
    if (outcome !== "disconnected") {
      setEditError(outcome);
    }
  };

  const togglePaste = (att: UserAttachment): void => {
    if (expandedPasteId === att.resourceId) {
      setExpandedPasteId(null);
      return;
    }
    setExpandedPasteId(att.resourceId);
    if (att.inlineText !== undefined || loadedPasteText[att.resourceId]?.status === "ready") return;
    setLoadedPasteText((prev) => ({ ...prev, [att.resourceId]: { status: "loading" } }));
    void onReadResourceText(att.resourceId).then((loaded) => {
      setLoadedPasteText((prev) => ({
        ...prev,
        [att.resourceId]: loaded !== null ? { status: "ready", text: loaded } : { status: "error" },
      }));
    });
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
          <ContextMenuItem disabled={rewrite.disabled} onClick={() => onRewrite(sessionId, turn.id)}>
            {rewriteLabel}
          </ContextMenuItem>
        </>
      ) : (
        <>
          <ContextMenuItem disabled={rewrite.disabled} onClick={() => onRewrite(sessionId, turn.id)}>
            {rewriteLabel}
          </ContextMenuItem>
          {canEditInPlace ? (
            <ContextMenuItem disabled={inlineEditDisabled} onClick={startInlineEdit}>
              {editLabel}
            </ContextMenuItem>
          ) : null}
        </>
      )}
    </ContextMenuContent>
  );

  const attachmentStrip =
    attachments.length > 0 && !editing ? (
      <div className="mb-1.5 flex max-w-[85%] flex-col items-end gap-2">
        <div className="flex flex-wrap justify-end gap-2">
          {attachments.map((att) =>
            att.kind === "image" ? (
              <UserImageThumbnail
                key={att.resourceId}
                attachment={att}
                onReadImageDataUrl={onReadImageDataUrl}
                altFallback={t("conversation.user.imageAlt")}
                onOpenLightbox={(resourceId, label) => setLightbox({ resourceId, label, status: "loading", src: null })}
              />
            ) : att.kind === "paste" ? (
              <Attachment key={att.resourceId} size="xs" className="min-w-0">
                <AttachmentMedia>
                  <ClipboardPaste />
                </AttachmentMedia>
                <AttachmentContent>
                  <AttachmentTitle>
                    {t("conversation.user.attachmentPaste", { lines: att.lineCount ?? 0 })}
                  </AttachmentTitle>
                </AttachmentContent>
                <AttachmentTrigger
                  aria-expanded={expandedPasteId === att.resourceId}
                  aria-label={t("conversation.user.attachmentPaste", { lines: att.lineCount ?? 0 })}
                  onClick={() => togglePaste(att)}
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
        {expandedPasteId !== null
          ? (() => {
              const att = attachments.find((a) => a.resourceId === expandedPasteId && a.kind === "paste");
              if (att === undefined) return null;
              const state = loadedPasteText[att.resourceId];
              const body = att.inlineText ?? state?.text;
              return (
                <CodeBlock
                  size="sm"
                  variant={state?.status === "error" ? "destructive" : "default"}
                  className="max-w-lg text-left"
                >
                  {body !== undefined ? (
                    <>
                      {body !== "" ? (
                        <CodeBlockActions>
                          <CodeBlockCopyButton
                            value={body}
                            copyLabel={t("conversation.user.copy")}
                            copiedLabel={t("conversation.status.copied")}
                            onCopyText={onCopy}
                          />
                        </CodeBlockActions>
                      ) : null}
                      <CodeBlockContent wrap className="max-h-56">
                        {body.slice(0, 16_000)}
                      </CodeBlockContent>
                      {body.length > 16_000 ? (
                        <CodeBlockFooter className="border-t border-border/60 text-xs text-muted-foreground">
                          {t("conversation.user.pasteTruncated", { shown: 16_000, total: body.length })}
                        </CodeBlockFooter>
                      ) : null}
                    </>
                  ) : state?.status === "error" ? (
                    <p className="px-2.5 py-2 text-xs text-destructive">{t("conversation.user.pasteLoadFailed")}</p>
                  ) : (
                    <div className="flex items-center gap-1.5 px-2.5 py-2 text-xs text-muted-foreground">
                      <Spinner className="size-3.5" />
                      <span>{t("conversation.user.pasteLoading")}</span>
                    </div>
                  )}
                </CodeBlock>
              );
            })()
          : null}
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
                          ? t("conversation.user.attachmentPaste", { lines: att.lineCount ?? 0 })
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
                if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
                  event.preventDefault();
                  if (!event.repeat) void submitInlineEdit();
                }
              }}
            />
            <InputGroupAddon align="block-end" className="flex-col items-stretch gap-2 pt-0">
              {!turn.last ? (
                <p className="text-xs font-normal text-muted-foreground">{t("conversation.user.editRewindHint")}</p>
              ) : null}
              {editError !== null ? (
                <div className="flex flex-col items-start font-normal">
                  <RowError className="mt-0">{t(editError.message)}</RowError>
                  {editError.details === null ? null : <Details className="mt-1" text={editError.details} />}
                </div>
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-normal text-muted-foreground">
                  {t("conversation.user.editShortcutHint")}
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
                className="outline-none select-text focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <div
                  ref={text}
                  className={cn(
                    "text-prose wrap-anywhere whitespace-pre-wrap",
                    long && !open && "max-h-[312px] overflow-hidden",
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

        {/* Portal-backed image lightbox: escapes `ReplacedTurns(opacity-60)` stacking context and traps focus/Esc. */}
        <Dialog
          open={lightbox !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setLightbox(null);
          }}
        >
          <DialogContent
            showCloseButton
            closeLabel={t("conversation.user.lightboxClose")}
            className="flex max-h-[90vh] w-auto max-w-[92vw] flex-col items-center gap-3 bg-popover p-4 sm:max-w-[92vw]"
          >
            <DialogTitle className="w-full pr-8 truncate text-xs font-medium text-muted-foreground">
              {lightbox?.label ?? t("conversation.user.imageAlt")}
            </DialogTitle>
            {lightbox?.status === "ready" && lightbox.src !== null ? (
              <img
                src={lightbox.src}
                alt={lightbox.label}
                className="max-h-[80vh] max-w-[86vw] rounded-lg object-contain"
              />
            ) : lightbox?.status === "error" ? (
              <div className="flex min-h-32 max-w-sm items-center justify-center px-6 text-center text-xs text-destructive">
                {t("conversation.user.lightboxFailed")}
              </div>
            ) : (
              <div className="flex size-32 items-center justify-center">
                <Spinner className="size-6" />
              </div>
            )}
          </DialogContent>
        </Dialog>

        {rewrite.error === null ? null : (
          <div className="flex max-w-[80%] flex-col items-end">
            <RowError className="mt-0">{t(rewrite.error.message)}</RowError>
            {rewrite.error.details === null ? null : <Details className="mt-1" text={rewrite.error.details} />}
          </div>
        )}
        {/* Laid over the gap below the bubble, so that showing it moves nothing. It stays while its request runs. */}
        {editing ? null : (
          <div
            className={cn(
              "mt-0.5 flex h-6 items-center gap-1 text-xs text-muted-foreground transition-opacity",
              !rewrite.pending &&
                "pointer-events-none opacity-0 group-focus-within/user:pointer-events-auto group-focus-within/user:opacity-100 group-hover/user:pointer-events-auto group-hover/user:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
            )}
          >
            <time dateTime={new Date(item.startedAt).toISOString()}>{formatRelativeTime(item.startedAt)}</time>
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
                  size="icon-xs"
                  aria-label={primaryActionLabel}
                  disabled={primaryActionDisabled}
                  // The focus stays on the button while its request runs.
                  focusableWhenDisabled={rewrite.pending}
                  onClick={() => {
                    if (primaryUsesInPlace) startInlineEdit();
                    else onRewrite(sessionId, turn.id);
                  }}
                >
                  {!primaryUsesInPlace && rewriteSlow ? <Spinner className="size-3" /> : <PencilLine />}
                </Button>
              </TooltipTrigger>
              <TooltipContent>{primaryActionLabel}</TooltipContent>
            </Tooltip>
          </div>
        )}
      </MessageContent>
    </Message>
  );
}
