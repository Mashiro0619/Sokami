// Pending attachment chips above the composer textarea: image thumbnails, expandable large-paste chips, and file/PDF chips.

import type { ResourceId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { UserAttachment } from "@sokami/host-sessions/protocol";
import { Button } from "@sokami/ui-desktop/components/button";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { ClipboardPaste, FileText, ImageIcon, X } from "lucide-react";
import { useState } from "react";

export interface AttachmentsBarProps {
  readonly attachments: readonly UserAttachment[];
  readonly thumbnails: Readonly<Record<string, string>>;
  readonly imagesUnsupported: boolean;
  readonly t: Translate;
  onRemove(resourceId: ResourceId): void;
  onReadResourceText(resourceId: ResourceId): Promise<string | null>;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function AttachmentsBar({
  attachments,
  thumbnails,
  imagesUnsupported,
  t,
  onRemove,
  onReadResourceText,
}: AttachmentsBarProps) {
  const [expandedPasteId, setExpandedPasteId] = useState<ResourceId | null>(null);
  const [loadedText, setLoadedText] = useState<
    Record<string, { status: "loading" | "ready" | "error"; text?: string }>
  >({});

  if (attachments.length === 0) return null;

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

  return (
    <div className="flex flex-col gap-1.5 px-3 pt-2.5">
      {imagesUnsupported && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
          {t("composer.attach.imagesUnsupported")}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        {attachments.map((att) => {
          const thumb = thumbnails[att.resourceId];
          if (att.kind === "image") {
            return (
              <div
                key={att.resourceId}
                className="group relative flex items-center gap-1.5 rounded-lg border border-border bg-muted/40 p-1 pr-2 text-[11px]"
              >
                {thumb !== undefined ? (
                  <img
                    src={thumb}
                    alt={att.filename ?? t("composer.attach.imageDefault")}
                    className="size-9 rounded object-cover"
                  />
                ) : (
                  <div className="flex size-9 items-center justify-center rounded bg-muted">
                    <ImageIcon className="size-4 text-muted-foreground" />
                  </div>
                )}
                <div className="flex max-w-32 flex-col">
                  <span className="truncate font-medium text-foreground">
                    {att.filename ?? t("composer.attach.imageDefault")}
                  </span>
                  <span className="text-[10px] text-muted-foreground">
                    {att.width && att.height ? `${att.width}×${att.height} · ` : ""}
                    {formatBytes(att.sizeBytes)}
                  </span>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("composer.attach.remove")}
                  onClick={() => onRemove(att.resourceId)}
                  className="size-5 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3" />
                </Button>
              </div>
            );
          }

          if (att.kind === "paste") {
            const expanded = expandedPasteId === att.resourceId;
            const diskState = loadedText[att.resourceId];
            const previewText = att.inlineText ?? diskState?.text;
            return (
              <div
                key={att.resourceId}
                className="flex flex-col rounded-lg border border-border bg-muted/40 text-[11px]"
              >
                <div className="flex items-center gap-1.5 px-2 py-1">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => togglePaste(att)}
                    className="flex items-center gap-1.5 text-left hover:text-foreground"
                  >
                    <ClipboardPaste className="size-3.5 shrink-0 text-primary" />
                    <span className="font-medium text-foreground">
                      {t("composer.attach.pasteChip", {
                        lines: att.lineCount ?? 0,
                        chars: att.charCount ?? att.sizeBytes,
                      })}
                    </span>
                  </button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("composer.attach.remove")}
                    onClick={() => onRemove(att.resourceId)}
                    className="size-5 text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3" />
                  </Button>
                </div>
                {expanded && (
                  <div className="max-h-36 max-w-md overflow-auto border-t border-border/60 p-2">
                    {previewText !== undefined ? (
                      <pre className="font-mono text-[10px] whitespace-pre-wrap text-muted-foreground">
                        {previewText.slice(0, 8000)}
                      </pre>
                    ) : diskState?.status === "error" ? (
                      <span className="text-[11px] text-destructive">{t("composer.attach.pasteLoadFailed")}</span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
                        <Spinner className="size-3" />
                        {t("composer.attach.pasteLoading")}
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          }

          return (
            <div
              key={att.resourceId}
              className="flex items-center gap-1.5 rounded-lg border border-border bg-muted/40 px-2 py-1 text-[11px]"
            >
              <FileText className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="max-w-40 truncate font-medium text-foreground">{att.filename ?? att.resourceId}</span>
              <span className="text-[10px] text-muted-foreground">{formatBytes(att.sizeBytes)}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("composer.attach.remove")}
                onClick={() => onRemove(att.resourceId)}
                className="size-5 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" />
              </Button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
