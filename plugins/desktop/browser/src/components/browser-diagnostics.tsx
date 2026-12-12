// Collapsible bottom diagnostics panel (console logs, network errors, page load/security errors) with staged composer quotes.

import type { Translate } from "@sokami/desktop-i18n";
import type { BrowserDiagnosticsResult } from "@sokami/host-browser/protocol";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tabs, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { AlertCircle, AlertTriangle, Globe, Info, MessageSquareQuote, RefreshCw, Trash2, X } from "lucide-react";
import { useState } from "react";

type FilterTab = "all" | "console" | "network" | "page";

export interface BrowserDiagnosticsPanelProps {
  readonly diagnostics: BrowserDiagnosticsResult | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly canQuote: boolean;
  readonly t: Translate;
  readonly onRefresh: () => void;
  readonly onClear: () => void;
  readonly onQuote: () => void;
  readonly onClose: () => void;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function BrowserDiagnosticsPanel(props: BrowserDiagnosticsPanelProps) {
  const { diagnostics, loading, error, canQuote, t } = props;
  const [filter, setFilter] = useState<FilterTab>("all");

  const consoleLogs = diagnostics?.consoleLogs ?? [];
  const networkErrors = diagnostics?.networkErrors ?? [];
  const pageErrors = diagnostics?.pageErrors ?? [];
  const summary = diagnostics?.summary ?? { consoleErrors: 0, consoleWarnings: 0, networkErrors: 0, pageErrors: 0 };
  const issueCount = summary.consoleErrors + summary.consoleWarnings + summary.networkErrors + summary.pageErrors;

  type UnifiedRow =
    | {
        readonly kind: "console";
        readonly ts: number;
        readonly entry: (typeof consoleLogs)[number];
        readonly key: string;
      }
    | {
        readonly kind: "network";
        readonly ts: number;
        readonly entry: (typeof networkErrors)[number];
        readonly key: string;
      }
    | { readonly kind: "page"; readonly ts: number; readonly entry: (typeof pageErrors)[number]; readonly key: string };

  const rows: UnifiedRow[] = [];
  if (filter === "all" || filter === "page") {
    for (let idx = 0; idx < pageErrors.length; idx += 1) {
      const entry = pageErrors[idx];
      if (entry !== undefined) rows.push({ kind: "page", ts: entry.ts, entry, key: `p-${entry.ts}-${idx}` });
    }
  }
  if (filter === "all" || filter === "network") {
    for (let idx = 0; idx < networkErrors.length; idx += 1) {
      const entry = networkErrors[idx];
      if (entry !== undefined) rows.push({ kind: "network", ts: entry.ts, entry, key: `n-${entry.ts}-${idx}` });
    }
  }
  if (filter === "all" || filter === "console") {
    for (let idx = 0; idx < consoleLogs.length; idx += 1) {
      const entry = consoleLogs[idx];
      if (entry !== undefined) rows.push({ kind: "console", ts: entry.ts, entry, key: `c-${entry.ts}-${idx}` });
    }
  }
  rows.sort((a, b) => b.ts - a.ts);

  return (
    <div className="flex h-full min-h-0 flex-col bg-card">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-b border-border px-2 py-1">
        <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
          <Tabs value={filter} onValueChange={(v) => setFilter(v as FilterTab)}>
            <TabsList className="h-6">
              <TabsTrigger value="all" className="h-5 px-2 text-xs">
                {t("browser.diag.tab.all")}
              </TabsTrigger>
              <TabsTrigger value="console" className="h-5 px-2 text-xs tabular-nums">
                {t("browser.diag.tab.console")} ({consoleLogs.length})
              </TabsTrigger>
              <TabsTrigger value="network" className="h-5 px-2 text-xs tabular-nums">
                {t("browser.diag.tab.network")} ({networkErrors.length})
              </TabsTrigger>
              <TabsTrigger value="page" className="h-5 px-2 text-xs tabular-nums">
                {t("browser.diag.tab.page")} ({pageErrors.length})
              </TabsTrigger>
            </TabsList>
          </Tabs>
          {loading ? <Spinner className="size-3.5 text-muted-foreground" /> : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {canQuote ? (
            <Button
              size="xs"
              variant={issueCount > 0 ? "secondary" : "ghost"}
              disabled={issueCount === 0 || error !== null}
              onClick={props.onQuote}
              className="gap-1"
            >
              <MessageSquareQuote className="size-3" />
              <span>{t("browser.diag.quote")}</span>
            </Button>
          ) : null}
          <IconActionButton tooltip={t("browser.diag.refresh")} size="icon-xs" onClick={props.onRefresh}>
            <RefreshCw className="size-3" />
          </IconActionButton>
          <IconActionButton tooltip={t("browser.diag.clear")} size="icon-xs" onClick={props.onClear}>
            <Trash2 className="size-3" />
          </IconActionButton>
          <IconActionButton tooltip={t("browser.diag.close")} size="icon-xs" onClick={props.onClose}>
            <X className="size-3" />
          </IconActionButton>
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        {error !== null ? (
          <Alert variant="warning" className="rounded-none border-x-0 border-t-0">
            <AlertTriangle aria-hidden="true" />
            <AlertDescription className="break-all text-xs">
              {t(diagnostics ? "browser.diag.stale" : "browser.diag.failed", { message: error })}
              <Button size="xs" variant="outline" disabled={loading} onClick={props.onRefresh}>
                {t("browser.diag.refresh")}
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}
        {rows.length === 0 && (error !== null || loading) ? null : rows.length === 0 ? (
          <div className="px-3 py-6 text-center text-xs text-muted-foreground">{t("browser.diag.empty")}</div>
        ) : (
          <div className="divide-y divide-border font-mono text-xs">
            {rows.map((row) => {
              if (row.kind === "page") {
                const kindKey =
                  row.entry.kind === "blocked"
                    ? "browser.diag.kind.blocked"
                    : row.entry.kind === "crash"
                      ? "browser.diag.kind.crash"
                      : "browser.diag.kind.load";
                return (
                  <div key={row.key} className="flex items-start gap-2 bg-destructive/5 px-2.5 py-1.5">
                    <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-destructive" />
                    <div className="min-w-0 flex-1 break-all">
                      <Badge variant="destructive" className="mr-1.5 px-1 py-0 text-xs">
                        {t(kindKey)}
                      </Badge>
                      <span className="text-foreground">{row.entry.message}</span>
                      {row.entry.url ? (
                        <div className="truncate text-xs text-muted-foreground">{row.entry.url}</div>
                      ) : null}
                    </div>
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{formatTime(row.ts)}</span>
                  </div>
                );
              }
              if (row.kind === "network") {
                return (
                  <div key={row.key} className="flex items-start gap-2 bg-destructive/5 px-2.5 py-1.5">
                    <Globe className="mt-0.5 size-3.5 shrink-0 text-destructive" />
                    <div className="min-w-0 flex-1 break-all">
                      <Badge variant="outline" className="mr-1.5 px-1 py-0 text-xs text-destructive">
                        {row.entry.statusCode !== null ? `HTTP ${row.entry.statusCode}` : row.entry.error}
                      </Badge>
                      <span className="mr-1 font-medium text-foreground">{row.entry.method}</span>
                      <span className="text-muted-foreground">{row.entry.url}</span>
                    </div>
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{formatTime(row.ts)}</span>
                  </div>
                );
              }
              const isErr = row.entry.level === "error";
              const isWarn = row.entry.level === "warning";
              return (
                <div
                  key={row.key}
                  className={
                    isErr
                      ? "flex items-start gap-2 bg-destructive/5 px-2.5 py-1.5"
                      : isWarn
                        ? "flex items-start gap-2 bg-warning/8 px-2.5 py-1.5"
                        : "flex items-start gap-2 px-2.5 py-1.5"
                  }
                >
                  {isErr ? (
                    <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-destructive" />
                  ) : isWarn ? (
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" />
                  ) : (
                    <Info className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <div className="min-w-0 flex-1 break-all">
                    <span className="text-foreground">{row.entry.message}</span>
                    {row.entry.source ? (
                      <span className="ml-1.5 text-xs text-muted-foreground">
                        {row.entry.source}:{row.entry.line}
                      </span>
                    ) : null}
                  </div>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{formatTime(row.ts)}</span>
                </div>
              );
            })}
          </div>
        )}
      </ScrollArea>
    </div>
  );
}
