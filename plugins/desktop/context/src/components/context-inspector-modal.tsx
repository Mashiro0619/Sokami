// Full Context Inspector modal registered into `shell.overlay`: 6-bucket breakdown, loaded AGENTS.md files,
// manual compaction with custom focus instructions, prompt refresh, and live reconstructed context preview.
// Built on official shadcn `Dialog`, `Card`, `Progress`, `Input`, `CodeBlock`, `Alert`, `Badge`, and `Separator`.

import type { SessionId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { Locale } from "@sokami/desktop-i18n";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { CacheBreakDiagnostic, SessionSummary } from "@sokami/host-sessions/protocol";
import type { Source } from "@sokami/store";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card, CardContent } from "@sokami/ui-desktop/components/card";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  type ChartConfig,
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  XAxis,
  YAxis,
} from "@sokami/ui-desktop/components/chart";
import { CodeBlock, CodeBlockContent } from "@sokami/ui-desktop/components/code-block";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@sokami/ui-desktop/components/dialog";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader } from "@sokami/ui-desktop/components/empty";
import { Input } from "@sokami/ui-desktop/components/input";
import { Progress } from "@sokami/ui-desktop/components/progress";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { Skeleton } from "@sokami/ui-desktop/components/skeleton";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { CircleAlert, FolderOpen, Minimize2, RefreshCw, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ContextViewStore } from "../store.ts";
import { formatCompactError } from "./context-ring.tsx";

export interface ContextInspectorInjected {
  sources: {
    connection: Source<ConnectionState>;
    sessions: Source<readonly SessionSummary[]>;
    locale: Source<Locale>;
  };
  onClose(): void;
  onRefresh(sessionId: SessionId): Promise<void>;
  onCompact(sessionId: SessionId, instructions?: string): Promise<void>;
  onRefreshPrompt(sessionId: SessionId): Promise<void>;
  onRevealPath(path: string): Promise<void>;
}

const PARAM_LABEL_KEYS = {
  model: "context.inspector.cacheBreak.param.model",
  protocol: "context.inspector.cacheBreak.param.protocol",
  reasoning: "context.inspector.cacheBreak.param.reasoning",
  toolChoice: "context.inspector.cacheBreak.param.toolChoice",
  cacheKey: "context.inspector.cacheBreak.param.cacheKey",
  cacheRetention: "context.inspector.cacheBreak.param.cacheRetention",
} as const;

function describeInspectorCacheBreak(
  diag: CacheBreakDiagnostic,
  t: ContextInspectorProps["t"],
  listFormat: Intl.ListFormat,
): string {
  switch (diag.reason) {
    case "tools_changed": {
      const parts: string[] = [];
      if (diag.addedTools !== undefined && diag.addedTools.length > 0) parts.push(`+${diag.addedTools.join(", ")}`);
      if (diag.removedTools !== undefined && diag.removedTools.length > 0) {
        parts.push(`-${diag.removedTools.join(", ")}`);
      }
      if (diag.modifiedTools !== undefined && diag.modifiedTools.length > 0) {
        parts.push(`~${diag.modifiedTools.join(", ")}`);
      }
      return parts.length > 0
        ? t("context.inspector.cacheBreak.tools_changed_detail", { detail: parts.join(" ") })
        : t("context.inspector.cacheBreak.tools_changed");
    }
    case "system_changed":
      return t("context.inspector.cacheBreak.system_changed");
    case "prefix_mutated":
      return t("context.inspector.cacheBreak.prefix_mutated", { index: (diag.firstDiffIndex ?? 0) + 1 });
    case "params_changed": {
      const labels = (diag.changedParams ?? []).map((key) =>
        key in PARAM_LABEL_KEYS ? t(PARAM_LABEL_KEYS[key as keyof typeof PARAM_LABEL_KEYS]) : key,
      );
      return t("context.inspector.cacheBreak.params_changed", { params: listFormat.format(labels) });
    }
    case "ttl_or_upstream_evicted":
      return t("context.inspector.cacheBreak.ttl_or_upstream_evicted", {
        seconds: Math.max(0, Math.round(diag.elapsedMs / 1000)),
      });
  }
}

export type ContextInspectorProps = SlotComponentProps<
  "shell.overlay",
  // biome-ignore lint/complexity/noBannedTypes: no child slots.
  {},
  ContextViewStore,
  ContextInspectorInjected
>;

const BUCKET_KEYS = [
  "systemPrompt",
  "rulesAndEnv",
  "toolDefinitions",
  "conversation",
  "toolOutputs",
  "attachments",
] as const;

const BUCKET_COLORS: Record<(typeof BUCKET_KEYS)[number], string> = {
  systemPrompt: "var(--chart-1)",
  rulesAndEnv: "var(--chart-2)",
  toolDefinitions: "var(--chart-3)",
  conversation: "var(--chart-4)",
  toolOutputs: "var(--chart-5)",
  attachments: "var(--muted-foreground)",
};

export function ContextInspectorModal(props: ContextInspectorProps) {
  // Lazy-mount modal subscriptions only while open so closed overlays never subscribe to sessions/connection updates.
  const open = props.useStore((s) => s.inspectorOpen);
  if (!open) return null;
  return <ContextInspectorModalContent {...props} open={open} />;
}

function ContextInspectorModalContent({
  t,
  open,
  useStore,
  useConnection,
  useSessions,
  useLocale,
  onClose,
  onRefresh,
  onCompact,
  onRefreshPrompt,
  onRevealPath,
}: ContextInspectorProps & { readonly open: boolean }) {
  const sessionId = useStore((s) => s.inspectorSessionId);
  const inspection = useStore((s) => s.inspection);
  const loading = useStore((s) => s.loadingInspection);
  const compacting = useStore((s) => sessionId !== null && s.compactingSessionIds.includes(sessionId));
  const connected = useConnection((c) => c.state === "connected");
  const locale = useLocale();
  const paramListFormat = useMemo(
    () => new Intl.ListFormat(locale, { type: "conjunction", style: locale.startsWith("zh") ? "narrow" : "short" }),
    [locale],
  );
  const yAxisWidth = locale.startsWith("en") ? 140 : 96;
  const sessionRunning = useSessions((list) =>
    sessionId === null ? false : list.find((s) => s.id === sessionId)?.lastTurn?.status === "running",
  );
  const loadingSlow = useLasting(loading && inspection === null);
  const refreshSpinSlow = useLasting(loading);
  const [instructions, setInstructions] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);

  // Clear stale action error and compaction focus instructions when switching inspected session.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset modal error whenever inspected session changes.
  useEffect(() => {
    setActionError(null);
    setInstructions("");
  }, [sessionId, open]);

  const usage = inspection?.usage;
  const percent = usage !== undefined ? Math.min(100, Math.max(0, Math.round(usage.ratio * 100))) : 0;

  const bucketChartConfig = useMemo<ChartConfig>(() => {
    const cfg: ChartConfig = {
      tokens: { label: t("context.inspector.tokensLabel"), color: "var(--chart-1)" },
    };
    for (const key of BUCKET_KEYS) {
      cfg[key] = { label: t(`context.bucket.${key}`), color: BUCKET_COLORS[key] };
    }
    return cfg;
  }, [t]);

  const bucketChartData = useMemo(
    () =>
      usage === undefined
        ? []
        : BUCKET_KEYS.map((key) => ({
            key,
            label: t(`context.bucket.${key}`),
            tokens: usage.buckets[key].tokens,
            fill: BUCKET_COLORS[key],
          })).filter((entry) => entry.tokens > 0),
    [usage, t],
  );

  return (
    <Dialog
      open={open && sessionId !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent className="top-[calc(50%+16px)] flex max-h-[calc(100dvh-48px)] w-[min(780px,calc(100vw-2rem))] max-w-none flex-col gap-0 overflow-hidden p-0 sm:max-w-none">
        <DialogHeader className="h-12 shrink-0 flex-row items-center justify-between gap-2 px-4">
          <div className="flex min-w-0 items-center gap-2">
            <DialogTitle>{t("context.inspector.title")}</DialogTitle>
            {usage?.promptOutdated && (
              <Badge variant="outline" className="border-link/40 text-link">
                {t("context.ring.promptOutdated")}
              </Badge>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {sessionId !== null && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-muted-foreground hover:text-foreground"
                disabled={!connected || loading}
                onClick={() => {
                  setActionError(null);
                  void onRefresh(sessionId).catch(() => setActionError(t("context.inspector.loadFailed")));
                }}
              >
                <RefreshCw className={cn("size-3.5", refreshSpinSlow && "animate-spin")} />
                {t("context.inspector.refresh")}
              </Button>
            )}
            <DialogClose
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground hover:text-foreground"
                  aria-label={t("context.inspector.close")}
                />
              }
            >
              <X />
            </DialogClose>
          </div>
          <DialogDescription className="sr-only">{t("context.inspector.title")}</DialogDescription>
        </DialogHeader>

        <Separator />

        <ScrollArea className="min-h-0 flex-1">
          <div className="space-y-5 p-4 text-xs">
            {actionError !== null && (
              <Alert variant="destructive">
                <CircleAlert aria-hidden="true" />
                <AlertDescription className="text-xs">{actionError}</AlertDescription>
              </Alert>
            )}

            {loading && inspection === null ? (
              loadingSlow ? (
                <div className="space-y-4 py-2" aria-busy="true">
                  <div className="space-y-2 rounded-xl border border-border p-4">
                    <Skeleton className="h-4 w-2/3" />
                    <Skeleton className="h-2 w-full" />
                  </div>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    {BUCKET_KEYS.map((key) => (
                      <div key={key} className="space-y-2 rounded-xl border border-border p-3">
                        <Skeleton className="h-3.5 w-16" />
                        <Skeleton className="h-4 w-24" />
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="min-h-40" aria-busy="true" />
              )
            ) : inspection === null || sessionId === null ? (
              <Empty>
                <EmptyHeader>
                  <EmptyDescription>{t("context.inspector.loadFailed")}</EmptyDescription>
                </EmptyHeader>
                {sessionId !== null ? (
                  <EmptyContent>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!connected || loading}
                      onClick={() => {
                        setActionError(null);
                        void onRefresh(sessionId).catch(() => setActionError(t("context.inspector.loadFailed")));
                      }}
                    >
                      {t("context.inspector.retry")}
                    </Button>
                  </EmptyContent>
                ) : null}
              </Empty>
            ) : (
              <>
                <Card size="sm">
                  <CardContent className="flex flex-col gap-2">
                    <div className="text-xs text-foreground">
                      {t("context.inspector.summary", {
                        tokens: inspection.usage.totalTokens.toLocaleString(),
                        window: inspection.usage.contextWindow.toLocaleString(),
                        percent,
                        messages: inspection.messageCount,
                        tools: inspection.toolCount,
                      })}
                    </div>
                    <Progress value={percent} aria-label={t("context.inspector.progressLabel", { percent })} />
                  </CardContent>
                </Card>

                {inspection.lastCacheBreak !== undefined && (
                  <Alert>
                    <CircleAlert aria-hidden="true" className="text-warning" />
                    <AlertDescription className="flex flex-col gap-0.5 text-xs">
                      <span className="font-medium text-foreground">
                        {t("context.inspector.cacheBreakTitle", {
                          reason: describeInspectorCacheBreak(inspection.lastCacheBreak, t, paramListFormat),
                        })}
                      </span>
                      <span className="text-muted-foreground tabular-nums">
                        {t("context.inspector.cacheBreakMeta", {
                          prev: inspection.lastCacheBreak.prevPromptTokens.toLocaleString(),
                          read: inspection.lastCacheBreak.cacheReadTokens.toLocaleString(),
                          write: inspection.lastCacheBreak.cacheWriteTokens.toLocaleString(),
                        })}
                      </span>
                    </AlertDescription>
                  </Alert>
                )}

                <section className="space-y-2.5">
                  <h3 className="text-sm font-medium text-foreground">{t("context.inspector.bucketsTitle")}</h3>
                  {bucketChartData.length > 0 ? (
                    <Card size="sm" className="py-3">
                      <CardContent className="px-3">
                        <ChartContainer
                          config={bucketChartConfig}
                          className="aspect-auto w-full"
                          style={{ height: Math.max(112, bucketChartData.length * 30 + 16) }}
                        >
                          <BarChart
                            accessibilityLayer
                            data={bucketChartData}
                            layout="vertical"
                            margin={{ left: 4, right: 16, top: 4, bottom: 4 }}
                          >
                            <CartesianGrid horizontal={false} strokeDasharray="3 3" />
                            <YAxis
                              dataKey="label"
                              type="category"
                              tickLine={false}
                              axisLine={false}
                              width={yAxisWidth}
                              tickMargin={6}
                            />
                            <XAxis dataKey="tokens" type="number" hide />
                            <ChartTooltip
                              cursor={{ fill: "var(--muted)", opacity: 0.45 }}
                              content={
                                <ChartTooltipContent
                                  hideLabel
                                  nameKey="key"
                                  formatter={(value, _name, item) => {
                                    const entry = item.payload as { label?: string; fill?: string } | undefined;
                                    const num = typeof value === "number" ? value : Number(value);
                                    return (
                                      <div className="flex flex-1 items-center justify-between gap-3">
                                        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                                          <span
                                            className="size-2 shrink-0 rounded-full"
                                            style={{ backgroundColor: entry?.fill }}
                                          />
                                          {entry?.label}
                                        </span>
                                        <span className="font-mono font-medium text-foreground tabular-nums">
                                          {t("context.inspector.tokens", { count: num.toLocaleString(locale) })}
                                        </span>
                                      </div>
                                    );
                                  }}
                                />
                              }
                            />
                            <Bar dataKey="tokens" radius={8} barSize={18} minPointSize={4}>
                              {bucketChartData.map((entry) => (
                                <Cell key={entry.key} fill={entry.fill} />
                              ))}
                            </Bar>
                          </BarChart>
                        </ChartContainer>
                      </CardContent>
                    </Card>
                  ) : null}
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    {BUCKET_KEYS.map((key) => {
                      const b = inspection.usage.buckets[key];
                      const bucketPercent = Math.round(b.ratio * 100);
                      return (
                        <Card key={key} size="sm" className="py-2.5">
                          <CardContent className="flex flex-col gap-0.5 px-3">
                            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                              <span
                                aria-hidden="true"
                                className="size-2 shrink-0 rounded-full"
                                style={{ backgroundColor: BUCKET_COLORS[key] }}
                              />
                              <span className="truncate">{t(`context.bucket.${key}`)}</span>
                            </div>
                            <div className="font-mono text-sm font-medium tabular-nums text-foreground">
                              {t("context.inspector.tokens", { count: b.tokens.toLocaleString() })}
                            </div>
                            <div className="text-xs text-muted-foreground tabular-nums">
                              {b.imageCount > 0
                                ? t("context.inspector.bucketMetaWithImages", {
                                    percent: bucketPercent,
                                    chars: b.chars.toLocaleString(),
                                    images: b.imageCount,
                                  })
                                : t("context.inspector.bucketMeta", {
                                    percent: bucketPercent,
                                    chars: b.chars.toLocaleString(),
                                  })}
                            </div>
                          </CardContent>
                        </Card>
                      );
                    })}
                  </div>
                </section>

                <section className="space-y-2">
                  <h3 className="text-sm font-medium text-foreground">{t("context.inspector.rulesTitle")}</h3>
                  {inspection.loadedRuleFiles.length === 0 ? (
                    <p className="text-muted-foreground">{t("context.inspector.rulesEmpty")}</p>
                  ) : (
                    <div className="flex flex-col divide-y divide-border rounded-lg border border-border">
                      {inspection.loadedRuleFiles.map((filePath) => (
                        <div key={filePath} className="flex items-center gap-2 px-3 py-2">
                          <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{filePath}</span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            onClick={() =>
                              void onRevealPath(filePath).catch(() => toast.error(t("context.inspector.revealFailed")))
                            }
                          >
                            <FolderOpen className="size-3.5" />
                            {t("context.inspector.reveal")}
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                <Card size="sm">
                  <CardContent className="flex flex-col gap-2">
                    <h3 className="text-sm font-medium text-foreground">{t("context.inspector.compactTitle")}</h3>
                    <div className="flex items-center gap-2">
                      <Input
                        type="text"
                        aria-label={t("context.inspector.compactTitle")}
                        value={instructions}
                        disabled={!connected || compacting || sessionRunning}
                        onChange={(e) => setInstructions(e.target.value)}
                        placeholder={t("context.inspector.compactPlaceholder")}
                        className="min-w-0 flex-1"
                      />
                      <Button
                        type="button"
                        size="default"
                        disabled={!connected || compacting || sessionRunning}
                        onClick={() => {
                          const trimmed = instructions.trim();
                          setActionError(null);
                          void onCompact(sessionId, trimmed === "" ? undefined : trimmed)
                            .then(() => setInstructions(""))
                            .catch((err) => setActionError(formatCompactError(err, t)));
                        }}
                      >
                        <Minimize2 className="size-3.5" />
                        {compacting ? t("context.ring.compacting") : t("context.inspector.compactButton")}
                      </Button>
                    </div>
                  </CardContent>
                </Card>

                <section className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-medium text-foreground">{t("context.inspector.promptPreview")}</h3>
                    {inspection.usage.promptOutdated && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={!connected}
                        onClick={() => {
                          setActionError(null);
                          void onRefreshPrompt(sessionId).catch(() => setActionError(t("context.ring.refreshFailed")));
                        }}
                      >
                        <RefreshCw className="size-3.5" />
                        {t("context.ring.refreshPrompt")}
                      </Button>
                    )}
                  </div>
                  {inspection.usage.promptOutdated && (
                    <p className="text-xs text-link">{t("context.inspector.promptOutdatedHint")}</p>
                  )}
                  <CodeBlock size="sm">
                    <CodeBlockContent wrap className="max-h-48">
                      {inspection.systemPromptPreview}
                    </CodeBlockContent>
                  </CodeBlock>
                </section>

                <section className="space-y-2">
                  <h3 className="text-sm font-medium text-foreground">
                    {t("context.inspector.messagesPreview", { count: inspection.messagesPreview.length })}
                  </h3>
                  <ScrollArea className="max-h-72">
                    <div className="space-y-2 p-0.5 pr-2">
                      {inspection.messagesPreview.map((m, idx) => (
                        <Card
                          // biome-ignore lint/suspicious/noArrayIndexKey: ordered preview slice from inspector snapshot
                          key={`${idx}-${m.role}`}
                          size="sm"
                          className="shrink-0 py-2.5"
                        >
                          <CardContent className="flex flex-col gap-1.5 px-3">
                            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                              <Badge variant="outline" className="font-mono uppercase">
                                {m.role}
                              </Badge>
                              <span className="tabular-nums">
                                {t("context.inspector.approxTokens", { count: m.estimatedTokens.toLocaleString() })}
                              </span>
                            </div>
                            {m.preview !== "" && (
                              <p className="line-clamp-4 whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
                                {m.preview}
                              </p>
                            )}
                          </CardContent>
                        </Card>
                      ))}
                    </div>
                  </ScrollArea>
                </section>
              </>
            )}
          </div>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}
