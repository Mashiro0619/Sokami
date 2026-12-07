// Bottom-bar context usage pill registered into `composer.controls`, modeled on shadcn AI Elements `Context`
// (`Button variant="outline"` pill + hover/click `Popover` + official `Progress` bar + compact token rows).

import type { SessionId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { Source } from "@sokami/store";
import { Button } from "@sokami/ui-desktop/components/button";
import { Popover, PopoverContent, PopoverTrigger } from "@sokami/ui-desktop/components/popover";
import { Progress } from "@sokami/ui-desktop/components/progress";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Eye, Minimize2, RefreshCw } from "lucide-react";
import { useState } from "react";
import type { ContextViewStore } from "../store.ts";

export interface ContextRingInjected {
  sources: {
    connection: Source<ConnectionState>;
    sessions: Source<readonly SessionSummary[]>;
  };
  onFetchUsage(sessionId: SessionId): Promise<void>;
  onOpenInspector(sessionId: SessionId): void;
  onCompact(sessionId: SessionId): Promise<void>;
  onRefreshPrompt(sessionId: SessionId): Promise<void>;
}

export function formatCompactError(error: unknown, t: ContextRingProps["t"]): string {
  if (typeof error === "object" && error !== null) {
    const obj = error as { code?: unknown; message?: unknown; data?: { code?: unknown; message?: unknown } };
    const code = typeof obj.data?.code === "string" ? obj.data.code : typeof obj.code === "string" ? obj.code : "";
    if (code === "turn.already_running") return t("context.ring.compactFailedRunning");
    if (code === "session.compaction_empty") return t("context.ring.compactFailedEmpty");
    const msg =
      typeof obj.data?.message === "string" && obj.data.message.trim() !== ""
        ? obj.data.message.trim()
        : typeof obj.message === "string" && obj.message.trim() !== ""
          ? obj.message.trim()
          : "";
    if (msg !== "") return t("context.ring.compactFailed", { reason: msg });
  }
  return t("context.ring.compactFailedGeneric");
}

export type ContextRingProps = SlotComponentProps<
  "composer.controls",
  // biome-ignore lint/complexity/noBannedTypes: no child slots.
  {},
  ContextViewStore,
  ContextRingInjected
>;

const BUCKET_KEYS = [
  "systemPrompt",
  "rulesAndEnv",
  "toolDefinitions",
  "conversation",
  "toolOutputs",
  "attachments",
] as const;

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(n);
}

export function ContextRing({
  target,
  t,
  useStore,
  useConnection,
  useSessions,
  onFetchUsage,
  onOpenInspector,
  onCompact,
  onRefreshPrompt,
}: ContextRingProps) {
  const connected = useConnection((c) => c.state === "connected");
  const sessionId = target.kind === "session" ? target.sessionId : null;
  const sessionRunning = useSessions((list) =>
    sessionId === null ? false : list.find((s) => s.id === sessionId)?.lastTurn?.status === "running",
  );
  const usage = useStore((s) => (sessionId === null ? undefined : s.usageBySession[sessionId]));
  const compacting = useStore((s) => sessionId !== null && s.compactingSessionIds.includes(sessionId));
  const [open, setOpen] = useState(false);

  if (sessionId === null) return null;

  const clampedRatio = Math.min(1, Math.max(0, usage?.ratio ?? 0));
  const percent = usage === undefined ? null : Math.min(100, Math.max(0, Math.round(clampedRatio * 100)));
  const indicatorClass =
    clampedRatio >= 0.9
      ? "**:data-[slot=progress-indicator]:bg-destructive"
      : clampedRatio >= 0.75
        ? "**:data-[slot=progress-indicator]:bg-warning"
        : "**:data-[slot=progress-indicator]:bg-primary";
  const pillTintClass =
    clampedRatio >= 0.9
      ? "border-destructive/50 text-destructive hover:text-destructive"
      : clampedRatio >= 0.75
        ? "border-warning/50 text-warning hover:text-warning"
        : "text-foreground/90 hover:text-foreground";
  const visibleBuckets =
    usage === undefined
      ? []
      : (() => {
          const nonZero = BUCKET_KEYS.filter((key) => usage.buckets[key].tokens > 0);
          return nonZero.length > 0 ? nonZero : BUCKET_KEYS.slice(0, 3);
        })();

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next && connected) void onFetchUsage(sessionId).catch(() => {});
      }}
    >
      <PopoverTrigger
        openOnHover
        delay={80}
        closeDelay={160}
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!connected}
            focusableWhenDisabled
            aria-label={percent === null ? t("context.ring.labelPending") : t("context.ring.label", { percent })}
            data-slot="context-pill"
            className={cn(
              "relative rounded-full px-2.5 text-xs font-normal tabular-nums hover:bg-secondary/85 aria-expanded:bg-secondary/85 dark:hover:bg-secondary/70",
              pillTintClass,
            )}
          >
            <span>{percent === null ? t("context.ring.pillPending") : t("context.ring.pill", { percent })}</span>
            {usage?.promptOutdated && <span className="size-1.5 rounded-full bg-link" aria-hidden="true" />}
          </Button>
        }
      />

      <PopoverContent
        align="end"
        side="top"
        sideOffset={8}
        className="flex w-68 flex-col gap-3 rounded-2xl p-4 text-sm"
      >
        <div className="flex items-baseline justify-between gap-3">
          <span className="font-medium text-foreground">{t("context.ring.shortTitle")}</span>
          <span className="text-xs text-muted-foreground tabular-nums">
            {usage === undefined
              ? "—"
              : `${formatCompactTokens(usage.totalTokens)} / ${formatCompactTokens(usage.contextWindow)}`}
          </span>
        </div>

        <Progress
          value={percent ?? 0}
          aria-label={percent === null ? t("context.ring.labelPending") : t("context.ring.label", { percent })}
          className={cn(
            "**:data-[slot=progress-track]:h-1.5 **:data-[slot=progress-indicator]:rounded-full",
            indicatorClass,
          )}
        />

        {usage !== undefined && (
          <div className="flex flex-col gap-1.5 text-xs">
            {visibleBuckets.map((key) => (
              <div key={key} className="flex items-center justify-between gap-3">
                <span className="truncate text-muted-foreground">{t(`context.bucket.${key}`)}</span>
                <span className="shrink-0 font-medium text-foreground tabular-nums">
                  {formatCompactTokens(usage.buckets[key].tokens)}
                </span>
              </div>
            ))}
          </div>
        )}

        <Separator />

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="secondary"
            className="rounded-full px-2.5"
            onClick={() => {
              setOpen(false);
              onOpenInspector(sessionId);
            }}
          >
            <Eye className="size-3" />
            {t("context.ring.openInspector")}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="rounded-full px-2.5"
            disabled={!connected || compacting || sessionRunning}
            onClick={() => void onCompact(sessionId).catch((err) => toast.error(formatCompactError(err, t)))}
          >
            <Minimize2 className="size-3" />
            {compacting ? t("context.ring.compacting") : t("context.ring.compact")}
          </Button>
          {usage?.promptOutdated && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!connected}
              onClick={() => void onRefreshPrompt(sessionId).catch(() => toast.error(t("context.ring.refreshFailed")))}
              className="rounded-full border-link/40 px-2.5 text-link"
            >
              <RefreshCw className="size-3" />
              {t("context.ring.refreshPrompt")}
            </Button>
          )}
        </div>
        {usage !== undefined && (
          <div className="-mt-1 text-xs text-muted-foreground">
            {usage.anchored ? t("context.ring.anchored") : t("context.ring.estimated")}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
