// Compact layered tool-call card registered into `conversation.item` for `key: "toolCall"`.

import type { BackgroundJobId, ResourceId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { ToolCallItem } from "@sokami/host-sessions/protocol";
import type { BackgroundJobInfo } from "@sokami/host-tool-shell/protocol";
import type { Source } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  Check,
  ChevronRight,
  ClipboardList,
  Copy,
  FilePenLine,
  FileText,
  FolderTree,
  HelpCircle,
  Search,
  ShieldAlert,
  Square,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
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

export type ToolItemProps = SlotComponentProps<
  "conversation.item",
  // biome-ignore lint/complexity/noBannedTypes: `{}` means declares no child slots.
  {},
  undefined,
  ToolItemInjected
>;

function ToolIcon({ name }: { name: string }) {
  const cls = "size-3.5 shrink-0 text-muted-foreground";
  switch (name) {
    case "read":
      return <FileText className={cls} aria-hidden="true" />;
    case "list":
      return <FolderTree className={cls} aria-hidden="true" />;
    case "glob":
    case "grep":
      return <Search className={cls} aria-hidden="true" />;
    case "write":
    case "edit":
      return <FilePenLine className={cls} aria-hidden="true" />;
    case "shell":
    case "shell_status":
    case "shell_wait":
    case "shell_kill":
      return <Terminal className={cls} aria-hidden="true" />;
    case "ask_user":
      return <HelpCircle className={cls} aria-hidden="true" />;
    case "propose_plan":
      return <ClipboardList className={cls} aria-hidden="true" />;
    default:
      return <Wrench className={cls} aria-hidden="true" />;
  }
}

function UnifiedDiffView({ diff }: { diff: string }) {
  const lines = diff.split("\n");
  return (
    <pre className="max-h-80 overflow-auto rounded-lg border border-border/70 bg-muted/35 p-2.5 font-mono text-xs leading-5">
      {lines.map((line, idx) => {
        const isAdd = line.startsWith("+") && !line.startsWith("+++");
        const isDel = line.startsWith("-") && !line.startsWith("---");
        const isHunk = line.startsWith("@@");
        return (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: static diff lines from immutable snapshot
            key={idx}
            className={cn(
              "px-1.5 whitespace-pre",
              isAdd && "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
              isDel && "bg-rose-500/12 text-rose-700 dark:text-rose-300",
              isHunk && "text-muted-foreground/80",
            )}
          >
            {line === "" ? " " : line}
          </div>
        );
      })}
    </pre>
  );
}

/** Renders a compact expandable tool call row with diff, live shell preview, background job sync, and offload expand. */
export function ToolCallCard(props: ToolItemProps) {
  const { item, t } = props;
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
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
    };
  }, []);

  if (item.type !== "toolCall") return null;

  const toolItem: ToolCallItem = item;
  const summary = summarizeToolCall(toolItem, t);
  const diff =
    typeof toolItem.details?.diff === "string" && toolItem.details.diff !== "" ? toolItem.details.diff : null;
  const offloadResourceId = toolItem.truncated === true ? toolItem.resourceIds?.[0] : undefined;
  const liveTail =
    bgJobId !== null && liveJob !== undefined && liveJob.outputTail.trim() !== "" ? liveJob.outputTail : null;
  const outputText = fullText ?? liveTail ?? extractToolText(toolItem, t);

  const effectiveJobStatus = killedLocal ? "killed" : liveJob?.status;
  const jobIsRunning = bgJobId !== null && (effectiveJobStatus === undefined || effectiveJobStatus === "running");
  const jobSucceeded = effectiveJobStatus === "exited" && liveJob?.exitCode === 0;
  const jobFailed = effectiveJobStatus === "exited" && liveJob?.exitCode !== 0;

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

  const handleCopy = async (): Promise<void> => {
    const ok = await props.onCopy(fullText ?? diff ?? outputText);
    if (ok) {
      setCopied(true);
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = undefined;
        setCopied(false);
      }, 1500);
    }
  };

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="w-full">
      <div className="rounded-xl border border-border/70 bg-card/60 transition-colors hover:border-border">
        <div className="flex items-center gap-2 px-3 py-1.5">
          <CollapsibleTrigger
            render={
              <button
                type="button"
                className="group/tool flex min-w-0 flex-1 items-center gap-2 text-left text-xs text-foreground/90 focus-visible:outline-none"
              />
            }
          >
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-data-panel-open/tool:rotate-90" />
            <ToolIcon name={toolItem.toolName} />
            <span className="min-w-0 flex-1 truncate font-medium">{summary}</span>
          </CollapsibleTrigger>

          <div className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            {bgJobId !== null && jobIsRunning ? (
              <>
                <Badge variant="outline" className="h-5 px-1.5 text-[11px]">
                  {t("tools.status.backgrounded")}
                </Badge>
                <Button
                  variant="ghost"
                  size="xs"
                  className="h-6 gap-1 px-1.5 text-destructive hover:text-destructive"
                  disabled={!connected || killing}
                  onClick={() => void handleKill()}
                >
                  <Square className="size-3 fill-current" />
                  {killing ? t("tools.action.killing") : t("tools.action.killJob")}
                </Button>
              </>
            ) : bgJobId !== null && effectiveJobStatus === "killed" ? (
              <Badge variant="outline" className="h-5 px-1.5 text-[11px]">
                {t("tools.action.killed")}
              </Badge>
            ) : bgJobId !== null && jobSucceeded ? (
              <Badge variant="secondary" className="h-5 px-1.5 text-[11px]">
                {t("tools.status.jobCompleted")}
              </Badge>
            ) : bgJobId !== null && jobFailed ? (
              <Badge variant="destructive" className="h-5 px-1.5 text-[11px]">
                {t("tools.status.jobFailed", { code: liveJob?.exitCode ?? "?" })}
              </Badge>
            ) : null}

            {toolItem.status === "running" ? (
              <span className="inline-flex items-center gap-1 text-muted-foreground">
                <Spinner className="size-3" />
                <span>{t("tools.status.running")}</span>
              </span>
            ) : toolItem.status === "completed" ? (
              <span className="inline-flex items-center gap-1 text-muted-foreground">
                <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                {toolItem.durationMs !== undefined && toolItem.durationMs >= 1000 ? (
                  <span>{props.formatDuration(toolItem.durationMs)}</span>
                ) : null}
              </span>
            ) : toolItem.status === "denied" ? (
              <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400">
                <ShieldAlert className="size-3.5" aria-hidden="true" />
                <span>{t("tools.status.denied")}</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-destructive">
                <XCircle className="size-3.5" aria-hidden="true" />
                <span>
                  {toolItem.status === "interrupted" ? t("tools.status.interrupted") : t("tools.status.error")}
                </span>
              </span>
            )}
          </div>
        </div>

        <CollapsibleContent className="border-t border-border/60 px-3 py-2.5">
          <div className="flex flex-col gap-2">
            {diff !== null ? <UnifiedDiffView diff={diff} /> : null}
            {diff === null || fullText !== null ? (
              <pre className="max-h-72 overflow-auto rounded-lg border border-border/70 bg-muted/35 p-2.5 font-mono text-xs leading-5 whitespace-pre-wrap break-all text-foreground/90">
                {outputText === "" ? t("tools.output.empty") : outputText}
              </pre>
            ) : null}
            {actionError !== null ? (
              <p role="alert" className="text-[11px] text-destructive">
                {actionError}
              </p>
            ) : null}

            <div className="flex items-center justify-end gap-1.5">
              {offloadResourceId !== undefined && fullText === null ? (
                <Button
                  variant="outline"
                  size="xs"
                  disabled={!connected || loadingFull}
                  onClick={() => void handleLoadFull()}
                >
                  {loadingFull ? t("tools.action.loading") : t("tools.action.loadFull")}
                </Button>
              ) : null}
              <Button
                variant="ghost"
                size="xs"
                className="gap-1 text-muted-foreground"
                onClick={() => void handleCopy()}
              >
                <Copy className="size-3" />
                {copied ? t("tools.action.copied") : t("tools.action.copy")}
              </Button>
            </div>
          </div>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}
