// Plan Review Card registered into `conversation.item` for `key: "planProposal"`.

import type { ApprovalId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { PermissionMode, PlanDecision } from "@sokami/host-permissions/protocol";
import type { Source } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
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
        <code key={`c${idx++}`} className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
          {raw.slice(1, -1)}
        </code>,
      );
    } else if (raw.startsWith("**")) {
      parts.push(
        <strong key={`b${idx++}`} className="font-semibold text-foreground">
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
        <pre
          key={`code-${keyIdx++}`}
          className="overflow-x-auto rounded-md border border-border/70 bg-muted/50 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-foreground"
        >
          {codeLines.join("\n")}
        </pre>,
      );
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (heading !== null) {
      const level = heading[1]?.length ?? 2;
      const content = renderInlineMarkdown(heading[2] ?? "");
      const cls =
        level === 1
          ? "text-sm font-semibold text-foreground pt-1"
          : level === 2
            ? "text-[13px] font-semibold text-foreground pt-1"
            : "text-xs font-semibold text-foreground pt-0.5";
      blocks.push(
        <div key={`h-${keyIdx++}`} className={cls}>
          {content}
        </div>,
      );
      i += 1;
      continue;
    }

    if (/^[-*_]{3,}$/.test(trimmed)) {
      blocks.push(<hr key={`hr-${keyIdx++}`} className="border-border/70" />);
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
        <blockquote key={`bq-${keyIdx++}`} className="border-l-2 border-blue-500/40 pl-2.5 text-muted-foreground">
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

  return <div className="max-h-96 space-y-2 overflow-auto pr-1 text-xs">{blocks}</div>;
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
    <section
      aria-label={`${t("permissions.plan.badge")}：${proposal.title}`}
      className="my-2 overflow-hidden rounded-lg border border-blue-500/30 bg-card text-xs shadow-xs"
    >
      <Collapsible open={expanded} onOpenChange={setExpanded}>
        <CollapsibleTrigger
          render={
            <button
              type="button"
              className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/40"
            >
              <ChevronRight
                aria-hidden="true"
                className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", expanded && "rotate-90")}
              />
              <ClipboardList aria-hidden="true" className="size-3.5 shrink-0 text-blue-600 dark:text-blue-400" />
              <Badge variant="outline" className="h-5 px-1.5 text-[11px]">
                {t("permissions.plan.badge")}
              </Badge>
              <span className="min-w-0 flex-1 truncate font-medium text-foreground">{proposal.title}</span>
              <span className="shrink-0 text-[11px] text-muted-foreground">
                {t(`permissions.plan.status.${proposal.status}`)}
              </span>
            </button>
          }
        />

        <CollapsibleContent>
          <div className="border-t border-border/70 px-3 py-2.5">
            <PlanMarkdownBody markdown={proposal.markdown} />

            {proposal.feedback !== undefined && proposal.feedback !== "" && !isPending && (
              <div className="mt-2 rounded-md bg-muted/60 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                {proposal.feedback}
              </div>
            )}

            {isPending && (
              <div className="mt-3 flex flex-col gap-2 border-t border-border/70 pt-2.5">
                <textarea
                  rows={2}
                  aria-label={t("permissions.plan.feedbackLabel")}
                  value={feedback}
                  disabled={disabled}
                  onChange={(e) => setFeedback(e.target.value)}
                  placeholder={t("permissions.plan.feedbackPlaceholder")}
                  className="w-full resize-none rounded-md border border-input bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                />
                {errorText !== null && (
                  <p role="alert" className="text-[11px] text-destructive">
                    {errorText}
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-1.5">
                  <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span>{t("permissions.plan.nextModeLabel")}</span>
                    <select
                      aria-label={t("permissions.plan.nextModeLabel")}
                      disabled={disabled}
                      value={nextMode}
                      onChange={(e) => setNextMode(e.target.value as "workspace_auto" | "ask")}
                      className="h-6 rounded border border-input bg-background px-1.5 text-[11px] text-foreground"
                    >
                      <option value="workspace_auto">{t("permissions.mode.workspace_auto.short")}</option>
                      <option value="ask">{t("permissions.mode.ask.short")}</option>
                    </select>
                  </label>
                  <Button type="button" size="xs" disabled={disabled} onClick={() => act("execute_keep_context")}>
                    <Play className="mr-1 size-3" />
                    {t("permissions.plan.executeKeep")}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    disabled={disabled}
                    onClick={() => act("execute_clear_context")}
                  >
                    <Sparkles className="mr-1 size-3" />
                    {t("permissions.plan.executeClear")}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={disabled}
                    onClick={() => act("revise")}
                    className="ml-auto"
                  >
                    <RotateCcw className="mr-1 size-3" />
                    {t("permissions.plan.revise")}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}
