// Official shadcn `Trace` + `CodeBlock` stack trace viewer with contiguous internal-frame folding
// and one-click jump-to-file in the light editor (`ctx.files.openFile`).

import type { Translate } from "@sokami/desktop-i18n";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockFooter,
} from "@sokami/ui-desktop/components/code-block";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceLine,
  TraceTitle,
} from "@sokami/ui-desktop/components/trace";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { CircleAlert, Code2, Layers } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import type { ParsedStackTrace, StackFrame } from "../stack-trace.ts";

export interface StackTraceViewProps {
  readonly trace: ParsedStackTrace;
  readonly rawText: string;
  readonly t: Translate;
  readonly defaultOpen?: boolean;
  /** Compact mode for embedding inside an expanded failed test row. */
  readonly embedded?: boolean;
  readonly onOpenFile?: ((relPath: string, line: number, col?: number) => void) | undefined;
  readonly onCopy: (text: string) => Promise<boolean>;
  readonly footer?: ReactNode;
}

type FrameSegment =
  | { readonly kind: "app"; readonly index: number; readonly frame: StackFrame }
  | {
      readonly kind: "internal";
      readonly startIndex: number;
      readonly entries: readonly { readonly index: number; readonly frame: StackFrame }[];
    };

function groupFrameSegments(frames: readonly StackFrame[]): FrameSegment[] {
  const segments: FrameSegment[] = [];
  let internalStart = -1;
  let internalBatch: { readonly index: number; readonly frame: StackFrame }[] = [];

  const flushInternal = (): void => {
    if (internalBatch.length > 0) {
      segments.push({ kind: "internal", startIndex: internalStart, entries: internalBatch });
      internalBatch = [];
      internalStart = -1;
    }
  };

  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i];
    if (frame === undefined) continue;
    if (frame.internal) {
      if (internalStart === -1) internalStart = i;
      internalBatch.push({ index: i, frame });
    } else {
      flushInternal();
      segments.push({ kind: "app", index: i, frame });
    }
  }
  flushInternal();
  return segments;
}

function formatLocation(frame: StackFrame): string | null {
  const displayPath = frame.relPath ?? frame.filePath;
  if (displayPath === null || displayPath === "") return null;
  if (frame.line === null) return displayPath;
  return frame.col !== null ? `${displayPath}:${frame.line}:${frame.col}` : `${displayPath}:${frame.line}`;
}

function FrameRow({
  frame,
  t,
  onOpenFile,
}: {
  readonly frame: StackFrame;
  readonly t: Translate;
  readonly onOpenFile?: ((relPath: string, line: number, col?: number) => void) | undefined;
}) {
  const location = formatLocation(frame);
  const canJump = onOpenFile !== undefined && frame.relPath !== null && frame.line !== null;

  return (
    <li
      className={cn(
        "flex flex-col gap-0.5 rounded-md px-2 py-1 font-mono text-xs leading-relaxed",
        frame.internal ? "text-muted-foreground/80" : "text-foreground",
      )}
    >
      <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 break-all">
        {frame.fn !== null ? (
          <span className={cn(frame.internal ? "text-muted-foreground/80" : "font-medium text-foreground")}>
            {frame.fn}
          </span>
        ) : null}
        {location !== null ? (
          canJump ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    className="h-auto shrink rounded-sm p-0 text-left font-mono text-xs break-all whitespace-normal text-link underline-offset-3"
                    onClick={() => {
                      if (frame.relPath !== null && frame.line !== null) {
                        onOpenFile(frame.relPath, frame.line, frame.col ?? undefined);
                      }
                    }}
                  />
                }
              >
                {location}
              </TooltipTrigger>
              <TooltipContent className="font-mono">{t("tools.stackTrace.jumpHint", { location })}</TooltipContent>
            </Tooltip>
          ) : (
            <span className="text-muted-foreground">{location}</span>
          )
        ) : (
          <span className="text-muted-foreground">{frame.raw.trim()}</span>
        )}
      </div>
      {frame.codePreview !== undefined && frame.codePreview !== "" ? (
        <div className="truncate pl-3 text-xs text-muted-foreground">{frame.codePreview}</div>
      ) : null}
    </li>
  );
}

/** Displays parsed error frames inside a bordered muted card with toggleable raw `CodeBlock` fallback. */
export function StackTraceView({
  trace,
  rawText,
  t,
  defaultOpen = true,
  embedded = false,
  onOpenFile,
  onCopy,
  footer,
}: StackTraceViewProps) {
  const [showRaw, setShowRaw] = useState(false);
  const [open, setOpen] = useState(defaultOpen);
  const segments = useMemo(() => groupFrameSegments(trace.frames), [trace.frames]);
  const expandInternalByDefault = trace.appFrameCount === 0;
  const keepMounted = trace.frames.length <= 80;

  if (showRaw) {
    return (
      <CodeBlock size="sm" variant="destructive">
        <CodeBlockActions>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-xs text-muted-foreground hover:text-foreground"
            onClick={() => setShowRaw(false)}
          >
            <Layers className="size-3.5" aria-hidden="true" />
            <span>{t("tools.stackTrace.showParsed")}</span>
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

  const headerTitle =
    trace.errorType !== null ? (
      <>
        <span className="font-mono font-medium text-destructive">{trace.errorType}</span>
        {trace.errorMessage !== "" ? (
          <span className="text-foreground">
            {": "}
            {trace.errorMessage}
          </span>
        ) : null}
      </>
    ) : (
      <span className="font-mono text-destructive">{trace.headerLine}</span>
    );

  const frameList = (
    <div className="flex flex-col gap-1.5">
      <ol className="flex flex-col gap-0.5 rounded-lg bg-muted/55 p-1.5">
        {segments.map((segment) =>
          segment.kind === "app" ? (
            <FrameRow key={`app:${segment.index}`} frame={segment.frame} t={t} onOpenFile={onOpenFile} />
          ) : (
            <li key={`int:${segment.startIndex}`} className="px-1 py-0.5">
              <Trace>
                <TraceCollapsible defaultOpen={expandInternalByDefault}>
                  <TraceCollapsibleTrigger>
                    <TraceLine className="text-xs">
                      <TraceTitle>{t("tools.stackTrace.internalFrames", { count: segment.entries.length })}</TraceTitle>
                    </TraceLine>
                  </TraceCollapsibleTrigger>
                  <TraceCollapsibleContent keepMounted={keepMounted}>
                    <ol className="flex flex-col gap-0.5">
                      {segment.entries.map((entry) => (
                        <FrameRow
                          key={`int:${entry.index}:${entry.frame.raw}`}
                          frame={entry.frame}
                          t={t}
                          onOpenFile={onOpenFile}
                        />
                      ))}
                    </ol>
                  </TraceCollapsibleContent>
                </TraceCollapsible>
              </Trace>
            </li>
          ),
        )}
      </ol>
      {trace.truncated ? (
        <div className="px-1 text-xs text-muted-foreground">{t("tools.stackTrace.truncatedHint")}</div>
      ) : null}
      {trace.preamble !== null || trace.trailer !== null ? (
        <div className="flex items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
          <span>{t("tools.stackTrace.extraOutputHint")}</span>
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
      ) : null}
    </div>
  );

  const actions = (
    <div className="flex shrink-0 items-center gap-1">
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
  );

  return (
    <div
      data-slot="stack-trace-view"
      data-runtime={trace.runtime}
      className={cn(
        "flex min-w-0 flex-col gap-2 rounded-xl text-xs",
        embedded ? "bg-transparent p-1" : "bg-secondary/35 p-2.5 ring-1 ring-destructive/25 dark:bg-card/70",
      )}
    >
      {embedded ? (
        <>
          <div className="flex min-w-0 items-start justify-between gap-2">
            <div className="min-w-0 flex-1 break-words leading-relaxed">{headerTitle}</div>
            {actions}
          </div>
          {frameList}
        </>
      ) : (
        <Trace>
          <TraceCollapsible open={open} onOpenChange={setOpen}>
            {/* Keep action buttons outside TraceCollapsibleTrigger so nested interactive buttons never occur. */}
            <div className="flex min-w-0 items-start justify-between gap-2">
              <TraceCollapsibleTrigger className="min-w-0 flex-1 items-start py-0.5">
                <TraceLine status="error" className="min-w-0 items-start text-xs leading-relaxed">
                  <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <TraceTitle className="whitespace-normal break-words">{headerTitle}</TraceTitle>
                </TraceLine>
              </TraceCollapsibleTrigger>
              {actions}
            </div>
            <TraceCollapsibleContent keepMounted={keepMounted}>{frameList}</TraceCollapsibleContent>
          </TraceCollapsible>
        </Trace>
      )}
      {footer !== undefined && footer !== null ? (
        <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">{footer}</div>
      ) : null}
    </div>
  );
}
