// Full Context Inspector modal registered into `shell.overlay`: 6-bucket breakdown, loaded AGENTS.md files,
// manual compaction with custom focus instructions, prompt refresh, and live reconstructed context preview.

import type { SessionId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { Source } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { FolderOpen, Minimize2, RefreshCw, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { ContextViewStore } from "../store.ts";

export interface ContextInspectorInjected {
  sources: {
    connection: Source<ConnectionState>;
  };
  onClose(): void;
  onRefresh(sessionId: SessionId): Promise<void>;
  onCompact(sessionId: SessionId, instructions?: string): Promise<void>;
  onRefreshPrompt(sessionId: SessionId): Promise<void>;
  onRevealPath(path: string): Promise<void>;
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

export function ContextInspectorModal({
  t,
  useStore,
  useConnection,
  onClose,
  onRefresh,
  onCompact,
  onRefreshPrompt,
  onRevealPath,
}: ContextInspectorProps) {
  const open = useStore((s) => s.inspectorOpen);
  const sessionId = useStore((s) => s.inspectorSessionId);
  const inspection = useStore((s) => s.inspection);
  const loading = useStore((s) => s.loadingInspection);
  const compacting = useStore((s) => sessionId !== null && s.compactingSessionId === sessionId);
  const connected = useConnection((c) => c.state === "connected");
  const [instructions, setInstructions] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);

  // Close modal cleanly on Escape key.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  // Clear stale action error when switching inspected session.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset modal error whenever inspected session changes.
  useEffect(() => {
    setActionError(null);
  }, [sessionId, open]);

  if (!open || sessionId === null) return null;

  const usage = inspection?.usage;
  const percent = usage !== undefined ? Math.round(usage.ratio * 100) : 0;

  return (
    <div
      data-sokami-modal=""
      role="dialog"
      aria-modal="true"
      aria-label={t("context.inspector.title")}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 [-webkit-app-region:no-drag]"
    >
      <button
        type="button"
        aria-label={t("context.inspector.close")}
        onClick={onClose}
        className="fixed inset-0 bg-black/40"
      />
      <div className="relative z-10 flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold">{t("context.inspector.title")}</h2>
            {usage?.promptOutdated && (
              <Badge variant="outline" className="border-blue-500/40 text-[11px] text-blue-600 dark:text-blue-400">
                {t("context.ring.promptOutdated")}
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={!connected || loading}
              onClick={() => {
                setActionError(null);
                void onRefresh(sessionId).catch(() => setActionError(t("context.inspector.loadFailed")));
              }}
            >
              <RefreshCw className={cn("mr-1 size-3", loading && "animate-spin")} />
              {t("context.inspector.refresh")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("context.inspector.close")}
              onClick={onClose}
            >
              <X className="size-4" />
            </Button>
          </div>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-4 text-xs">
          {actionError !== null && (
            <div
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive"
            >
              {actionError}
            </div>
          )}

          {loading && inspection === null ? (
            <div className="flex items-center justify-center py-12">
              <Spinner />
            </div>
          ) : inspection === null ? (
            <p className="py-8 text-center text-muted-foreground">{t("context.inspector.loadFailed")}</p>
          ) : (
            <>
              <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">
                {t("context.inspector.summary", {
                  tokens: inspection.usage.totalTokens.toLocaleString(),
                  window: inspection.usage.contextWindow.toLocaleString(),
                  percent,
                  messages: inspection.messageCount,
                  tools: inspection.toolCount,
                })}
              </div>

              <section className="space-y-1.5">
                <h3 className="font-medium text-foreground">{t("context.inspector.bucketsTitle")}</h3>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {BUCKET_KEYS.map((key) => {
                    const b = inspection.usage.buckets[key];
                    const bucketPercent = Math.round(b.ratio * 100);
                    return (
                      <div key={key} className="rounded-md border border-border bg-background/60 px-2.5 py-2">
                        <div className="text-[11px] text-muted-foreground">{t(`context.bucket.${key}`)}</div>
                        <div className="mt-0.5 font-mono text-sm font-medium tabular-nums text-foreground">
                          {t("context.inspector.tokens", { count: b.tokens.toLocaleString() })}
                        </div>
                        <div className="text-[10px] text-muted-foreground tabular-nums">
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
                      </div>
                    );
                  })}
                </div>
              </section>

              <section className="space-y-1.5">
                <h3 className="font-medium text-foreground">{t("context.inspector.rulesTitle")}</h3>
                {inspection.loadedRuleFiles.length === 0 ? (
                  <p className="text-muted-foreground">{t("context.inspector.rulesEmpty")}</p>
                ) : (
                  <div className="flex flex-col divide-y divide-border rounded-md border border-border">
                    {inspection.loadedRuleFiles.map((filePath) => (
                      <div key={filePath} className="flex items-center gap-2 px-2.5 py-1.5">
                        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground">
                          {filePath}
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() =>
                            void onRevealPath(filePath).catch(() => toast(t("context.inspector.revealFailed")))
                          }
                        >
                          <FolderOpen className="mr-1 size-3" />
                          {t("context.inspector.reveal")}
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
                <h3 className="font-medium text-foreground">{t("context.inspector.compactTitle")}</h3>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    aria-label={t("context.inspector.compactTitle")}
                    value={instructions}
                    disabled={!connected || compacting}
                    onChange={(e) => setInstructions(e.target.value)}
                    placeholder={t("context.inspector.compactPlaceholder")}
                    className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 text-xs"
                  />
                  <Button
                    type="button"
                    size="xs"
                    disabled={!connected || compacting}
                    onClick={() => {
                      const trimmed = instructions.trim();
                      setActionError(null);
                      void onCompact(sessionId, trimmed === "" ? undefined : trimmed)
                        .then(() => setInstructions(""))
                        .catch(() => setActionError(t("context.ring.compactFailed")));
                    }}
                  >
                    <Minimize2 className="mr-1 size-3" />
                    {compacting ? t("context.ring.compacting") : t("context.inspector.compactButton")}
                  </Button>
                </div>
              </section>

              <section className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <h3 className="font-medium text-foreground">{t("context.inspector.promptPreview")}</h3>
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
                      <RefreshCw className="mr-1 size-3" />
                      {t("context.ring.refreshPrompt")}
                    </Button>
                  )}
                </div>
                {inspection.usage.promptOutdated && (
                  <p className="text-[11px] text-blue-600 dark:text-blue-400">
                    {t("context.inspector.promptOutdatedHint")}
                  </p>
                )}
                <pre className="max-h-48 overflow-auto rounded-md border border-border bg-muted/40 p-2.5 font-mono text-[11px] whitespace-pre-wrap text-foreground">
                  {inspection.systemPromptPreview}
                </pre>
              </section>

              <section className="space-y-1.5">
                <h3 className="font-medium text-foreground">
                  {t("context.inspector.messagesPreview", { count: inspection.messagesPreview.length })}
                </h3>
                <div className="flex max-h-60 flex-col gap-1.5 overflow-y-auto">
                  {inspection.messagesPreview.map((m, idx) => (
                    <div
                      // biome-ignore lint/suspicious/noArrayIndexKey: ordered preview slice from inspector snapshot
                      key={`${idx}-${m.role}`}
                      className="rounded-md border border-border/70 bg-background/60 px-2.5 py-1.5"
                    >
                      <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                        <span className="font-mono uppercase">{m.role}</span>
                        <span className="tabular-nums">
                          {t("context.inspector.approxTokens", { count: m.estimatedTokens.toLocaleString() })}
                        </span>
                      </div>
                      <pre className="mt-1 line-clamp-4 whitespace-pre-wrap break-words font-sans text-[11px] text-foreground">
                        {m.preview}
                      </pre>
                    </div>
                  ))}
                </div>
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
