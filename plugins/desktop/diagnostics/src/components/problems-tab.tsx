// Workbench Problems tab: lists Tier 1 + Tier 2 diagnostics, jumps into CM6 editor, and sends errors to AI.

import type { ConnectionState } from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type { PanelTabComponentProps } from "@sokami/desktop-panel";
import type {
  DiagnosticItem,
  DiagnosticsErrorCode,
  DiagnosticTarget,
  ProjectDiagnosticsSnapshot,
} from "@sokami/host-diagnostics/protocol";
import type { Source } from "@sokami/store";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@sokami/ui-desktop/components/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@sokami/ui-desktop/components/input-group";
import { Item, ItemActions, ItemContent, ItemGroup } from "@sokami/ui-desktop/components/item";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tabs, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { TrustBanner } from "@sokami/ui-desktop/composed/trust-banner";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { AlertTriangle, CheckCircle2, CircleAlert, Info, Play, Search, ShieldCheck, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DIAGNOSTIC_QUOTE_LIMIT, type DiagnosticFilterMode, filterDiagnostics } from "../helpers.ts";
import { type DiagnosticsStore, diagnosticTarget, workspaceKey } from "../store.ts";

const PROJECT_UNTRUSTED_CODE: DiagnosticsErrorCode = "diagnostics.project_untrusted";

export interface ProblemsTabActions {
  hydrate(target: DiagnosticTarget): Promise<void>;
  runCheck(target: DiagnosticTarget): Promise<ProjectDiagnosticsSnapshot>;
  setProjectTrust(target: DiagnosticTarget, trusted: boolean): Promise<ProjectDiagnosticsSnapshot>;
  openLocation(target: DiagnosticTarget, item: DiagnosticItem): void;
  sendOneToAi(item: DiagnosticItem): void;
  sendAllErrorsToAi(items: readonly DiagnosticItem[]): void;
}

export interface ProblemsTabDeps {
  readonly store: DiagnosticsStore;
  readonly enabledSource: Source<boolean | undefined>;
  readonly connectionSource: Source<ConnectionState>;
  readonly t: Translate;
  readonly actions: ProblemsTabActions;
}

export type ProblemsTabProps = PanelTabComponentProps & {
  readonly deps: ProblemsTabDeps;
};

export function ProblemsTab({ scope, updateTab, useSource, deps }: ProblemsTabProps) {
  const { store, connectionSource, t, actions } = deps;
  const connection = useSource(connectionSource);
  const connected = connection.state === "connected";
  const storeState = useSource(store);
  const enabled = useSource(deps.enabledSource) !== false;
  const target = useMemo(() => diagnosticTarget(scope), [scope]);
  const key = target && scope.workspacePath ? workspaceKey(target.projectId, scope.workspacePath) : "";
  const snapshot = storeState.byWorkspace[key];
  const runners = storeState.runnersByWorkspace[key] ?? [];
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadGeneration = useRef(0);
  const [mode, setMode] = useState<DiagnosticFilterMode>("all");
  const [query, setQuery] = useState("");
  const [triggering, setTriggering] = useState(false);
  const [trustBusy, setTrustBusy] = useState(false);

  const updateTabRef = useRef(updateTab);
  updateTabRef.current = updateTab;
  const lastBadgeRef = useRef<number | undefined>(undefined);

  // Sync panel tab badge with live error count.
  useEffect(() => {
    const count = snapshot?.errorCount ?? 0;
    if (lastBadgeRef.current !== count) {
      lastBadgeRef.current = count;
      updateTabRef.current({ badge: count });
    }
  }, [snapshot?.errorCount]);

  const load = useCallback(() => {
    const token = ++loadGeneration.current;
    setLoadError(null);
    if (!target || !connected || !enabled) return;
    void actions.hydrate(target).catch((error) => {
      if (loadGeneration.current === token) setLoadError(error instanceof Error ? error.message : String(error));
    });
  }, [actions, connected, target, enabled]);
  useEffect(() => {
    load();
    return () => {
      loadGeneration.current++;
    };
  }, [load]);

  const items = snapshot?.items ?? [];
  const filtered = useMemo(() => filterDiagnostics(items, mode, query), [items, mode, query]);
  const availableRunners = useMemo(() => runners.filter((r) => r.available), [runners]);
  const trustRequiredRunners = useMemo(() => {
    const names = new Set<string>();
    for (const runner of availableRunners) {
      if (runner.requiresTrust) names.add(runner.name);
    }
    for (const blockedId of snapshot?.blockedProjectRunners ?? []) {
      const match = runners.find((r) => r.id === blockedId);
      names.add(match?.name ?? blockedId);
    }
    return [...names];
  }, [availableRunners, runners, snapshot?.blockedProjectRunners]);
  const projectTrusted = snapshot?.projectTrusted === true;
  const needsTrustBanner = !projectTrusted && trustRequiredRunners.length > 0;
  const isRunning = triggering || snapshot?.running === true;

  const handleRun = async (): Promise<void> => {
    if (target === null || !connected || isRunning || trustBusy) return;
    setTriggering(true);
    try {
      await actions.runCheck(target);
    } catch (error) {
      const errObj = typeof error === "object" && error !== null ? (error as { code?: unknown; data?: unknown }) : null;
      const dataCode =
        errObj?.data !== undefined && errObj.data !== null && typeof errObj.data === "object" && "code" in errObj.data
          ? (errObj.data as { code?: unknown }).code
          : undefined;
      const code = typeof dataCode === "string" ? dataCode : typeof errObj?.code === "string" ? errObj.code : undefined;
      if (code === PROJECT_UNTRUSTED_CODE) {
        toast.warning(t("diagnostics.toast.untrusted"));
      } else {
        const reason = error instanceof Error ? error.message : String(error);
        toast.error(t("diagnostics.toast.runFailed", { reason }));
      }
    } finally {
      setTriggering(false);
    }
  };

  const handleTrustAndRun = async (): Promise<void> => {
    if (target === null || !connected || isRunning || trustBusy) return;
    setTrustBusy(true);
    try {
      await actions.setProjectTrust(target, true);
      toast.success(t("diagnostics.toast.trusted"));
      await handleRun();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      toast.error(t("diagnostics.toast.trustFailed", { reason }));
    } finally {
      setTriggering(false);
      setTrustBusy(false);
    }
  };

  const handleRevokeTrust = async (): Promise<void> => {
    if (target === null || !connected || isRunning || trustBusy) return;
    setTrustBusy(true);
    try {
      await actions.setProjectTrust(target, false);
      toast(t("diagnostics.toast.trustRevoked"));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      toast.error(t("diagnostics.toast.trustFailed", { reason }));
    } finally {
      setTrustBusy(false);
    }
  };

  if (target === null) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <AlertTriangle />
            </EmptyMedia>
            <EmptyTitle>{t("diagnostics.empty.noProjectTitle")}</EmptyTitle>
            <EmptyDescription>{t("diagnostics.empty.noProjectDesc")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  if (!enabled) return <div className="p-3 text-sm text-muted-foreground">{t("diagnostics.disabled")}</div>;
  const quotableErrors = items.filter((item) => item.severity === "error" && !item.stale).length;
  const errorCount = snapshot?.errorCount ?? 0;
  const warningCount = snapshot?.warningCount ?? 0;
  const hasEverRun = snapshot !== undefined && snapshot.updatedAt > 0;
  const runLabel = isRunning
    ? t("diagnostics.action.running")
    : hasEverRun
      ? t("diagnostics.action.run")
      : t("diagnostics.action.runFirst");
  const runDisabled = !connected || isRunning || needsTrustBanner || trustBusy;

  return (
    <div data-slot="diagnostics-problems" className="flex h-full min-h-0 flex-col bg-background">
      {/* Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <Tabs value={mode} onValueChange={(value) => setMode(value as DiagnosticFilterMode)}>
          <TabsList size="sm">
            <TabsTrigger value="all" className="px-2 text-xs">
              {t("diagnostics.filter.all", { count: items.length })}
            </TabsTrigger>
            <TabsTrigger value="error" className="px-2 text-xs">
              <span className={cn(errorCount > 0 && "text-destructive")}>
                {t("diagnostics.filter.errors", { count: errorCount })}
              </span>
            </TabsTrigger>
            <TabsTrigger value="warning" className="px-2 text-xs">
              <span className={cn(warningCount > 0 && "text-warning")}>
                {t("diagnostics.filter.warnings", { count: warningCount })}
              </span>
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <div className="flex items-center gap-1.5">
          {quotableErrors > 0 ? (
            <Button type="button" size="xs" variant="outline" onClick={() => actions.sendAllErrorsToAi(items)}>
              <Sparkles className="size-3" />
              <span>
                {t("diagnostics.action.sendAllErrors", {
                  count: Math.min(quotableErrors, DIAGNOSTIC_QUOTE_LIMIT),
                  total: errorCount,
                })}
              </span>
            </Button>
          ) : null}
          <Tooltip disabled={!needsTrustBanner}>
            <TooltipTrigger render={<span className="inline-flex" />}>
              <Button
                type="button"
                size="xs"
                variant={needsTrustBanner || (!hasEverRun && items.length === 0) ? "outline" : "default"}
                disabled={runDisabled}
                focusableWhenDisabled={needsTrustBanner}
                onClick={() => void handleRun()}
              >
                {isRunning ? <Spinner className="size-3" /> : <Play className="size-3" />}
                <span>{runLabel}</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t("diagnostics.toast.untrusted")}</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* Filter input + runners strip */}
      <div className="max-h-[45%] shrink-0 space-y-1.5 overflow-y-auto border-b border-border bg-muted/20 px-3 py-2">
        <InputGroup className="h-7">
          <InputGroupAddon align="inline-start">
            <Search aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("diagnostics.filter.searchPlaceholder")}
            className="text-xs"
          />
        </InputGroup>
        <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
          {availableRunners.length > 0 ? (
            <>
              <span>{t("diagnostics.runners.label")}</span>
              {availableRunners.map((runner) => (
                <Badge key={runner.id} variant="outline" className="font-mono">
                  {runner.name}
                </Badge>
              ))}
              {projectTrusted ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="ml-auto h-5 px-1.5 text-xs text-muted-foreground"
                  disabled={!connected || isRunning || trustBusy}
                  onClick={() => void handleRevokeTrust()}
                >
                  <ShieldCheck className="size-3" />
                  <span>{t("diagnostics.action.revokeTrust")}</span>
                </Button>
              ) : null}
            </>
          ) : (
            <span>{t("diagnostics.runners.none")}</span>
          )}
        </div>
        {loadError !== null ? (
          <Alert variant="warning">
            <AlertDescription className="text-xs">
              {t("diagnostics.loadFailed", { reason: loadError })}
              <Button size="xs" variant="outline" disabled={!connected} onClick={load}>
                {t("diagnostics.retry")}
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}
        {snapshot?.coverage ? (
          <div className="text-xs text-muted-foreground" role="status">
            {t("diagnostics.coverage", { ...snapshot.coverage })}
          </div>
        ) : null}
        {snapshot?.stale ? <div className="text-xs text-warning">{t("diagnostics.stale")}</div> : null}
        {needsTrustBanner ? (
          <TrustBanner
            message={t("diagnostics.trust.required", {
              path: scope.workspacePath ?? "",
              runners: new Intl.ListFormat(undefined, { style: "narrow", type: "conjunction" }).format(
                trustRequiredRunners,
              ),
            })}
            actionLabel={t("diagnostics.action.trustAndRun")}
            actionVariant="default"
            actionDisabled={!connected || isRunning}
            busy={trustBusy}
            onAction={() => void handleTrustAndRun()}
          />
        ) : null}
        {(snapshot?.runnerErrors?.length ?? 0) > 0 ? (
          <Alert variant="warning">
            <AlertTriangle aria-hidden="true" />
            <AlertDescription className="space-y-0.5 text-xs">
              {snapshot?.runnerErrors?.map((err) => (
                <div key={`${err.runnerId}\0${err.filePath ?? ""}`} className="break-all">
                  {err.filePath ? <span className="font-mono">{err.filePath} </span> : null}
                  {err.timedOut === true
                    ? t("diagnostics.runnerError.timedOut", { runner: err.runnerId })
                    : err.kind && err.kind !== "exit" && err.kind !== "io"
                      ? t(`diagnostics.runnerError.${err.kind}`, { runner: err.runnerId })
                      : t("diagnostics.runnerError.failed", { runner: err.runnerId, reason: err.message })}
                </div>
              ))}
            </AlertDescription>
          </Alert>
        ) : null}
      </div>

      {/* Diagnostic items list */}
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {isRunning && !items.length ? (
          <div role="status" className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
            <Spinner />
            {t("diagnostics.action.running")}
          </div>
        ) : (!hasEverRun || !snapshot?.runnersUsed.length) && items.length === 0 && !snapshot?.runnerErrors?.length ? (
          <div className="flex h-full items-center justify-center p-4">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <AlertTriangle />
                </EmptyMedia>
                <EmptyTitle>{t("diagnostics.empty.notRunTitle")}</EmptyTitle>
                <EmptyDescription>{t("diagnostics.empty.notRunDesc")}</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                {needsTrustBanner ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!connected || isRunning || trustBusy}
                    onClick={() => void handleTrustAndRun()}
                  >
                    {trustBusy ? <Spinner className="size-3.5" /> : <ShieldCheck className="size-3.5" />}
                    <span>{t("diagnostics.action.trustAndRun")}</span>
                  </Button>
                ) : (
                  <Button type="button" size="sm" disabled={!connected || isRunning} onClick={() => void handleRun()}>
                    {isRunning ? <Spinner className="size-3.5" /> : <Play className="size-3.5" />}
                    <span>{runLabel}</span>
                  </Button>
                )}
              </EmptyContent>
            </Empty>
          </div>
        ) : items.length === 0 &&
          ((snapshot?.runnerErrors?.length ?? 0) > 0 || (snapshot?.coverage?.skipped ?? 0) > 0) ? (
          <div className="flex h-full items-center justify-center p-4">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <AlertTriangle className="text-warning" />
                </EmptyMedia>
                <EmptyTitle>{t("diagnostics.empty.runnerFailedTitle")}</EmptyTitle>
                <EmptyDescription>{t("diagnostics.empty.runnerFailedDesc")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : items.length === 0 ? (
          <div className="flex h-full items-center justify-center p-4">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <CheckCircle2 className="text-success" />
                </EmptyMedia>
                <EmptyTitle>{t("diagnostics.empty.cleanTitle")}</EmptyTitle>
                <EmptyDescription>{t("diagnostics.empty.cleanDesc")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex h-full items-center justify-center p-4">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Search />
                </EmptyMedia>
                <EmptyTitle>{t("diagnostics.empty.filteredTitle")}</EmptyTitle>
                <EmptyDescription>{t("diagnostics.empty.filteredDesc")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : (
          <ItemGroup className="has-data-[size=xs]:gap-1">
            {filtered.map((item) => (
              <Item
                key={item.id}
                role="listitem"
                size="xs"
                data-diagnostic-severity={item.severity}
                className="group/diag items-start gap-2 rounded-2xl border-transparent px-2.5 py-2 text-xs hover:border-border hover:bg-muted/40"
              >
                <ItemContent className="min-w-0">
                  <Button
                    type="button"
                    variant="plain"
                    size="xs"
                    onClick={() => actions.openLocation(target, item)}
                    className="h-auto w-full items-start justify-start gap-2 rounded-xl px-0 py-0 text-left text-xs font-normal whitespace-normal focus-visible:underline"
                  >
                    {item.severity === "error" ? (
                      <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-destructive" />
                    ) : item.severity === "warning" ? (
                      <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" />
                    ) : (
                      <Info className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="block min-w-0 flex-1 space-y-0.5">
                      <span className="block break-words text-foreground">{item.message}</span>
                      <span className="flex flex-wrap items-center gap-1.5 font-mono text-xs text-muted-foreground">
                        <span className="truncate">
                          {item.relPath}:{item.line}
                          {item.col !== undefined ? `:${item.col}` : ""}
                        </span>
                        {item.stale ? <Badge variant="outline">{t("diagnostics.staleItem")}</Badge> : null}
                        <Badge variant="secondary" className="font-mono">
                          {item.code !== undefined ? `${item.source}/${item.code}` : item.source}
                        </Badge>
                      </span>
                    </span>
                  </Button>
                </ItemContent>

                <ItemActions className="shrink-0 opacity-85 group-hover/diag:opacity-100">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={!!item.stale}
                    onClick={() => actions.sendOneToAi(item)}
                  >
                    <Sparkles className="size-3" />
                    <span>{t("diagnostics.action.sendOne")}</span>
                  </Button>
                </ItemActions>
              </Item>
            ))}
          </ItemGroup>
        )}
      </div>
    </div>
  );
}
