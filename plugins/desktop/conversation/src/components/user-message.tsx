// A user message: shadcn Message + Bubble on the right, optional attachments strip & Portal image lightbox,
// expandable paste chips, folded after twelve lines, with its time, "copy" and "rewrite and resend" below it.

import type { ResourceId } from "@sokami/contracts";
import type { UserAttachment } from "@sokami/host-sessions/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Bubble, BubbleContent } from "@sokami/ui-desktop/components/bubble";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@sokami/ui-desktop/components/context-menu";
import { Dialog, DialogContent, DialogTitle } from "@sokami/ui-desktop/components/dialog";
import { Message, MessageContent } from "@sokami/ui-desktop/components/message";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ClipboardPaste, FileText, ImageIcon, PencilLine } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { UserItemProps } from "../entries.ts";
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
    <button
      type="button"
      onClick={() => onOpenLightbox(attachment.resourceId, label)}
      className="group relative overflow-hidden rounded-xl border border-border bg-muted/40 transition-opacity hover:opacity-90"
    >
      {src !== null ? (
        <img src={src} alt={label} className="max-h-36 max-w-48 object-cover" />
      ) : (
        <div className="flex size-24 items-center justify-center text-muted-foreground">
          <ImageIcon className="size-5" />
        </div>
      )}
    </button>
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
  actions,
  formatRelativeTime,
  onCopy,
  onRewrite,
  onReadImageDataUrl,
  onReadResourceText,
}: UserItemProps) {
  const open = useStore((state) => state.sessions[sessionId]?.userMessages.includes(item.id) ?? false);
  const fork = useStore((state) => state.sessions[sessionId]?.fork ?? null);
  const connected = useConnection((connection) => connection.state === "connected");
  const rewrite = rewriteAction(fork, turn.id, connected);
  // A request that answers at once shows no progress.
  const rewriteSlow = useLasting(rewrite.pending);
  // Whether the text is longer than what a folded bubble shows. Measured: it depends on the width.
  const [long, setLong] = useState(false);
  const [selection, setSelection] = useState("");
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
  const place = useStayInPlace<HTMLButtonElement>(open);

  useLayoutEffect(() => {
    const element = text.current;
    if (element === null) return;
    const measure = (): void => setLong(element.scrollHeight > FOLDED_HEIGHT);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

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
  const rewriteLabel = t("conversation.user.rewrite");
  const attachments = item.attachments ?? [];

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

  return (
    <Message align="end" className="group/user">
      <MessageContent className="relative items-end">
        {item.delivery === "steer" || item.delivery === "queue" ? (
          <Badge variant="outline" className="mb-1 h-5 px-1.5 text-[11px] font-normal text-muted-foreground">
            {item.delivery === "steer" ? t("conversation.user.deliverySteer") : t("conversation.user.deliveryQueue")}
          </Badge>
        ) : null}

        {attachments.length > 0 ? (
          <div className="mb-1.5 flex max-w-[85%] flex-col items-end gap-1.5">
            <div className="flex flex-wrap justify-end gap-1.5">
              {attachments.map((att) =>
                att.kind === "image" ? (
                  <UserImageThumbnail
                    key={att.resourceId}
                    attachment={att}
                    onReadImageDataUrl={onReadImageDataUrl}
                    altFallback={t("conversation.user.imageAlt")}
                    onOpenLightbox={(resourceId, label) =>
                      setLightbox({ resourceId, label, status: "loading", src: null })
                    }
                  />
                ) : att.kind === "paste" ? (
                  <button
                    key={att.resourceId}
                    type="button"
                    aria-expanded={expandedPasteId === att.resourceId}
                    onClick={() => togglePaste(att)}
                    className="inline-flex h-6 items-center gap-1 rounded-lg border border-border bg-secondary px-2 text-[11px] font-normal text-secondary-foreground transition-colors hover:bg-secondary/80"
                  >
                    <ClipboardPaste className="size-3 shrink-0" />
                    <span>{t("conversation.user.attachmentPaste", { lines: att.lineCount ?? 0 })}</span>
                  </button>
                ) : (
                  <Badge
                    key={att.resourceId}
                    variant="secondary"
                    className="h-6 gap-1 rounded-lg px-2 text-[11px] font-normal"
                  >
                    <FileText className="size-3 shrink-0" />
                    <span className="max-w-44 truncate">{att.filename ?? att.resourceId}</span>
                  </Badge>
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
                    <div className="w-full max-w-lg rounded-lg border border-border bg-muted/50 p-2.5 text-left text-xs">
                      {body !== undefined ? (
                        <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-foreground">
                          {body.slice(0, 16_000)}
                        </pre>
                      ) : state?.status === "error" ? (
                        <p className="text-destructive">{t("conversation.user.pasteLoadFailed")}</p>
                      ) : (
                        <div className="flex items-center gap-1.5 text-muted-foreground">
                          <Spinner className="size-3" />
                          <span>{t("conversation.user.pasteLoading")}</span>
                        </div>
                      )}
                    </div>
                  );
                })()
              : null}
          </div>
        ) : null}

        {item.text !== "" || attachments.length === 0 ? (
          <Bubble variant="card" align="end">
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
              <ContextMenuTrigger
                render={
                  <BubbleContent
                    tabIndex={0}
                    className="outline-none select-text focus-visible:ring-2 focus-visible:ring-ring"
                  />
                }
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
              </ContextMenuTrigger>
              <ContextMenuContent className="w-auto min-w-44">
                {selection === "" ? null : (
                  <ContextMenuItem onClick={() => void onCopy(selection)}>
                    {t("conversation.user.copySelection")}
                  </ContextMenuItem>
                )}
                {item.text !== "" ? (
                  <ContextMenuItem onClick={() => void onCopy(item.text)}>
                    {t("conversation.user.copyMessage")}
                  </ContextMenuItem>
                ) : null}
                <ContextMenuItem disabled={rewrite.disabled} onClick={() => onRewrite(sessionId, turn.id)}>
                  {rewriteLabel}
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          </Bubble>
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
        <div
          className={cn(
            "absolute top-full right-0 z-10 flex h-6 items-center gap-1 text-xs text-muted-foreground",
            !rewrite.pending && "opacity-0 group-focus-within/user:opacity-100 group-hover/user:opacity-100",
          )}
        >
          <time dateTime={new Date(item.startedAt).toISOString()}>{formatRelativeTime(item.startedAt)}</time>
          {item.text !== "" ? (
            <CopyButton label={t("conversation.user.copy")} variant="icon" onCopy={() => onCopy(item.text)} />
          ) : null}
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={rewriteLabel}
                  disabled={rewrite.disabled}
                  // The focus stays on the button while its request runs.
                  focusableWhenDisabled={rewrite.pending}
                />
              }
              onClick={() => onRewrite(sessionId, turn.id)}
            >
              {rewriteSlow ? <Spinner className="size-3" /> : <PencilLine />}
            </TooltipTrigger>
            <TooltipContent>{rewriteLabel}</TooltipContent>
          </Tooltip>
        </div>
      </MessageContent>
    </Message>
  );
}
