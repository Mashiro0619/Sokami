// A thinking block of an assistant message rendered via official shadcn `Trace`:
// iconless by default (spinning indicator while running; optional semantic Brain icon when enabled), live ~5-line auto-scrolling preview.

import type { Translate } from "@sokami/desktop-i18n";
import type { AssistantBlock } from "@sokami/host-models/protocol";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@sokami/ui-desktop/components/trace";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Brain } from "lucide-react";
import { useEffect, useRef } from "react";
import { resolveThinkingDisplay, type ThinkingDisplayMode } from "../settings.ts";
import { thinkingLabel } from "../turn-view.ts";
import { Markdown } from "./markdown.tsx";
import { useStayInPlace } from "./stay-in-place.ts";

export interface ThinkingBlockProps {
  block: Extract<AssistantBlock, { type: "thinking" }>;
  /** The block has not ended yet. */
  inProgress: boolean;
  /** Without a connection nothing is shown as going on. */
  connected: boolean;
  /** Configured display preference (`"preview"` by default). */
  displayMode: ThinkingDisplayMode;
  /** Whether to show a semantic icon before completed steps (`false` by default). */
  showIcons: boolean;
  /** Explicit user toggle for this block; `undefined` lets `displayMode` decide. */
  userOverride: boolean | undefined;
  t: Translate;
  formatDuration(ms: number): string;
  onOpenChange(open: boolean): void;
  onOpenExternal(url: string): void;
  onCopy(text: string): Promise<boolean>;
}

/** Renders one thinking block using official shadcn `Trace` primitives. */
export function ThinkingBlock(props: ThinkingBlockProps) {
  const { block, inProgress, connected, displayMode, showIcons, userOverride, t } = props;
  const empty = block.text.trim() === "";
  const { open, previewing } = resolveThinkingDisplay({ displayMode, userOverride, inProgress, connected, empty });
  const place = useStayInPlace<HTMLButtonElement>(open);
  const previewRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);

  // Keep the latest ~5 lines visible while streaming in compact preview mode unless the user scrolled up.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `block.text` triggers scrolling to the latest line.
  useEffect(() => {
    if (!previewing) {
      nearBottomRef.current = true;
      return;
    }
    const el = previewRef.current;
    if (el !== null && nearBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [previewing, block.text]);

  if (block.redacted === true) {
    return (
      <TraceLine>
        {showIcons ? (
          <TraceIcon>
            <Brain />
          </TraceIcon>
        ) : null}
        <TraceTitle>{t("conversation.thinking.redacted")}</TraceTitle>
      </TraceLine>
    );
  }
  // Nothing to show and nothing going on: the block is left out.
  if (empty && !inProgress) return null;

  const label = thinkingLabel(block, inProgress);
  const text =
    label.kind === "inProgress"
      ? t("conversation.thinking.inProgress")
      : label.kind === "done"
        ? t("conversation.thinking.done")
        : label.kind === "underSecond"
          ? t("conversation.thinking.underSecond")
          : t("conversation.thinking.took", { duration: props.formatDuration(label.durationMs) });

  const running = inProgress && connected;
  const icon = running ? <Spinner /> : showIcons ? <Brain /> : null;
  const line = (
    <TraceLine status={running ? "running" : undefined}>
      {icon !== null ? <TraceIcon>{icon}</TraceIcon> : null}
      <TraceTitle>{text}</TraceTitle>
    </TraceLine>
  );

  if (empty) {
    return line;
  }

  return (
    <TraceCollapsible
      open={open}
      onOpenChange={(next) => {
        place.mark();
        // Clicking an active compact streaming preview expands it to full height first instead of hiding it.
        props.onOpenChange(previewing ? true : next);
      }}
    >
      <TraceCollapsibleTrigger ref={place.ref}>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <div
          ref={previewRef}
          onScroll={(event) => {
            if (!previewing) return;
            const el = event.currentTarget;
            nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
          }}
          className={cn(
            "[&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0",
            previewing && "max-h-[120px] overflow-y-auto scroll-fade-y pr-1",
          )}
        >
          <Markdown
            text={block.text}
            streaming={running}
            quiet
            t={t}
            onOpenExternal={props.onOpenExternal}
            onCopy={props.onCopy}
          />
        </div>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}
