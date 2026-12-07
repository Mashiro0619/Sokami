// Official shadcn `Trace` + `CodeBlock` collapsible test results viewer with embedded clickable `StackTraceView`.

import type { Translate } from "@sokami/desktop-i18n";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockFooter,
} from "@sokami/ui-desktop/components/code-block";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@sokami/ui-desktop/components/trace";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Check, CircleDashed, Code2, FileCode2, Filter, FlaskConical, X } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { parseStackTrace, resolveWorkspaceRelPath } from "../stack-trace.ts";
import type { ParsedTestCase, ParsedTestResults, ParsedTestSuite, TestRunnerKind } from "../test-results.ts";
import { StackTraceView } from "./stack-trace-view.tsx";

export interface TestResultsViewProps {
  readonly results: ParsedTestResults;
  readonly rawText: string;
  readonly workspaceRoot?: string | null;
  readonly toolCwd?: string | null;
  readonly t: Translate;
  formatDuration(ms: number): string;
  readonly onOpenFile?: ((relPath: string, line: number, col?: number) => void) | undefined;
  readonly onCopy: (text: string) => Promise<boolean>;
  readonly footer?: ReactNode;
}

const RUNNER_LABEL: Record<TestRunnerKind, string> = {
  node: "node --test",
  vitest: "Vitest",
  jest: "Jest",
  pytest: "pytest",
  go: "go test",
  cargo: "cargo test",
  gradle: "Gradle",
};

function formatCountsText(
  counts: { readonly total: number; readonly failed: number; readonly skipped: number },
  t: Translate,
): string {
  const parts: string[] = [t("tools.tests.countTotal", { count: counts.total })];
  if (counts.failed > 0) parts.push(t("tools.tests.countFailed", { count: counts.failed }));
  if (counts.skipped > 0) parts.push(t("tools.tests.countSkipped", { count: counts.skipped }));
  return parts.join(" · ");
}

function formatTestDuration(ms: number, formatDuration: (ms: number) => string): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  return formatDuration(ms);
}

function TestCaseRow({
  testCase,
  defaultOpen,
  workspaceRoot,
  toolCwd,
  t,
  formatDuration,
  onOpenFile,
  onCopy,
}: {
  readonly testCase: ParsedTestCase;
  readonly defaultOpen: boolean;
  readonly workspaceRoot?: string | null | undefined;
  readonly toolCwd?: string | null | undefined;
  readonly t: Translate;
  formatDuration(ms: number): string;
  readonly onOpenFile?: ((relPath: string, line: number, col?: number) => void) | undefined;
  readonly onCopy: (text: string) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const embeddedTrace = useMemo(() => {
    if (!open || testCase.status !== "failed" || testCase.error === undefined || testCase.error === "") {
      return null;
    }
    return parseStackTrace(testCase.error, {
      workspaceRoot: workspaceRoot ?? null,
      toolCwd: toolCwd ?? null,
    });
  }, [open, testCase.status, testCase.error, workspaceRoot, toolCwd]);

  const durText = testCase.durationMs !== undefined ? formatTestDuration(testCase.durationMs, formatDuration) : null;

  if (testCase.status === "failed" && testCase.error !== undefined && testCase.error !== "") {
    return (
      <TraceCollapsible open={open} onOpenChange={setOpen}>
        <TraceCollapsibleTrigger>
          <TraceLine status="error" className="text-xs">
            <TraceIcon>
              <X className="size-3.5" />
            </TraceIcon>
            <TraceTitle>{testCase.name}</TraceTitle>
            {durText !== null ? <TraceDescription>{durText}</TraceDescription> : null}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          {embeddedTrace !== null ? (
            <StackTraceView
              trace={embeddedTrace}
              rawText={testCase.error}
              t={t}
              embedded
              onOpenFile={onOpenFile}
              onCopy={onCopy}
            />
          ) : (
            <CodeBlock size="sm" variant="destructive">
              <CodeBlockActions>
                <CodeBlockCopyButton
                  value={testCase.error}
                  copyLabel={t("tools.action.copy")}
                  copiedLabel={t("tools.action.copied")}
                  onCopyText={onCopy}
                />
              </CodeBlockActions>
              <CodeBlockContent wrap className="max-h-64">
                {testCase.error}
              </CodeBlockContent>
            </CodeBlock>
          )}
        </TraceCollapsibleContent>
      </TraceCollapsible>
    );
  }

  return (
    <TraceLine
      status={testCase.status === "failed" ? "error" : testCase.status === "skipped" ? "pending" : undefined}
      className="text-xs"
    >
      <TraceIcon>
        {testCase.status === "failed" ? (
          <X className="size-3.5" />
        ) : testCase.status === "skipped" ? (
          <CircleDashed className="size-3.5" />
        ) : (
          <Check className="size-3.5 text-success" />
        )}
      </TraceIcon>
      <TraceTitle>{testCase.name}</TraceTitle>
      {testCase.status === "skipped" ? <TraceDescription>{t("tools.tests.skippedTag")}</TraceDescription> : null}
      {durText !== null ? <TraceDescription>{durText}</TraceDescription> : null}
    </TraceLine>
  );
}

function SuiteRows({
  tests,
  autoExpandFailures,
  workspaceRoot,
  toolCwd,
  t,
  formatDuration,
  onOpenFile,
  onCopy,
}: {
  readonly tests: readonly ParsedTestCase[];
  readonly autoExpandFailures: boolean;
  readonly workspaceRoot?: string | null | undefined;
  readonly toolCwd?: string | null | undefined;
  readonly t: Translate;
  formatDuration(ms: number): string;
  readonly onOpenFile?: ((relPath: string, line: number, col?: number) => void) | undefined;
  readonly onCopy: (text: string) => Promise<boolean>;
}) {
  const seen = new Map<string, number>();
  return (
    <Trace className="gap-1.5">
      {tests.map((tc) => {
        const keyBase = `${tc.status}:${tc.name}`;
        const occ = seen.get(keyBase) ?? 0;
        seen.set(keyBase, occ + 1);
        return (
          <TestCaseRow
            key={`${keyBase}:${occ}`}
            testCase={tc}
            defaultOpen={autoExpandFailures && tc.status === "failed"}
            workspaceRoot={workspaceRoot}
            toolCwd={toolCwd}
            t={t}
            formatDuration={formatDuration}
            onOpenFile={onOpenFile}
            onCopy={onCopy}
          />
        );
      })}
    </Trace>
  );
}

function SuiteSection({
  suite,
  failedOnly,
  autoExpandFailures,
  keepMounted,
  workspaceRoot,
  toolCwd,
  t,
  formatDuration,
  onOpenFile,
  onCopy,
}: {
  readonly suite: ParsedTestSuite;
  readonly failedOnly: boolean;
  readonly autoExpandFailures: boolean;
  readonly keepMounted: boolean;
  readonly workspaceRoot?: string | null | undefined;
  readonly toolCwd?: string | null | undefined;
  readonly t: Translate;
  formatDuration(ms: number): string;
  readonly onOpenFile?: ((relPath: string, line: number, col?: number) => void) | undefined;
  readonly onCopy: (text: string) => Promise<boolean>;
}) {
  const visibleTests = failedOnly ? suite.tests.filter((tc) => tc.status === "failed") : suite.tests;
  const suiteRelPath = useMemo(() => {
    if (onOpenFile === undefined || !/[./\\]/.test(suite.name) || suite.name.includes(" › ")) return null;
    if (!/\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|cs)$/i.test(suite.name)) return null;
    return resolveWorkspaceRelPath(suite.name, {
      workspaceRoot: workspaceRoot ?? null,
      toolCwd: toolCwd ?? null,
      allowBareFilename: false,
    });
  }, [onOpenFile, suite.name, workspaceRoot, toolCwd]);

  if (visibleTests.length === 0) return null;
  const total = suite.tests.length;
  const countsLabel = formatCountsText({ total, failed: suite.failed, skipped: suite.skipped }, t);
  const durText = suite.durationMs !== undefined ? formatTestDuration(suite.durationMs, formatDuration) : null;

  return (
    <TraceCollapsible defaultOpen={suite.failed > 0 || failedOnly}>
      <div className="flex min-w-0 items-center gap-1.5">
        <TraceCollapsibleTrigger className="min-w-0">
          <TraceLine status={suite.failed > 0 ? "error" : undefined} className="text-xs">
            <TraceIcon>
              <FileCode2 className="size-3.5" />
            </TraceIcon>
            <TraceTitle className="font-mono">{suite.name}</TraceTitle>
            <TraceDescription>{countsLabel}</TraceDescription>
            {durText !== null ? <TraceDescription>{durText}</TraceDescription> : null}
          </TraceLine>
        </TraceCollapsibleTrigger>
        {suiteRelPath !== null && onOpenFile !== undefined ? (
          <Button
            type="button"
            variant="link"
            size="xs"
            className="h-5 shrink-0 px-1 text-xs text-muted-foreground hover:text-link"
            onClick={() => onOpenFile(suiteRelPath, 1)}
          >
            {t("tools.tests.openSuite")}
          </Button>
        ) : null}
      </div>
      <TraceCollapsibleContent keepMounted={keepMounted}>
        <SuiteRows
          tests={visibleTests}
          autoExpandFailures={autoExpandFailures}
          workspaceRoot={workspaceRoot}
          toolCwd={toolCwd}
          t={t}
          formatDuration={formatDuration}
          onOpenFile={onOpenFile}
          onCopy={onCopy}
        />
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

/** Collapsible multi-runner test summary card with failed-only filter, raw log fallback, and clickable error stacks. */
export function TestResultsView({
  results,
  rawText,
  workspaceRoot,
  toolCwd,
  t,
  formatDuration,
  onOpenFile,
  onCopy,
  footer,
}: TestResultsViewProps) {
  const [showRaw, setShowRaw] = useState(false);
  const [failedOnly, setFailedOnly] = useState(false);

  const { summary, suites, runner, summaryOnly, truncated } = results;
  const hasFailures = summary.failed > 0;
  const canFilterFailed = hasFailures && !summaryOnly && summary.passed + summary.skipped > 0;
  const autoExpandFailures = summary.failed <= 3;
  const keepMounted = suites.length <= 24 && summary.total <= 120;

  if (showRaw) {
    return (
      <CodeBlock size="sm" variant={hasFailures ? "destructive" : "default"}>
        <CodeBlockActions>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-xs text-muted-foreground hover:text-foreground"
            onClick={() => setShowRaw(false)}
          >
            <FlaskConical className="size-3.5" aria-hidden="true" />
            <span>{t("tools.tests.showParsed")}</span>
          </Button>
          <CodeBlockCopyButton
            value={rawText}
            copyLabel={t("tools.action.copy")}
            copiedLabel={t("tools.action.copied")}
            onCopyText={onCopy}
          />
        </CodeBlockActions>
        <CodeBlockContent wrap className="max-h-72">
          {rawText}
        </CodeBlockContent>
        {footer !== undefined && footer !== null ? (
          <CodeBlockFooter className="justify-between border-t border-border/60 pt-2">{footer}</CodeBlockFooter>
        ) : null}
      </CodeBlock>
    );
  }

  const headline = t("tools.tests.headline", { counts: formatCountsText(summary, t) });
  const metaParts: string[] = [RUNNER_LABEL[runner]];
  if (summary.durationMs !== undefined) {
    metaParts.push(formatTestDuration(summary.durationMs, formatDuration));
  }
  const singleUnnamedSuite = suites.length === 1 && suites[0]?.name === "";
  const seenSuites = new Map<string, number>();

  return (
    <div
      data-slot="test-results-view"
      data-runner={runner}
      className={cn(
        "flex min-w-0 flex-col gap-2 rounded-xl bg-secondary/35 p-2.5 text-xs ring-1 dark:bg-card/70",
        hasFailures ? "ring-destructive/25" : "ring-foreground/7",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <TraceLine status={hasFailures ? "error" : undefined} className="min-w-0 text-xs">
          <TraceIcon>
            <FlaskConical className={cn("size-3.5", !hasFailures && "text-success")} />
          </TraceIcon>
          <TraceTitle className={cn("font-normal", !hasFailures && "text-foreground")}>{headline}</TraceTitle>
          <TraceDescription className="tabular-nums">{metaParts.join(" · ")}</TraceDescription>
        </TraceLine>
        <div className="flex shrink-0 items-center gap-1">
          {canFilterFailed ? (
            <Button
              type="button"
              variant={failedOnly ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={failedOnly}
              className="text-xs text-muted-foreground hover:text-foreground"
              onClick={() => setFailedOnly((prev) => !prev)}
            >
              <Filter className="size-3.5" aria-hidden="true" />
              <span>{failedOnly ? t("tools.tests.showAll") : t("tools.tests.failedOnly")}</span>
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-xs text-muted-foreground hover:text-foreground"
            onClick={() => setShowRaw(true)}
          >
            <Code2 className="size-3.5" aria-hidden="true" />
            <span>{t("tools.stackTrace.showRaw")}</span>
          </Button>
          <CodeBlockCopyButton
            value={rawText}
            copyLabel={t("tools.action.copy")}
            copiedLabel={t("tools.action.copied")}
            onCopyText={onCopy}
          />
        </div>
      </div>

      {summaryOnly ? (
        <div className="flex items-center justify-between gap-2 rounded-lg bg-muted/45 px-2.5 py-1.5 text-xs text-muted-foreground">
          <span>{t("tools.tests.summaryOnlyHint")}</span>
          <Button
            type="button"
            variant="link"
            size="xs"
            className="h-6 px-1 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => setShowRaw(true)}
          >
            {t("tools.stackTrace.showRaw")}
          </Button>
        </div>
      ) : (
        <div className="max-h-96 overflow-auto scroll-fade-y rounded-lg bg-background/55 p-2 dark:bg-background/30">
          {singleUnnamedSuite && suites[0] !== undefined ? (
            <SuiteRows
              tests={failedOnly ? suites[0].tests.filter((tc) => tc.status === "failed") : suites[0].tests}
              autoExpandFailures={autoExpandFailures}
              workspaceRoot={workspaceRoot}
              toolCwd={toolCwd}
              t={t}
              formatDuration={formatDuration}
              onOpenFile={onOpenFile}
              onCopy={onCopy}
            />
          ) : (
            <Trace className="gap-1.5">
              {suites.map((suite) => {
                const occ = seenSuites.get(suite.name) ?? 0;
                seenSuites.set(suite.name, occ + 1);
                return (
                  <SuiteSection
                    key={`${suite.name}:${occ}`}
                    suite={suite}
                    failedOnly={failedOnly}
                    autoExpandFailures={autoExpandFailures}
                    keepMounted={keepMounted}
                    workspaceRoot={workspaceRoot}
                    toolCwd={toolCwd}
                    t={t}
                    formatDuration={formatDuration}
                    onOpenFile={onOpenFile}
                    onCopy={onCopy}
                  />
                );
              })}
            </Trace>
          )}
        </div>
      )}

      {truncated ? <div className="px-1 text-xs text-muted-foreground">{t("tools.tests.truncatedHint")}</div> : null}

      {footer !== undefined && footer !== null ? (
        <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">{footer}</div>
      ) : null}
    </div>
  );
}
