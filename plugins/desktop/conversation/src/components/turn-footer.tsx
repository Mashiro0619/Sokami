// What stands below a turn's items: the status line, "copy", "retry" and "fork from here", the model and time
// taken, and a retry or a fork that failed.

import type { Translate } from "@sokami/desktop-i18n";
import type { AssistantMessageItem, CacheBreakDiagnostic } from "@sokami/host-sessions/protocol";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Button } from "@sokami/ui-desktop/components/button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@sokami/ui-desktop/components/hover-card";
import { MessageFooter } from "@sokami/ui-desktop/components/message";
import { Popover, PopoverContent, PopoverTrigger } from "@sokami/ui-desktop/components/popover";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Database, GitFork, RefreshCcw, TriangleAlert } from "lucide-react";
import type { ShownError } from "../errors.ts";
import type { PerformanceUsageMode } from "../settings.ts";
import {
  formatCacheHitPercent,
  formatCompactTokens,
  formatExactTokens,
  formatTelemetryDuration,
  formatTokensPerSecond,
  resolveEffectiveTps,
  type TurnUsageSummary,
} from "../telemetry.ts";
import { inputTokens, type TurnFooter as TurnFooterModel } from "../turn-view.ts";
import { CopyButton } from "./copy-button.tsx";

const REASONING = {
  off: "conversation.reasoning.off",
  minimal: "conversation.reasoning.minimal",
  low: "conversation.reasoning.low",
  medium: "conversation.reasoning.medium",
  high: "conversation.reasoning.high",
  xhigh: "conversation.reasoning.xhigh",
  max: "conversation.reasoning.max",
} as const satisfies Record<AssistantMessageItem["request"]["reasoning"], string>;

function formatModelList(models: readonly string[]): string {
  const locale =
    typeof document !== "undefined" && document.documentElement.lang !== "" ? document.documentElement.lang : undefined;
  try {
    return new Intl.ListFormat(locale, { type: "conjunction", style: "narrow" }).format(models);
  } catch {
    return models.join(", ");
  }
}

/** The model's name as a text button; what the request was made with shows in a HoverCard when pointing or focusing. */
function ModelInfo({
  item,
  turnUsage,
  t,
}: {
  item: AssistantMessageItem;
  turnUsage: TurnUsageSummary | null;
  t: Translate;
}) {
  const { provider, model, reasoning } = item.request;
  const usage = item.usage;
  const shownInput = turnUsage !== null ? turnUsage.promptTokens : usage !== undefined ? inputTokens(usage) : null;
  const shownOutput = turnUsage !== null ? turnUsage.outputTokens : usage !== undefined ? usage.outputTokens : null;
  return (
    <HoverCard>
      <HoverCardTrigger
        delay={250}
        closeDelay={150}
        render={
          <Button
            type="button"
            variant="plain"
            size="xs"
            className="h-6 min-w-0 max-w-full cursor-default px-1 font-normal text-muted-foreground hover:text-foreground"
          />
        }
      >
        <span className="truncate">{model.name}</span>
      </HoverCardTrigger>
      <HoverCardContent side="top" align="end" className="flex w-auto max-w-xs flex-col gap-1 text-xs">
        <span>{t("conversation.status.provider", { name: provider.name })}</span>
        <span>
          {model.name === model.modelId
            ? t("conversation.status.model", { name: model.name })
            : t("conversation.status.modelWithId", { name: model.name, modelId: model.modelId })}
        </span>
        <span>{t("conversation.status.reasoning", { level: t(REASONING[reasoning]) })}</span>
        {shownInput !== null && shownOutput !== null ? (
          <span className="text-muted-foreground tabular-nums">
            {t("conversation.status.usage", {
              input: formatExactTokens(shownInput),
              output: formatExactTokens(shownOutput),
            })}
          </span>
        ) : null}
      </HoverCardContent>
    </HoverCard>
  );
}

function formatCacheBreakReason(diag: CacheBreakDiagnostic, t: Translate): string {
  switch (diag.reason) {
    case "tools_changed": {
      const base = t("conversation.stats.cacheBreak.tools_changed");
      const parts: string[] = [];
      if (diag.addedTools !== undefined && diag.addedTools.length > 0) parts.push(`+${diag.addedTools.join(", ")}`);
      if (diag.removedTools !== undefined && diag.removedTools.length > 0)
        parts.push(`-${diag.removedTools.join(", ")}`);
      if (diag.modifiedTools !== undefined && diag.modifiedTools.length > 0) {
        parts.push(`~${diag.modifiedTools.join(", ")}`);
      }
      return parts.length > 0
        ? t("conversation.stats.cacheBreak.toolsDetail", { base, detail: parts.join(" ") })
        : base;
    }
    case "system_changed":
      return t("conversation.stats.cacheBreak.system_changed");
    case "prefix_mutated":
      return t("conversation.stats.cacheBreak.prefix_mutated", { index: (diag.firstDiffIndex ?? 0) + 1 });
    case "params_changed":
      return t("conversation.stats.cacheBreak.params_changed", {
        params: diag.changedParams?.join(", ") ?? "",
      });
    case "ttl_or_upstream_evicted":
      return t("conversation.stats.cacheBreak.ttl_or_upstream_evicted", {
        elapsed: formatTelemetryDuration(diag.elapsedMs, t),
      });
  }
}

/** Clickable whole-turn token usage trigger opening a detailed accounting Popover. */
function TurnUsagePopover({ usage, t }: { usage: TurnUsageSummary; t: Translate }) {
  const totalCompact = t("conversation.stats.tokenCount", { count: formatCompactTokens(usage.totalTokens) });
  const totalExact = t("conversation.stats.tokenCount", { count: formatExactTokens(usage.totalTokens) });
  const cacheHit = formatCacheHitPercent(usage.cacheReadTokens, usage.promptTokens, 1);
  const speed = resolveEffectiveTps(usage);

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-label={t("conversation.stats.turnUsageLabel", { total: totalCompact })}
            className="h-6 shrink-0 gap-1 px-1.5 font-normal text-muted-foreground tabular-nums hover:text-foreground data-popup-open:bg-accent data-popup-open:text-foreground"
          />
        }
      >
        <Database className="size-3 shrink-0" aria-hidden="true" />
        <span>{totalCompact}</span>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" sideOffset={8} className="w-76 gap-2.5 p-3.5 text-xs">
        <div className="flex items-center justify-between gap-3">
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
            <Database className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{t("conversation.stats.turnUsageTitle")}</span>
          </span>
          <span className="shrink-0 font-medium text-foreground tabular-nums">{totalExact}</span>
        </div>
        <Separator />
        <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1.5 text-xs">
          {usage.steps > 1 ? (
            <>
              <dt className="text-muted-foreground">{t("conversation.stats.stepsLabel")}</dt>
              <dd className="text-right font-medium text-foreground tabular-nums">
                {t("conversation.stats.stepsOnly", { count: usage.steps })}
              </dd>
            </>
          ) : null}
          {usage.models.length > 0 ? (
            <>
              <dt className="text-muted-foreground">{t("conversation.stats.modelLabel")}</dt>
              <dd className="min-w-0 text-right font-normal break-words text-foreground">
                {formatModelList(usage.models)}
              </dd>
            </>
          ) : null}
          {cacheHit !== null ? (
            <>
              <dt className="text-muted-foreground">{t("conversation.stats.cacheHitLabel")}</dt>
              <dd className="text-right font-medium text-foreground tabular-nums">{`${cacheHit}%`}</dd>
            </>
          ) : null}
          <dt className="text-muted-foreground">{t("conversation.stats.inputUncached")}</dt>
          <dd className="text-right font-medium text-foreground tabular-nums">
            {t("conversation.stats.tokenCount", { count: formatExactTokens(usage.inputTokens) })}
          </dd>
          <dt className="text-muted-foreground">{t("conversation.stats.cacheRead")}</dt>
          <dd className="text-right font-medium text-foreground tabular-nums">
            {t("conversation.stats.tokenCount", { count: formatExactTokens(usage.cacheReadTokens) })}
          </dd>
          {usage.cacheWriteTokens > 0 ? (
            <>
              <dt className="text-muted-foreground">{t("conversation.stats.cacheWrite")}</dt>
              <dd className="text-right font-medium text-foreground tabular-nums">
                {t("conversation.stats.tokenCount", { count: formatExactTokens(usage.cacheWriteTokens) })}
              </dd>
            </>
          ) : null}
          {usage.cacheBreak !== undefined ? (
            <>
              <dt className="text-muted-foreground">{t("conversation.stats.cacheBreakLabel")}</dt>
              <dd className="min-w-0 text-right font-medium break-words text-warning">
                {formatCacheBreakReason(usage.cacheBreak, t)}
              </dd>
            </>
          ) : null}
          <dt className="text-muted-foreground">{t("conversation.stats.output")}</dt>
          <dd className="text-right font-medium text-foreground tabular-nums">
            {t("conversation.stats.tokenCount", { count: formatExactTokens(usage.outputTokens) })}
            {usage.reasoningTokens > 0 ? (
              <span className="ml-1 font-normal text-muted-foreground">
                {t("conversation.stats.reasoningInline", {
                  tokens: t("conversation.stats.tokenCount", { count: formatExactTokens(usage.reasoningTokens) }),
                })}
              </span>
            ) : null}
          </dd>
          {usage.windowFirstTextMs !== undefined ? (
            <>
              <dt className="text-muted-foreground">{t("conversation.stats.windowFirstText")}</dt>
              <dd className="text-right font-medium text-foreground tabular-nums">
                {formatTelemetryDuration(usage.windowFirstTextMs, t)}
              </dd>
            </>
          ) : null}
          {usage.ttftSteps > 0 ? (
            <>
              <dt className="text-muted-foreground">{t("conversation.stats.ttft")}</dt>
              <dd className="text-right font-medium text-foreground tabular-nums">
                {formatTelemetryDuration(usage.ttftMs / usage.ttftSteps, t)}
              </dd>
            </>
          ) : null}
          {speed !== null ? (
            <>
              <dt className="text-muted-foreground">{t("conversation.stats.speed")}</dt>
              <dd className="text-right font-medium text-foreground tabular-nums">
                {t("conversation.stats.tps", { tps: formatTokensPerSecond(speed.tps) })}
              </dd>
            </>
          ) : null}
        </dl>
      </PopoverContent>
    </Popover>
  );
}

/** The error of an operation of this turn that failed, with its details when the sentence does not say it all. */
function OperationError({ error, t }: { error: ShownError; t: Translate }) {
  return (
    <div>
      <RowError className="mt-0">{t(error.message, error.params)}</RowError>
      {error.details === null ? null : <Details className="mt-1" text={error.details} />}
    </div>
  );
}

export interface TurnFooterProps {
  footer: TurnFooterModel;
  /** Whole-turn aggregated token usage & timing across all settled steps, when available. */
  turnUsage: TurnUsageSummary | null;
  /** User display preference for performance & token usage details. */
  performanceUsage: PerformanceUsageMode;
  /** The turn is the last of the session: its actions are always there. */
  last: boolean;
  /** The retry of this turn that is under way. */
  retryPending: boolean;
  /** The retry of this turn that failed. */
  retryError: ShownError | null;
  /** The fork at this turn that is under way. */
  forkPending: boolean;
  /** A fork of this session is under way, at this turn or another: no second one is started. */
  forkBusy: boolean;
  /** The fork at this turn that failed. */
  forkError: ShownError | null;
  t: Translate;
  formatDuration(ms: number): string;
  onCopy(): Promise<boolean>;
  onRetry(): void;
  onFork(): void;
}

/** Actions and metadata row: wraps cleanly on narrow panes while keeping action buttons at fixed size. */
export function TurnFooter({
  footer,
  turnUsage,
  performanceUsage,
  last,
  retryPending,
  retryError,
  forkPending,
  forkBusy,
  forkError,
  t,
  formatDuration,
  onCopy,
  onRetry,
  onFork,
}: TurnFooterProps) {
  const { line, info } = footer;
  // A request that answers at once shows no progress.
  const retrySlow = useLasting(retryPending);
  const forkSlow = useLasting(forkPending);
  const actions = footer.copy || footer.retry !== "hidden" || footer.fork !== "hidden";
  const showTurnUsage = performanceUsage === "detailed" && turnUsage !== null;
  const retryReasonKey = (code: string) =>
    code === "model.rate_limited"
      ? "conversation.status.retryReason.rateLimited"
      : code === "model.server_error"
        ? "conversation.status.retryReason.serverError"
        : code === "model.network"
          ? "conversation.status.retryReason.network"
          : code === "model.timeout"
            ? "conversation.status.retryReason.timeout"
            : "conversation.status.retryReason.other";
  const text =
    line.kind === "waiting"
      ? line.seconds === null
        ? t("conversation.status.waiting")
        : t("conversation.status.waitingFor", { seconds: line.seconds })
      : line.kind === "retrying"
        ? line.secondsLeft > 0
          ? t("conversation.status.retryingCountdown", {
              reason: t(retryReasonKey(line.errorCode)),
              seconds: line.secondsLeft,
              attempt: line.attempt,
              max: line.maxAttempts,
            })
          : t("conversation.status.retryingNow", {
              reason: t(retryReasonKey(line.errorCode)),
              attempt: line.attempt,
              max: line.maxAttempts,
            })
        : line.kind === "disconnected"
          ? t("conversation.status.disconnected")
          : line.kind === "stopped"
            ? t("conversation.status.stopped")
            : line.kind === "interrupted"
              ? t("conversation.status.interrupted")
              : line.kind === "scheduleTimeout"
                ? t("conversation.status.scheduleTimeout")
                : null;
  const spinnerLine = line.kind === "waiting" || line.kind === "retrying";
  const row = text !== null || actions || info !== null || showTurnUsage;

  return (
    <div className="flex flex-col gap-2 empty:hidden">
      {footer.truncated ? (
        <Alert variant="warning">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription>{t("conversation.status.truncated")}</AlertDescription>
        </Alert>
      ) : null}
      {text === null || spinnerLine ? null : <p className="text-sm text-muted-foreground">{text}</p>}
      {spinnerLine ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner className="size-3.5" />
          {text}
        </p>
      ) : null}
      {row && (actions || info !== null || showTurnUsage) ? (
        <div className="flex min-h-7 min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {actions ? (
            <MessageFooter
              className={cn(
                "-ml-1.5 shrink-0 gap-0.5 px-0 font-normal transition-opacity",
                // Earlier turns show their actions to the pointer and to the keyboard, and while one of them runs.
                !last &&
                  !forkPending &&
                  "pointer-events-none opacity-0 group-focus-within/turn:pointer-events-auto group-focus-within/turn:opacity-100 group-hover/turn:pointer-events-auto group-hover/turn:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
              )}
            >
              {footer.copy ? (
                <CopyButton
                  label={t("conversation.status.copy")}
                  copiedLabel={t("conversation.status.copied")}
                  variant="icon"
                  onCopy={onCopy}
                />
              ) : null}
              {footer.retry === "hidden" ? null : (
                <Tooltip>
                  <TooltipTrigger render={<span className="inline-flex" />}>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="rounded-full text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
                      aria-label={t(last ? "conversation.status.retry" : "conversation.status.retryFork")}
                      disabled={footer.retry === "disabled" || retryPending}
                      focusableWhenDisabled
                      onClick={onRetry}
                    >
                      {retrySlow ? <Spinner className="size-3.5" /> : <RefreshCcw />}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    {t(last ? "conversation.status.retry" : "conversation.status.retryFork")}
                  </TooltipContent>
                </Tooltip>
              )}
              {footer.fork === "hidden" ? null : (
                <Tooltip>
                  <TooltipTrigger render={<span className="inline-flex" />}>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="rounded-full text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
                      aria-label={t("conversation.fork.action")}
                      disabled={footer.fork === "disabled" || forkBusy}
                      focusableWhenDisabled
                      onClick={onFork}
                    >
                      {forkSlow ? <Spinner className="size-3.5" /> : <GitFork />}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{t("conversation.fork.action")}</TooltipContent>
                </Tooltip>
              )}
            </MessageFooter>
          ) : null}
          {info !== null || showTurnUsage ? (
            <div
              className={cn(
                "ml-auto flex min-w-0 items-center gap-1 transition-colors",
                !last && "text-muted-foreground/75 group-hover/turn:text-muted-foreground",
              )}
            >
              {showTurnUsage && turnUsage !== null ? <TurnUsagePopover usage={turnUsage} t={t} /> : null}
              {showTurnUsage && info !== null ? <span aria-hidden="true">·</span> : null}
              {info !== null ? (
                <>
                  <ModelInfo item={info.item} turnUsage={turnUsage} t={t} />
                  <span aria-hidden="true">·</span>
                  <span className="shrink-0 tabular-nums">{formatDuration(info.durationMs)}</span>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {retryError === null ? null : <OperationError error={retryError} t={t} />}
      {forkError === null ? null : <OperationError error={forkError} t={t} />}
    </div>
  );
}
