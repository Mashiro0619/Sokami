// Plan Review Card registered into `conversation.item` for `key: "planProposal"`.
// Built on official shadcn `Card`, `Collapsible`, `CodeBlock`, `Textarea`, `Select`, and `Separator`.

import type { ApprovalId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { PermissionMode, PlanDecision } from "@sokami/host-permissions/protocol";
import type { Source } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card } from "@sokami/ui-desktop/components/card";
import { CodeBlock, CodeBlockContent } from "@sokami/ui-desktop/components/code-block";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ChevronRight, ClipboardList, Play, RotateCcw, Sparkles } from "lucide-react";
import { Fragment, type ReactNode, useEffect, useState } from "react";

export interface PlanCardInjected {
  sources: {
    connection: Source<ConnectionState>;
  };
  onRespondPlan(input: {
    planId: ApprovalId;
    decision: PlanDecision;
    feedback?: string;
    nextMode?: Exclude<PermissionMode, "plan">;
  }): Promise<void>;
}

export type PlanCardProps = SlotComponentProps<
  "conversation.item",
  // biome-ignore lint/complexity/noBannedTypes: no child slots.
  {},
  undefined,
  PlanCardInjected
>;

const NEXT_MODES = ["workspace_auto", "ask"] as const;

/** Renders inline code, bold, and italic spans safely with zero HTML injection. */
function renderInlineMarkdown(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let last = 0;
  let idx = 0;
  for (const match of text.matchAll(tokenRe)) {
    const start = match.index ?? 0;
    if (start > last) parts.push(<Fragment key={`t${idx++}`}>{text.slice(last, start)}</Fragment>);
    const raw = match[0];
    if (raw.startsWith("`")) {
      parts.push(
        <code key={`c${idx++}`} className="rounded-sm bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
          {raw.slice(1, -1)}
        </code>,
      );
    } else if (raw.startsWith("**")) {
      parts.push(
        <strong key={`b${idx++}`} className="font-bold text-foreground">
          {raw.slice(2, -2)}
        </strong>,
      );
    } else {
      parts.push(
        <em key={`i${idx++}`} className="italic">
          {raw.slice(1, -1)}
        </em>,
      );
    }
    last = start + raw.length;
  }
  if (last < text.length) parts.push(<Fragment key={`e${idx++}`}>{text.slice(last)}</Fragment>);
  return parts;
}

/** Safe, dependency-free structured Markdown renderer for Plan review cards (no raw HTML, no external loads). */
function PlanMarkdownBody({ markdown }: { markdown: string }) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let keyIdx = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (trimmed === "") {
      i += 1;
      continue;
    }

    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <CodeBlock key={`code-${keyIdx++}`} size="sm">
          <CodeBlockContent>{codeLines.join("\n")}</CodeBlockContent>
        </CodeBlock>,
      );
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (heading !== null) {
      const level = heading[1]?.length ?? 2;
      const content = renderInlineMarkdown(heading[2] ?? "");
      const cls =
        level === 1
          ? "pt-1 text-base font-bold text-foreground"
          : level === 2
            ? "pt-1 text-sm font-bold text-foreground"
            : "pt-0.5 text-xs font-bold text-foreground";
      blocks.push(
        <div key={`h-${keyIdx++}`} className={cls}>
          {content}
        </div>,
      );
      i += 1;
      continue;
    }

    if (/^[-*_]{3,}$/.test(trimmed)) {
      blocks.push(<Separator key={`hr-${keyIdx++}`} />);
      i += 1;
      continue;
    }

    if (trimmed.startsWith("> ")) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? "").trim().startsWith("> ")) {
        quoteLines.push((lines[i] ?? "").trim().slice(2));
        i += 1;
      }
      blocks.push(
        <blockquote key={`bq-${keyIdx++}`} className="border-l-2 border-link/40 pl-3 text-muted-foreground">
          {renderInlineMarkdown(quoteLines.join(" "))}
        </blockquote>,
      );
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const listItems: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test((lines[i] ?? "").trim())) {
        listItems.push((lines[i] ?? "").trim().replace(/^[-*+]\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ul key={`ul-${keyIdx++}`} className="list-disc space-y-1 pl-4 text-foreground/95">
          {listItems.map((entry, idx) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static list items from immutable plan markdown
            <li key={idx} className="leading-relaxed">
              {renderInlineMarkdown(entry)}
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const listItems: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? "").trim())) {
        listItems.push((lines[i] ?? "").trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ol key={`ol-${keyIdx++}`} className="list-decimal space-y-1 pl-4 text-foreground/95">
          {listItems.map((entry, idx) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static ordered items from immutable plan markdown
            <li key={idx} className="leading-relaxed">
              {renderInlineMarkdown(entry)}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    const paraLines: string[] = [trimmed];
    i += 1;
    while (i < lines.length) {
      const nextTrim = (lines[i] ?? "").trim();
      if (
        nextTrim === "" ||
        nextTrim.startsWith("```") ||
        nextTrim.startsWith("#") ||
        nextTrim.startsWith("> ") ||
        /^[-*+]\s+/.test(nextTrim) ||
        /^\d+\.\s+/.test(nextTrim) ||
        /^[-*_]{3,}$/.test(nextTrim)
      ) {
        break;
      }
      paraLines.push(nextTrim);
      i += 1;
    }
    blocks.push(
      <p key={`p-${keyIdx++}`} className="leading-relaxed text-foreground/95">
        {renderInlineMarkdown(paraLines.join(" "))}
      </p>,
    );
  }

  return <div className="max-h-96 space-y-2 overflow-auto pr-1 text-sm">{blocks}</div>;
}

export function PlanCard({ item, t, useConnection, onRespondPlan }: PlanCardProps) {
  const connected = useConnection((c) => c.state === "connected");
  const isPending = item.type === "planProposal" && item.status === "pending";
  const [expanded, setExpanded] = useState(isPending);
  const [feedback, setFeedback] = useState("");
  const [nextMode, setNextMode] = useState<"workspace_auto" | "ask">("workspace_auto");
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  // Auto-collapse once the plan proposal transitions out of pending status.
  useEffect(() => {
    if (!isPending) setExpanded(false);
  }, [isPending]);

  if (item.type !== "planProposal") return null;

  const proposal = item;
  const disabled = !connected || busy;

  const nextModeItems = NEXT_MODES.map((m) => ({ value: m, label: t(`permissions.mode.${m}.short`) }));

  const act = (decision: PlanDecision): void => {
    if (disabled) return;
    setBusy(true);
    setErrorText(null);
    const trimmed = feedback.trim();
    void onRespondPlan({
      planId: proposal.planId,
      decision,
      ...(decision === "revise" && trimmed !== "" ? { feedback: trimmed } : {}),
      ...(decision !== "revise" ? { nextMode } : {}),
    })
      .catch(() => {
        setErrorText(t("permissions.plan.submitFailed"));
      })
      .finally(() => setBusy(false));
  };

  return (
    <Card
      size="sm"
      role="region"
      aria-label={`${t("permissions.plan.badge")}：${proposal.title}`}
      className="my-2 gap-0 py-0 ring-link/30"
    >
      <Collapsible open={expanded} onOpenChange={setExpanded}>
        <CollapsibleTrigger
          render={
            <button
              type="button"
              className="flex w-full cursor-pointer items-center gap-2 px-3 py-2.5 text-left transition-colors outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  "size-4 shrink-0 text-muted-foreground transition-transform duration-150",
                  expanded && "rotate-90",
                )}
              />
              <ClipboardList aria-hidden="true" className="size-4 shrink-0 text-link" />
              <Badge variant="outline">{t("permissions.plan.badge")}</Badge>
              <span className="min-w-0 flex-1 truncate text-sm text-foreground">{proposal.title}</span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {t(`permissions.plan.status.${proposal.status}`)}
              </span>
            </button>
          }
        />

        <CollapsibleContent>
          <Separator />
          <div className="flex flex-col gap-3 px-4 py-3">
            <PlanMarkdownBody markdown={proposal.markdown} />

            {proposal.feedback !== undefined && proposal.feedback !== "" && !isPending && (
              <div className="rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">{proposal.feedback}</div>
            )}

            {isPending && (
              <>
                <Separator />
                <div className="flex flex-col gap-2.5">
                  <Textarea
                    rows={2}
                    aria-label={t("permissions.plan.feedbackLabel")}
                    value={feedback}
                    disabled={disabled}
                    onChange={(e) => setFeedback(e.target.value)}
                    placeholder={t("permissions.plan.feedbackPlaceholder")}
                    className="min-h-14 resize-none text-xs"
                  />
                  {errorText !== null && <RowError className="mt-0">{errorText}</RowError>}
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <span>{t("permissions.plan.nextModeLabel")}</span>
                      <Select
                        items={nextModeItems}
                        value={nextMode}
                        disabled={disabled}
                        onValueChange={(value) => {
                          if (value === "workspace_auto" || value === "ask") setNextMode(value);
                        }}
                      >
                        <SelectTrigger size="sm" aria-label={t("permissions.plan.nextModeLabel")}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent aria-label={t("permissions.plan.nextModeLabel")}>
                          {nextModeItems.map((entry) => (
                            <SelectItem key={entry.value} value={entry.value}>
                              {entry.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <Button type="button" size="sm" disabled={disabled} onClick={() => act("execute_keep_context")}>
                      <Play className="size-3.5" />
                      {t("permissions.plan.executeKeep")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={disabled}
                      onClick={() => act("execute_clear_context")}
                    >
                      <Sparkles className="size-3.5" />
                      {t("permissions.plan.executeClear")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={disabled}
                      onClick={() => act("revise")}
                      className="ml-auto"
                    >
                      <RotateCcw className="size-3.5" />
                      {t("permissions.plan.revise")}
                    </Button>
                  </div>
                </div>
              </>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </Card>
  );
}
