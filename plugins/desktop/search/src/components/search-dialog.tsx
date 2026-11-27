// Full-text search modal mounted in `shell.overlay` (`Ctrl+Shift+F`).

import type { ProjectId, SessionId } from "@sokami/contracts";
import type { CommandState } from "@sokami/desktop-commands";
import type { Translate } from "@sokami/desktop-i18n";
import type { SearchDocKind, SearchHit, SearchStatus } from "@sokami/host-search/protocol";
import type { Source } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@sokami/ui-desktop/components/dialog";
import { Kbd } from "@sokami/ui-desktop/components/kbd";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Toggle } from "@sokami/ui-desktop/components/toggle";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { RefreshCw, Search, X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";

const HIGHLIGHT_OPEN = "\uFDD0";
const HIGHLIGHT_CLOSE = "\uFDD1";

export interface SearchOverlayState {
  readonly open: boolean;
  readonly initialQuery: string;
  readonly projectId: ProjectId | null;
  readonly modelToolEnabled: boolean;
}

export interface SearchDialogProps {
  readonly t: Translate;
  readonly stateSource: Source<SearchOverlayState>;
  readonly connectedSource: Source<boolean>;
  readonly openCommandSource: Source<CommandState>;
  onClose(): void;
  onQuery(params: {
    query: string;
    projectId?: ProjectId | null;
    includeToolOutputs?: boolean;
    limit?: number;
  }): Promise<{ hits: SearchHit[]; totalMs: number }>;
  onStatus(): Promise<SearchStatus>;
  onRebuild(): Promise<SearchStatus>;
  onSetModelToolEnabled(enabled: boolean): Promise<void>;
  onOpenSession(sessionId: SessionId): void;
}

function renderHighlightedSnippet(snippet: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let partIdx = 0;
  while (cursor < snippet.length) {
    const start = snippet.indexOf(HIGHLIGHT_OPEN, cursor);
    if (start === -1) {
      nodes.push(<span key={`t-${partIdx++}`}>{snippet.slice(cursor)}</span>);
      break;
    }
    if (start > cursor) {
      nodes.push(<span key={`t-${partIdx++}`}>{snippet.slice(cursor, start)}</span>);
    }
    const end = snippet.indexOf(HIGHLIGHT_CLOSE, start + 1);
    if (end === -1) {
      nodes.push(<span key={`t-${partIdx++}`}>{snippet.slice(start + 1)}</span>);
      break;
    }
    nodes.push(
      <mark key={`m-${partIdx++}`} className="rounded bg-warning/25 px-0.5 font-medium text-foreground">
        {snippet.slice(start + 1, end)}
      </mark>,
    );
    cursor = end + 1;
  }
  return nodes;
}

function formatDate(ts: number): string {
  try {
    return new Date(ts).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function SearchDialog({
  t,
  stateSource,
  connectedSource,
  openCommandSource,
  onClose,
  onQuery,
  onStatus,
  onRebuild,
  onSetModelToolEnabled,
  onOpenSession,
}: SearchDialogProps) {
  const overlay = useSyncExternalStore(stateSource.subscribe, stateSource.getSnapshot);
  const connected = useSyncExternalStore(connectedSource.subscribe, connectedSource.getSnapshot);
  const openCommand = useSyncExternalStore(openCommandSource.subscribe, openCommandSource.getSnapshot);
  const openShortcut = openCommand.keys[0] ?? "";

  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"all" | "project">("all");
  const [includeToolOutputs, setIncludeToolOutputs] = useState(false);
  const [hits, setHits] = useState<readonly SearchHit[]>([]);
  const [totalMs, setTotalMs] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [status, setStatus] = useState<SearchStatus | null>(null);
  const [rebuilding, setRebuilding] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const reqGenRef = useRef(0);

  // Sync initialQuery and focus input only when the dialog opens (never on scope toggle).
  useEffect(() => {
    if (!overlay.open) return;
    if (overlay.initialQuery !== "") {
      setQuery(overlay.initialQuery);
    }
    const timer = setTimeout(() => inputRef.current?.focus(), 20);
    return () => clearTimeout(timer);
  }, [overlay.open, overlay.initialQuery]);

  // Refresh index status on dialog open or reconnect.
  useEffect(() => {
    if (!overlay.open || !connected) return;
    void onStatus()
      .then((next) => setStatus(next))
      .catch(() => {});
  }, [overlay.open, connected, onStatus]);

  // Fall back to "all" scope if active project becomes null without touching the edited query.
  useEffect(() => {
    if (overlay.projectId === null && scope === "project") {
      setScope("all");
    }
  }, [overlay.projectId, scope]);

  // Debounced live query.
  useEffect(() => {
    if (!overlay.open || !connected) return;
    const trimmed = query.trim();
    if (trimmed === "") {
      setHits([]);
      setTotalMs(null);
      setSelectedIndex(0);
      return;
    }
    const gen = ++reqGenRef.current;
    const timer = setTimeout(() => {
      setLoading(true);
      void onQuery({
        query: trimmed,
        ...(scope === "project" ? { projectId: overlay.projectId } : {}),
        includeToolOutputs,
        limit: 40,
      })
        .then((res) => {
          if (reqGenRef.current !== gen) return;
          setHits(res.hits);
          setTotalMs(res.totalMs);
          setSelectedIndex(0);
        })
        .catch((error) => {
          if (reqGenRef.current !== gen) return;
          toast(t("search.dialog.failed", { message: error instanceof Error ? error.message : String(error) }));
        })
        .finally(() => {
          if (reqGenRef.current === gen) setLoading(false);
        });
    }, 100);
    return () => clearTimeout(timer);
  }, [overlay.open, connected, query, scope, overlay.projectId, includeToolOutputs, onQuery, t]);

  const handleRebuild = async (): Promise<void> => {
    setRebuilding(true);
    try {
      const next = await onRebuild();
      setStatus(next);
      toast(
        t("search.dialog.rebuildDone", {
          sessions: next.indexedSessions,
          docs: next.documentCount,
        }),
      );
    } catch (error) {
      toast(t("search.dialog.failed", { message: error instanceof Error ? error.message : String(error) }));
    } finally {
      setRebuilding(false);
    }
  };

  const openHit = (hit: SearchHit): void => {
    onOpenSession(hit.sessionId);
    onClose();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSelectedIndex((prev) => (hits.length === 0 ? 0 : (prev + 1) % hits.length));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setSelectedIndex((prev) => (hits.length === 0 ? 0 : (prev - 1 + hits.length) % hits.length));
    } else if (event.key === "Enter") {
      const active = hits[selectedIndex];
      if (active !== undefined) {
        event.preventDefault();
        openHit(active);
      }
    }
  };

  const kindBadge = (kind: SearchDocKind, toolName?: string): string => {
    switch (kind) {
      case "title":
        return t("search.dialog.kindTitle");
      case "user":
        return t("search.dialog.kindUser");
      case "assistant":
        return t("search.dialog.kindAssistant");
      case "tool_output":
        return toolName !== undefined ? `${t("search.dialog.kindTool")}: ${toolName}` : t("search.dialog.kindTool");
    }
  };

  return (
    <Dialog
      open={overlay.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent className="w-[min(760px,calc(100vw-2rem))] max-w-none gap-0 overflow-hidden p-0 sm:max-w-none">
        <DialogTitle className="sr-only">{t("search.dialog.title")}</DialogTitle>
        <DialogDescription className="sr-only">{t("search.dialog.hint")}</DialogDescription>

        {/* Search Input Row (borderless native input matching CommandInput — zero dark:bg-input/30 collision) */}
        <div className="flex h-12 items-center gap-2.5 border-b border-border px-3.5">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t("search.dialog.placeholder")}
            aria-label={t("search.dialog.title")}
            spellCheck={false}
            className="h-9 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
          {query !== "" ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              {t("search.dialog.clear")}
            </Button>
          ) : null}
          <DialogClose
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="text-muted-foreground hover:text-foreground"
                aria-label={t("search.dialog.close")}
              />
            }
          >
            <X className="size-3.5" />
          </DialogClose>
        </div>

        {/* Filter & Controls Row */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/25 px-3.5 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <ToggleGroup
              variant="outline"
              size="sm"
              spacing={0}
              aria-label={t("search.dialog.title")}
              value={[scope]}
              onValueChange={(value) => {
                const next = value[0];
                if (next === "all" || (next === "project" && overlay.projectId !== null)) setScope(next);
              }}
            >
              <ToggleGroupItem value="all" className="text-xs font-normal">
                {t("search.dialog.scopeAll")}
              </ToggleGroupItem>
              <ToggleGroupItem value="project" disabled={overlay.projectId === null} className="text-xs font-normal">
                {t("search.dialog.scopeProject")}
              </ToggleGroupItem>
            </ToggleGroup>

            <Toggle
              variant="outline"
              size="sm"
              pressed={includeToolOutputs}
              onPressedChange={setIncludeToolOutputs}
              className="text-xs font-normal"
            >
              {t("search.dialog.includeTools")}
            </Toggle>
          </div>

          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground">{t("search.dialog.modelTool")}</span>
              <Switch
                size="sm"
                checked={overlay.modelToolEnabled}
                disabled={!connected}
                onCheckedChange={(checked) =>
                  void onSetModelToolEnabled(checked).catch((error) => {
                    toast(
                      t("search.dialog.failed", {
                        message: error instanceof Error ? error.message : String(error),
                      }),
                    );
                  })
                }
              />
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="text-xs"
              disabled={!connected || rebuilding}
              onClick={() => void handleRebuild()}
            >
              <RefreshCw className={cn("size-3", rebuilding && "animate-spin")} />
              {rebuilding ? t("search.dialog.rebuilding") : t("search.dialog.rebuild")}
            </Button>
          </div>
        </div>

        {/* Results List */}
        <div className="max-h-[min(520px,58dvh)] min-h-[260px] overflow-y-auto p-2">
          {query.trim() === "" ? (
            <div className="flex h-56 items-center justify-center text-xs text-muted-foreground">
              {t("search.dialog.hint")}
            </div>
          ) : hits.length === 0 && !loading ? (
            <div className="flex h-56 items-center justify-center text-xs text-muted-foreground">
              {t("search.dialog.empty")}
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {hits.map((hit, idx) => (
                <button
                  key={`${hit.sessionId}:${hit.seq}:${hit.kind}`}
                  type="button"
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => openHit(hit)}
                  className={cn(
                    "flex w-full flex-col gap-1 rounded-lg px-3 py-2 text-left transition-colors",
                    idx === selectedIndex ? "bg-accent text-accent-foreground" : "hover:bg-muted/60",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Badge variant="secondary" className="shrink-0 text-[10px]">
                        {kindBadge(hit.kind, hit.toolName)}
                      </Badge>
                      <span className="truncate text-xs font-medium text-foreground">
                        {hit.sessionTitle || t("search.dialog.untitled")}
                      </span>
                    </div>
                    <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                      {formatDate(hit.createdAt)}
                    </span>
                  </div>
                  <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                    {renderHighlightedSnippet(hit.snippet)}
                  </p>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Footer Status Strip */}
        <div className="flex items-center justify-between border-t border-border bg-muted/20 px-3.5 py-2 text-[11px] text-muted-foreground">
          <span>
            {totalMs !== null && query.trim() !== ""
              ? t("search.dialog.stats", { count: hits.length, ms: totalMs })
              : status === null
                ? ""
                : status.indexing
                  ? t("search.dialog.indexing")
                  : t("search.dialog.statusSummary", {
                      sessions: status.indexedSessions,
                      docs: status.documentCount,
                    })}
          </span>
          {openShortcut !== "" ? <Kbd className="text-[10px]">{openShortcut}</Kbd> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
