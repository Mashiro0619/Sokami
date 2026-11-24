// A thinking block of an assistant message: one collapsible row, with the thinking text below it when open.

import type { Translate } from "@sokami/desktop-i18n";
import type { AssistantBlock } from "@sokami/host-models/protocol";
import { Button } from "@sokami/ui-desktop/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { ChevronRight } from "lucide-react";
import { thinkingLabel } from "../turn-view.ts";
import { Markdown } from "./markdown.tsx";
import { useStayInPlace } from "./stay-in-place.ts";

export interface ThinkingBlockProps {
  block: Extract<AssistantBlock, { type: "thinking" }>;
  /** The block has not ended yet. */
  inProgress: boolean;
  /** Without a connection nothing is shown as going on. */
  connected: boolean;
  open: boolean;
  t: Translate;
  formatDuration(ms: number): string;
  onOpenChange(open: boolean): void;
  onOpenExternal(url: string): void;
  onCopy(text: string): Promise<boolean>;
}

/** Collapsed unless the user opened it, also while the thinking arrives. */
export function ThinkingBlock(props: ThinkingBlockProps) {
  const { block, inProgress, connected, open, t } = props;
  const place = useStayInPlace<HTMLButtonElement>(open);
  if (block.redacted === true) {
    return <p className="text-sm text-muted-foreground">{t("conversation.thinking.redacted")}</p>;
  }
  const empty = block.text.trim() === "";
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
        <Markdown
          text={block.text}
          streaming={inProgress && connected}
          quiet
          t={t}
          onOpenExternal={props.onOpenExternal}
          onCopy={props.onCopy}
        />
      </CollapsibleContent>
    </Collapsible>
  );
}
