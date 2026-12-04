// Compact pending queue strip rendered flush above the composer card with immediate-send, edit, and delete actions.

import type { QueuedMessageId, SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { QueuedMessage, QueueMode } from "@sokami/host-sessions/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card, CardContent } from "@sokami/ui-desktop/components/card";
import { Item, ItemActions, ItemContent, ItemGroup } from "@sokami/ui-desktop/components/item";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Check, Paperclip, X } from "lucide-react";
import { useState } from "react";

export interface QueueBarProps {
  sessionId: SessionId;
  messages: readonly QueuedMessage[];
  connected: boolean;
  running: boolean;
  t: Translate;
  onUpdate(sessionId: SessionId, messageId: QueuedMessageId, text: string): void;
  onRemove(sessionId: SessionId, messageId: QueuedMessageId): void;
  onPromote(sessionId: SessionId, messageId: QueuedMessageId, mode?: QueueMode): void;
}

export function QueueBar({ sessionId, messages, connected, running, t, onUpdate, onRemove, onPromote }: QueueBarProps) {
  const [editingId, setEditingId] = useState<QueuedMessageId | null>(null);
  const [draft, setDraft] = useState("");

  if (messages.length === 0) return null;

  const commitEdit = (msg: QueuedMessage): void => {
    const trimmed = draft.trim();
    const hasAttachments = (msg.attachments?.length ?? 0) > 0;
    if (trimmed !== "" || hasAttachments) onUpdate(sessionId, msg.id, trimmed);
    setEditingId(null);
  };

  return (
    <Card size="sm" className="py-1.5">
      <CardContent className="px-1.5 text-xs">
        <ItemGroup className="gap-0.5">
          {messages.map((msg, index) => {
            const isEditing = editingId === msg.id;
            const isPaused = msg.paused === true || !running;
            const alreadyImmediateTop = running && !isPaused && msg.mode === "steer" && index === 0;
            const attachmentCount = msg.attachments?.length ?? 0;
            return (
              <Item key={msg.id} role="listitem" size="xs" className="flex-nowrap gap-1.5 px-1.5 py-1 text-xs">
                {isPaused ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Badge variant="outline" className="shrink-0 font-normal text-warning">
                          {t("composer.queue.badgePaused")}
                        </Badge>
                      }
                    />
                    <TooltipContent className="max-w-xs">{t("composer.queue.badgePausedHint")}</TooltipContent>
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
                  <Badge variant={msg.mode === "steer" ? "secondary" : "outline"} className="shrink-0 font-normal">
                    {msg.mode === "steer" ? t("composer.queue.badgeImmediate") : t("composer.queue.badgeQueued")}
                  </Badge>
                )}

                {isEditing ? (
                  <ItemContent className="flex-row items-start gap-1">
                    <Textarea
                      value={draft}
                      autoFocus
                      rows={Math.min(6, Math.max(1, draft.split("\n").length))}
                      placeholder={t("composer.queue.editPlaceholder")}
                      className="min-h-7 max-h-32 flex-1 resize-none py-1 text-xs leading-snug"
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          commitEdit(msg);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          setEditingId(null);
                        }
                      }}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("composer.queue.save")}
                      onClick={() => commitEdit(msg)}
                    >
                      <Check className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("composer.queue.cancel")}
                      onClick={() => setEditingId(null)}
                    >
                      <X className="size-3.5" />
                    </Button>
                  </ItemContent>
                ) : (
                  <>
                    <ItemContent className="min-w-0 flex-row items-center gap-1.5">
                      {msg.text !== "" ? (
                        <Tooltip>
                          <TooltipTrigger render={<span className="min-w-0 flex-1 truncate text-foreground/90" />}>
                            {msg.text.replace(/\s*\n+\s*/g, " ↵ ")}
                          </TooltipTrigger>
                          <TooltipContent className="max-w-md whitespace-pre-wrap break-words">
                            {msg.text.slice(0, 600)}
                          </TooltipContent>
                        </Tooltip>
                      ) : (
                        <span className="min-w-0 flex-1 truncate text-muted-foreground">
                          {t("composer.queue.attachmentOnly")}
                        </span>
                      )}
                      {attachmentCount > 0 ? (
                        <Badge variant="outline" className="shrink-0 gap-0.5 px-1.5 font-normal text-muted-foreground">
                          <Paperclip className="size-2.5" aria-hidden="true" />
                          {t("composer.queue.attachmentCount", { count: attachmentCount })}
                        </Badge>
                      ) : null}
                    </ItemContent>
                    <ItemActions className="shrink-0 gap-0.5">
                      {!alreadyImmediateTop ? (
                        <Tooltip>
                          <TooltipTrigger render={<span className="inline-flex" />}>
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              className="h-6 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                              disabled={!connected}
                              onClick={() => onPromote(sessionId, msg.id, "steer")}
                            >
                              {t("composer.queue.sendNow")}
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>{t("composer.queue.sendNowHint")}</TooltipContent>
                        </Tooltip>
                      ) : null}

                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="h-6 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                        disabled={!connected}
                        onClick={() => {
                          setEditingId(msg.id);
                          setDraft(msg.text);
                        }}
                      >
                        {t("composer.queue.edit")}
                      </Button>

                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="h-6 px-1.5 text-xs text-muted-foreground hover:text-destructive"
                        disabled={!connected}
                        onClick={() => onRemove(sessionId, msg.id)}
                      >
                        {t("composer.queue.remove")}
                      </Button>
                    </ItemActions>
                  </>
                )}
              </Item>
            );
          })}
        </ItemGroup>
      </CardContent>
    </Card>
  );
}
