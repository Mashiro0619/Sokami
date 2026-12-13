// Compact expandable tool-call trace row registered into `conversation.item` for `key: "toolCall"`.
// Uses quiet iconless rows by default (showing spinning/error/denied status when active or abnormal),
// or semantic per-tool Lucide icons when `view.conversation.showTraceIcons` is enabled.

import type { BackgroundJobId, ItemId, ResourceId, ResultOf, SessionId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { SessionSummary, SessionTodoItem, ToolCallItem } from "@sokami/host-sessions/protocol";
import type { BackgroundJobInfo } from "@sokami/host-tool-shell/protocol";
import type { Source } from "@sokami/store";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockFooter,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from "@sokami/ui-desktop/components/code-block";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@sokami/ui-desktop/components/sheet";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@sokami/ui-desktop/components/trace";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  AlertTriangle,
  CircleAlert,
  CircleHelp,
  ClipboardList,
  FilePenLine,
  FilePlus,
  FileText,
  FolderOpen,
  FolderSearch,
  Image,
  ListTodo,
  PanelRightOpen,
  Search,
  ShieldAlert,
  ShieldCheck,
  Square,
  Terminal,
  Wrench,
} from "lucide-react";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { parseStackTrace } from "../stack-trace.ts";
import {
  extractGuardianReview,
  extractShellCommand,
  extractToolText,
  formatCompactTokens,
  formatGuardianUsageDetail,
  type GuardianReviewInfo,
  SUBAGENT_TOOL_NAMES,
  summarizeToolCall,
} from "../summary.ts";
import { parseTestResults } from "../test-results.ts";
import { StackTraceView } from "./stack-trace-view.tsx";
import { SubagentToolRow } from "./subagent-tool-row.tsx";
import { TestResultsView } from "./test-results-view.tsx";
import { TodoToolRow } from "./todo-tool-row.tsx";

export interface ToolItemInjected {
  sources: {
    connection: Source<ConnectionState>;
    jobs: Source<Readonly<Record<string, BackgroundJobInfo>>>;
    sessions: Source<readonly SessionSummary[]>;
    projectPaths: Source<Readonly<Record<string, string>>>;
    canOpenFile: Source<boolean>;
  };
  formatDuration(ms: number): string;
  onOpenFile(sessionId: SessionId, relPath: string, line: number, col?: number): void;
  getPreviousTodos(sessionId: SessionId, itemId: ItemId): readonly SessionTodoItem[] | null;
  onKillJob(jobId: BackgroundJobId): Promise<boolean>;
  onReadJobOutput(jobId: BackgroundJobId): Promise<ResultOf<"shell/readJobOutput">>;
  onPromoteCall(callId: string, sessionId?: SessionId): Promise<boolean>;
  onKillCall(callId: string, sessionId?: SessionId): Promise<boolean>;
  onReadToolOutput(sessionId: SessionId, resourceIds: ResourceId[]): Promise<ResultOf<"resource/readToolOutput">>;
  onOpenSession(sessionId: SessionId): void;
  onCopy(text: string): Promise<boolean>;
}

/** Semantic Lucide icon for each completed tool action (used when process icons are enabled). */
function toolActionIcon(toolName: string, isImage: boolean): ReactNode {
  switch (toolName) {
    case "read":
      return isImage ? <Image /> : <FileText />;
    case "list":
      return <FolderOpen />;
    case "glob":
      return <FolderSearch />;
    case "grep":
      return <Search />;
    case "edit":
      return <FilePenLine />;
    case "write":
      return <FilePlus />;
    case "shell":
    case "shell_status":
    case "shell_wait":
    case "shell_kill":
      return <Terminal />;
    case "ask_user":
      return <CircleHelp />;
    case "propose_plan":
      return <ClipboardList />;
    case "todo_write":
      return <ListTodo />;
    default:
      return <Wrench />;
  }
}

export type ToolItemProps = SlotComponentProps<
  "conversation.item",
  // biome-ignore lint/complexity/noBannedTypes: `{}` means declares no child slots.
  {},
  undefined,
  ToolItemInjected
>;

function UnifiedDiffLines({ diff }: { diff: string }) {
  const lines = diff.split("\n");
  const seen = new Map<string, number>();
  return (
    <>
      {lines.map((line) => {
        const count = seen.get(line) ?? 0;
        seen.set(line, count + 1);
        const isAdd = line.startsWith("+") && !line.startsWith("+++");
        const isDel = line.startsWith("-") && !line.startsWith("---");
        const isHunk = line.startsWith("@@");
        const variant = isAdd ? "added" : isDel ? "removed" : "default";
        const content = isAdd || isDel ? line.slice(1) : line;
        return (
          <CodeBlockLine
            key={`${count}:${line}`}
            variant={variant}
            className={isHunk ? "text-muted-foreground" : undefined}
          >
            {content}
          </CodeBlockLine>
        );
      })}
    </>
  );
}

interface InlineDiagnosticItem {
  readonly relPath: string;
  readonly line: number;
  readonly col?: number;
  readonly severity: string;
  readonly message: string;
  readonly source: string;
  readonly code?: string;
}

function extractInlineDiagnostics(details: ToolCallItem["details"]): InlineDiagnosticItem[] {
  const raw = details?.diagnostics;
  if (!Array.isArray(raw)) return [];
  const out: InlineDiagnosticItem[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.relPath !== "string" || typeof obj.line !== "number" || typeof obj.message !== "string") continue;
    out.push({
      relPath: obj.relPath,
      line: obj.line,
      ...(typeof obj.col === "number" ? { col: obj.col } : {}),
      severity: typeof obj.severity === "string" ? obj.severity : "error",
      message: obj.message,
      source: typeof obj.source === "string" ? obj.source : "check",
      ...(typeof obj.code === "string" ? { code: obj.code } : {}),
    });
  }
  return out;
}

const EMPTY_SESSIONS: readonly SessionSummary[] = [];

/** Renders a tool call as an official shadcn `Trace` step with indented `CodeBlock` output, diff lines, background job control, and offload expand. */
export function ToolCallCard(props: ToolItemProps) {
  const { item, t, showTraceIcons } = props;
  const connected = props.useConnection((c) => c.state === "connected");
  const isSubagentTool = item.type === "toolCall" && SUBAGENT_TOOL_NAMES.has(item.toolName);
  const sessions = props.useSessions((list) => (isSubagentTool ? list : EMPTY_SESSIONS));
  const sessionProjectId = props.useSessions((list) => list.find((s) => s.id === props.sessionId)?.projectId ?? null);
  const sessionWorktreePath = props.useSessions(
    (list) => list.find((s) => s.id === props.sessionId)?.worktree?.path ?? null,
  );
  const projectPath = props.useProjectPaths((map) =>
    sessionProjectId === null ? null : (map[sessionProjectId] ?? null),
  );
  const canOpenFileService = props.useCanOpenFile();
  const bgJobId =
    item.type === "toolCall" && item.details?.backgrounded === true && typeof item.details.jobId === "string"
      ? (item.details.jobId as BackgroundJobId)
      : null;
  const liveJob = props.useJobs((map) => (bgJobId === null ? undefined : map[bgJobId]));
  const [open, setOpen] = useState(false);
  const [killing, setKilling] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const [killedLocal, setKilledLocal] = useState(false);
  const [loadingFull, setLoadingFull] = useState(false);
  const [fullText, setFullText] = useState<{
    text: string;
    outputBytes: number;
    truncated?: boolean;
    retainedBytes?: number;
  } | null>(null);
  const [actionErrorKey, setActionError] = useState<
    "tools.action.loadFailed" | "tools.action.killFailed" | "tools.action.moveToBackgroundFailed" | null
  >(null);
  const actionError = actionErrorKey === null ? null : t(actionErrorKey);
  const [sheetMode, setSheetMode] = useState<"diff" | "output" | null>(null);
  const [sheetSnapshotMode, setSheetSnapshotMode] = useState<"diff" | "output" | null>(null);
  const [showAllDiagnostics, setShowAllDiagnostics] = useState(false);

  const openSheet = (mode: "diff" | "output"): void => {
    setSheetSnapshotMode(mode);
    setSheetMode(mode);
  };

  const workspaceRoot = sessionWorktreePath ?? projectPath;
  const canJumpToFile = canOpenFileService && (sessionProjectId === null || projectPath !== null);
  const toolCwd = item.type === "toolCall" && typeof item.arguments.cwd === "string" ? item.arguments.cwd : null;
  const rawOutputForParse =
    item.type !== "toolCall" || isSubagentTool
      ? ""
      : (fullText?.text ??
        (bgJobId !== null && liveJob !== undefined && liveJob.outputTail !== "" ? liveJob.outputTail : null) ??
        extractToolText(item, t));
  const isSettledShell =
    item.type === "toolCall" &&
    (item.toolName === "shell" || item.toolName === "shell_status" || item.toolName === "shell_wait") &&
    item.status !== "running" &&
    (bgJobId === null || (killedLocal ? "killed" : liveJob?.status) !== "running");
  const parsedTestResults = useMemo(
    () => (isSettledShell && rawOutputForParse !== "" ? parseTestResults(rawOutputForParse) : null),
    [isSettledShell, rawOutputForParse],
  );
  const shouldParseErrorStack =
    open &&
    parsedTestResults === null &&
    item.type === "toolCall" &&
    !isSubagentTool &&
    (item.status === "error" ||
      item.status === "interrupted" ||
      ((killedLocal ? "killed" : liveJob?.status) === "exited" && liveJob?.exitCode !== 0)) &&
    rawOutputForParse !== "";
  const parsedStackTrace = useMemo(
    () => (shouldParseErrorStack ? parseStackTrace(rawOutputForParse, { workspaceRoot, toolCwd }) : null),
    [shouldParseErrorStack, rawOutputForParse, workspaceRoot, toolCwd],
  );
  const handleOpenFile = canJumpToFile
    ? (relPath: string, line: number, col?: number): void => {
        props.onOpenFile(props.sessionId, relPath, line, col);
      }
    : undefined;

  const sheetBodyRef = useRef<HTMLDivElement>(null);
  const activeSheetMode = sheetMode ?? sheetSnapshotMode;
  const rawSheetDiff =
    item.type === "toolCall" && typeof item.details?.diff === "string" && item.details.diff !== ""
      ? item.details.diff
      : null;
  const rawSheetText =
    activeSheetMode === "diff" ? (rawSheetDiff ?? "") : activeSheetMode === "output" ? rawOutputForParse : "";
  const sheetLines = useMemo(() => {
    if (activeSheetMode === null || rawSheetText === "") return [];
    const normalized = rawSheetText.replace(/\r\n?/g, "\n");
    const withoutTrailingNewline = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
    return withoutTrailingNewline === "" ? [] : withoutTrailingNewline.split("\n");
  }, [activeSheetMode, rawSheetText]);

  if (item.type !== "toolCall") return null;

  if (isSubagentTool) {
    return (
      <SubagentToolRow
        sessionId={props.sessionId}
        item={item}
        sessions={sessions}
        t={t}
        formatDuration={props.formatDuration}
        onOpenSession={props.onOpenSession}
        onCopy={props.onCopy}
      />
    );
  }

  if (
    item.toolName === "todo_write" &&
    (item.status === "running" || (item.status === "completed" && item.isError !== true))
  ) {
    return (
      <TodoToolRow
        sessionId={props.sessionId}
        item={item}
        showTraceIcons={showTraceIcons}
        t={t}
        getPreviousTodos={props.getPreviousTodos}
      />
    );
  }

  const toolItem: ToolCallItem = item;
  const summary = summarizeToolCall(toolItem, t);
  const shellCommand = extractShellCommand(toolItem);
  const guardian: GuardianReviewInfo | null = extractGuardianReview(toolItem);
  const inlineDiagnostics =
    toolItem.toolName === "edit" || toolItem.toolName === "write" ? extractInlineDiagnostics(toolItem.details) : [];
  const diff =
    typeof toolItem.details?.diff === "string" && toolItem.details.diff !== "" ? toolItem.details.diff : null;
  const outputIds = toolItem.outputResourceId ? [toolItem.outputResourceId] : toolItem.resourceIds;
  const recheckOutput = outputIds?.some((id) => toolItem.missingResourceIds?.includes(id));
  const liveTail = bgJobId !== null && liveJob !== undefined && liveJob.outputTail !== "" ? liveJob.outputTail : null;
  const outputText = fullText?.text ?? liveTail ?? extractToolText(toolItem, t);

  const effectiveJobStatus = killedLocal ? "killed" : liveJob?.status;
  // Only treat a background job as running when Host's live job registry reports `running` (never on stale/historical sessions).
  const jobIsRunning = bgJobId !== null && effectiveJobStatus === "running";
  const jobEndedUnknown = bgJobId !== null && effectiveJobStatus === undefined;
  const jobSucceeded = effectiveJobStatus === "exited" && liveJob?.exitCode === 0;
  const jobFailed = effectiveJobStatus === "exited" && liveJob?.exitCode !== 0;

  const isAwaitingApproval = toolItem.status === "running" && toolItem.phase === "awaiting_approval";
  const isRunning = (toolItem.status === "running" && !isAwaitingApproval) || jobIsRunning;
  const isError = toolItem.status === "error" || toolItem.status === "interrupted" || jobFailed;
  const isDenied = toolItem.status === "denied";
  const traceStatus = isRunning ? "running" : isError ? "error" : undefined;

  const guardianVerdictLabel =
    guardian === null
      ? null
      : guardian.verdict === "approved"
        ? t("tools.guardian.approved")
        : guardian.verdict === "denied"
          ? guardian.circuitTripped
            ? t("tools.guardian.circuitDenied")
            : t("tools.guardian.denied")
          : t("tools.guardian.fallback");
  const guardianRiskLabel = guardian === null ? null : t(`tools.guardian.risk.${guardian.riskLevel}` as const);
  const guardianAuthLabel = guardian === null ? null : t(`tools.guardian.auth.${guardian.userAuthorization}` as const);
  const guardianManualLabel =
    guardian?.manualDecision === "allow"
      ? t("tools.guardian.manualAllow")
      : guardian?.manualDecision === "deny"
        ? t("tools.guardian.manualDeny")
        : null;
  const guardianTokenLabel =
    guardian?.usage === undefined
      ? null
      : t("tools.guardian.tokens", { count: formatCompactTokens(guardian.usage.totalTokens) });
  const guardianMetaParts = [
    ...(guardian?.modelName === undefined ? [] : [guardian.modelName]),
    ...(guardianTokenLabel === null ? [] : [guardianTokenLabel]),
  ];
  const guardianMetaText = guardianMetaParts.length > 0 ? guardianMetaParts.join(" · ") : null;

  let description: string | null = null;
  let descriptionClass: string | undefined;
  if (toolItem.status === "running" && toolItem.phase === "guardian_reviewing") {
    description = t("tools.guardian.reviewing");
    descriptionClass = "text-link";
  } else if (toolItem.status === "running" && toolItem.phase === "awaiting_approval") {
    description = t("tools.status.awaitingApproval");
    descriptionClass = "text-warning";
  } else if (bgJobId !== null && jobIsRunning) {
    description = t("tools.status.backgrounded");
  } else if (bgJobId !== null && effectiveJobStatus === "killed") {
    description = t("tools.action.killed");
  } else if (bgJobId !== null && jobSucceeded) {
    description = t("tools.status.jobCompleted");
  } else if (bgJobId !== null && jobFailed) {
    description = liveJob?.exitSignal
      ? t("tools.status.jobSignaled", { signal: liveJob.exitSignal })
      : liveJob?.exitCode === null
        ? t("tools.status.jobUnknownExit")
        : t("tools.status.jobFailed", { code: liveJob?.exitCode ?? "?" });
  } else if (toolItem.toolName === "shell_wait" && toolItem.details?.timedOut === true) {
    description = t("tools.status.waitTimedOut");
  } else if (bgJobId !== null && jobEndedUnknown) {
    description = t("tools.status.jobEnded");
  } else if (isDenied) {
    if (guardian?.verdict !== "denied") {
      description = t("tools.status.denied");
      descriptionClass = "text-warning";
    }
  } else if (toolItem.status === "interrupted") {
    description = t("tools.status.interrupted");
  } else if (parsedTestResults !== null) {
    const s = parsedTestResults.summary;
    const badge =
      s.failed > 0
        ? t("tools.tests.badgeFailed", { failed: s.failed, total: s.total })
        : t("tools.tests.badgePassed", { passed: s.passed });
    const dur =
      toolItem.durationMs !== undefined && toolItem.durationMs >= 1000
        ? props.formatDuration(toolItem.durationMs)
        : null;
    description = dur !== null ? `${badge} · ${dur}` : badge;
    if (s.failed === 0 && !isError) descriptionClass = "text-success";
  } else if (toolItem.status === "error") {
    description = t("tools.status.error");
  } else if (toolItem.status === "completed" && toolItem.durationMs !== undefined && toolItem.durationMs >= 1000) {
    description = props.formatDuration(toolItem.durationMs);
  }

  const handleKill = async (): Promise<void> => {
    if (bgJobId === null || killing || !jobIsRunning) return;
    setKilling(true);
    setActionError(null);
    try {
      const ok = await props.onKillJob(bgJobId);
      if (ok) setKilledLocal(true);
    } catch {
      setActionError("tools.action.killFailed");
    } finally {
      setKilling(false);
    }
  };

  const fgShellRunning =
    toolItem.toolName === "shell" && toolItem.status === "running" && bgJobId === null && toolItem.phase === undefined;

  const handlePromoteForeground = async (): Promise<void> => {
    if (!fgShellRunning || promoting) return;
    setPromoting(true);
    setActionError(null);
    try {
      const ok = await props.onPromoteCall(toolItem.callId, props.sessionId);
      if (!ok) setActionError("tools.action.moveToBackgroundFailed");
    } catch {
      setActionError("tools.action.moveToBackgroundFailed");
    } finally {
      setPromoting(false);
    }
  };

  const handleKillForeground = async (): Promise<void> => {
    if (!fgShellRunning || killing) return;
    setKilling(true);
    setActionError(null);
    try {
      const ok = await props.onKillCall(toolItem.callId, props.sessionId);
      if (!ok) setActionError("tools.action.killFailed");
    } catch {
      setActionError("tools.action.killFailed");
    } finally {
      setKilling(false);
    }
  };

  const tailByteLen = liveJob !== undefined ? new TextEncoder().encode(liveJob.outputTail).byteLength : 0;
  const jobHasMoreOutput =
    liveJob !== undefined &&
    (fullText !== null ? liveJob.outputBytes > fullText.outputBytes : liveJob.retainedBytes > tailByteLen);
  const retained =
    liveJob === undefined || (fullText?.outputBytes ?? 0) > liveJob.outputBytes
      ? fullText?.retainedBytes
      : liveJob.retainedBytes;
  const total = Math.max(liveJob?.outputBytes ?? 0, fullText?.outputBytes ?? 0);
  const jobRange =
    retained !== undefined && total > 0 ? (
      <span className="text-xs text-muted-foreground">
        {t("tools.action.jobBytes", { shown: fullText?.retainedBytes ?? tailByteLen, retained, count: total })}
        {retained < total ? ` · ${t("tools.action.jobTruncated")}` : null}
      </span>
    ) : null;
  const canLoadFull =
    jobHasMoreOutput ||
    (liveJob === undefined && toolItem.truncated === true && !!outputIds?.length && fullText === null);
  const loadLabel = loadingFull
    ? t("tools.action.loading")
    : jobHasMoreOutput
      ? t("tools.action.loadRetained")
      : t(recheckOutput ? "tools.action.recheck" : "tools.action.loadFull");

  const handleLoadFull = async (): Promise<boolean> => {
    if (!canLoadFull || loadingFull) return false;
    setLoadingFull(true);
    setActionError(null);
    try {
      if (bgJobId !== null && jobHasMoreOutput) {
        const { info, output } = await props.onReadJobOutput(bgJobId);
        setFullText({ text: output, outputBytes: info.outputBytes, retainedBytes: info.retainedBytes });
        return true;
      }
      if (outputIds?.length) {
        const res = await props.onReadToolOutput(props.sessionId, outputIds);
        setFullText({
          text: res.text,
          outputBytes: new TextEncoder().encode(res.text).byteLength,
          ...(res.truncated === true ? { truncated: true } : {}),
        });
        return true;
      }
      return false;
    } catch {
      setActionError("tools.action.loadFailed");
      return false;
    } finally {
      setLoadingFull(false);
    }
  };

  const copyPayload = fullText?.text ?? diff ?? outputText;
  const hasFooter = canLoadFull || actionError !== null || jobRange !== null || fullText?.truncated === true;

  const statusIcon: ReactNode = isAwaitingApproval ? (
    <ShieldAlert className="text-warning" />
  ) : isRunning ? (
    <Spinner />
  ) : isError ? (
    <CircleAlert />
  ) : isDenied ? (
    <ShieldAlert className="text-warning" />
  ) : showTraceIcons ? (
    toolActionIcon(toolItem.toolName, toolItem.details?.isImage === true)
  ) : null;

  const hasDiagErrors = inlineDiagnostics.some((diag) => diag.severity === "error");

  const trigger = (
    <TraceCollapsibleTrigger>
      <TraceLine status={traceStatus}>
        {statusIcon !== null ? <TraceIcon>{statusIcon}</TraceIcon> : null}
        {shellCommand !== null ? (
          <Tooltip>
            <TooltipTrigger render={<TraceTitle />}>{summary}</TooltipTrigger>
            <TooltipContent className="max-w-md font-mono text-xs break-all whitespace-pre-wrap">
              {shellCommand}
            </TooltipContent>
          </Tooltip>
        ) : (
          <TraceTitle>{summary}</TraceTitle>
        )}
        {description !== null ? (
          <TraceDescription className={cn(descriptionClass)}>{description}</TraceDescription>
        ) : null}
        {!isRunning && guardian !== null && guardianVerdictLabel !== null ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <TraceDescription
                  className={cn(
                    "inline-flex items-center gap-1",
                    guardian.verdict === "approved"
                      ? "text-success"
                      : guardian.verdict === "denied"
                        ? "text-warning"
                        : "text-muted-foreground",
                  )}
                />
              }
            >
              {guardian.verdict === "approved" ? (
                <ShieldCheck className="size-3 shrink-0" />
              ) : (
                <ShieldAlert className="size-3 shrink-0" />
              )}
              <span>{guardianVerdictLabel}</span>
            </TooltipTrigger>
            <TooltipContent className="max-w-sm space-y-1 text-xs">
              <div className="font-medium">
                {t("tools.guardian.cardTitle")} · {guardianVerdictLabel}
                {guardianRiskLabel !== null ? `（${guardianRiskLabel}）` : ""}
              </div>
              {guardian.rationale !== "" ? (
                <div className="whitespace-pre-wrap break-words opacity-90">{guardian.rationale}</div>
              ) : null}
              {guardianMetaText !== null ? <div className="tabular-nums opacity-75">{guardianMetaText}</div> : null}
            </TooltipContent>
          </Tooltip>
        ) : null}
        {inlineDiagnostics.length > 0 ? (
          <TraceDescription
            className={cn("inline-flex items-center gap-1", hasDiagErrors ? "text-destructive" : "text-warning")}
          >
            {hasDiagErrors ? <CircleAlert className="size-3" /> : <AlertTriangle className="size-3" />}
            <span>{t("tools.diagnostics.badge", { count: inlineDiagnostics.length })}</span>
          </TraceDescription>
        ) : null}
      </TraceLine>
    </TraceCollapsibleTrigger>
  );

  return (
    <TraceCollapsible open={open} onOpenChange={setOpen}>
      {bgJobId !== null && jobIsRunning ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {trigger}
          <Button
            type="button"
            variant="destructive"
            size="xs"
            className="shrink-0"
            disabled={!connected || killing}
            onClick={() => void handleKill()}
          >
            <Square className="size-3 fill-current" />
            {killing ? t("tools.action.killing") : t("tools.action.killJob")}
          </Button>
        </div>
      ) : fgShellRunning ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {trigger}
          <Button
            type="button"
            variant="secondary"
            size="xs"
            className="shrink-0"
            disabled={!connected || promoting || killing}
            onClick={() => void handlePromoteForeground()}
          >
            {promoting ? t("tools.action.movingToBackground") : t("tools.action.moveToBackground")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="xs"
            className="shrink-0"
            disabled={!connected || killing || promoting}
            onClick={() => void handleKillForeground()}
          >
            <Square className="size-3 fill-current" />
            {killing ? t("tools.action.killing") : t("tools.action.killCommand")}
          </Button>
        </div>
      ) : (
        trigger
      )}

      {!open && actionError !== null ? <RowError className="mt-1 pl-5">{actionError}</RowError> : null}

      <TraceCollapsibleContent className="flex flex-col gap-2">
        {shellCommand !== null ? (
          <CodeBlock size="sm">
            <CodeBlockHeader className="pb-1">
              <CodeBlockTitle className="text-muted-foreground">
                <Terminal />
                {t("tools.shell.commandLabel")}
              </CodeBlockTitle>
              <CodeBlockActions>
                <CodeBlockCopyButton
                  value={shellCommand}
                  copyLabel={t("tools.action.copyCommand")}
                  copiedLabel={t("tools.action.copied")}
                  onCopyText={props.onCopy}
                />
              </CodeBlockActions>
            </CodeBlockHeader>
            <CodeBlockContent wrap className="max-h-40 break-all">
              {shellCommand}
            </CodeBlockContent>
          </CodeBlock>
        ) : null}

        {guardian !== null && guardianVerdictLabel !== null ? (
          <div className="flex flex-col gap-1.5 rounded-xl bg-muted px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              {guardian.verdict === "approved" ? (
                <ShieldCheck className="size-3.5 shrink-0 text-success" aria-hidden="true" />
              ) : (
                <ShieldAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
              )}
              <span className="font-medium text-foreground">{t("tools.guardian.cardTitle")}</span>
              <Badge
                variant={
                  guardian.verdict === "approved" ? "secondary" : guardian.verdict === "denied" ? "warning" : "outline"
                }
                className="font-normal"
              >
                {guardianVerdictLabel}
              </Badge>
              {guardianRiskLabel !== null ? (
                <Badge
                  variant={
                    guardian.riskLevel === "critical"
                      ? "destructive"
                      : guardian.riskLevel === "high"
                        ? "warning"
                        : "outline"
                  }
                  className="font-normal"
                >
                  {guardianRiskLabel}
                </Badge>
              ) : null}
              {guardianAuthLabel !== null ? (
                <Badge variant="outline" className="font-normal">
                  {guardianAuthLabel}
                </Badge>
              ) : null}
              {guardianManualLabel !== null ? (
                <Badge variant="outline" className="font-normal">
                  {guardianManualLabel}
                </Badge>
              ) : null}
              {guardian.modelName !== undefined ? (
                <Badge variant="outline" className="font-normal text-muted-foreground">
                  {guardian.modelName}
                </Badge>
              ) : null}
              {guardian.usage !== undefined && guardianTokenLabel !== null ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Badge
                        variant="outline"
                        className="cursor-default font-normal text-muted-foreground tabular-nums"
                      />
                    }
                  >
                    {guardianTokenLabel}
                  </TooltipTrigger>
                  <TooltipContent className="text-xs tabular-nums">
                    {formatGuardianUsageDetail(guardian.usage, t)}
                  </TooltipContent>
                </Tooltip>
              ) : null}
            </div>
            {guardian.rationale !== "" ? (
              <p className="leading-relaxed whitespace-pre-wrap break-words text-muted-foreground">
                {guardian.rationale}
              </p>
            ) : null}
          </div>
        ) : null}

        {inlineDiagnostics.length > 0 ? (
          <Alert variant={hasDiagErrors ? "destructive" : "warning"} className="text-xs">
            {hasDiagErrors ? <CircleAlert aria-hidden="true" /> : <AlertTriangle aria-hidden="true" />}
            <AlertDescription className="space-y-1 text-xs">
              {(() => {
                const visibleDiagnostics = showAllDiagnostics ? inlineDiagnostics : inlineDiagnostics.slice(0, 3);
                const seen = new Map<string, number>();
                return visibleDiagnostics.map((diag) => {
                  const base = `${diag.relPath}:${diag.line}:${diag.col ?? 0}:${diag.code ?? ""}:${diag.message}`;
                  const occurrence = seen.get(base) ?? 0;
                  seen.set(base, occurrence + 1);
                  const locationText = `${diag.relPath}:${diag.line}${diag.col !== undefined ? `:${diag.col}` : ""}`;
                  return (
                    <div key={`${base}:${occurrence}`} className="min-w-0">
                      {handleOpenFile !== undefined ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                type="button"
                                variant="link"
                                size="xs"
                                className="h-auto shrink rounded-sm p-0 text-left font-mono text-xs break-all whitespace-normal text-link underline-offset-3"
                                onClick={() => handleOpenFile(diag.relPath, diag.line, diag.col)}
                              />
                            }
                          >
                            {locationText}
                          </TooltipTrigger>
                          <TooltipContent className="font-mono">
                            {t("tools.stackTrace.jumpHint", { location: locationText })}
                          </TooltipContent>
                        </Tooltip>
                      ) : (
                        <span className="font-mono text-muted-foreground">{locationText}</span>
                      )}{" "}
                      <span className="text-foreground">{diag.message}</span>
                      {diag.code !== undefined ? (
                        <span className="ml-1 font-mono text-muted-foreground">[{diag.code}]</span>
                      ) : null}
                    </div>
                  );
                });
              })()}
              {inlineDiagnostics.length > 3 ? (
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  className="-ml-2 h-6 px-2 text-xs text-muted-foreground"
                  aria-expanded={showAllDiagnostics}
                  onClick={() => setShowAllDiagnostics((prev) => !prev)}
                >
                  {showAllDiagnostics
                    ? t("tools.diagnostics.collapse")
                    : t("tools.diagnostics.more", { count: inlineDiagnostics.length - 3 })}
                </Button>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}

        {diff !== null ? (
          <CodeBlock size="sm">
            <CodeBlockActions>
              {diff.length > 1000 || diff.split("\n").length > 18 ? (
                <IconActionButton
                  tooltip={t("tools.action.inspectSheet")}
                  size="icon-xs"
                  onClick={() => openSheet("diff")}
                >
                  <PanelRightOpen className="size-3.5" />
                </IconActionButton>
              ) : null}
              <CodeBlockCopyButton
                value={diff}
                copyLabel={t("tools.action.copy")}
                copiedLabel={t("tools.action.copied")}
                onCopyText={props.onCopy}
              />
            </CodeBlockActions>
            <CodeBlockContent className="max-h-80">
              <UnifiedDiffLines diff={diff} />
            </CodeBlockContent>
          </CodeBlock>
        ) : null}

        {(() => {
          const footerContent = hasFooter ? (
            <>
              {actionError !== null ? (
                <RowError className="mt-0">{actionError}</RowError>
              ) : fullText?.truncated ? (
                <span className="text-xs text-muted-foreground">{t("tools.sheet.truncated")}</span>
              ) : (
                (jobRange ?? <span />)
              )}
              {canLoadFull ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={!connected || loadingFull}
                  onClick={() => void handleLoadFull()}
                >
                  {loadLabel}
                </Button>
              ) : null}
            </>
          ) : null;

          if (diff === null || fullText !== null) {
            if (parsedTestResults !== null && outputText !== "") {
              return (
                <TestResultsView
                  results={parsedTestResults}
                  rawText={copyPayload}
                  workspaceRoot={workspaceRoot}
                  toolCwd={toolCwd}
                  t={t}
                  formatDuration={props.formatDuration}
                  onOpenFile={handleOpenFile}
                  onCopy={props.onCopy}
                  footer={footerContent}
                />
              );
            }
            if (parsedStackTrace !== null && outputText !== "") {
              return (
                <StackTraceView
                  trace={parsedStackTrace}
                  rawText={copyPayload}
                  t={t}
                  onOpenFile={handleOpenFile}
                  onCopy={props.onCopy}
                  footer={footerContent}
                />
              );
            }
            const showSheetAction =
              outputText !== "" && (outputText.length > 1000 || outputText.split("\n").length > 18);
            return (
              <CodeBlock size="sm" variant={isError ? "destructive" : "default"}>
                {copyPayload !== "" ? (
                  <CodeBlockActions>
                    {showSheetAction ? (
                      <IconActionButton
                        tooltip={t("tools.action.inspectSheet")}
                        size="icon-xs"
                        onClick={() => openSheet("output")}
                      >
                        <PanelRightOpen className="size-3.5" />
                      </IconActionButton>
                    ) : null}
                    <CodeBlockCopyButton
                      value={copyPayload}
                      copyLabel={t("tools.action.copy")}
                      copiedLabel={t("tools.action.copied")}
                      onCopyText={props.onCopy}
                    />
                  </CodeBlockActions>
                ) : null}
                <CodeBlockContent wrap className="max-h-72">
                  {outputText === "" ? t("tools.output.empty") : outputText}
                </CodeBlockContent>
                {footerContent !== null ? (
                  <CodeBlockFooter className="justify-between border-t border-border/60 pt-2">
                    {footerContent}
                  </CodeBlockFooter>
                ) : null}
              </CodeBlock>
            );
          }

          return footerContent !== null ? (
            <div className="flex items-center justify-between gap-2">{footerContent}</div>
          ) : null;
        })()}
      </TraceCollapsibleContent>
      <Sheet
        open={sheetMode !== null}
        onOpenChange={(next) => {
          if (!next) setSheetMode(null);
        }}
        onOpenChangeComplete={(next) => {
          if (!next) setSheetSnapshotMode(null);
        }}
      >
        {activeSheetMode !== null ? (
          <SheetContent
            side="right"
            modal
            showCloseButton
            closeLabel={t("tools.action.closeSheet")}
            initialFocus={() => sheetBodyRef.current}
            className="flex w-full flex-col gap-3 p-0 sm:max-w-2xl"
          >
            <SheetHeader className="gap-1.5 border-b border-border px-5 py-4 pr-12">
              <SheetTitle className="truncate font-mono text-sm">{summary}</SheetTitle>
              <div className="flex flex-wrap items-center gap-2">
                <SheetDescription className="text-xs tabular-nums">
                  {t("tools.sheet.meta", {
                    count: sheetLines.length,
                    chars: t("tools.sheet.chars", { count: rawSheetText.length }),
                  })}
                </SheetDescription>
                {activeSheetMode === "output" && canLoadFull ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={!connected || loadingFull}
                    onClick={() => {
                      void handleLoadFull();
                    }}
                  >
                    {loadLabel}
                  </Button>
                ) : null}
              </div>
              {activeSheetMode === "output" ? jobRange : null}
              {activeSheetMode === "output" && fullText?.truncated === true ? (
                <p className="text-xs text-muted-foreground">{t("tools.sheet.truncated")}</p>
              ) : null}
              {actionError !== null ? <RowError className="mt-0">{actionError}</RowError> : null}
            </SheetHeader>
            <ScrollArea className="min-h-0 flex-1 px-4 pb-4">
              <div ref={sheetBodyRef} tabIndex={-1} className="outline-none">
                <CodeBlock size="sm" variant={activeSheetMode === "output" && isError ? "destructive" : "default"}>
                  <CodeBlockActions alwaysVisible>
                    <CodeBlockCopyButton
                      value={rawSheetText}
                      copyLabel={t("tools.action.copy")}
                      copiedLabel={t("tools.action.copied")}
                      onCopyText={props.onCopy}
                    />
                  </CodeBlockActions>
                  <CodeBlockContent lineNumbers={activeSheetMode === "output"}>
                    {activeSheetMode === "diff" ? (
                      <UnifiedDiffLines diff={rawSheetText} />
                    ) : (
                      sheetLines.map((line, idx) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: derived normalized lines indexed by 1-based line number.
                        <CodeBlockLine key={idx}>{line}</CodeBlockLine>
                      ))
                    )}
                  </CodeBlockContent>
                </CodeBlock>
              </div>
            </ScrollArea>
          </SheetContent>
        ) : null}
      </Sheet>
    </TraceCollapsible>
  );
}
