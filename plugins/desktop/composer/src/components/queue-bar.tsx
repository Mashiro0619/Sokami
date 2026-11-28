// Compact pending queue strip rendered flush above the composer card with immediate-send, edit, and delete actions.

import type { QueuedMessageId, SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { QueuedMessage, QueueMode } from "@sokami/host-sessions/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card, CardContent } from "@sokami/ui-desktop/components/card";
import { Input } from "@sokami/ui-desktop/components/input";
import { Item, ItemActions, ItemContent, ItemGroup } from "@sokami/ui-desktop/components/item";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Check, X } from "lucide-react";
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

  const commitEdit = (id: QueuedMessageId): void => {
    const trimmed = draft.trim();
    if (trimmed !== "") onUpdate(sessionId, id, trimmed);
    setEditingId(null);
  };

  return (
    <Card size="sm" className="py-1.5">
      <CardContent className="px-1.5 text-xs">
        <ItemGroup className="gap-0.5">
          {messages.map((msg, index) => {
            const isEditing = editingId === msg.id;
            const alreadyImmediateTop = running && msg.mode === "steer" && index === 0;
            return (
              <Item key={msg.id} role="listitem" size="xs" className="flex-nowrap gap-1.5 px-1.5 py-1 text-xs">
                {alreadyImmediateTop ? (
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
                  <ItemContent className="flex-row items-center gap-1">
                    <Input
                      value={draft}
                      autoFocus
                      className="h-7 flex-1 text-xs"
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitEdit(msg.id);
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
                      onClick={() => commitEdit(msg.id)}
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
                    <ItemContent className="min-w-0">
                      <span className="truncate text-foreground/90" title={msg.text}>
                        {msg.text}
                      </span>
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
