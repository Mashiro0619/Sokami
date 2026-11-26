// One turn of the conversation: its items through `conversation.item`, the row of the turns it replaced, and its footer.

import type { SessionId, TurnId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { TurnView } from "@sokami/desktop-sessions";
import type { KeyedSourceHook } from "@sokami/desktop-slots";
import { Button } from "@sokami/ui-desktop/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@sokami/ui-desktop/components/context-menu";
import { ChevronRight } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import type { TurnItems, TurnItemsKey } from "../items-source.ts";
import type { ConversationItemProps } from "../slots.ts";
import { replyText, turnFooter } from "../turn-view.ts";
import type { ForkState, RetryState } from "../view-store.ts";
import { useStayInPlace } from "./stay-in-place.ts";
import { TurnFooter } from "./turn-footer.tsx";

/** What every turn of a conversation is given alike. */
export interface TurnContext {
  sessionId: SessionId;
  connected: boolean;
  /** The retry of the session's last turn, under way or failed. */
  retry: RetryState | null;
  /** The fork of the session, at whichever turn, under way or failed. */
  fork: ForkState | null;
  t: Translate;
  formatDuration(ms: number): string;
  useItems: KeyedSourceHook<TurnItemsKey, TurnItems>;
  /** Renders an item through `conversation.item`. */
  renderItem(props: ConversationItemProps): ReactNode;
  onCopy(text: string): Promise<boolean>;
  onRetry(turnId: TurnId): void;
  /** Forks the session after the turn. */
  onFork(turnId: TurnId): void;
}

export interface TurnProps extends TurnContext {
  turn: TurnView;
  /** The turn is the last of the session. */
  last: boolean;
}

/** The time, kept current once a second while `active`: for the wait that counts its seconds. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  // The timer belongs to the browser, not to React state.
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** Renders the items in the order they were produced, whatever their number and types. */
export function Turn(props: TurnProps) {
  const { sessionId, turn, last, connected, retry, fork, t } = props;
  const items = props.useItems({ sessionId, ids: turn.itemIds });
  // Only a turn that has nothing to show yet (or is counting down an auto-retry) ticks its clock.
  const waiting =
    turn.status === "running" && !items.some((item) => item?.type === "assistantMessage" && item.blocks.length > 0);
  const retrying =
    turn.status === "running" && items.some((item) => item?.type === "assistantMessage" && item.retrying !== undefined);
  const now = useNow(waiting || retrying);
  const footer = turnFooter({ turn, items, last, connected, now });
  const mine = retry !== null && retry.turnId === turn.id ? retry : null;
  // The fork after this turn; the one before a message of it belongs to that message.
  const forked = fork !== null && fork.turnId === turn.id && fork.cut === "after" ? fork : null;
  const copy = (): Promise<boolean> => props.onCopy(replyText(items) ?? "");
  const retryDisabled = footer.retry === "disabled" || mine?.phase === "pending";
  const forkBusy = fork?.phase === "pending";

  return (
    <ContextMenu disabled={!footer.copy && footer.retry === "hidden" && footer.fork === "hidden"}>
      <ContextMenuTrigger className="group/turn flex flex-col gap-4 select-text">
        {items.map((item) =>
          item === undefined ? null : (
            <div key={item.id} className="min-w-0">
              {props.renderItem({
                sessionId,
                item,
                turn: { id: turn.id, status: turn.status, superseded: turn.superseded, last },
                streaming: item.completedAt === undefined,
              })}
            </div>
          ),
        )}
        <div className="-mt-2">
          <TurnFooter
            footer={footer}
            last={last}
            retryPending={mine?.phase === "pending"}
            retryError={mine?.phase === "failed" ? mine.error : null}
            forkPending={forked?.phase === "pending"}
            forkBusy={forkBusy}
            forkError={forked?.phase === "failed" ? forked.error : null}
            t={t}
            formatDuration={props.formatDuration}
            onCopy={copy}
            onRetry={() => props.onRetry(turn.id)}
            onFork={() => props.onFork(turn.id)}
          />
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-auto min-w-44">
        {footer.copy ? (
          <ContextMenuItem onClick={() => void copy()}>{t("conversation.status.copy")}</ContextMenuItem>
        ) : null}
        {footer.retry === "hidden" ? null : (
          <ContextMenuItem disabled={retryDisabled} onClick={() => props.onRetry(turn.id)}>
            {t("conversation.status.retry")}
          </ContextMenuItem>
        )}
        {footer.fork === "hidden" ? null : (
          <ContextMenuItem disabled={footer.fork === "disabled" || forkBusy} onClick={() => props.onFork(turn.id)}>
            {t("conversation.fork.action")}
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

export interface ReplacedTurnsProps extends TurnContext {
  /** The retried turns one turn stands for, oldest first. */
  turns: readonly TurnView[];
  open: boolean;
  onOpenChange(open: boolean): void;
}

/** The turns a retry replaced, as one row; expanded they show what they were, dimmed and without "retry". */
export function ReplacedTurns(props: ReplacedTurnsProps) {
  const { turns, open, onOpenChange, ...context } = props;
  const { t } = context;
  const place = useStayInPlace<HTMLButtonElement>(open);
  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => {
        place.mark();
        onOpenChange(next);
      }}
      className="flex flex-col items-start gap-3"
    >
      <CollapsibleTrigger
        render={
          <Button ref={place.ref} variant="ghost" size="xs" className="group/replaced -ml-2 text-muted-foreground" />
        }
      >
        <ChevronRight className="transition-transform duration-150 ease-out group-data-panel-open/replaced:rotate-90" />
        {turns.length === 1
          ? t("conversation.superseded.one")
          : t("conversation.superseded.many", { count: turns.length })}
      </CollapsibleTrigger>
      <CollapsibleContent className="flex w-full flex-col gap-6 border-l-2 border-border pl-3 opacity-60">
        {turns.map((turn) => (
          <Turn key={turn.id} {...context} turn={turn} last={false} />
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}
