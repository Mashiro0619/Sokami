// Full Context Inspector modal registered into `shell.overlay`: 6-bucket breakdown, loaded AGENTS.md files,
// manual compaction with custom focus instructions, prompt refresh, and live reconstructed context preview.
// Built on official shadcn `Dialog`, `Card`, `Progress`, `Input`, `CodeBlock`, `Alert`, `Badge`, and `Separator`.

import type { SessionId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { Source } from "@sokami/store";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card, CardContent } from "@sokami/ui-desktop/components/card";
import { CodeBlock, CodeBlockContent } from "@sokami/ui-desktop/components/code-block";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@sokami/ui-desktop/components/dialog";
import { Input } from "@sokami/ui-desktop/components/input";
import { Progress } from "@sokami/ui-desktop/components/progress";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { CircleAlert, FolderOpen, Minimize2, RefreshCw } from "lucide-react";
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

  // Clear stale action error when switching inspected session.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset modal error whenever inspected session changes.
  useEffect(() => {
    setActionError(null);
  }, [sessionId, open]);

  const usage = inspection?.usage;
  const percent = usage !== undefined ? Math.min(100, Math.max(0, Math.round(usage.ratio * 100))) : 0;

  return (
    <Dialog
      open={open && sessionId !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent
        showCloseButton
        closeLabel={t("context.inspector.close")}
        className="flex max-h-[85dvh] w-[min(780px,calc(100vw-2rem))] max-w-none flex-col gap-0 overflow-hidden p-0 sm:max-w-none"
      >
        <DialogHeader className="flex-row items-center justify-between gap-2 px-4 py-3 pr-12">
          <div className="flex min-w-0 items-center gap-2">
            <DialogTitle>{t("context.inspector.title")}</DialogTitle>
            {usage?.promptOutdated && (
              <Badge variant="outline" className="border-link/40 text-link">
                {t("context.ring.promptOutdated")}
              </Badge>
            )}
          </div>
          {sessionId !== null && (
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
              <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
              {t("context.inspector.refresh")}
            </Button>
          )}
          <DialogDescription className="sr-only">{t("context.inspector.title")}</DialogDescription>
        </DialogHeader>

        <Separator />

        <div className="flex-1 space-y-5 overflow-y-auto p-4 text-xs">
          {actionError !== null && (
            <Alert variant="destructive">
              <CircleAlert aria-hidden="true" />
              <AlertDescription className="text-xs">{actionError}</AlertDescription>
            </Alert>
          )}

          {loading && inspection === null ? (
            <div className="flex items-center justify-center py-12">
              <Spinner />
            </div>
          ) : inspection === null || sessionId === null ? (
            <p className="py-8 text-center text-muted-foreground">{t("context.inspector.loadFailed")}</p>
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
                  <Progress value={percent} />
                </CardContent>
              </Card>

              <section className="space-y-2">
                <h3 className="text-sm font-medium text-foreground">{t("context.inspector.bucketsTitle")}</h3>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {BUCKET_KEYS.map((key) => {
                    const b = inspection.usage.buckets[key];
                    const bucketPercent = Math.round(b.ratio * 100);
                    return (
                      <Card key={key} size="sm" className="py-2.5">
                        <CardContent className="flex flex-col gap-0.5 px-3">
                          <div className="text-xs text-muted-foreground">{t(`context.bucket.${key}`)}</div>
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
                            void onRevealPath(filePath).catch(() => toast(t("context.inspector.revealFailed")))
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
                      disabled={!connected || compacting}
                      onChange={(e) => setInstructions(e.target.value)}
                      placeholder={t("context.inspector.compactPlaceholder")}
                      className="min-w-0 flex-1"
                    />
                    <Button
                      type="button"
                      size="default"
                      disabled={!connected || compacting}
                      onClick={() => {
                        const trimmed = instructions.trim();
                        setActionError(null);
                        void onCompact(sessionId, trimmed === "" ? undefined : trimmed)
                          .then(() => setInstructions(""))
                          .catch(() => setActionError(t("context.ring.compactFailed")));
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
                <div className="flex max-h-60 flex-col gap-2 overflow-y-auto">
                  {inspection.messagesPreview.map((m, idx) => (
                    <Card
                      // biome-ignore lint/suspicious/noArrayIndexKey: ordered preview slice from inspector snapshot
                      key={`${idx}-${m.role}`}
                      size="sm"
                      className="py-2"
                    >
                      <CardContent className="flex flex-col gap-1 px-3">
                        <div className="flex items-center justify-between text-xs text-muted-foreground">
                          <Badge variant="outline" className="font-mono uppercase">
                            {m.role}
                          </Badge>
                          <span className="tabular-nums">
                            {t("context.inspector.approxTokens", { count: m.estimatedTokens.toLocaleString() })}
                          </span>
                        </div>
                        <pre className="line-clamp-4 whitespace-pre-wrap break-words font-sans text-xs text-foreground">
                          {m.preview}
                        </pre>
                      </CardContent>
                    </Card>
                  ))}
                </div>
              </section>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
