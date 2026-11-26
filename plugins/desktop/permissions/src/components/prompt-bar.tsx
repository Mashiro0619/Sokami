// Bottom-docked Approval Bar and Clarification Bar registered into `composer.notice`.
// Non-blocking: sits neatly above the composer input, guards IME composition, and wraps `@shadcn/react` Questionnaire.

import type { ApprovalId, ClarificationId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type {
  ApprovalDecision,
  ClarificationAnswer,
  PendingApproval,
  PendingClarification,
} from "@sokami/host-permissions/protocol";
import type { Source } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  Questionnaire,
  QuestionnaireChoice,
  QuestionnaireChoiceInput,
  QuestionnaireChoiceLabel,
  QuestionnaireChoiceShortcut,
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
import { cn } from "@sokami/ui-desktop/lib/utils";
import { HelpCircle, ShieldAlert, ShieldCheck } from "lucide-react";
import { useState } from "react";
import type { PermissionsStore } from "../store.ts";

export interface PromptBarInjected {
  sources: {
    connection: Source<ConnectionState>;
  };
  onRespondApproval(input: { approvalId: ApprovalId; decision: ApprovalDecision; reason?: string }): Promise<void>;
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
}: {
  approval: PendingApproval;
  remainingCount: number;
  connected: boolean;
  t: PromptBarProps["t"];
  onRespond: PromptBarInjected["onRespondApproval"];
}) {
  const [denyReason, setDenyReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const disabled = !connected || busy;

  const submit = (decision: ApprovalDecision): void => {
    if (disabled) return;
    setBusy(true);
    setErrorText(null);
    const trimmed = denyReason.trim();
    void onRespond({
      approvalId: approval.id,
      decision,
      ...(decision === "deny" && trimmed !== "" ? { reason: trimmed } : {}),
    })
      .then(() => {
        setDenyReason("");
      })
      .catch(() => {
        setErrorText(t("permissions.approval.submitFailed"));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const isCritical = approval.riskLevel === "critical";
  const isHigh = approval.riskLevel === "high" || approval.dangerousReason !== undefined;
  const localizedReason = localizeApprovalReason(approval.reason, t);

  return (
    <section
      aria-label={t("permissions.approval.title")}
      className={cn(
        "flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-xs shadow-xs",
        isCritical
          ? "border-destructive/60 bg-destructive/10"
          : isHigh
            ? "border-amber-500/50 bg-amber-500/5"
            : "border-border bg-card",
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        {isHigh || isCritical ? (
          <ShieldAlert className={cn("size-4 shrink-0", isCritical ? "text-destructive" : "text-amber-500")} />
        ) : (
          <ShieldCheck className="size-4 shrink-0 text-primary" />
        )}
        <span className="font-medium text-foreground">{t("permissions.approval.title")}</span>
        <Badge variant="outline" className="h-5 px-1.5 font-mono text-[11px]">
          {approval.toolName}
        </Badge>
        {isCritical && (
          <Badge variant="destructive" className="h-5 px-1.5 text-[11px]">
            {t("permissions.approval.criticalRisk")}
          </Badge>
        )}
        {!isCritical && isHigh && (
          <Badge
            variant="secondary"
            className="h-5 bg-amber-500/20 px-1.5 text-[11px] text-amber-700 dark:text-amber-300"
          >
            {t("permissions.approval.highRisk")}
          </Badge>
        )}
        {remainingCount > 0 && (
          <span className="ml-auto text-[11px] text-muted-foreground">
            {t("permissions.approval.queueCount", { count: remainingCount })}
          </span>
        )}
      </div>

      {approval.command !== undefined ? (
        <pre className="max-h-28 overflow-auto rounded-md border border-border/70 bg-muted/60 px-2.5 py-1.5 font-mono text-[11px] whitespace-pre-wrap break-all text-foreground">
          {approval.command}
        </pre>
      ) : (
        <div className="rounded-md border border-border/70 bg-muted/40 px-2.5 py-1.5 font-mono text-[11px] break-all text-foreground">
          {approval.paths !== undefined && approval.paths.length > 0 ? approval.paths.join("\n") : approval.summary}
        </div>
      )}

      <div className="flex flex-col gap-0.5 text-[11px]">
        {approval.dangerousReason !== undefined && (
          <div className="font-medium text-destructive">{approval.dangerousReason}</div>
        )}
        <div className="text-muted-foreground">{localizedReason}</div>
      </div>

      {approval.guardian !== undefined && (
        <div className="rounded-md bg-muted/50 px-2 py-1 text-[11px] text-muted-foreground">
          <span className="font-medium text-foreground">{t("permissions.approval.guardianNote")}</span>
          {approval.guardian.rationale}
        </div>
      )}

      {errorText !== null && (
        <div role="alert" className="text-[11px] text-destructive">
          {errorText}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        <Button type="button" size="xs" disabled={disabled} onClick={() => submit("allow_once")}>
          {t("permissions.approval.allowOnce")}
        </Button>
        {!isCritical && (
          <Button
            type="button"
            size="xs"
            variant="secondary"
            disabled={disabled}
            onClick={() => submit("allow_session")}
          >
            {t("permissions.approval.allowSession")}
          </Button>
        )}
        {approval.canAlwaysAllow && !isCritical && (
          <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={() => submit("allow_always")}>
            {approval.suggestedPrefix !== undefined
              ? t("permissions.approval.allowAlways", { prefix: approval.suggestedPrefix.join(" ") })
              : t("permissions.approval.allowAlwaysPath")}
          </Button>
        )}
        <div className="ml-auto flex min-w-44 flex-1 items-center gap-1.5 sm:max-w-72">
          <input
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
            className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
          <Button type="button" size="xs" variant="destructive" disabled={disabled} onClick={() => submit("deny")}>
            {t("permissions.approval.deny")}
          </Button>
        </div>
      </div>
    </section>
  );
}

function ClarificationCard({
  clarification,
  connected,
  t,
  onRespond,
}: {
  clarification: PendingClarification;
  connected: boolean;
  t: PromptBarProps["t"];
  onRespond: PromptBarInjected["onRespondClarification"];
}) {
  const [selectedByQ, setSelectedByQ] = useState<Record<string, string[]>>({});
  const [customByQ, setCustomByQ] = useState<Record<string, string>>({});
  const [skippedByQ, setSkippedByQ] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const disabled = !connected || busy;

  const toggleChoice = (questionId: string, value: string, multiple: boolean): void => {
    setSkippedByQ((prev) => (prev[questionId] ? { ...prev, [questionId]: false } : prev));
    setSelectedByQ((prev) => {
      const cur = prev[questionId] ?? [];
      if (!multiple) return { ...prev, [questionId]: [value] };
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
    <section
      aria-label={t("permissions.clarification.title")}
      className="flex flex-col gap-2 rounded-lg border border-primary/30 bg-card px-3 py-2.5 text-xs shadow-xs"
    >
      <div className="flex items-center gap-2">
        <HelpCircle className="size-4 shrink-0 text-primary" />
        <span className="font-medium text-foreground">{t("permissions.clarification.title")}</span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={disabled}
          onClick={handleSkipAll}
          className="ml-auto h-6 text-[11px] text-muted-foreground"
        >
          {t("permissions.clarification.skipAll")}
        </Button>
      </div>

      {errorText !== null && (
        <div role="alert" className="text-[11px] text-destructive">
          {errorText}
        </div>
      )}

      <Questionnaire items={items} shortcuts="numbers" onSubmit={handleSubmit}>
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
              <QuestionnaireTitle>{q.title}</QuestionnaireTitle>
              {q.description !== undefined && <QuestionnaireDescription>{q.description}</QuestionnaireDescription>}
              {hasOptions && q.options !== undefined && (
                <QuestionnaireChoices>
                  {q.options.map((opt) => (
                    <QuestionnaireChoice
                      key={opt.value}
                      value={opt.value}
                      disabled={disabled}
                      checked={selected.includes(opt.value)}
                      onChange={() => toggleChoice(q.id, opt.value, multiple)}
                    >
                      <QuestionnaireChoiceInput />
                      <QuestionnaireChoiceLabel>
                        <span>{opt.label}</span>
                        {opt.description !== undefined && (
                          <span className="ml-1.5 text-[11px] text-muted-foreground">{opt.description}</span>
                        )}
                      </QuestionnaireChoiceLabel>
                      <QuestionnaireChoiceShortcut />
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
                    setSkippedByQ((prev) => (prev[q.id] ? { ...prev, [q.id]: false } : prev));
                    setCustomByQ((prev) => ({ ...prev, [q.id]: nextVal }));
                  }}
                  onKeyDown={(e) => {
                    if (isImeEvent(e)) e.stopPropagation();
                  }}
                  placeholder={t("permissions.clarification.customPlaceholder")}
                />
              )}
              <QuestionnaireError>
                {q.required === true
                  ? t("permissions.clarification.errorRequired")
                  : t("permissions.clarification.errorOptional")}
              </QuestionnaireError>
            </QuestionnaireItem>
          );
        })}

        <div className="flex items-center justify-end gap-1.5 pt-1">
          <QuestionnairePrevious disabled={disabled}>{t("permissions.clarification.previous")}</QuestionnairePrevious>
          <QuestionnaireSkip disabled={disabled}>{t("permissions.clarification.skip")}</QuestionnaireSkip>
          <QuestionnaireNext disabled={disabled}>{t("permissions.clarification.next")}</QuestionnaireNext>
          <QuestionnaireSubmit disabled={disabled}>{t("permissions.clarification.submit")}</QuestionnaireSubmit>
        </div>
      </Questionnaire>
    </section>
  );
}

/** Renders the active pending Approval or Clarification bar above the composer for the current session. */
export function PromptBar({
  target,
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

  if (activeApproval === undefined && activeClarification === undefined) return null;

  return (
    <div className="flex flex-col gap-2">
      {activeApproval !== undefined && (
        <ApprovalCard
          key={activeApproval.id}
          approval={activeApproval}
          remainingCount={Math.max(0, approvals.length - 1)}
          connected={connected}
          t={t}
          onRespond={onRespondApproval}
        />
      )}
      {activeApproval === undefined && activeClarification !== undefined && (
        <ClarificationCard
          key={activeClarification.id}
          clarification={activeClarification}
          connected={connected}
          t={t}
          onRespond={onRespondClarification}
        />
      )}
    </div>
  );
}
