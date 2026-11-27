// Compact expandable tool-call trace row registered into `conversation.item` for `key: "toolCall"`.
// Uses quiet iconless rows by default (showing spinning/error/denied status when active or abnormal),
// or semantic per-tool Lucide icons when `view.conversation.showTraceIcons` is enabled.

import type { BackgroundJobId, ResourceId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { ToolCallItem } from "@sokami/host-sessions/protocol";
import type { BackgroundJobInfo } from "@sokami/host-tool-shell/protocol";
import type { Source } from "@sokami/store";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockFooter,
  CodeBlockLine,
} from "@sokami/ui-desktop/components/code-block";
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@sokami/ui-desktop/components/trace";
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
  LoaderCircle,
  Search,
  ShieldAlert,
  Square,
  Terminal,
  Wrench,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { extractToolText, summarizeToolCall } from "../summary.ts";

export interface ToolItemInjected {
  sources: {
    connection: Source<ConnectionState>;
    jobs: Source<Readonly<Record<string, BackgroundJobInfo>>>;
  };
  formatDuration(ms: number): string;
  onKillJob(jobId: BackgroundJobId): Promise<boolean>;
  onReadResourceText(resourceId: ResourceId): Promise<{ text: string; truncated: boolean }>;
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
  return (
    <>
      {lines.map((line, idx) => {
        const isAdd = line.startsWith("+") && !line.startsWith("+++");
        const isDel = line.startsWith("-") && !line.startsWith("---");
        const isHunk = line.startsWith("@@");
        const variant = isAdd ? "added" : isDel ? "removed" : "default";
        const content = isAdd || isDel ? line.slice(1) : line;
        return (
          <CodeBlockLine
            // biome-ignore lint/suspicious/noArrayIndexKey: static diff lines from immutable snapshot
            key={idx}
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

/** Renders a tool call as an official shadcn `Trace` step with indented `CodeBlock` output, diff lines, background job control, and offload expand. */
export function ToolCallCard(props: ToolItemProps) {
  const { item, t, showTraceIcons } = props;
  const connected = props.useConnection((c) => c.state === "connected");
  const bgJobId =
    item.type === "toolCall" && item.details?.backgrounded === true && typeof item.details.jobId === "string"
      ? (item.details.jobId as BackgroundJobId)
      : null;
  const liveJob = props.useJobs((map) => (bgJobId === null ? undefined : map[bgJobId]));
  const [open, setOpen] = useState(
    () => item.type === "toolCall" && item.toolName === "shell" && item.status === "running",
  );
  const [killing, setKilling] = useState(false);
  const [killedLocal, setKilledLocal] = useState(false);
  const [loadingFull, setLoadingFull] = useState(false);
  const [fullText, setFullText] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  if (item.type !== "toolCall") return null;

  const toolItem: ToolCallItem = item;
  const summary = summarizeToolCall(toolItem, t);
  const inlineDiagnostics =
    toolItem.toolName === "edit" || toolItem.toolName === "write" ? extractInlineDiagnostics(toolItem.details) : [];
  const diff =
    typeof toolItem.details?.diff === "string" && toolItem.details.diff !== "" ? toolItem.details.diff : null;
  const offloadResourceId = toolItem.truncated === true ? toolItem.resourceIds?.[0] : undefined;
  const liveTail =
    bgJobId !== null && liveJob !== undefined && liveJob.outputTail.trim() !== "" ? liveJob.outputTail : null;
  const outputText = fullText ?? liveTail ?? extractToolText(toolItem, t);

  const effectiveJobStatus = killedLocal ? "killed" : liveJob?.status;
  // Only treat a background job as running when Host's live job registry reports `running` (never on stale/historical sessions).
  const jobIsRunning = bgJobId !== null && effectiveJobStatus === "running";
  const jobEndedUnknown = bgJobId !== null && effectiveJobStatus === undefined;
  const jobSucceeded = effectiveJobStatus === "exited" && liveJob?.exitCode === 0;
  const jobFailed = effectiveJobStatus === "exited" && liveJob?.exitCode !== 0;

  const isRunning = toolItem.status === "running" || jobIsRunning;
  const isError = toolItem.status === "error" || toolItem.status === "interrupted" || jobFailed;
  const isDenied = toolItem.status === "denied";
  const traceStatus = isRunning ? "running" : isError ? "error" : undefined;

  let description: string | null = null;
  let descriptionClass: string | undefined;
  if (bgJobId !== null && jobIsRunning) {
    description = t("tools.status.backgrounded");
  } else if (bgJobId !== null && effectiveJobStatus === "killed") {
    description = t("tools.action.killed");
  } else if (bgJobId !== null && jobSucceeded) {
    description = t("tools.status.jobCompleted");
  } else if (bgJobId !== null && jobFailed) {
    description = t("tools.status.jobFailed", { code: liveJob?.exitCode ?? "?" });
  } else if (bgJobId !== null && jobEndedUnknown) {
    description = t("tools.status.jobEnded");
  } else if (isDenied) {
    description = t("tools.status.denied");
    descriptionClass = "text-warning";
  } else if (toolItem.status === "interrupted") {
    description = t("tools.status.interrupted");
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
      setActionError(t("tools.action.killFailed"));
    } finally {
      setKilling(false);
    }
  };

  const handleLoadFull = async (): Promise<void> => {
    if (offloadResourceId === undefined || loadingFull) return;
    setLoadingFull(true);
    setActionError(null);
    try {
      const res = await props.onReadResourceText(offloadResourceId);
      setFullText(res.text);
    } catch {
      setActionError(t("tools.action.loadFailed"));
    } finally {
      setLoadingFull(false);
    }
  };

  const copyPayload = fullText ?? diff ?? outputText;
  const hasFooter = (offloadResourceId !== undefined && fullText === null) || actionError !== null;

  const statusIcon: ReactNode = isRunning ? (
    <LoaderCircle className="animate-spin" />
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
        <TraceTitle>{summary}</TraceTitle>
        {description !== null ? (
          <TraceDescription className={cn(descriptionClass)}>{description}</TraceDescription>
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
        <div className="flex min-w-0 items-center gap-2">
          {trigger}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="h-6 shrink-0 gap-1 px-1.5 text-destructive hover:text-destructive"
            disabled={!connected || killing}
            onClick={() => void handleKill()}
          >
            <Square className="size-3 fill-current" />
            {killing ? t("tools.action.killing") : t("tools.action.killJob")}
          </Button>
        </div>
      ) : (
        trigger
      )}

      <TraceCollapsibleContent className="flex flex-col gap-2">
        {inlineDiagnostics.length > 0 ? (
          <div
            className={cn(
              "space-y-1 rounded-md border px-2.5 py-2 text-xs",
              hasDiagErrors ? "border-destructive/30 bg-destructive/5" : "border-warning/30 bg-warning/5",
            )}
          >
            {inlineDiagnostics.slice(0, 3).map((diag) => (
              <div
                key={`${diag.relPath}:${diag.line}:${diag.col ?? 0}:${diag.message}`}
                className="flex items-start gap-1.5"
              >
                {diag.severity === "warning" ? (
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" />
                ) : (
                  <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-destructive" />
                )}
                <div className="min-w-0 flex-1">
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {diag.relPath}:{diag.line}
                    {diag.col !== undefined ? `:${diag.col}` : ""}
                  </span>{" "}
                  <span className="text-foreground">{diag.message}</span>
                  {diag.code !== undefined ? (
                    <span className="ml-1 font-mono text-[10.5px] text-muted-foreground">[{diag.code}]</span>
                  ) : null}
                </div>
              </div>
            ))}
            {inlineDiagnostics.length > 3 ? (
              <p className="pt-0.5 text-[11px] text-muted-foreground">
                {t("tools.diagnostics.more", { count: inlineDiagnostics.length - 3 })}
              </p>
            ) : null}
          </div>
        ) : null}

        {diff !== null ? (
          <CodeBlock size="sm">
            <CodeBlockActions>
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

        {diff === null || fullText !== null ? (
          <CodeBlock size="sm" variant={isError ? "destructive" : "default"}>
            {copyPayload !== "" ? (
              <CodeBlockActions>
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
            {hasFooter ? (
              <CodeBlockFooter className="justify-between border-t border-border/60 pt-2">
                {actionError !== null ? (
                  <p role="alert" className="text-xs text-destructive">
                    {actionError}
                  </p>
                ) : (
                  <span />
                )}
                {offloadResourceId !== undefined && fullText === null ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={!connected || loadingFull}
                    onClick={() => void handleLoadFull()}
                  >
                    {loadingFull ? t("tools.action.loading") : t("tools.action.loadFull")}
                  </Button>
                ) : null}
              </CodeBlockFooter>
            ) : null}
          </CodeBlock>
        ) : hasFooter ? (
          <div className="flex items-center justify-between gap-2">
            {actionError !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {actionError}
              </p>
            ) : (
              <span />
            )}
            {offloadResourceId !== undefined && fullText === null ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={!connected || loadingFull}
                onClick={() => void handleLoadFull()}
              >
                {loadingFull ? t("tools.action.loading") : t("tools.action.loadFull")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}
