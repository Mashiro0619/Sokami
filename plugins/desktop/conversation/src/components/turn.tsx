// One turn of the conversation: its items through `conversation.item`, consecutive reasoning/tool steps unified in
// an official shadcn `Trace`, the row of the turns it replaced, and its footer.

import type { ItemId, SessionId, TurnId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { TurnView } from "@sokami/desktop-sessions";
import type { KeyedSourceHook } from "@sokami/desktop-slots";
import type { Item, SessionMarker, ToolCallItem } from "@sokami/host-sessions/protocol";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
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
import { Bot, ChevronRight, CircleAlert, FilePenLine, FolderSearch, Layers, Terminal } from "lucide-react";
import { Fragment, memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { TurnItems, TurnItemsKey } from "../items-source.ts";
import type { PerformanceUsageMode, ThinkingDisplayMode } from "../settings.ts";
import type { ConversationItemProps, ConversationTurnFooterProps } from "../slots.ts";
import { buildCitationMap, extractTurnSources } from "../sources.ts";
import { summarizeTurnUsage } from "../telemetry.ts";
import {
  groupTurnItems,
  type ItemRenderMode,
  type RenderSegment,
  type ToolGroupKind,
  type ToolGroupStats,
  type TraceEntry,
  type TraceSegmentSummary,
} from "../trace-grouping.ts";
import { replyText, turnFooter } from "../turn-view.ts";
import type { ForkState, RetryState } from "../view-store.ts";
import { SessionSwitchMarkerGroup } from "./session-switch-marker.tsx";
import { useStayInPlace } from "./stay-in-place.ts";
import { TurnFooter } from "./turn-footer.tsx";
import { TurnCitationsContext, TurnSources } from "./turn-sources.tsx";

/** What every turn of a conversation is given alike. */
export interface TurnContext {
  sessionId: SessionId;
  connected: boolean;
  /** Whether completed trace rows show leading semantic icons. */
  showTraceIcons: boolean;
  /** User preference for thinking block expansion (`"expanded"` keeps thinking traces open by default). */
  thinkingDisplay: ThinkingDisplayMode;
  /** User preference for performance & token usage display detail. */
  performanceUsage: PerformanceUsageMode;
  /** Persisted fold state per trace segment / inner tool group key for this session. */
  traceOpen: Readonly<Record<string, boolean>>;
  /** The retry of the session's last turn, under way or failed. */
  retry: RetryState | null;
  /** The fork of the session, at whichever turn, under way or failed. */
  fork: ForkState | null;
  t: Translate;
  formatDuration(ms: number): string;
  useItems: KeyedSourceHook<TurnItemsKey, TurnItems>;
  onReadItem(sessionId: SessionId, turnId: TurnId, itemId: ItemId): Promise<void>;
  /** Renders an item through `conversation.item`. */
  renderItem(props: ConversationItemProps): ReactNode;
  /** Renders contributed cards at the end of a finished turn (`conversation.turn.footer`). */
  renderTurnFooter(props: ConversationTurnFooterProps): ReactNode;
  onCopy(text: string): Promise<boolean>;
  onOpenExternal?(url: string): void;
  onRetry(turnId: TurnId): void;
  /** Forks the session after the turn. */
  onFork(turnId: TurnId): void;
  onTraceOpenChange(traceKey: string, open: boolean): void;
}

export interface TraceReveal {
  turnId: TurnId;
  nonce: number;
  itemId?: string;
}

export interface TurnProps extends TurnContext {
  windowFirstTextMs: number | undefined;
  turn: TurnView;
  /** The turn is the last of the session. */
  last: boolean;
  /** Mid-turn switch markers rendered inline inside this turn. */
  inlineMarkers?: readonly SessionMarker[];
  /** Open the path to the requested item once, even if paging changed its trace or group key. */
  traceReveal?: TraceReveal;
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

function toolGroupLabel(groupKind: ToolGroupKind, stats: ToolGroupStats, t: Translate): string {
  if (groupKind === "shell") {
    return t("conversation.tools.groupShell", { count: stats.count });
  }
  if (groupKind === "edit") {
    if (stats.addedLines > 0 || stats.removedLines > 0) {
      return t("conversation.tools.groupEditFilesStats", {
        files: stats.fileCount,
        added: stats.addedLines,
        removed: stats.removedLines,
      });
    }
    return t("conversation.tools.groupEditFiles", { files: stats.fileCount });
  }
  if (stats.readCount > 0 && stats.searchCount > 0) {
    return t("conversation.tools.groupMixed", { files: stats.readCount, searches: stats.searchCount });
  }
  if (stats.readCount === stats.count) {
    return t("conversation.tools.groupReadFiles", { files: stats.readCount });
  }
  return t("conversation.tools.groupReadOnly", { count: stats.count });
}

function toolGroupIcon(groupKind: ToolGroupKind): ReactNode {
  if (groupKind === "shell") return <Terminal />;
  if (groupKind === "edit") return <FilePenLine />;
  return <FolderSearch />;
}

function ToolGroupRow({
  groupKey,
  groupKind,
  items,
  stats,
  showIcons,
  open,
  onOpenChange,
  t,
  formatDuration,
  renderTool,
}: {
  groupKey: string;
  groupKind: ToolGroupKind;
  items: readonly ToolCallItem[];
  stats: ToolGroupStats;
  showIcons: boolean;
  open: boolean;
  onOpenChange(key: string, open: boolean): void;
  t: Translate;
  formatDuration(ms: number): string;
  renderTool(item: ToolCallItem): ReactNode;
}) {
  const label = toolGroupLabel(groupKind, stats, t);
  const showDuration = groupKind === "shell" && stats.totalDurationMs >= 1000;

  return (
    <TraceCollapsible open={open} onOpenChange={(next) => onOpenChange(groupKey, next)}>
      <TraceCollapsibleTrigger>
        <TraceLine>
          {showIcons ? <TraceIcon>{toolGroupIcon(groupKind)}</TraceIcon> : null}
          <TraceTitle>{label}</TraceTitle>
          {showDuration ? <TraceDescription>{formatDuration(stats.totalDurationMs)}</TraceDescription> : null}
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <Trace>
          {items.map((toolItem) => (
            <div key={toolItem.id} data-reading-item={toolItem.id} className="min-w-0 empty:hidden">
              {renderTool(toolItem)}
            </div>
          ))}
        </Trace>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function traceSummaryLabel(summary: TraceSegmentSummary, t: Translate): string {
  const parts: string[] = [];
  if (summary.shellCount > 0) parts.push(t("conversation.trace.partShell", { count: summary.shellCount }));
  if (summary.editCallCount > 0) parts.push(t("conversation.trace.partEdit", { count: summary.editFileCount }));
  if (summary.readCount > 0) parts.push(t("conversation.trace.partRead", { count: summary.readCount }));
  if (summary.searchCount > 0) parts.push(t("conversation.trace.partSearch", { count: summary.searchCount }));
  if (summary.otherToolCount > 0) parts.push(t("conversation.trace.partOther", { count: summary.otherToolCount }));
  if (parts.length === 0 && summary.thinkingCount > 0) {
    parts.push(t("conversation.trace.partThinking", { count: summary.thinkingCount }));
  }
  return t("conversation.trace.summaryPrefix", { parts: parts.join(" · ") });
}

function TraceEntriesList({
  readingKey,
  entries,
  showIcons,
  traceOpen,
  onTraceOpenChange,
  t,
  formatDuration,
  renderOne,
}: {
  readingKey?: string;
  entries: readonly TraceEntry[];
  showIcons: boolean;
  traceOpen: Readonly<Record<string, boolean>>;
  onTraceOpenChange(key: string, open: boolean): void;
  t: Translate;
  formatDuration(ms: number): string;
  renderOne(item: Item, renderMode?: ItemRenderMode): ReactNode;
}) {
  return (
    <Trace data-reading-item={readingKey}>
      {entries.map((entry) =>
        entry.kind === "toolGroup" ? (
          <ToolGroupRow
            key={entry.key}
            groupKey={entry.key}
            groupKind={entry.groupKind}
            items={entry.items}
            stats={entry.stats}
            showIcons={showIcons}
            open={traceOpen[entry.key] === true}
            onOpenChange={onTraceOpenChange}
            t={t}
            formatDuration={formatDuration}
            renderTool={(tool) => renderOne(tool, "all")}
          />
        ) : (
          <div
            key={entry.renderMode === "leadingThinkingOnly" ? `thinking:${entry.item.id}` : entry.item.id}
            data-reading-item={entry.renderMode === "leadingThinkingOnly" ? undefined : entry.item.id}
            className="min-w-0 empty:hidden"
          >
            {renderOne(entry.item, entry.renderMode)}
          </div>
        ),
      )}
    </Trace>
  );
}

function TraceSegmentView({
  segment,
  showIcons,
  thinkingDisplay,
  traceOpen,
  onTraceOpenChange,
  t,
  formatDuration,
  renderOne,
}: {
  segment: Extract<RenderSegment, { kind: "trace" }>;
  showIcons: boolean;
  thinkingDisplay: ThinkingDisplayMode;
  traceOpen: Readonly<Record<string, boolean>>;
  onTraceOpenChange(key: string, open: boolean): void;
  t: Translate;
  formatDuration(ms: number): string;
  renderOne(item: Item, renderMode?: ItemRenderMode): ReactNode;
}) {
  if (!segment.shouldAutoCollapse) {
    return (
      <TraceEntriesList
        readingKey={segment.key}
        entries={segment.entries}
        showIcons={showIcons}
        traceOpen={traceOpen}
        onTraceOpenChange={onTraceOpenChange}
        t={t}
        formatDuration={formatDuration}
        renderOne={renderOne}
      />
    );
  }

  const hasExpandedInnerGroup = segment.entries.some(
    (entry) => entry.kind === "toolGroup" && traceOpen[entry.key] === true,
  );
  const defaultOpen = hasExpandedInnerGroup || (thinkingDisplay === "expanded" && segment.summary.thinkingCount > 0);
  const open = traceOpen[segment.key] ?? defaultOpen;
  const label = traceSummaryLabel(segment.summary, t);
  const hasErrors = segment.summary.errorCount > 0;
  const showDuration = segment.summary.totalDurationMs >= 1000;

  return (
    <Trace data-reading-item={segment.key}>
      <TraceCollapsible open={open} onOpenChange={(next) => onTraceOpenChange(segment.key, next)}>
        <TraceCollapsibleTrigger>
          <TraceLine status={hasErrors ? "error" : undefined}>
            {hasErrors ? (
              <TraceIcon>
                <CircleAlert />
              </TraceIcon>
            ) : showIcons ? (
              <TraceIcon>
                <Layers />
              </TraceIcon>
            ) : null}
            <TraceTitle>{label}</TraceTitle>
            {hasErrors ? (
              <TraceDescription className="text-destructive">
                {t("conversation.trace.errorCount", { count: segment.summary.errorCount })}
              </TraceDescription>
            ) : null}
            {showDuration ? (
              <TraceDescription>{formatDuration(segment.summary.totalDurationMs)}</TraceDescription>
            ) : null}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <TraceEntriesList
            entries={segment.entries}
            showIcons={showIcons}
            traceOpen={traceOpen}
            onTraceOpenChange={onTraceOpenChange}
            t={t}
            formatDuration={formatDuration}
            renderOne={renderOne}
          />
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

/** Streaming text changes stay local to the item. Its parent only tracks grouping and status. */
function StreamingItem({ context, props }: { context: TurnContext; props: ConversationItemProps }) {
  const ids = useMemo(() => [props.item.id], [props.item.id]);
  const [item] = context.useItems({ sessionId: context.sessionId, ids });
  return item ? context.renderItem({ ...props, item, streaming: item.completedAt === undefined }) : null;
}

function DeferredItem({ item, turnId, context }: { item: Item; turnId: TurnId; context: TurnContext }) {
  const [state, setState] = useState<"idle" | "reading" | "error">("idle");
  if (!item.deferred) return null;
  const preview =
    item.type === "userMessage" || item.type === "executorMessage"
      ? item.text
      : item.type === "assistantMessage"
        ? item.blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
        : item.type === "toolCall"
          ? item.outputPreview
          : null;
  return (
    <div className="flex flex-col items-start gap-2 rounded-lg border px-3 py-2">
      {item.type === "userMessage" && item.missingResourceIds?.length ? (
        <span className="text-xs text-muted-foreground">
          {context.t("conversation.history.unavailableAttachments", { count: item.missingResourceIds.length })}
        </span>
      ) : null}
      {preview ? <div className="line-clamp-4 whitespace-pre-wrap break-words text-sm">{preview}</div> : null}
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {context.t("conversation.history.preview", { bytes: item.deferred.bytes })}
        <Button
          variant="outline"
          size="sm"
          disabled={!context.connected || state === "reading"}
          onClick={() => {
            setState("reading");
            void context.onReadItem(context.sessionId, turnId, item.id).then(
              () => setState("idle"),
              () => setState("error"),
            );
          }}
        >
          {context.t(state === "reading" ? "conversation.history.reading" : "conversation.history.loadItem")}
        </Button>
        {state === "error" ? (
          <span role="alert" className="text-destructive">
            {context.t("conversation.history.itemFailed")}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/** Renders the items in the order they were produced, collapsing settled multi-step thinking & tool traces cleanly. */
export const Turn = memo(function Turn(props: TurnProps) {
  const { sessionId, turn, last, connected, retry, fork, t, inlineMarkers, traceReveal } = props;
  const items = props.useItems({ sessionId, ids: turn.itemIds, structure: true });
  const segments = useMemo(
    () => groupTurnItems(items, turn.status, inlineMarkers),
    [items, turn.status, inlineMarkers],
  );
  const { traceOpen, onTraceOpenChange } = props;
  const lastExpandedNonceRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!traceReveal || lastExpandedNonceRef.current === traceReveal.nonce) return;
    if (turn.itemIds.length > 0 && items.every((item) => item === undefined)) return;
    const { itemId } = traceReveal;
    if (itemId && !items.some((item) => item?.id === itemId)) return;
    lastExpandedNonceRef.current = traceReveal.nonce;
    for (const seg of segments) {
      if (seg.kind !== "trace") continue;
      const matches = itemId
        ? seg.entries.filter((entry) =>
            entry.kind === "toolGroup" ? entry.items.some((item) => item.id === itemId) : entry.item.id === itemId,
          )
        : seg.entries;
      if (!matches.length) continue;
      if (traceOpen[seg.key] !== true) onTraceOpenChange(seg.key, true);
      for (const entry of matches) {
        if (entry.kind === "toolGroup" && traceOpen[entry.key] !== true) {
          onTraceOpenChange(entry.key, true);
        }
      }
    }
  }, [traceReveal, items, turn.itemIds.length, segments, traceOpen, onTraceOpenChange]);
  // Only a turn that has nothing to show yet (or is counting down an auto-retry) ticks its clock.
  const waiting =
    turn.status === "running" &&
    !items.some(
      (item) =>
        (item?.type === "assistantMessage" && item.blocks.length > 0) ||
        item?.type === "toolCall" ||
        item?.type === "executorActivity" ||
        (item?.type === "executorMessage" &&
          (item.text !== "" || (item.thinking !== undefined && item.thinking !== ""))),
    );
  const retrying =
    turn.status === "running" && items.some((item) => item?.type === "assistantMessage" && item.retrying !== undefined);
  const now = useNow(waiting || retrying);
  const computedFooter = turnFooter({ turn, items, last, connected, now });
  const footer = items.some((item) => item?.deferred !== undefined)
    ? { ...computedFooter, copy: false }
    : computedFooter;
  const { windowFirstTextMs } = props;
  const turnUsage = useMemo(() => {
    if (turn.status === "running" || turn.partialStart || turn.partialEnd) return null;
    const usage = summarizeTurnUsage(items);
    return usage && windowFirstTextMs !== undefined ? { ...usage, windowFirstTextMs } : usage;
  }, [turn.status, turn.partialStart, turn.partialEnd, items, windowFirstTextMs]);
  const mine = retry !== null && retry.turnId === turn.id ? retry : null;
  // The fork after this turn; the one before a message of it belongs to that message.
  const forked = fork !== null && fork.turnId === turn.id && fork.cut === "after" ? fork : null;
  const copy = (): Promise<boolean> => props.onCopy(replyText(items) ?? "");
  const retryDisabled = footer.retry === "disabled" || mine?.phase === "pending";
  const forkBusy = fork?.phase === "pending";

  const renderOne = (item: Item, renderMode: ItemRenderMode = "all") => {
    if (item.deferred) return <DeferredItem item={item} turnId={turn.id} context={props} />;
    const payload: ConversationItemProps = {
      sessionId,
      item,
      turn: {
        id: turn.id,
        status: turn.status,
        superseded: turn.superseded,
        last,
        ...(turn.executor === undefined ? {} : { executor: turn.executor }),
      },
      streaming: item.completedAt === undefined,
      showTraceIcons: props.showTraceIcons,
      ...(renderMode === "all" ? {} : { renderMode }),
    };
    return payload.streaming ? <StreamingItem context={props} props={payload} /> : props.renderItem(payload);
  };

  // Memoize settled tool call references so streaming assistant text deltas never rebuild `sources`/`citationMap`
  // or invalidate `memo(Markdown)` on already-stable blocks.
  const settledToolsRef = useRef<readonly ToolCallItem[]>([]);
  const nextSettledTools: ToolCallItem[] = [];
  let unavailableOutputs = 0;
  for (const item of items) {
    if (item?.type === "toolCall" || item?.type === "planProposal") {
      unavailableOutputs += item.missingResourceIds?.length ?? 0;
    }
    if (item !== undefined && item.type === "toolCall" && item.status === "completed" && item.isError !== true) {
      nextSettledTools.push(item);
    }
  }
  const prevSettled = settledToolsRef.current;
  const settledChanged =
    nextSettledTools.length !== prevSettled.length || nextSettledTools.some((item, idx) => item !== prevSettled[idx]);
  if (settledChanged) {
    settledToolsRef.current = nextSettledTools;
  }
  const settledTools = settledToolsRef.current;

  const sources = useMemo(() => extractTurnSources(settledTools), [settledTools]);
  const citationMap = useMemo(() => buildCitationMap(sources), [sources]);

  return (
    <TurnCitationsContext.Provider value={citationMap}>
      <ContextMenu disabled={!footer.copy && footer.retry === "hidden" && footer.fork === "hidden"}>
        <ContextMenuTrigger data-reading-turn={turn.id} className="group/turn flex flex-col gap-2 select-text">
          <div className="hidden flex-col gap-4 has-[>:not(:empty)]:flex">
            {turn.partialStart ? (
              <p className="text-center text-xs text-muted-foreground">{t("conversation.history.partialStart")}</p>
            ) : null}
            {unavailableOutputs > 0 ? (
              <div className="flex items-start gap-1.5 text-xs text-muted-foreground">
                <CircleAlert aria-hidden="true" className="size-4 shrink-0 text-warning" />
                {t("conversation.history.unavailableOutputs", { count: unavailableOutputs })}
              </div>
            ) : null}
            {turn.executor !== undefined ? (
              <div className="not-last:-mb-2 flex items-center gap-1.5">
                <Badge variant="secondary" className="gap-1 text-xs font-normal text-muted-foreground">
                  <Bot className="size-3" aria-hidden="true" />
                  {t("conversation.executor.badge", { name: turn.executor.name ?? turn.executor.kind })}
                </Badge>
              </div>
            ) : null}
            {segments.map((segment) =>
              segment.kind === "trace" ? (
                <TraceSegmentView
                  key={segment.key}
                  segment={segment}
                  showIcons={props.showTraceIcons}
                  thinkingDisplay={props.thinkingDisplay}
                  traceOpen={props.traceOpen}
                  onTraceOpenChange={props.onTraceOpenChange}
                  t={t}
                  formatDuration={props.formatDuration}
                  renderOne={renderOne}
                />
              ) : segment.kind === "collab" ? (
                <Trace key={segment.key} data-reading-item={segment.key}>
                  {segment.items.map((toolItem) => (
                    <div key={toolItem.id} data-reading-item={toolItem.id} className="min-w-0 empty:hidden">
                      {renderOne(toolItem, "all")}
                    </div>
                  ))}
                </Trace>
              ) : segment.kind === "markers" ? (
                <SessionSwitchMarkerGroup key={segment.key} markers={segment.markers} t={t} />
              ) : (
                <div key={segment.item.id} data-reading-item={segment.item.id} className="min-w-0 empty:hidden">
                  {renderOne(segment.item, segment.renderMode)}
                </div>
              ),
            )}
            {turn.partialEnd ? (
              <p className="text-center text-xs text-muted-foreground">{t("conversation.history.partialEnd")}</p>
            ) : null}
            {!turn.partialEnd &&
            turn.status === "failed" &&
            !items.some((item) => item === undefined) &&
            !items.some(
              (item) =>
                item !== undefined &&
                ((item.type === "assistantMessage" && item.error !== undefined) ||
                  (item.type === "executorMessage" && item.error !== undefined)),
            ) ? (
              <Alert variant="destructive">
                <CircleAlert aria-hidden="true" />
                <AlertDescription>
                  {turn.error !== undefined && turn.error.trim() !== ""
                    ? turn.error
                    : t(
                        last && !turn.superseded && turn.executor === undefined
                          ? "conversation.status.failedFallback"
                          : "conversation.status.failedFallbackNoRetry",
                      )}
                </AlertDescription>
              </Alert>
            ) : null}
            {turn.status !== "running" && sources.length > 0 ? (
              <TurnSources sources={sources} t={t} onOpenExternal={props.onOpenExternal} onCopy={props.onCopy} />
            ) : null}
            {turn.status !== "running" && !turn.partialEnd ? (
              <div className="flex flex-col gap-2 empty:hidden">
                {props.renderTurnFooter({
                  sessionId,
                  turn: {
                    id: turn.id,
                    status: turn.status,
                    superseded: turn.superseded,
                    last,
                    ...(turn.executor === undefined ? {} : { executor: turn.executor }),
                  },
                })}
              </div>
            ) : null}
          </div>
          <TurnFooter
            footer={footer}
            turnUsage={turnUsage}
            performanceUsage={props.performanceUsage}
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
        </ContextMenuTrigger>
        <ContextMenuContent className="w-auto min-w-44">
          {footer.copy ? (
            <ContextMenuItem onClick={() => void copy()}>{t("conversation.status.copy")}</ContextMenuItem>
          ) : null}
          {footer.retry === "hidden" ? null : (
            <ContextMenuItem disabled={retryDisabled} onClick={() => props.onRetry(turn.id)}>
              {t(last ? "conversation.status.retry" : "conversation.status.retryFork")}
            </ContextMenuItem>
          )}
          {footer.fork === "hidden" ? null : (
            <ContextMenuItem disabled={footer.fork === "disabled" || forkBusy} onClick={() => props.onFork(turn.id)}>
              {t("conversation.fork.action")}
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      </ContextMenu>
    </TurnCitationsContext.Provider>
  );
});

export interface ReplacedTurnsProps extends TurnContext {
  windowTimes: ReadonlyMap<TurnId, number> | undefined;
  /** The retried turns one turn stands for, oldest first. */
  turns: readonly TurnView[];
  expandedReveal: TraceReveal | null;
  /** Mid-turn switch markers keyed by turn ID. */
  inlineByTurn?: ReadonlyMap<TurnId, readonly SessionMarker[]>;
  /** Between-attempt switch markers rendered after a superseded turn inside the expanded list. */
  afterTurn?: ReadonlyMap<TurnId, readonly SessionMarker[]>;
  open: boolean;
  onOpenChange(open: boolean): void;
}

/** The turns a retry replaced, as one row; expanded they show what they were, dimmed and without "retry". */
export function ReplacedTurns(props: ReplacedTurnsProps) {
  const { turns, windowTimes, expandedReveal, inlineByTurn, afterTurn, open, onOpenChange, ...context } = props;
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
      <CollapsibleContent className="flex w-full flex-col gap-6 border-l border-border/75 pl-3.5 text-muted-foreground opacity-85">
        {turns.map((turn) => {
          const inlineMarkers = inlineByTurn?.get(turn.id);
          const trailingMarkers = afterTurn?.get(turn.id);
          return (
            <Fragment key={turn.id}>
              <Turn
                {...context}
                turn={turn}
                windowFirstTextMs={windowTimes?.get(turn.id)}
                last={false}
                {...(expandedReveal?.turnId === turn.id ? { traceReveal: expandedReveal } : {})}
                {...(inlineMarkers === undefined ? {} : { inlineMarkers })}
              />
              {trailingMarkers === undefined ? null : <SessionSwitchMarkerGroup markers={trailingMarkers} t={t} />}
            </Fragment>
          );
        })}
      </CollapsibleContent>
    </Collapsible>
  );
}
