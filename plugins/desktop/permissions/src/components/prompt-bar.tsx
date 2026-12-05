// Bottom-docked Approval Bar and Clarification Bar registered into `composer.notice`.
// Built on official shadcn `Card`, `CodeBlock`, `Input`, `Alert`, and `Questionnaire` (`base-nova`).

import type { ApprovalId, ClarificationId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type {
  ApprovalDecision,
  ClarificationAnswer,
  ExternalApprovalChoice,
  PendingApproval,
  PendingClarification,
} from "@sokami/host-permissions/protocol";
import type { Source } from "@sokami/store";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@sokami/ui-desktop/components/card";
import { CodeBlock, CodeBlockContent } from "@sokami/ui-desktop/components/code-block";
import { Input } from "@sokami/ui-desktop/components/input";
import {
  Questionnaire,
  QuestionnaireActions,
  QuestionnaireChoice,
  QuestionnaireChoiceDescription,
  QuestionnaireChoices,
  QuestionnaireDescription,
  QuestionnaireError,
  QuestionnaireInput,
  QuestionnaireItem,
  QuestionnaireNext,
  QuestionnairePrevious,
  QuestionnaireProgress,
  QuestionnaireSkip,
  QuestionnaireSubmit,
  QuestionnaireTitle,
} from "@sokami/ui-desktop/components/questionnaire";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { CircleAlert, HelpCircle, ShieldAlert, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { PermissionsStore } from "../store.ts";

export interface PromptBarInjected {
  sources: {
    connection: Source<ConnectionState>;
  };
  onRespondApproval(input: {
    approvalId: ApprovalId;
    decision: ApprovalDecision;
    choiceId?: string;
    reason?: string;
  }): Promise<void>;
  onRespondClarification(input: {
    clarificationId: ClarificationId;
    answers: ClarificationAnswer[];
    skippedAll?: boolean;
  }): Promise<void>;
}

export type PromptBarProps = SlotComponentProps<
  "composer.notice",
  // biome-ignore lint/complexity/noBannedTypes: no child slots.
  {},
  PermissionsStore,
  PromptBarInjected
>;

function isImeEvent(event: React.KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

/** Localizes common Host approval reason strings while preserving any dynamic/custom rationale verbatim. */
function localizeApprovalReason(reason: string, t: PromptBarProps["t"]): string {
  const lower = reason.toLowerCase();
  if (lower.includes("protected path") || lower.includes("sensitive")) {
    return t("permissions.approval.reason.protectedPath");
  }
  if (lower.includes("outside workspace") || lower.includes("outside the workspace")) {
    return t("permissions.approval.reason.outsideWorkspace");
  }
  if (lower.includes("manual") || lower.includes("ask mode") || lower.includes('"ask" mode')) {
    return t("permissions.approval.reason.manualConfirm");
  }
  if (lower.includes("opaque") || lower.includes("static")) {
    return t("permissions.approval.reason.opaqueCommand");
  }
  if (lower.includes("guardian")) {
    return t("permissions.approval.reason.guardianFallback");
  }
  if (lower.includes("critical") || lower.includes("destructive")) {
    return t("permissions.approval.reason.criticalDanger");
  }
  if (lower.includes("shell") || lower.includes("command")) {
    return t("permissions.approval.reason.shellCommand");
  }
  return reason;
}

function ApprovalCard({
  approval,
  remainingCount,
  connected,
  t,
  onRespond,
  onResolved,
}: {
  approval: PendingApproval;
  remainingCount: number;
  connected: boolean;
  t: PromptBarProps["t"];
  onRespond: PromptBarInjected["onRespondApproval"];
  onResolved: () => void;
}) {
  const [denyReason, setDenyReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const disabled = !connected || busy;

  const submit = (decision: ApprovalDecision, choiceId?: string): void => {
    if (disabled) return;
    setBusy(true);
    setErrorText(null);
    const trimmed = denyReason.trim();
    void onRespond({
      approvalId: approval.id,
      decision,
      ...(choiceId === undefined ? {} : { choiceId }),
      ...(choiceId === undefined && decision === "deny" && trimmed !== "" ? { reason: trimmed } : {}),
    })
      .then(() => {
        setDenyReason("");
        onResolved();
      })
      .catch(() => {
        setErrorText(t("permissions.approval.submitFailed"));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const submitExternalChoice = (choice: ExternalApprovalChoice): void => {
    const decision: ApprovalDecision =
      choice.kind === "reject" ? "deny" : choice.kind === "allow_always" ? "allow_always" : "allow_once";
    submit(decision, choice.id);
  };

  const externalChoices = approval.choices !== undefined && approval.choices.length > 0 ? approval.choices : null;
  const isCritical = approval.riskLevel === "critical";
  const isHigh = approval.riskLevel === "high" || approval.dangerousReason !== undefined;
  const localizedReason = externalChoices !== null ? approval.reason : localizeApprovalReason(approval.reason, t);
  const targetPreview =
    approval.command !== undefined
      ? approval.command
      : approval.paths !== undefined && approval.paths.length > 0
        ? approval.paths.join("\n")
        : approval.summary;

  const regionTitle =
    approval.externalAgentName !== undefined
      ? t("permissions.approval.externalTitle", { agent: approval.externalAgentName })
      : t("permissions.approval.title");

  return (
    <Card
      size="sm"
      role="region"
      aria-label={regionTitle}
      className={cn(isCritical ? "ring-destructive/40" : isHigh ? "ring-warning/40" : undefined)}
    >
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-sm">
          {isHigh || isCritical ? (
            <ShieldAlert className={cn("size-4 shrink-0", isCritical ? "text-destructive" : "text-warning")} />
          ) : (
            <ShieldCheck className="size-4 shrink-0 text-link" />
          )}
          <span>{regionTitle}</span>
          <Badge variant="outline" className="font-mono">
            {approval.toolName}
          </Badge>
          {isCritical && <Badge variant="destructive">{t("permissions.approval.criticalRisk")}</Badge>}
          {!isCritical && isHigh && <Badge variant="warning">{t("permissions.approval.highRisk")}</Badge>}
        </CardTitle>
        {remainingCount > 0 && (
          <CardAction>
            <span className="text-xs text-muted-foreground">
              {t("permissions.approval.queueCount", { count: remainingCount })}
            </span>
          </CardAction>
        )}
      </CardHeader>

      <CardContent className="flex flex-col gap-2.5 text-xs">
        <CodeBlock size="sm" variant={isCritical ? "destructive" : "default"}>
          <CodeBlockContent wrap className="max-h-28">
            {targetPreview}
          </CodeBlockContent>
        </CodeBlock>

        <div className="flex flex-col gap-0.5">
          {approval.dangerousReason !== undefined && (
            <div className="font-medium text-destructive">{approval.dangerousReason}</div>
          )}
          <div className="text-muted-foreground">{localizedReason}</div>
        </div>

        {approval.guardian !== undefined && (
          <div className="rounded-lg bg-muted px-2.5 py-1.5 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">{t("permissions.approval.guardianNote")}</span>
            {approval.guardian.rationale}
          </div>
        )}

        {errorText !== null && (
          <Alert variant="destructive">
            <CircleAlert aria-hidden="true" />
            <AlertDescription className="text-xs">{errorText}</AlertDescription>
          </Alert>
        )}

        {externalChoices !== null ? (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {externalChoices.map((choice) => (
              <Button
                key={choice.id}
                type="button"
                size="sm"
                variant={
                  choice.kind === "reject"
                    ? isCritical
                      ? "destructive-solid"
                      : "destructive"
                    : choice.kind === "allow_always"
                      ? "outline"
                      : isCritical
                        ? "outline"
                        : "default"
                }
                disabled={disabled}
                onClick={() => submitExternalChoice(choice)}
              >
                {choice.label}
              </Button>
            ))}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <Button
              type="button"
              size="sm"
              variant={isCritical ? "outline" : "default"}
              disabled={disabled}
              onClick={() => submit("allow_once")}
            >
              {t("permissions.approval.allowOnce")}
            </Button>
            {!isCritical && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={disabled}
                onClick={() => submit("allow_session")}
              >
                {t("permissions.approval.allowSession")}
              </Button>
            )}
            {approval.canAlwaysAllow && !isCritical && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={disabled}
                      className="max-w-full min-w-0"
                      onClick={() => submit("allow_always")}
                    />
                  }
                >
                  <span className="truncate">
                    {approval.suggestedPrefix !== undefined
                      ? t("permissions.approval.allowAlways", { prefix: approval.suggestedPrefix.join(" ") })
                      : t("permissions.approval.allowAlwaysPath")}
                  </span>
                </TooltipTrigger>
                <TooltipContent className="max-w-md font-mono break-all">
                  {approval.suggestedPrefix !== undefined
                    ? t("permissions.approval.allowAlways", { prefix: approval.suggestedPrefix.join(" ") })
                    : t("permissions.approval.allowAlwaysPath")}
                </TooltipContent>
              </Tooltip>
            )}
            <div className="ml-auto flex min-w-44 flex-1 items-center gap-1.5 sm:max-w-72">
              <Input
                type="text"
                aria-label={t("permissions.approval.denyInputLabel")}
                value={denyReason}
                disabled={disabled}
                placeholder={t("permissions.approval.denyPlaceholder")}
                onChange={(e) => setDenyReason(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeEvent(e)) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    submit("deny");
                  }
                }}
                className="h-7 min-w-0 flex-1 text-xs"
              />
              <Button
                type="button"
                size="sm"
                variant={isCritical ? "destructive-solid" : "destructive"}
                disabled={disabled}
                onClick={() => submit("deny")}
              >
                {t("permissions.approval.deny")}
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ClarificationCard({
  clarification,
  remainingCount,
  connected,
  t,
  onRespond,
  onResolved,
}: {
  clarification: PendingClarification;
  remainingCount: number;
  connected: boolean;
  t: PromptBarProps["t"];
  onRespond: PromptBarInjected["onRespondClarification"];
  onResolved: () => void;
}) {
  const [selectedByQ, setSelectedByQ] = useState<Record<string, string[]>>({});
  const [customByQ, setCustomByQ] = useState<Record<string, string>>({});
  const [skippedByQ, setSkippedByQ] = useState<Record<string, boolean>>({});
  const [customEmptyEpoch, setCustomEmptyEpoch] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const disabled = !connected || busy;

  const toggleChoice = (questionId: string, value: string, multiple: boolean): void => {
    setSkippedByQ((prev) => (prev[questionId] ? { ...prev, [questionId]: false } : prev));
    setSelectedByQ((prev) => {
      const cur = prev[questionId] ?? [];
      if (!multiple) return { ...prev, [questionId]: cur.includes(value) ? [] : [value] };
      const next = cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value];
      return { ...prev, [questionId]: next };
    });
  };

  const handleSubmit = (event: React.FormEvent): void => {
    event.preventDefault();
    if (disabled) return;
    setBusy(true);
    setErrorText(null);
    const answers: ClarificationAnswer[] = clarification.questions.map((q) => {
      if (skippedByQ[q.id]) {
        return { questionId: q.id, selected: [], skipped: true };
      }
      const selected = selectedByQ[q.id] ?? [];
      const customText = customByQ[q.id]?.trim();
      const empty = selected.length === 0 && (customText === undefined || customText === "");
      return {
        questionId: q.id,
        selected,
        ...(customText !== undefined && customText !== "" ? { customText } : {}),
        ...(empty ? { skipped: true } : {}),
      };
    });
    void onRespond({ clarificationId: clarification.id, answers })
      .then(() => {
        onResolved();
      })
      .catch(() => {
        setErrorText(t("permissions.clarification.submitFailed"));
      })
      .finally(() => setBusy(false));
  };

  const handleSkipAll = (): void => {
    if (disabled) return;
    setBusy(true);
    setErrorText(null);
    void onRespond({
      clarificationId: clarification.id,
      answers: clarification.questions.map((q) => ({ questionId: q.id, selected: [], skipped: true })),
      skippedAll: true,
    })
      .then(() => {
        onResolved();
      })
      .catch(() => {
        setErrorText(t("permissions.clarification.submitFailed"));
      })
      .finally(() => setBusy(false));
  };

  const items = clarification.questions.map((q) => ({
    name: q.id,
    required: q.required === true,
    ...(q.options !== undefined ? { choices: q.options.map((o) => ({ value: o.value })) } : {}),
  }));

  return (
    <Card size="sm" role="region" aria-label={t("permissions.clarification.title")}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm">
          <HelpCircle className="size-4 shrink-0 text-link" />
          <span>{t("permissions.clarification.title")}</span>
        </CardTitle>
        <CardAction className="flex items-center gap-2">
          {remainingCount > 0 && (
            <span className="text-xs text-muted-foreground">
              {t("permissions.approval.queueCount", { count: remainingCount })}
            </span>
          )}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={disabled}
            onClick={handleSkipAll}
            className="text-muted-foreground"
          >
            {t("permissions.clarification.skipAll")}
          </Button>
        </CardAction>
      </CardHeader>

      <CardContent className="flex flex-col gap-3">
        {errorText !== null && (
          <Alert variant="destructive">
            <CircleAlert aria-hidden="true" />
            <AlertDescription className="text-xs">{errorText}</AlertDescription>
          </Alert>
        )}

        <Questionnaire items={items} shortcuts="numbers" onSubmit={handleSubmit} className="gap-3">
          <QuestionnaireProgress
            render={(props, state) => {
              const label =
                state.total > 0
                  ? t("permissions.clarification.progress", { current: state.current, total: state.total })
                  : undefined;
              return (
                <div
                  {...props}
                  role="progressbar"
                  aria-label={t("permissions.clarification.progressLabel")}
                  aria-valuetext={label}
                >
                  {label}
                </div>
              );
            }}
          />

          {clarification.questions.map((q) => {
            const multiple = q.multiple === true;
            const selected = selectedByQ[q.id] ?? [];
            const hasOptions = q.options !== undefined && q.options.length > 0;
            const showInput = !hasOptions || q.allowCustom !== false;
            return (
              <QuestionnaireItem
                key={q.id}
                name={q.id}
                multiple={multiple}
                required={q.required === true}
                className="gap-3"
                onStatusChange={(status) => {
                  if (status === "skipped") {
                    setSkippedByQ((prev) => ({ ...prev, [q.id]: true }));
                    setSelectedByQ((prev) => ({ ...prev, [q.id]: [] }));
                    setCustomByQ((prev) => ({ ...prev, [q.id]: "" }));
                  } else {
                    setSkippedByQ((prev) => (prev[q.id] ? { ...prev, [q.id]: false } : prev));
                  }
                }}
              >
                <QuestionnaireTitle className="text-sm [&:not(:has(~[data-slot=questionnaire-description]))]:mb-0">
                  {q.title}
                </QuestionnaireTitle>
                {q.description !== undefined && (
                  <QuestionnaireDescription className="text-xs">{q.description}</QuestionnaireDescription>
                )}
                {hasOptions && q.options !== undefined && (
                  <QuestionnaireChoices>
                    {q.options.map((opt) => (
                      <QuestionnaireChoice
                        key={`${opt.value}:${customEmptyEpoch[q.id] ?? 0}`}
                        value={opt.value}
                        disabled={disabled}
                        checked={selected.includes(opt.value)}
                        onChange={() => toggleChoice(q.id, opt.value, multiple)}
                        className="min-h-9 py-2"
                      >
                        <span>{opt.label}</span>
                        {opt.description !== undefined && (
                          <QuestionnaireChoiceDescription className="text-xs">
                            {opt.description}
                          </QuestionnaireChoiceDescription>
                        )}
                      </QuestionnaireChoice>
                    ))}
                  </QuestionnaireChoices>
                )}
                {showInput && (
                  <QuestionnaireInput
                    disabled={disabled}
                    value={customByQ[q.id] ?? ""}
                    onChange={(e) => {
                      const nextVal = e.target.value;
                      const prevVal = customByQ[q.id] ?? "";
                      setSkippedByQ((prev) => (prev[q.id] ? { ...prev, [q.id]: false } : prev));
                      setCustomByQ((prev) => ({ ...prev, [q.id]: nextVal }));
                      // Force QuestionnaireChoice to re-sync `selectedAnswerIds` when clearing custom input on a selected single-choice item.
                      if (!multiple && selected.length > 0 && prevVal !== "" && nextVal === "") {
                        setCustomEmptyEpoch((prev) => ({ ...prev, [q.id]: (prev[q.id] ?? 0) + 1 }));
                      }
                    }}
                    onKeyDown={(e) => {
                      if (isImeEvent(e)) e.stopPropagation();
                    }}
                    placeholder={t("permissions.clarification.customPlaceholder")}
                  />
                )}
                <QuestionnaireError className="mt-0 text-xs">
                  {q.required === true
                    ? t("permissions.clarification.errorRequired")
                    : t("permissions.clarification.errorOptional")}
                </QuestionnaireError>
              </QuestionnaireItem>
            );
          })}

          <QuestionnaireActions>
            <QuestionnairePrevious size="sm" disabled={disabled}>
              {t("permissions.clarification.previous")}
            </QuestionnairePrevious>
            <QuestionnaireSkip size="sm" disabled={disabled}>
              {t("permissions.clarification.skip")}
            </QuestionnaireSkip>
            <QuestionnaireNext size="sm" disabled={disabled}>
              {t("permissions.clarification.next")}
            </QuestionnaireNext>
            <QuestionnaireSubmit size="sm" disabled={disabled}>
              {t("permissions.clarification.submit")}
            </QuestionnaireSubmit>
          </QuestionnaireActions>
        </Questionnaire>
      </CardContent>
    </Card>
  );
}

/** Renders the active pending Approval or Clarification bar above the composer for the current session. */
export function PromptBar({
  target,
  focusInput,
  t,
  useStore: usePermState,
  useConnection,
  onRespondApproval,
  onRespondClarification,
}: PromptBarProps) {
  const connected = useConnection((c) => c.state === "connected");
  const sessionId = target.kind === "session" ? target.sessionId : null;
  // Subscribe to stable store arrays (NEVER allocate `.filter(...)` inside `useSyncExternalStore` selector!).
  const allApprovals = usePermState((s) => s.approvals);
  const allClarifications = usePermState((s) => s.clarifications);

  const approvals = sessionId === null ? [] : allApprovals.filter((a) => a.sessionId === sessionId);
  const clarifications = sessionId === null ? [] : allClarifications.filter((c) => c.sessionId === sessionId);

  const activeApproval = approvals[0];
  const activeClarification = clarifications[0];
  const totalPending = approvals.length + clarifications.length;
  const totalPendingRef = useRef(totalPending);
  totalPendingRef.current = totalPending;
  const prevPendingRef = useRef(totalPending);
  const shouldRestoreFocusRef = useRef(false);
  const focusInputRef = useRef(focusInput);
  focusInputRef.current = focusInput;

  // biome-ignore lint/correctness/useExhaustiveDependencies: clear pending focus restore on session switch.
  useEffect(() => {
    shouldRestoreFocusRef.current = false;
  }, [sessionId]);

  useEffect(() => {
    if (totalPending > prevPendingRef.current) {
      shouldRestoreFocusRef.current = false;
    } else if (totalPending === 0 && shouldRestoreFocusRef.current) {
      shouldRestoreFocusRef.current = false;
      focusInputRef.current();
    }
    prevPendingRef.current = totalPending;
  }, [totalPending]);

  const handlePromptResolved = (): void => {
    if (totalPendingRef.current === 0) {
      shouldRestoreFocusRef.current = false;
      focusInputRef.current();
      return;
    }
    if (totalPendingRef.current <= 1) {
      shouldRestoreFocusRef.current = true;
    }
  };

  const liveAnnouncement =
    activeApproval !== undefined
      ? `${
          activeApproval.externalAgentName !== undefined
            ? t("permissions.approval.externalTitle", { agent: activeApproval.externalAgentName })
            : t("permissions.approval.title")
        }：${activeApproval.toolName}`
      : activeClarification !== undefined
        ? t("permissions.clarification.title")
        : "";

  return (
    <>
      <span aria-live="polite" aria-atomic="true" className="sr-only">
        {liveAnnouncement}
      </span>
      {activeApproval === undefined && activeClarification === undefined ? null : (
        <div className="flex flex-col gap-2">
          {activeApproval !== undefined && (
            <ApprovalCard
              key={activeApproval.id}
              approval={activeApproval}
              remainingCount={Math.max(0, totalPending - 1)}
              connected={connected}
              t={t}
              onRespond={onRespondApproval}
              onResolved={handlePromptResolved}
            />
          )}
          {activeApproval === undefined && activeClarification !== undefined && (
            <ClarificationCard
              key={activeClarification.id}
              clarification={activeClarification}
              remainingCount={Math.max(0, totalPending - 1)}
              connected={connected}
              t={t}
              onRespond={onRespondClarification}
              onResolved={handlePromptResolved}
            />
          )}
        </div>
      )}
    </>
  );
}
