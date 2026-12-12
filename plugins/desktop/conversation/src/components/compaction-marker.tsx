// Collapsible compaction boundary divider rendered via `@sokami/ui-desktop` `Marker`, `Card`, and `Alert`.

import type { SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { CompactionEntry } from "@sokami/host-sessions/protocol";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card, CardContent } from "@sokami/ui-desktop/components/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import { Marker, MarkerContent, MarkerIcon } from "@sokami/ui-desktop/components/marker";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ChevronRight, CircleAlert, Minimize2 } from "lucide-react";
import { useEffect, useState } from "react";
import { type ReadCompaction, readFullCompaction } from "../read-compaction.ts";

export interface CompactionMarkerProps {
  readonly compaction: CompactionEntry;
  readonly sessionId: SessionId;
  readonly read: ReadCompaction;
  /** False when disconnected from Host so running compactions stop spinning. */
  readonly connected?: boolean;
  readonly t: Translate;
}

function splitCompactionPath(filePath: string): { dir: string; name: string } {
  const withoutTrailing = filePath.replace(/[/\\]+$/, "");
  if (withoutTrailing === "") return { dir: "", name: filePath };
  const slash = Math.max(withoutTrailing.lastIndexOf("/"), withoutTrailing.lastIndexOf("\\"));
  if (slash === -1) return { dir: "", name: filePath };
  return { dir: filePath.slice(0, slash + 1), name: filePath.slice(slash + 1) };
}

function FilePathLine({ filePath }: { readonly filePath: string }) {
  const { dir, name } = splitCompactionPath(filePath);
  return (
    <li className="min-w-0">
      <Tooltip>
        <TooltipTrigger
          render={
            <span className="flex min-w-0 items-baseline overflow-hidden">
              {dir !== "" ? <span className="min-w-0 truncate text-muted-foreground">{dir}</span> : null}
              <span className="max-w-full shrink-0 truncate font-medium text-foreground/90">{name}</span>
            </span>
          }
        />
        <TooltipContent className="max-w-md font-mono break-all">{filePath}</TooltipContent>
      </Tooltip>
    </li>
  );
}

/** Renders a collapsible timeline divider showing that earlier messages were compacted into a summary. */
export function CompactionMarker({ compaction: entry, sessionId, read, connected = true, t }: CompactionMarkerProps) {
  const [open, setOpen] = useState(false);
  const [content, setContent] = useState<CompactionEntry | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open || !entry.deferred || !connected || failed) return;
    const controller = new AbortController();
    void readFullCompaction(read, sessionId, entry, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setContent(value);
      },
      () => {
        if (!controller.signal.aborted) setFailed(true);
      },
    );
    return () => controller.abort();
  }, [open, entry, sessionId, read, connected, failed]);
  const compaction =
    entry.deferred && content?.id === entry.id && content.afterSeq === entry.afterSeq ? content : entry;

  if (compaction.status === "running") {
    return (
      <Marker variant="separator" className="my-0">
        <MarkerIcon>{connected ? <Spinner className="size-3.5" /> : <Minimize2 className="size-3.5" />}</MarkerIcon>
        <MarkerContent>
          {connected ? t("conversation.compaction.running") : t("conversation.header.disconnected")}
        </MarkerContent>
      </Marker>
    );
  }

  const label =
    compaction.status === "failed"
      ? t("conversation.compaction.failed")
      : compaction.status === "interrupted"
        ? t("conversation.compaction.interrupted")
        : open
          ? t("conversation.compaction.completedExpanded")
          : t("conversation.compaction.completed");

  const hasError = compaction.error !== undefined && compaction.error !== "";
  const hasFiles = compaction.readFiles.length > 0 || compaction.modifiedFiles.length > 0;
  const expandable = compaction.deferred || compaction.summary !== "" || hasError || hasFiles;

  if (!expandable) {
    return (
      <Marker variant="separator" className="my-0">
        <MarkerIcon>
          <Minimize2 className="size-3.5" />
        </MarkerIcon>
        <MarkerContent>{label}</MarkerContent>
      </Marker>
    );
  }

  return (
    <Collapsible
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        if (!value) {
          setContent(null);
          setFailed(false);
        }
      }}
      className="my-0"
    >
      <CollapsibleTrigger
        render={
          <button
            type="button"
            className="w-full cursor-pointer rounded-md text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/25"
          >
            <Marker variant="separator" className="text-inherit">
              <MarkerIcon>
                <Minimize2 className="size-3.5" />
              </MarkerIcon>
              <MarkerContent className="inline-flex items-center gap-1">
                <span>{label}</span>
                <ChevronRight className={cn("size-3.5 transition-transform duration-150", open && "rotate-90")} />
              </MarkerContent>
            </Marker>
          </button>
        }
      />
      <CollapsibleContent className="mt-2">
        <Card
          size="sm"
          className="rounded-2xl border-0 bg-secondary/45 shadow-none ring-1 ring-foreground/6 dark:bg-card/85 dark:ring-foreground/8"
        >
          <CardContent className="flex flex-col gap-3 text-xs">
            {compaction.deferred &&
              (!connected ? (
                <span>{t("conversation.header.disconnected")}</span>
              ) : failed ? (
                <div role="alert">
                  {t("conversation.history.itemFailed")}{" "}
                  <Button size="sm" variant="outline" onClick={() => setFailed(false)}>
                    {t("conversation.transcript.retryLoad")}
                  </Button>
                </div>
              ) : (
                <span role="status">{t("conversation.history.reading")}</span>
              ))}
            {!compaction.deferred && hasError && (
              <Alert variant="destructive">
                <CircleAlert aria-hidden="true" />
                <AlertDescription>{compaction.error}</AlertDescription>
              </Alert>
            )}
            {!compaction.deferred && compaction.summary !== "" && (
              <div className="max-h-72 overflow-y-auto scroll-fade-y pr-1 whitespace-pre-wrap break-words leading-relaxed text-foreground">
                {compaction.summary}
              </div>
            )}
            {hasFiles && (
              <>
                <Separator />
                <div className="grid gap-3 text-xs text-muted-foreground sm:grid-cols-2">
                  {compaction.readFiles.length > 0 && (
                    <div className="min-w-0">
                      <div className="font-medium text-foreground">
                        {t("conversation.compaction.readFiles", { count: compaction.readFiles.length })}
                      </div>
                      <ul className="mt-1 max-h-32 space-y-0.5 overflow-y-auto font-mono">
                        {compaction.readFiles.map((filePath) => (
                          <FilePathLine key={filePath} filePath={filePath} />
                        ))}
                      </ul>
                    </div>
                  )}
                  {compaction.modifiedFiles.length > 0 && (
                    <div className="min-w-0">
                      <div className="font-medium text-foreground">
                        {t("conversation.compaction.modifiedFiles", { count: compaction.modifiedFiles.length })}
                      </div>
                      <ul className="mt-1 max-h-32 space-y-0.5 overflow-y-auto font-mono">
                        {compaction.modifiedFiles.map((filePath) => (
                          <FilePathLine key={filePath} filePath={filePath} />
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              </>
            )}
          </CardContent>
        </Card>
      </CollapsibleContent>
    </Collapsible>
  );
}
