// One turn of the conversation: its items through `conversation.item`, consecutive reasoning/tool steps unified in
// an official shadcn `Trace`, the row of the turns it replaced, and its footer.

import type { SessionId, TurnId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { TurnView } from "@sokami/desktop-sessions";
import type { KeyedSourceHook } from "@sokami/desktop-slots";
import type { Item, SessionMarker, ToolCallItem } from "@sokami/host-sessions/protocol";
import { Button } from "@sokami/ui-desktop/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@sokami/ui-desktop/components/context-menu";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@sokami/ui-desktop/components/trace";
import { ChevronRight, FilePenLine, FolderSearch, Layers, Terminal } from "lucide-react";
import { Fragment, type ReactNode, useEffect, useState } from "react";
import type { TurnItems, TurnItemsKey } from "../items-source.ts";
import type { ConversationItemProps, ConversationTurnFooterProps } from "../slots.ts";
import { groupTurnItems, type ToolBatchStats, type ToolBatchSubEntry, type ToolGroupKind } from "../trace-grouping.ts";
import { replyText, turnFooter } from "../turn-view.ts";
import type { ForkState, RetryState } from "../view-store.ts";
import { SessionSwitchMarkerGroup } from "./session-switch-marker.tsx";
import { useStayInPlace } from "./stay-in-place.ts";
import { TurnFooter } from "./turn-footer.tsx";

/** What every turn of a conversation is given alike. */
export interface TurnContext {
  sessionId: SessionId;
  connected: boolean;
  /** Whether completed trace rows show leading semantic icons. */
  showTraceIcons: boolean;
  /** The retry of the session's last turn, under way or failed. */
  retry: RetryState | null;
  /** The fork of the session, at whichever turn, under way or failed. */
  fork: ForkState | null;
  t: Translate;
  formatDuration(ms: number): string;
  useItems: KeyedSourceHook<TurnItemsKey, TurnItems>;
  /** Renders an item through `conversation.item`. */
  renderItem(props: ConversationItemProps): ReactNode;
  /** Renders contributed cards at the end of a finished turn (`conversation.turn.footer`). */
  renderTurnFooter(props: ConversationTurnFooterProps): ReactNode;
  onCopy(text: string): Promise<boolean>;
  onRetry(turnId: TurnId): void;
  /** Forks the session after the turn. */
  onFork(turnId: TurnId): void;
}

export interface TurnProps extends TurnContext {
  turn: TurnView;
  /** The turn is the last of the session. */
  last: boolean;
  /** Mid-turn switch markers rendered inline inside this turn. */
  inlineMarkers?: readonly SessionMarker[];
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

function toolBatchLabel(groupKind: ToolGroupKind, stats: ToolBatchStats, t: Translate): string {
  if (groupKind === "shell") {
    return t("conversation.tools.groupShell", { count: stats.count });
  }
  if (groupKind === "edit") {
    if (stats.addedLines > 0 || stats.removedLines > 0) {
      return t("conversation.tools.groupEditFilesStats", {
        files: stats.editFileCount,
        added: stats.addedLines,
        removed: stats.removedLines,
      });
    }
    return t("conversation.tools.groupEditFiles", { files: stats.editFileCount });
  }
  if (groupKind === "read") {
    if (stats.readCount > 0 && stats.searchCount > 0) {
      return t("conversation.tools.groupMixed", { files: stats.readCount, searches: stats.searchCount });
    }
    if (stats.readCount === stats.count) {
      return t("conversation.tools.groupReadFiles", { files: stats.readCount });
    }
    return t("conversation.tools.groupReadOnly", { count: stats.count });
  }
  const parts: string[] = [];
  if (stats.shellCount > 0) parts.push(t("conversation.trace.partShell", { count: stats.shellCount }));
  if (stats.editCallCount > 0) parts.push(t("conversation.trace.partEdit", { count: stats.editFileCount }));
  if (stats.readCount > 0) parts.push(t("conversation.trace.partRead", { count: stats.readCount }));
  if (stats.searchCount > 0) parts.push(t("conversation.trace.partSearch", { count: stats.searchCount }));
  if (stats.otherToolCount > 0) parts.push(t("conversation.trace.partOther", { count: stats.otherToolCount }));
  return t("conversation.trace.summaryPrefix", { parts: parts.join(" · ") });
}

function toolBatchIcon(groupKind: ToolGroupKind): ReactNode {
  if (groupKind === "shell") return <Terminal />;
  if (groupKind === "edit") return <FilePenLine />;
  if (groupKind === "read") return <FolderSearch />;
  return <Layers />;
}

function ToolBatchRow({
  groupKind,
  subEntries,
  stats,
  showIcons,
  t,
  formatDuration,
  renderTool,
}: {
  groupKind: ToolGroupKind;
  subEntries: readonly ToolBatchSubEntry[];
  stats: ToolBatchStats;
  showIcons: boolean;
  t: Translate;
  formatDuration(ms: number): string;
  renderTool(item: ToolCallItem): ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const label = toolBatchLabel(groupKind, stats, t);
  const showDuration = (groupKind === "shell" || groupKind === "mixed") && stats.totalDurationMs >= 1000;

  return (
    <TraceCollapsible open={open} onOpenChange={setOpen}>
      <TraceCollapsibleTrigger>
        <TraceLine>
          {showIcons ? <TraceIcon>{toolBatchIcon(groupKind)}</TraceIcon> : null}
          <TraceTitle>{label}</TraceTitle>
          {showDuration ? <TraceDescription>{formatDuration(stats.totalDurationMs)}</TraceDescription> : null}
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <Trace>
          {subEntries.map((sub) =>
            sub.kind === "subGroup" ? (
              <ToolBatchRow
                key={sub.key}
                groupKind={sub.groupKind}
                subEntries={sub.items.map((item) => ({ kind: "item" as const, item }))}
                stats={sub.stats}
                showIcons={showIcons}
                t={t}
                formatDuration={formatDuration}
                renderTool={renderTool}
              />
            ) : (
              <Fragment key={sub.item.id}>{renderTool(sub.item)}</Fragment>
            ),
          )}
        </Trace>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

/** Renders the items in the order they were produced, keeping thinking milestones outside collapsed tool batches. */
export function Turn(props: TurnProps) {
  const { sessionId, turn, last, connected, retry, fork, t, inlineMarkers = [] } = props;
  const items = props.useItems({ sessionId, ids: turn.itemIds });
  const segments = groupTurnItems(items, turn.status, inlineMarkers);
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
      showTraceIcons: props.showTraceIcons,
    });

  return (
    <ContextMenu disabled={!footer.copy && footer.retry === "hidden" && footer.fork === "hidden"}>
      <ContextMenuTrigger className="group/turn flex flex-col gap-4 select-text">
        {segments.map((segment) =>
          segment.kind === "trace" ? (
            <Trace key={segment.key}>
              {segment.entries.map((entry) =>
                entry.kind === "toolBatch" ? (
                  <ToolBatchRow
                    key={entry.key}
                    groupKind={entry.groupKind}
                    subEntries={entry.subEntries}
                    stats={entry.stats}
                    showIcons={props.showTraceIcons}
                    t={t}
                    formatDuration={props.formatDuration}
                    renderTool={renderOne}
                  />
                ) : (
                  <Fragment key={entry.item.id}>{renderOne(entry.item)}</Fragment>
                ),
              )}
            </Trace>
          ) : segment.kind === "markers" ? (
            <SessionSwitchMarkerGroup key={segment.key} markers={segment.markers} t={t} />
          ) : (
            <div key={segment.item.id} className="min-w-0">
              {renderOne(segment.item)}
            </div>
          ),
        )}
        {turn.status !== "running" ? (
          <div className="flex flex-col gap-2 empty:hidden">
            {props.renderTurnFooter({
              sessionId,
              turn: { id: turn.id, status: turn.status, superseded: turn.superseded, last },
            })}
          </div>
        ) : null}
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
  /** Mid-turn switch markers keyed by turn ID. */
  inlineByTurn?: ReadonlyMap<TurnId, readonly SessionMarker[]>;
  /** Between-attempt switch markers rendered after a superseded turn inside the expanded list. */
  afterTurn?: ReadonlyMap<TurnId, readonly SessionMarker[]>;
  open: boolean;
  onOpenChange(open: boolean): void;
}

/** The turns a retry replaced, as one row; expanded they show what they were, dimmed and without "retry". */
export function ReplacedTurns(props: ReplacedTurnsProps) {
  const { turns, inlineByTurn, afterTurn, open, onOpenChange, ...context } = props;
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
        {turns.map((turn) => {
          const inlineMarkers = inlineByTurn?.get(turn.id);
          const trailingMarkers = afterTurn?.get(turn.id);
          return (
            <Fragment key={turn.id}>
              <Turn {...context} turn={turn} last={false} {...(inlineMarkers === undefined ? {} : { inlineMarkers })} />
              {trailingMarkers === undefined ? null : <SessionSwitchMarkerGroup markers={trailingMarkers} t={t} />}
            </Fragment>
          );
        })}
      </CollapsibleContent>
    </Collapsible>
  );
}
