// One turn of the conversation: its items through `conversation.item`, the row of the turns it replaced, and its footer.

import type { SessionId, TurnId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { TurnView } from "@sokami/desktop-sessions";
import type { KeyedSourceHook } from "@sokami/desktop-slots";
import type { Item, ToolCallItem } from "@sokami/host-sessions/protocol";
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

const READ_ONLY_TOOL_NAMES = new Set(["read", "list", "glob", "grep"]);

type RenderSegment = { kind: "single"; item: Item } | { kind: "readGroup"; key: string; items: ToolCallItem[] };

function isInvisibleToolOnlyAssistant(item: Item | undefined): boolean {
  return (
    item !== undefined &&
    item.type === "assistantMessage" &&
    item.error === undefined &&
    !item.blocks.some((block) => block !== undefined && block.type !== "toolCall")
  );
}

function isCollapsibleReadTool(item: Item | undefined): item is ToolCallItem {
  return (
    item !== undefined &&
    item.type === "toolCall" &&
    item.status === "completed" &&
    READ_ONLY_TOOL_NAMES.has(item.toolName)
  );
}

function groupTurnItems(items: readonly (Item | undefined)[]): RenderSegment[] {
  const segments: RenderSegment[] = [];
  let i = 0;
  while (i < items.length) {
    const item = items[i];
    if (item === undefined || isInvisibleToolOnlyAssistant(item)) {
      i += 1;
      continue;
    }
    if (isCollapsibleReadTool(item)) {
      const run: ToolCallItem[] = [item];
      let j = i + 1;
      while (j < items.length) {
        const next = items[j];
        if (next === undefined || isInvisibleToolOnlyAssistant(next)) {
          j += 1;
          continue;
        }
        if (!isCollapsibleReadTool(next)) break;
        run.push(next);
        j += 1;
      }
      if (run.length >= 2) {
        segments.push({ kind: "readGroup", key: `grp:${run[0]?.id ?? i}`, items: run });
        i = j;
        continue;
      }
    }
    segments.push({ kind: "single", item });
    i += 1;
  }
  return segments;
}

function ReadOnlyToolGroup({
  items,
  t,
  renderTool,
}: {
  items: readonly ToolCallItem[];
  t: Translate;
  renderTool(item: ToolCallItem): ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const readCount = items.filter((item) => item.toolName === "read").length;
  const searchCount = items.length - readCount;
  const label =
    readCount > 0 && searchCount > 0
      ? t("conversation.tools.groupMixed", { files: readCount, searches: searchCount })
      : readCount === items.length
        ? t("conversation.tools.groupReadFiles", { files: readCount })
        : t("conversation.tools.groupReadOnly", { count: items.length });

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="flex flex-col gap-1.5">
      <CollapsibleTrigger
        render={
          <button
            type="button"
            className="group/tgrp inline-flex w-fit items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          />
        }
      >
        <ChevronRight className="size-3.5 transition-transform duration-150 group-data-panel-open/tgrp:rotate-90" />
        <span>{label}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-1.5 border-l-2 border-border/70 pl-3">
        {items.map((toolItem) => (
          <div key={toolItem.id} className="min-w-0">
            {renderTool(toolItem)}
          </div>
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Renders the items in the order they were produced, grouping consecutive read-only tool calls cleanly. */
export function Turn(props: TurnProps) {
  const { sessionId, turn, last, connected, retry, fork, t } = props;
  const items = props.useItems({ sessionId, ids: turn.itemIds });
  const segments = groupTurnItems(items);
  // Only a turn that has nothing to show yet (or is counting down an auto-retry) ticks its clock.
  const waiting =
    turn.status === "running" &&
    !items.some((item) => (item?.type === "assistantMessage" && item.blocks.length > 0) || item?.type === "toolCall");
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

  const renderOne = (item: Item) =>
    props.renderItem({
      sessionId,
      item,
      turn: { id: turn.id, status: turn.status, superseded: turn.superseded, last },
      streaming: item.completedAt === undefined,
    });

  return (
    <ContextMenu disabled={!footer.copy && footer.retry === "hidden" && footer.fork === "hidden"}>
      <ContextMenuTrigger className="group/turn flex flex-col gap-4 select-text">
        {segments.map((segment) =>
          segment.kind === "readGroup" ? (
            <ReadOnlyToolGroup key={segment.key} items={segment.items} t={t} renderTool={renderOne} />
          ) : (
            <div key={segment.item.id} className="min-w-0">
              {renderOne(segment.item)}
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
