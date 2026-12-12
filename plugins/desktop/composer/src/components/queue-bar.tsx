// Compact pending queue strip rendered flush above the composer card with immediate-send, edit, and delete actions.

import type { QueuedMessageId, SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { QueuedMessage, QueueMode } from "@sokami/host-sessions/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Card, CardContent } from "@sokami/ui-desktop/components/card";
import { Item, ItemActions, ItemContent, ItemGroup } from "@sokami/ui-desktop/components/item";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { Check, CornerDownLeft, Paperclip, Pencil, Trash2, Undo2, X } from "lucide-react";
import { useRef, useState } from "react";
import { INPUT_MAX_LENGTH } from "../entries.ts";

export interface QueueBarProps {
  sessionId: SessionId;
  messages: readonly QueuedMessage[];
  connected: boolean;
  running: boolean;
  t: Translate;
  onUpdate(sessionId: SessionId, messageId: QueuedMessageId, text: string): Promise<boolean>;
  onRemove(sessionId: SessionId, messageId: QueuedMessageId): void;
  onRestore(message: QueuedMessage): Promise<void>;
  onPromote(sessionId: SessionId, messageId: QueuedMessageId, mode?: QueueMode): void;
}

export function QueueBar({
  sessionId,
  messages,
  connected,
  running,
  t,
  onUpdate,
  onRemove,
  onPromote,
  onRestore,
}: QueueBarProps) {
  const [editingId, setEditingId] = useState<QueuedMessageId | null>(null);
  const [draft, setDraft] = useState("");
  const editButtonRefs = useRef<Map<QueuedMessageId, HTMLButtonElement>>(new Map());

  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  if (messages.length === 0 && editingId === null) return null;

  const finishEdit = (id: QueuedMessageId): void => {
    setEditingId(null);
    requestAnimationFrame(() => {
      editButtonRefs.current.get(id)?.focus();
    });
  };

  const commitEdit = async (msg: QueuedMessage): Promise<void> => {
    if (pending.current || !connected) return;
    const trimmed = draft.trim();
    const hasAttachments = (msg.attachments?.length ?? 0) > 0;
    if (!trimmed && !hasAttachments) return;
    pending.current = true;
    setSaving(true);
    try {
      if (await onUpdate(sessionId, msg.id, trimmed)) finishEdit(msg.id);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  const firstActiveSteerId = running ? messages.find((m) => m.paused !== true && m.mode === "steer")?.id : undefined;

  return (
    <Card
      size="sm"
      className="rounded-2xl border-0 bg-secondary/45 py-1.5 shadow-none ring-1 ring-foreground/6 dark:bg-card/85 dark:ring-foreground/8"
    >
      <CardContent className="px-1.5 text-xs">
        <ScrollArea className="max-h-40">
          <ItemGroup className="gap-0.5!">
            {editingId !== null && !messages.some((m) => m.id === editingId) && (
              <Item size="xs">
                <ItemContent>
                  <span role="status">{t("composer.queue.noLongerPending")}</span>
                  <Textarea readOnly value={draft} aria-label={t("composer.queue.editLabel")} />
                </ItemContent>
                <IconActionButton
                  tooltip={t("composer.queue.cancel")}
                  size="icon-xs"
                  disabled={saving}
                  onClick={() => finishEdit(editingId)}
                >
                  <X className="size-3.5" />
                </IconActionButton>
              </Item>
            )}
            {messages.map((msg) => {
              const isEditing = editingId === msg.id;
              const isPaused = msg.paused === true || !running;
              const alreadyImmediateTop = running && !isPaused && msg.id === firstActiveSteerId;
              const attachmentCount = msg.attachments?.length ?? 0;
              return (
                <Item key={msg.id} role="listitem" size="xs" className="flex-nowrap gap-1.5 px-1.5 py-1 text-xs">
                  {isPaused ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Badge variant="warning" className="shrink-0 font-normal">
                            {t(
                              msg.blockedReason !== undefined ? "composer.queue.blocked" : "composer.queue.badgePaused",
                            )}
                          </Badge>
                        }
                      />
                      <TooltipContent className="max-w-xs whitespace-pre-wrap">
                        {msg.blockedReason ?? t("composer.queue.badgePausedHint")}
                      </TooltipContent>
                    </Tooltip>
                  ) : alreadyImmediateTop ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Badge variant="secondary" className="shrink-0 gap-1 font-normal">
                            <Spinner className="size-3" />
                            {t("composer.queue.badgeImmediate")}
                          </Badge>
                        }
                      />
                      <TooltipContent>{t("composer.queue.badgeImmediateHint")}</TooltipContent>
                    </Tooltip>
                  ) : (
                    <Badge variant="secondary" className="shrink-0 font-normal">
                      {msg.mode === "steer" ? t("composer.queue.badgeImmediate") : t("composer.queue.badgeQueued")}
                    </Badge>
                  )}

                  {isEditing ? (
                    <ItemContent className="flex-row items-start gap-1">
                      <Textarea
                        value={draft}
                        readOnly={saving}
                        maxLength={INPUT_MAX_LENGTH}
                        autoFocus
                        aria-label={t("composer.queue.editLabel")}
                        rows={Math.min(6, Math.max(1, draft.split("\n").length))}
                        placeholder={t("composer.queue.editPlaceholder")}
                        className="max-h-32 min-h-7 flex-1 resize-none py-1 text-xs leading-snug"
                        onChange={(e) => setDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (pending.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
                          if (e.key === "Enter" && !e.shiftKey) {
                            e.preventDefault();
                            void commitEdit(msg);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            e.stopPropagation();
                            finishEdit(msg.id);
                          }
                        }}
                      />
                      <IconActionButton
                        tooltip={t("composer.queue.save")}
                        size="icon-xs"
                        disabled={!connected || saving || (!draft.trim() && !attachmentCount)}
                        onClick={() => void commitEdit(msg)}
                      >
                        {saving ? <Spinner className="size-3.5" /> : <Check className="size-3.5" />}
                      </IconActionButton>
                      <IconActionButton
                        tooltip={t("composer.queue.cancel")}
                        disabled={saving}
                        size="icon-xs"
                        onClick={() => finishEdit(msg.id)}
                      >
                        <X className="size-3.5" />
                      </IconActionButton>
                    </ItemContent>
                  ) : (
                    <>
                      <ItemContent className="min-w-0 flex-row items-center gap-1.5">
                        {msg.text !== "" ? (
                          <Tooltip>
                            <TooltipTrigger render={<span className="min-w-0 flex-1 truncate text-foreground/90" />}>
                              {msg.text.replace(/\s*\n+\s*/g, " ↵ ")}
                            </TooltipTrigger>
                            <TooltipContent className="max-w-md break-words whitespace-pre-wrap">
                              {msg.text.slice(0, 600)}
                            </TooltipContent>
                          </Tooltip>
                        ) : (
                          <span className="min-w-0 flex-1 truncate text-muted-foreground">
                            {t("composer.queue.attachmentOnly")}
                          </span>
                        )}
                        {attachmentCount > 0 ? (
                          <Badge
                            variant="secondary"
                            className="shrink-0 gap-0.5 px-1.5 font-normal text-muted-foreground tabular-nums"
                          >
                            <Paperclip className="size-2.5" aria-hidden="true" />
                            {t("composer.queue.attachmentCount", { count: attachmentCount })}
                          </Badge>
                        ) : null}
                      </ItemContent>
                      <ItemActions className="shrink-0 gap-0.5">
                        {msg.paused && (
                          <IconActionButton
                            size="icon-xs"
                            tooltip={t("composer.queue.restore")}
                            disabled={!connected || saving}
                            onClick={() => void onRestore(msg)}
                          >
                            <Undo2 className="size-3.5" />
                          </IconActionButton>
                        )}
                        {!alreadyImmediateTop ? (
                          <IconActionButton
                            tooltip={t("composer.queue.sendNowHint")}
                            label={t("composer.queue.sendNow")}
                            size="icon-xs"
                            className="text-muted-foreground hover:text-foreground"
                            disabled={!connected}
                            onClick={() => onPromote(sessionId, msg.id, "steer")}
                          >
                            <CornerDownLeft className="size-3.5" />
                          </IconActionButton>
                        ) : null}

                        <IconActionButton
                          ref={(node) => {
                            if (node === null) editButtonRefs.current.delete(msg.id);
                            else editButtonRefs.current.set(msg.id, node);
                          }}
                          tooltip={t("composer.queue.edit")}
                          size="icon-xs"
                          className="text-muted-foreground hover:text-foreground"
                          disabled={!connected || editingId !== null}
                          onClick={() => {
                            setEditingId(msg.id);
                            setDraft(msg.text);
                          }}
                        >
                          <Pencil className="size-3.5" />
                        </IconActionButton>

                        <IconActionButton
                          tooltip={t("composer.queue.remove")}
                          size="icon-xs"
                          className="text-muted-foreground hover:text-destructive"
                          disabled={!connected}
                          onClick={() => onRemove(sessionId, msg.id)}
                        >
                          <Trash2 className="size-3.5" />
                        </IconActionButton>
                      </ItemActions>
                    </>
                  )}
                </Item>
              );
            })}
          </ItemGroup>
        </ScrollArea>
      </CardContent>
    </Card>
  );
}
