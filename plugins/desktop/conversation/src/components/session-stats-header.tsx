// Attached composer header tray row: whole-session activity (turns/steps/TPS + timing popover) and
// whole-session token usage (total tokens/cache hit + breakdown popover), styled identically to NewSessionContextBar.

import type { Translate } from "@sokami/desktop-i18n";
import type { PanesState, SessionView, Target } from "@sokami/desktop-sessions";
import type { SessionStats } from "@sokami/host-sessions/protocol";
import { Popover, PopoverContent, PopoverTrigger } from "@sokami/ui-desktop/components/popover";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Database, Gauge } from "lucide-react";
import { memo, type ReactNode } from "react";
import type { ComposerHeaderStatProps } from "../entries.ts";
import type { PerformanceUsageMode } from "../settings.ts";
import {
  billedInputTokens,
  formatCacheHitPercent,
  formatCompactTokens,
  formatExactTokens,
  formatTelemetryDuration,
  formatTokensPerSecond,
  resolveEffectiveTps,
  totalUsageTokens,
} from "../telemetry.ts";

function findSessionView(panes: PanesState, target: Target): SessionView | null {
  if (target.kind !== "session") return null;
  if (panes.primary.view?.sessionId === target.sessionId) return panes.primary.view;
  if (panes.secondary?.view?.sessionId === target.sessionId) return panes.secondary.view;
  if (panes.aside?.view?.sessionId === target.sessionId) return panes.aside.view;
  return null;
}

const PILL_BASE =
  "inline-flex h-6 max-w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground tabular-nums select-none";

const PILL_INTERACTIVE =
  "cursor-pointer transition-colors outline-none hover:bg-background/70 hover:text-foreground data-popup-open:bg-background data-popup-open:text-foreground focus-visible:ring-2 focus-visible:ring-ring";

function Reading({ first, second }: { first: string; second: string | null }) {
  if (second === null) return <span className="min-w-0 truncate">{first}</span>;
  return (
    <span className="min-w-0 truncate">
      {first}
      <span className="mx-1.5 text-border" aria-hidden="true">
        ·
      </span>
      {second}
    </span>
  );
}

function DetailRow({ label, value, subtext }: { label: string; value: string; subtext?: string }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right font-medium text-foreground tabular-nums">
        {value}
        {subtext === undefined ? null : <span className="ml-1 font-normal text-muted-foreground">{subtext}</span>}
      </dd>
    </>
  );
}

function StatPopoverPill({
  statId,
  icon,
  first,
  second,
  ariaLabel,
  title,
  titleValue,
  children,
}: {
  statId: "activity" | "usage";
  icon: ReactNode;
  first: string;
  second: string | null;
  ariaLabel: string;
  title: string;
  titleValue: string;
  children: ReactNode;
}) {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-composer-stat={statId}
            aria-label={ariaLabel}
            className={cn(PILL_BASE, PILL_INTERACTIVE)}
          />
        }
      >
        {icon}
        <Reading first={first} second={second} />
      </PopoverTrigger>
      <PopoverContent side="top" align="start" sideOffset={8} className="w-76 gap-2.5 p-3.5 text-xs">
        <div className="flex items-center justify-between gap-3">
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
            {icon}
            <span className="truncate">{title}</span>
          </span>
          <span className="shrink-0 font-medium text-foreground tabular-nums">{titleValue}</span>
        </div>
        <Separator />
        {children}
      </PopoverContent>
    </Popover>
  );
}

function ActivityStatPill({
  stats,
  mode,
  t,
}: {
  stats: SessionStats;
  mode: Exclude<PerformanceUsageMode, "hidden">;
  t: Translate;
}) {
  const speedInfo = resolveEffectiveTps(stats);
  const speedText =
    speedInfo === null ? null : t("conversation.stats.tps", { tps: formatTokensPerSecond(speedInfo.tps) });
  const icon = <Gauge className="size-3.5 shrink-0" aria-hidden="true" />;

  if (mode === "compact") {
    if (speedText === null) return null;
    return (
      <span data-composer-stat="activity" className={PILL_BASE}>
        {icon}
        <Reading first={speedText} second={null} />
      </span>
    );
  }

  if (stats.steps === 0) return null;

  const counts = t("conversation.stats.counts", {
    turns: t("conversation.stats.turnsOnly", { count: stats.turns }),
    steps: t("conversation.stats.stepsOnly", { count: stats.steps }),
  });
  const ariaLabel = speedText === null ? counts : `${counts} · ${speedText}`;
  const hasDetailRows = stats.llmMs > 0 || stats.toolMs > 0 || stats.ttftSteps > 0 || speedText !== null;

  if (!hasDetailRows) {
    return (
      <span data-composer-stat="activity" className={PILL_BASE}>
        {icon}
        <Reading first={counts} second={speedText} />
      </span>
    );
  }

  return (
    <StatPopoverPill
      statId="activity"
      icon={icon}
      first={counts}
      second={speedText}
      ariaLabel={ariaLabel}
      title={t("conversation.stats.activityTitle")}
      titleValue={counts}
    >
      <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1.5 text-xs">
        {stats.llmMs > 0 ? (
          <DetailRow label={t("conversation.stats.llmTime")} value={formatTelemetryDuration(stats.llmMs, t)} />
        ) : null}
        {stats.toolMs > 0 ? (
          <DetailRow label={t("conversation.stats.toolTime")} value={formatTelemetryDuration(stats.toolMs, t)} />
        ) : null}
        {stats.hostTiming && stats.hostTiming.firstTextTurns > 0 && (
          <DetailRow
            label={t("conversation.stats.hostFirstText")}
            value={formatTelemetryDuration(stats.hostTiming.firstTextMs / stats.hostTiming.firstTextTurns, t)}
          />
        )}
        {stats.hostTiming && (
          <>
            <DetailRow
              label={t("conversation.stats.preparation")}
              value={formatTelemetryDuration(stats.hostTiming.preparationMs, t)}
            />
            <DetailRow
              label={t("conversation.stats.requestTime")}
              value={formatTelemetryDuration(stats.hostTiming.requestMs, t)}
            />
            <DetailRow label={t("conversation.stats.retryCount")} value={String(stats.hostTiming.retries)} />
          </>
        )}
        {stats.ttftSteps > 0 ? (
          <DetailRow
            label={t("conversation.stats.ttft")}
            value={formatTelemetryDuration(stats.ttftMs / stats.ttftSteps, t)}
          />
        ) : null}
        {speedText !== null ? <DetailRow label={t("conversation.stats.speed")} value={speedText} /> : null}
      </dl>
    </StatPopoverPill>
  );
}

function UsageStatPill({
  stats,
  mode,
  t,
}: {
  stats: SessionStats;
  mode: Exclude<PerformanceUsageMode, "hidden">;
  t: Translate;
}) {
  const mainTotal = totalUsageTokens(stats.usage);
  const auxTotal = totalUsageTokens(stats.auxiliaryUsage);
  const inherited = (stats.inherited?.mainTokens ?? 0) + (stats.inherited?.auxiliaryTokens ?? 0);
  if (mainTotal <= 0 && auxTotal <= 0 && !inherited && !stats.missingUsageSteps) return null;

  const promptTokens = billedInputTokens(stats.usage);
  const cacheHit = formatCacheHitPercent(stats.usage.cacheReadTokens, promptTokens, 0);
  const cacheHitText = cacheHit === null ? null : t("conversation.stats.cacheHit", { percent: cacheHit });
  const icon = <Database className="size-3.5 shrink-0" aria-hidden="true" />;

  if (mode === "compact") {
    if (cacheHitText === null) return null;
    return (
      <span data-composer-stat="usage" className={PILL_BASE}>
        {icon}
        <Reading first={cacheHitText} second={null} />
      </span>
    );
  }

  const headlineTotal = mainTotal + auxTotal;
  const totalText =
    stats.missingUsageSteps && !headlineTotal
      ? t("conversation.stats.usageMissing")
      : t("conversation.stats.tokenCount", { count: formatCompactTokens(headlineTotal) });
  const exactTotalText = t("conversation.stats.tokenCount", { count: formatExactTokens(headlineTotal) });
  const ariaLabel = cacheHitText === null ? totalText : `${totalText} · ${cacheHitText}`;

  return (
    <StatPopoverPill
      statId="usage"
      icon={icon}
      first={totalText}
      second={cacheHitText}
      ariaLabel={ariaLabel}
      title={t(stats.inherited ? "conversation.stats.branchUsage" : "conversation.stats.usageTitle")}
      titleValue={stats.missingUsageSteps && !headlineTotal ? t("conversation.stats.usageMissing") : exactTotalText}
    >
      {mainTotal > 0 ? (
        <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1.5 text-xs">
          {cacheHit !== null ? (
            <DetailRow label={t("conversation.stats.cacheHitLabel")} value={`${cacheHit}%`} />
          ) : null}
          <DetailRow
            label={t("conversation.stats.inputUncached")}
            value={t("conversation.stats.tokenCount", { count: formatExactTokens(stats.usage.inputTokens) })}
          />
          <DetailRow
            label={t("conversation.stats.cacheRead")}
            value={t("conversation.stats.tokenCount", { count: formatExactTokens(stats.usage.cacheReadTokens) })}
          />
          {stats.usage.cacheWriteTokens > 0 ? (
            <DetailRow
              label={t("conversation.stats.cacheWrite")}
              value={t("conversation.stats.tokenCount", { count: formatExactTokens(stats.usage.cacheWriteTokens) })}
            />
          ) : null}
          <DetailRow
            label={t("conversation.stats.output")}
            value={t("conversation.stats.tokenCount", { count: formatExactTokens(stats.usage.outputTokens) })}
            {...(stats.usage.reasoningTokens > 0
              ? {
                  subtext: t("conversation.stats.reasoningInline", {
                    tokens: t("conversation.stats.tokenCount", {
                      count: formatExactTokens(stats.usage.reasoningTokens),
                    }),
                  }),
                }
              : {})}
          />
        </dl>
      ) : null}
      {auxTotal > 0 ? (
        <>
          {mainTotal > 0 ? <Separator /> : null}
          <div className="flex flex-col gap-0.5">
            <div className="flex items-baseline justify-between gap-4">
              <span className="text-muted-foreground">{t("conversation.stats.auxiliaryUsage")}</span>
              <span className="font-medium text-foreground tabular-nums">
                {t("conversation.stats.tokenCount", { count: formatExactTokens(auxTotal) })}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">{t("conversation.stats.auxiliaryHint")}</p>
            <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1.5 text-xs">
              {(["title", "guardian", "compaction", "precompaction", "distillation", "cache_warming"] as const).map(
                (source) => {
                  const amount = stats.auxiliaryTokens?.[source];
                  return amount ? (
                    <DetailRow
                      key={source}
                      label={t(`conversation.stats.aux.${source}` as const)}
                      value={formatExactTokens(amount)}
                    />
                  ) : null;
                },
              )}
            </dl>
          </div>
        </>
      ) : null}
      {inherited > 0 && (
        <p className="text-xs text-muted-foreground">{t("conversation.stats.inherited", { count: inherited })}</p>
      )}
      {!!stats.missingUsageSteps && (
        <p className="text-xs text-muted-foreground">
          {t("conversation.stats.unreported", { count: stats.missingUsageSteps })}
        </p>
      )}
    </StatPopoverPill>
  );
}

/** `composer.header` entry (`session-stats`, order 10): whole-session telemetry on the left of the attached top tray. */
export const SessionStatsHeader = memo(function SessionStatsHeader(props: ComposerHeaderStatProps) {
  const { target, layout, t } = props;
  const mode = props.usePerformanceUsage() ?? "detailed";
  const stats = props.usePanes((panes) => findSessionView(panes, target)?.stats ?? null);

  if (mode === "hidden" || layout === "hero" || target.kind !== "session" || stats === null) {
    return null;
  }

  const mainTotal = totalUsageTokens(stats.usage);
  const auxTotal = totalUsageTokens(stats.auxiliaryUsage);
  const hasSpeed = resolveEffectiveTps(stats) !== null;
  const hasCacheHit =
    mainTotal > 0 && formatCacheHitPercent(stats.usage.cacheReadTokens, billedInputTokens(stats.usage), 0) !== null;
  const showActivity = mode === "compact" ? hasSpeed : stats.steps > 0;
  const showUsage =
    mode === "compact" ? hasCacheHit : mainTotal > 0 || auxTotal > 0 || !!stats.inherited || !!stats.missingUsageSteps;

  if (!showActivity && !showUsage) return null;

  return (
    <div data-slot="composer-stats-row" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
      {showActivity ? <ActivityStatPill stats={stats} mode={mode} t={t} /> : null}
      {showUsage ? <UsageStatPill stats={stats} mode={mode} t={t} /> : null}
    </div>
  );
});
