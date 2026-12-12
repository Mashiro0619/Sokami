// Pending attachment strip above the composer textarea built on official shadcn `Attachment`, `Alert`, and `CodeBlock`.

import type { ResourceId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { UserAttachment } from "@sokami/host-sessions/protocol";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from "@sokami/ui-desktop/components/attachment";
import { Button } from "@sokami/ui-desktop/components/button";
import { CodeBlock, CodeBlockContent, CodeBlockFooter } from "@sokami/ui-desktop/components/code-block";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { CircleAlert, ClipboardPaste, CornerDownLeft, FileText, ImageIcon, X } from "lucide-react";
import { useState } from "react";
import type { PendingAttachment } from "../view-store.ts";

const PASTE_PREVIEW_LIMIT = 8000;

export interface AttachmentsBarProps {
  readonly attachments: readonly UserAttachment[];
  readonly staging: readonly PendingAttachment[];
  readonly thumbnails: Readonly<Record<string, string>>;
  readonly imagesUnsupported: boolean;
  readonly t: Translate;
  onRemove(resourceId: ResourceId): void;
  onExpandPaste?(attachment: UserAttachment): Promise<void>;
  onReadResourceText(resourceId: ResourceId): Promise<string | null>;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function AttachmentsBar({
  attachments,
  staging,
  thumbnails,
  imagesUnsupported,
  t,
  onRemove,
  onExpandPaste,
  onReadResourceText,
}: AttachmentsBarProps) {
  const [expandedPasteId, setExpandedPasteId] = useState<ResourceId | null>(null);
  const [expandingId, setExpandingId] = useState<ResourceId | null>(null);
  const [loadedText, setLoadedText] = useState<
    Record<string, { status: "loading" | "ready" | "error"; text?: string }>
  >({});

  if (attachments.length === 0 && staging.length === 0) return null;

  const togglePaste = (att: UserAttachment): void => {
    if (expandedPasteId === att.resourceId) {
      setExpandedPasteId(null);
      return;
    }
    setExpandedPasteId(att.resourceId);
    if (att.inlineText !== undefined || loadedText[att.resourceId]?.status === "ready") return;
    setLoadedText((prev) => ({ ...prev, [att.resourceId]: { status: "loading" } }));
    void onReadResourceText(att.resourceId).then((text) => {
      setLoadedText((prev) => ({
        ...prev,
        [att.resourceId]: text !== null ? { status: "ready", text } : { status: "error" },
      }));
    });
  };

  const expandedPaste =
    expandedPasteId === null
      ? undefined
      : attachments.find((att) => att.resourceId === expandedPasteId && att.kind === "paste");
  const expandedState = expandedPaste === undefined ? undefined : loadedText[expandedPaste.resourceId];
  const expandedPreview = expandedPaste === undefined ? undefined : (expandedPaste.inlineText ?? expandedState?.text);

  return (
    <div className="flex flex-col gap-2 px-3 pt-2.5">
      {imagesUnsupported && (
        <Alert variant="destructive">
          <CircleAlert aria-hidden="true" />
          <AlertDescription className="text-xs">{t("composer.attach.imagesUnsupported")}</AlertDescription>
        </Alert>
      )}
      <ScrollArea className="max-h-36">
        <div className="flex flex-wrap items-center gap-2">
          {staging.map((item) => (
            <Attachment key={item.id} size="sm" className="max-w-56 min-w-0 flex-nowrap" role="status">
              <AttachmentMedia variant="icon">
                <Spinner className="size-4" />
              </AttachmentMedia>
              <AttachmentContent>
                <AttachmentTitle>{item.name}</AttachmentTitle>
                <AttachmentDescription>{t("composer.attach.preparing")}</AttachmentDescription>
              </AttachmentContent>
            </Attachment>
          ))}
          {attachments.map((att) => {
            const thumb = thumbnails[att.resourceId];
            if (att.kind === "image") {
              const label = att.filename ?? t("composer.attach.imageDefault");
              return (
                <Attachment key={att.resourceId} size="sm" className="max-w-56 min-w-0 flex-nowrap">
                  <AttachmentMedia variant={thumb !== undefined ? "image" : "icon"}>
                    {thumb !== undefined ? <img src={thumb} alt={label} /> : <ImageIcon />}
                  </AttachmentMedia>
                  <AttachmentContent>
                    <AttachmentTitle>{label}</AttachmentTitle>
                    <AttachmentDescription>
                      {att.width && att.height ? `${att.width}×${att.height} · ` : ""}
                      {formatBytes(att.sizeBytes)}
                    </AttachmentDescription>
                  </AttachmentContent>
                  <AttachmentActions>
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <AttachmentAction
                            aria-label={t("composer.attach.remove")}
                            onClick={() => onRemove(att.resourceId)}
                          />
                        }
                      >
                        <X />
                      </TooltipTrigger>
                      <TooltipContent>{t("composer.attach.remove")}</TooltipContent>
                    </Tooltip>
                  </AttachmentActions>
                </Attachment>
              );
            }

            if (att.kind === "paste") {
              const expanded = expandedPasteId === att.resourceId;
              return (
                <Attachment key={att.resourceId} size="sm" className="max-w-[min(100%,24rem)] min-w-0 flex-nowrap">
                  <AttachmentMedia>
                    <ClipboardPaste />
                  </AttachmentMedia>
                  <AttachmentContent>
                    <AttachmentTitle>
                      {t("composer.attach.pasteChip", {
                        lines: att.lineCount ?? 0,
                        chars: att.charCount ?? att.sizeBytes,
                      })}
                    </AttachmentTitle>
                  </AttachmentContent>
                  <AttachmentTrigger
                    aria-expanded={expanded}
                    aria-label={t("composer.attach.pasteChip", {
                      lines: att.lineCount ?? 0,
                      chars: att.charCount ?? att.sizeBytes,
                    })}
                    onClick={() => togglePaste(att)}
                  />
                  <AttachmentActions>
                    {onExpandPaste !== undefined ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <AttachmentAction
                              aria-label={t("composer.attach.pasteExpandToInput")}
                              disabled={expandingId === att.resourceId}
                              onClick={() => {
                                setExpandingId(att.resourceId);
                                void onExpandPaste(att).finally(() =>
                                  setExpandingId((prev) => (prev === att.resourceId ? null : prev)),
                                );
                              }}
                            >
                              <CornerDownLeft />
                            </AttachmentAction>
                          }
                        />
                        <TooltipContent>{t("composer.attach.pasteExpandToInput")}</TooltipContent>
                      </Tooltip>
                    ) : null}
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <AttachmentAction
                            aria-label={t("composer.attach.remove")}
                            onClick={() => onRemove(att.resourceId)}
                          />
                        }
                      >
                        <X />
                      </TooltipTrigger>
                      <TooltipContent>{t("composer.attach.remove")}</TooltipContent>
                    </Tooltip>
                  </AttachmentActions>
                </Attachment>
              );
            }

            return (
              <Attachment key={att.resourceId} size="sm" className="max-w-60 min-w-0 flex-nowrap">
                <AttachmentMedia>
                  <FileText />
                </AttachmentMedia>
                <AttachmentContent>
                  <AttachmentTitle>{att.filename ?? att.resourceId}</AttachmentTitle>
                  <AttachmentDescription>{formatBytes(att.sizeBytes)}</AttachmentDescription>
                </AttachmentContent>
                <AttachmentActions>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <AttachmentAction
                          aria-label={t("composer.attach.remove")}
                          onClick={() => onRemove(att.resourceId)}
                        />
                      }
                    >
                      <X />
                    </TooltipTrigger>
                    <TooltipContent>{t("composer.attach.remove")}</TooltipContent>
                  </Tooltip>
                </AttachmentActions>
              </Attachment>
            );
          })}
        </div>
      </ScrollArea>

      {expandedPaste !== undefined ? (
        <CodeBlock size="sm" variant={expandedState?.status === "error" ? "destructive" : "default"}>
          {expandedPreview !== undefined ? (
            <>
              <CodeBlockContent wrap className="max-h-36 pb-2">
                {expandedPreview.slice(0, PASTE_PREVIEW_LIMIT)}
              </CodeBlockContent>
              {expandedPreview.length > PASTE_PREVIEW_LIMIT || onExpandPaste !== undefined ? (
                <CodeBlockFooter className="justify-between border-t border-border/60 pt-1.5 pb-1.5 text-xs">
                  <span>
                    {expandedPreview.length > PASTE_PREVIEW_LIMIT
                      ? t("composer.attach.pasteTruncated", {
                          shown: PASTE_PREVIEW_LIMIT,
                          total: expandedPreview.length,
                        })
                      : ""}
                  </span>
                  {onExpandPaste !== undefined ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={expandingId === expandedPaste.resourceId}
                      onClick={() => {
                        setExpandingId(expandedPaste.resourceId);
                        void onExpandPaste(expandedPaste).finally(() =>
                          setExpandingId((prev) => (prev === expandedPaste.resourceId ? null : prev)),
                        );
                      }}
                    >
                      <CornerDownLeft className="size-3" />
                      {t("composer.attach.pasteExpandToInput")}
                    </Button>
                  ) : null}
                </CodeBlockFooter>
              ) : null}
            </>
          ) : expandedState?.status === "error" ? (
            <div className="px-3 py-2 text-xs text-destructive">{t("composer.attach.pasteLoadFailed")}</div>
          ) : (
            <div className="flex items-center gap-1.5 px-3 py-2 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              <span>{t("composer.attach.pasteLoading")}</span>
            </div>
          )}
        </CodeBlock>
      ) : null}
    </div>
  );
}
