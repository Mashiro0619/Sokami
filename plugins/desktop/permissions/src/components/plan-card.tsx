// Plan Review Card registered into `conversation.item` for `key: "planProposal"`.
// Built on official shadcn `Card`, `Collapsible`, `Textarea`, `Select`, `Separator`, and shared `Markdown`.

import { type ApprovalId, PromptTextLimits } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { PermissionMode, PlanDecision } from "@sokami/host-permissions/protocol";
import type { Source } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card } from "@sokami/ui-desktop/components/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { Markdown, markdownLabels } from "@sokami/ui-desktop/composed/markdown";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ChevronRight, Compass, Maximize2, Minimize2, Play, RotateCcw, Sparkles } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { PermissionsStore } from "../store.ts";

export interface PlanCardInjected {
  sources: {
    connection: Source<ConnectionState>;
    openExternal: Source<((url: string) => void) | undefined>;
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
  PermissionsStore,
  PlanCardInjected
>;

type NonPlanMode = Exclude<PermissionMode, "plan">;
function isNonPlanMode(value: unknown): value is NonPlanMode {
  return value === "workspace_auto" || value === "ask" || value === "auto_review" || value === "full_access";
}

export function PlanCard({
  sessionId,
  item,
  t,
  useStore: usePermState,
  useConnection,
  useOpenExternal,
  onRespondPlan,
}: PlanCardProps) {
  const connected = useConnection((c) => c.state === "connected");
  const onOpenExternal = useOpenExternal();
  const snapshot = usePermState((s) => s.modes[sessionId]);
  const isPending = item.type === "planProposal" && item.status === "pending";
  const [expanded, setExpanded] = useState(isPending);
  const [fullHeight, setFullHeight] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [selection, setSelection] = useState<{ snapshot: typeof snapshot; mode: NonPlanMode } | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const labels = useMemo(() => markdownLabels(t), [t]);

  // Auto-collapse once the plan proposal transitions out of pending status.
  useEffect(() => {
    if (!isPending) setExpanded(false);
  }, [isPending]);

  if (item.type !== "planProposal") return null;

  const proposal = item;
  const disabled = !connected || busy;
  const effectiveNextMode = selection !== null && selection.snapshot === snapshot ? selection.mode : snapshot?.planMode;
  const executeBlockedByCeiling = effectiveNextMode == null;
  const hasLongBody = proposal.markdown.length > 900 || proposal.markdown.split("\n").length > 18;
  const nextModeItems = (snapshot?.allowedModes ?? [])
    .filter(isNonPlanMode)
    .map((m) => ({ value: m, label: t(`permissions.mode.${m}.short`) }));

  const act = (decision: PlanDecision): void => {
    if (disabled || (decision !== "revise" && executeBlockedByCeiling)) return;
    setBusy(true);
    setErrorText(null);
    const trimmed = feedback.trim();
    void onRespondPlan({
      planId: proposal.planId,
      decision,
      ...(decision === "revise" && trimmed !== "" ? { feedback: trimmed } : {}),
      ...(decision !== "revise" && effectiveNextMode != null ? { nextMode: effectiveNextMode } : {}),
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
      className="my-2 gap-0 overflow-hidden rounded-2xl border-0 py-0 shadow-xs ring-1 ring-link/25"
    >
      <Collapsible open={expanded} onOpenChange={setExpanded}>
        <CollapsibleTrigger
          render={
            <button
              type="button"
              className={cn(
                "flex w-full cursor-pointer items-center gap-2 px-3 py-2.5 text-left transition-colors outline-none hover:bg-secondary/60 focus-visible:ring-2 focus-visible:ring-ring/25 focus-visible:ring-inset",
                expanded ? "rounded-t-2xl" : "rounded-2xl",
              )}
            >
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  "size-4 shrink-0 text-muted-foreground transition-transform duration-150",
                  expanded && "rotate-90",
                )}
              />
              <Compass aria-hidden="true" className="size-4 shrink-0 text-link" />
              <Badge variant="secondary" className="font-normal">
                {t("permissions.plan.badge")}
              </Badge>
              <span className="min-w-0 flex-1 truncate text-sm text-foreground">{proposal.title}</span>
              <Badge
                variant={isPending ? "warning" : "secondary"}
                className={cn("shrink-0 font-normal", !isPending && "text-muted-foreground")}
              >
                {t(`permissions.plan.status.${proposal.status}`)}
              </Badge>
            </button>
          }
        />

        <CollapsibleContent>
          <Separator />
          <div className="flex flex-col gap-3 px-4 py-3">
            <div className={cn("pr-1", fullHeight ? "overflow-visible" : "max-h-96 overflow-auto scroll-fade-y")}>
              <Markdown
                text={proposal.markdown}
                streaming={false}
                quiet
                className="text-foreground/95"
                labels={labels}
                {...(onOpenExternal === undefined ? {} : { onOpenExternal })}
              />
            </div>
            {hasLongBody ? (
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setFullHeight((prev) => !prev)}
                  className="gap-1 text-muted-foreground"
                >
                  {fullHeight ? <Minimize2 className="size-3" /> : <Maximize2 className="size-3" />}
                  {fullHeight ? t("permissions.plan.collapseBody") : t("permissions.plan.expandBody")}
                </Button>
              </div>
            ) : null}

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
                    maxLength={PromptTextLimits.plan}
                    value={feedback}
                    disabled={disabled}
                    onChange={(e) => setFeedback(e.target.value)}
                    placeholder={t("permissions.plan.feedbackPlaceholder")}
                    className="min-h-14 resize-none text-xs"
                  />
                  <span className="text-right text-xs text-muted-foreground tabular-nums">
                    {feedback.length}/{PromptTextLimits.plan}
                  </span>
                  {errorText !== null && <RowError className="mt-0">{errorText}</RowError>}
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <span>{t("permissions.plan.nextModeLabel")}</span>
                      {executeBlockedByCeiling ? (
                        <span>
                          {t(
                            snapshot?.planMode === null
                              ? "permissions.mode.exceedsCeilingGeneric"
                              : snapshot === null
                                ? "permissions.mode.retry"
                                : "permissions.mode.loading",
                          )}
                        </span>
                      ) : (
                        <Select
                          items={nextModeItems}
                          value={effectiveNextMode}
                          disabled={disabled || executeBlockedByCeiling}
                          onValueChange={(value) => {
                            if (isNonPlanMode(value)) setSelection({ snapshot, mode: value });
                          }}
                        >
                          <SelectTrigger size="sm" aria-label={t("permissions.plan.nextModeLabel")}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent aria-label={t("permissions.plan.nextModeLabel")}>
                            {nextModeItems.map((entry) => {
                              return (
                                <SelectItem key={entry.value} value={entry.value}>
                                  {entry.label}
                                </SelectItem>
                              );
                            })}
                          </SelectContent>
                        </Select>
                      )}
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      disabled={disabled || executeBlockedByCeiling}
                      onClick={() => act("execute_keep_context")}
                    >
                      <Play className="size-3.5" />
                      {t("permissions.plan.executeKeep")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={disabled || executeBlockedByCeiling}
                      onClick={() => act("execute_clear_context")}
                    >
                      <Sparkles className="size-3.5" />
                      {t("permissions.plan.executeClear")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={disabled}
                      onClick={() => act("revise")}
                      className="ml-auto text-muted-foreground hover:text-foreground"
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
