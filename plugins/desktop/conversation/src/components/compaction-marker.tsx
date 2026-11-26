// Collapsible compaction boundary divider rendered via `@sokami/ui-desktop` `Marker`.

import type { Translate } from "@sokami/desktop-i18n";
import type { CompactionEntry } from "@sokami/host-sessions/protocol";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import { Marker, MarkerContent, MarkerIcon } from "@sokami/ui-desktop/components/marker";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { ChevronRight, Minimize2 } from "lucide-react";
import { useState } from "react";

export interface CompactionMarkerProps {
  readonly compaction: CompactionEntry;
  readonly t: Translate;
}

/** Renders a collapsible timeline divider showing that earlier messages were compacted into a summary. */
export function CompactionMarker({ compaction, t }: CompactionMarkerProps) {
  const [open, setOpen] = useState(false);

  if (compaction.status === "running") {
    return (
      <Marker variant="separator" className="my-2">
        <MarkerIcon>
          <Spinner className="size-3" />
        </MarkerIcon>
        <MarkerContent>{t("conversation.compaction.running")}</MarkerContent>
      </Marker>
    );
  }

  const label =
    compaction.status === "failed"
      ? t("conversation.compaction.failed")
      : compaction.status === "interrupted"
        ? t("conversation.compaction.interrupted")
        : t("conversation.compaction.completed");

  const hasError = compaction.error !== undefined && compaction.error !== "";
  const hasFiles = compaction.readFiles.length > 0 || compaction.modifiedFiles.length > 0;
  const expandable = compaction.summary !== "" || hasError || hasFiles;

  return (
    <Collapsible open={expandable && open} onOpenChange={expandable ? setOpen : undefined} className="my-2">
      <CollapsibleTrigger
        render={
          <button type="button" disabled={!expandable} className="w-full cursor-pointer disabled:cursor-default">
            <Marker variant="separator">
              <MarkerIcon>
                <Minimize2 className="size-3" />
              </MarkerIcon>
              <MarkerContent className="inline-flex items-center gap-1">
                <span>{label}</span>
                {expandable && <ChevronRight className={`size-3 transition-transform ${open ? "rotate-90" : ""}`} />}
              </MarkerContent>
            </Marker>
          </button>
        }
      />
      {expandable && (
        <CollapsibleContent>
          <div className="mt-2 space-y-2.5 rounded-lg border border-border bg-muted/40 p-3 text-xs text-foreground">
            {hasError && (
              <div
                role="alert"
                className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-destructive"
              >
                {compaction.error}
              </div>
            )}
            {compaction.summary !== "" && (
              <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words font-sans leading-relaxed">
                {compaction.summary}
              </pre>
            )}
            {hasFiles && (
              <div className="grid gap-2 border-t border-border/60 pt-2 text-[11px] text-muted-foreground sm:grid-cols-2">
                {compaction.readFiles.length > 0 && (
                  <div>
                    <div className="font-medium text-foreground">
                      {t("conversation.compaction.readFiles", { count: compaction.readFiles.length })}
                    </div>
                    <ul className="mt-1 max-h-32 space-y-0.5 overflow-y-auto font-mono">
                      {compaction.readFiles.map((filePath) => (
                        <li key={filePath} className="truncate">
                          {filePath}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {compaction.modifiedFiles.length > 0 && (
                  <div>
                    <div className="font-medium text-foreground">
                      {t("conversation.compaction.modifiedFiles", { count: compaction.modifiedFiles.length })}
                    </div>
                    <ul className="mt-1 max-h-32 space-y-0.5 overflow-y-auto font-mono">
                      {compaction.modifiedFiles.map((filePath) => (
                        <li key={filePath} className="truncate">
                          {filePath}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>
        </CollapsibleContent>
      )}
    </Collapsible>
  );
}
