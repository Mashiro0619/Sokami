// Bottom-bar micro context progress ring registered into `composer.controls` with a compact 6-bucket Popover.

import type { SessionId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { Source } from "@sokami/store";
import { Button } from "@sokami/ui-desktop/components/button";
import { Popover, PopoverContent, PopoverTrigger } from "@sokami/ui-desktop/components/popover";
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

const BUCKET_META = [
  { key: "systemPrompt", color: "bg-agent-4" },
  { key: "rulesAndEnv", color: "bg-link" },
  { key: "toolDefinitions", color: "bg-agent-6" },
  { key: "conversation", color: "bg-success" },
  { key: "toolOutputs", color: "bg-warning" },
  { key: "attachments", color: "bg-agent-3" },
] as const;

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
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
  const compacting = useStore((s) => sessionId !== null && s.compactingSessionId === sessionId);
  const [open, setOpen] = useState(false);

  if (sessionId === null) return null;

  const clampedRatio = Math.min(1, Math.max(0, usage?.ratio ?? 0));
  const percent = usage === undefined ? null : Math.min(100, Math.max(0, Math.round(clampedRatio * 100)));
  const radius = 6.5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - clampedRatio);
  const strokeClass =
    clampedRatio >= 0.9 ? "stroke-destructive" : clampedRatio >= 0.75 ? "stroke-warning" : "stroke-muted-foreground";

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next && connected) void onFetchUsage(sessionId).catch(() => {});
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!connected}
            aria-label={percent === null ? t("context.ring.labelPending") : t("context.ring.label", { percent })}
            className="relative px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
          >
            <svg width="16" height="16" viewBox="0 0 18 18" className="-rotate-90" aria-hidden="true">
              <circle cx="9" cy="9" r={radius} fill="none" strokeWidth="2" className="stroke-foreground/18" />
              <circle
                cx="9"
                cy="9"
                r={radius}
                fill="none"
                strokeWidth="2"
                strokeLinecap="round"
                strokeDasharray={circumference}
                strokeDashoffset={dashOffset}
                className={cn("transition-[stroke-dashoffset] duration-200", strokeClass)}
              />
            </svg>
            <span className="tabular-nums text-xs">{percent === null ? "—" : `${percent}%`}</span>
            {usage?.promptOutdated && <span className="size-1.5 rounded-full bg-link" />}
          </Button>
        }
      />

      <PopoverContent align="end" side="top" className="w-76 p-3 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-foreground">{t("context.ring.title")}</span>
          <span className="text-xs text-muted-foreground">
            {usage?.anchored ? t("context.ring.anchored") : t("context.ring.estimated")}
          </span>
        </div>

        <div className="mt-1 flex items-baseline justify-between tabular-nums">
          <span className="text-sm font-medium text-foreground">
            {usage === undefined
              ? "—"
              : `${formatCompactTokens(usage.totalTokens)} / ${formatCompactTokens(usage.contextWindow)}`}
          </span>
          <span
            className={cn(
              "text-xs font-medium",
              clampedRatio >= 0.9
                ? "text-destructive"
                : clampedRatio >= 0.75
                  ? "text-warning"
                  : "text-muted-foreground",
            )}
          >
            {percent === null ? "—" : `${percent}%`}
          </span>
        </div>

        {usage !== undefined && (
          <>
            <div className="mt-2 flex h-2 w-full overflow-hidden rounded-full bg-foreground/12">
              <div
                className="flex h-full overflow-hidden rounded-full transition-[width] duration-200"
                style={{
                  width: usage.totalTokens <= 0 ? "0%" : `${Math.min(100, Math.max(1.5, clampedRatio * 100))}%`,
                }}
              >
                {(() => {
                  const entries = BUCKET_META.map((b) => {
                    const raw = usage.buckets[b.key].ratio;
                    return { key: b.key, color: b.color, ratio: Number.isFinite(raw) && raw > 0 ? raw : 0 };
                  });
                  const ratioSum = entries.reduce((acc, item) => acc + item.ratio, 0);
                  if (ratioSum <= 0) {
                    return usage.totalTokens > 0 ? <div className="h-full w-full bg-muted-foreground" /> : null;
                  }
                  return entries.map((item) =>
                    item.ratio <= 0 ? null : (
                      <div
                        key={item.key}
                        className={cn("h-full", item.color)}
                        style={{ width: `${(item.ratio / ratioSum) * 100}%` }}
                      />
                    ),
                  );
                })()}
              </div>
            </div>

            <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
              {BUCKET_META.map((b) => {
                const val = usage.buckets[b.key];
                return (
                  <div key={b.key} className="flex items-center gap-1.5">
                    <span className={cn("size-2 shrink-0 rounded-full", b.color)} />
                    <span className="truncate text-muted-foreground">{t(`context.bucket.${b.key}`)}</span>
                    <span className="ml-auto tabular-nums text-foreground">{formatCompactTokens(val.tokens)}</span>
                  </div>
                );
              })}
            </div>
          </>
        )}

        <Separator className="my-3" />

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="secondary"
            onClick={() => {
              setOpen(false);
              onOpenInspector(sessionId);
            }}
          >
            <Eye className="size-3.5" />
            {t("context.ring.openInspector")}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={!connected || compacting || sessionRunning}
            onClick={() => void onCompact(sessionId).catch((err) => toast.error(formatCompactError(err, t)))}
          >
            <Minimize2 className="size-3.5" />
            {compacting ? t("context.ring.compacting") : t("context.ring.compact")}
          </Button>
          {usage?.promptOutdated && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!connected}
              onClick={() => void onRefreshPrompt(sessionId).catch(() => toast.error(t("context.ring.refreshFailed")))}
              className="border-link/40 text-link"
            >
              <RefreshCw className="size-3.5" />
              {t("context.ring.refreshPrompt")}
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
