// A thinking block of an assistant message: supports live ~5-line auto-scrolling preview while streaming,
// collapsing automatically when thinking completes, plus user-controlled collapsed/expanded modes.

import type { Translate } from "@sokami/desktop-i18n";
import type { AssistantBlock } from "@sokami/host-models/protocol";
import { Button } from "@sokami/ui-desktop/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ChevronRight } from "lucide-react";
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
  /** Explicit user toggle for this block; `undefined` lets `displayMode` decide. */
  userOverride: boolean | undefined;
  t: Translate;
  formatDuration(ms: number): string;
  onOpenChange(open: boolean): void;
  onOpenExternal(url: string): void;
  onCopy(text: string): Promise<boolean>;
}

/** Renders one thinking block with live auto-scrolling preview when streaming in `"preview"` mode. */
export function ThinkingBlock(props: ThinkingBlockProps) {
  const { block, inProgress, connected, displayMode, userOverride, t } = props;
  const empty = block.text.trim() === "";
  const { open, previewing } = resolveThinkingDisplay({ displayMode, userOverride, inProgress, connected, empty });
  const place = useStayInPlace<HTMLButtonElement>(open);
  const previewRef = useRef<HTMLDivElement>(null);

  // Keep the latest ~5 lines visible while streaming in compact preview mode.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `block.text` triggers scrolling to the latest line.
  useEffect(() => {
    if (!previewing) return;
    const el = previewRef.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [previewing, block.text]);

  if (block.redacted === true) {
    return <p className="text-sm text-muted-foreground">{t("conversation.thinking.redacted")}</p>;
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

  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => {
        place.mark();
        props.onOpenChange(next);
      }}
      className="flex flex-col items-start gap-2"
    >
      <CollapsibleTrigger
        render={
          <Button ref={place.ref} variant="ghost" size="sm" className="group/thinking -ml-2 text-muted-foreground" />
        }
      >
        <ChevronRight className="transition-transform duration-150 ease-out group-data-panel-open/thinking:rotate-90" />
        {inProgress && connected ? <Spinner className="size-3.5" /> : null}
        {text}
      </CollapsibleTrigger>
      <CollapsibleContent className="w-full border-l-2 border-border pl-3">
        <div ref={previewRef} className={cn(previewing && "max-h-[120px] overflow-y-auto pr-1")}>
          <Markdown
            text={block.text}
            streaming={inProgress && connected}
            quiet
            t={t}
            onOpenExternal={props.onOpenExternal}
            onCopy={props.onCopy}
          />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
