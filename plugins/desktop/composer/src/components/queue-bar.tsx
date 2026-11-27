// Compact pending Steer/Queue message strip rendered flush above the composer card.

import type { QueuedMessageId, SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { QueuedMessage, QueueMode } from "@sokami/host-sessions/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card, CardContent } from "@sokami/ui-desktop/components/card";
import { Input } from "@sokami/ui-desktop/components/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { ArrowUpToLine, Check, Pencil, Trash2, X, Zap } from "lucide-react";
import { useState } from "react";

export interface QueueBarProps {
  sessionId: SessionId;
  messages: readonly QueuedMessage[];
  connected: boolean;
  t: Translate;
  onUpdate(sessionId: SessionId, messageId: QueuedMessageId, text: string): void;
  onRemove(sessionId: SessionId, messageId: QueuedMessageId): void;
  onPromote(sessionId: SessionId, messageId: QueuedMessageId, mode?: QueueMode): void;
}

export function QueueBar({ sessionId, messages, connected, t, onUpdate, onRemove, onPromote }: QueueBarProps) {
  const [editingId, setEditingId] = useState<QueuedMessageId | null>(null);
  const [draft, setDraft] = useState("");

  if (messages.length === 0) return null;

  const commitEdit = (id: QueuedMessageId): void => {
    const trimmed = draft.trim();
    if (trimmed !== "") onUpdate(sessionId, id, trimmed);
    setEditingId(null);
  };

  return (
    <Card size="sm" className="py-2">
      <CardContent className="flex flex-col gap-1.5 px-2.5 text-xs">
        {messages.map((msg) => {
          const isEditing = editingId === msg.id;
          return (
            <div key={msg.id} className="flex items-center gap-1.5">
              <Badge variant={msg.mode === "steer" ? "secondary" : "outline"} className="shrink-0 font-normal">
                {msg.mode === "steer" ? t("composer.queue.modeSteer") : t("composer.queue.modeQueue")}
              </Badge>

              {isEditing ? (
                <div className="flex min-w-0 flex-1 items-center gap-1">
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
                        setEditingId(null);
                      }
                    }}
                  />
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("composer.queue.save")}
                    onClick={() => commitEdit(msg.id)}
                  >
                    <Check className="size-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("composer.queue.cancel")}
                    onClick={() => setEditingId(null)}
                  >
                    <X className="size-3.5" />
                  </Button>
                </div>
              ) : (
                <>
                  <span className="min-w-0 flex-1 truncate text-foreground/90">{msg.text}</span>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            disabled={!connected}
                            aria-label={t("composer.queue.edit")}
                            onClick={() => {
                              setEditingId(msg.id);
                              setDraft(msg.text);
                            }}
                          />
                        }
                      >
                        <Pencil className="size-3" />
                      </TooltipTrigger>
                      <TooltipContent>{t("composer.queue.edit")}</TooltipContent>
                    </Tooltip>

                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            disabled={!connected}
                            aria-label={
                              msg.mode === "queue" ? t("composer.queue.promoteSteer") : t("composer.queue.promoteTop")
                            }
                            onClick={() => onPromote(sessionId, msg.id, "steer")}
                          />
                        }
                      >
                        {msg.mode === "queue" ? <Zap className="size-3" /> : <ArrowUpToLine className="size-3" />}
                      </TooltipTrigger>
                      <TooltipContent>
                        {msg.mode === "queue" ? t("composer.queue.promoteSteer") : t("composer.queue.promoteTop")}
                      </TooltipContent>
                    </Tooltip>

                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            disabled={!connected}
                            aria-label={t("composer.queue.remove")}
                            onClick={() => onRemove(sessionId, msg.id)}
                          />
                        }
                      >
                        <Trash2 className="size-3" />
                      </TooltipTrigger>
                      <TooltipContent>{t("composer.queue.remove")}</TooltipContent>
                    </Tooltip>
                  </div>
                </>
              )}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
