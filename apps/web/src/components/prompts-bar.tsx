import { type ApprovalId, type ClarificationId, PromptTextLimits } from "@sokami/contracts";
import type {
  ApprovalDecision,
  ClarificationAnswer,
  PendingApproval,
  PendingClarification,
  PendingPlan,
  PlanDecision,
} from "@sokami/host-permissions/protocol";
import { Check, FileCheck2, HelpCircle, ShieldAlert, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { WebMessageKey } from "../i18n.ts";
import { localizeWebApprovalReason, localizeWebDangerousReason } from "../lib/approval-text.ts";
import { MarkdownView } from "./markdown-view.tsx";

interface PromptsBarProps {
  readonly connected: boolean;
  readonly approvals: readonly PendingApproval[];
  readonly clarifications: readonly PendingClarification[];
  readonly plans: readonly PendingPlan[];
  readonly planMode: string | null;
  readonly t: (key: WebMessageKey, params?: Record<string, string | number>) => string;
  readonly onRespondApproval: (approvalId: ApprovalId, decision: ApprovalDecision, choiceId?: string) => Promise<void>;
  readonly onRespondClarification: (
    clarificationId: ClarificationId,
    answers: ClarificationAnswer[],
    skippedAll?: boolean,
  ) => Promise<void>;
  readonly onRespondPlan: (planId: ApprovalId, decision: PlanDecision, feedback?: string) => Promise<void>;
}

const RISK_STYLE: Record<PendingApproval["riskLevel"], string> = {
  low: "bg-ok-bg text-ok border-ok/30",
  medium: "bg-warn-bg text-warn border-warn/30",
  high: "bg-danger-bg text-danger border-danger/30",
  critical: "bg-danger-bg text-danger border-danger/50 font-semibold",
};

const RISK_KEY: Record<PendingApproval["riskLevel"], WebMessageKey> = {
  low: "approval.risk.low",
  medium: "approval.risk.medium",
  high: "approval.risk.high",
  critical: "approval.risk.critical",
};

function ClarificationCard({
  item,
  connected,
  t,
  onSubmit,
}: {
  readonly item: PendingClarification;
  readonly connected: boolean;
  readonly t: (key: WebMessageKey, params?: Record<string, string | number>) => string;
  readonly onSubmit: (answers: ClarificationAnswer[], skippedAll?: boolean) => Promise<void>;
}) {
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const toggle = (qId: string, val: string, multiple: boolean): void => {
    setError(null);
    setSelected((prev) => {
      const cur = prev[qId] ?? [];
      if (!multiple) return { ...prev, [qId]: [val] };
      return { ...prev, [qId]: cur.includes(val) ? cur.filter((x) => x !== val) : [...cur, val] };
    });
  };

  const send = async (skippedAll = false): Promise<void> => {
    if (busyRef.current || !connected) return;
    setError(null);
    if (!skippedAll) {
      const missingRequired = item.questions.some((q) => {
        if (q.required !== true) return false;
        const sel = selected[q.id] ?? [];
        const text = (custom[q.id] ?? "").trim();
        return sel.length === 0 && text.length === 0;
      });
      if (missingRequired) {
        setError(t("clarify.requiredHint"));
        return;
      }
    }
    busyRef.current = true;
    setBusy(true);
    try {
      const answers: ClarificationAnswer[] = item.questions.map((q) => {
        const text = (custom[q.id] ?? "").trim();
        const sel = selected[q.id] ?? [];
        const isEmpty = sel.length === 0 && text.length === 0;
        if (skippedAll || isEmpty) {
          return { questionId: q.id, selected: [], skipped: true };
        }
        return {
          questionId: q.id,
          selected: sel,
          ...(text.length > 0 ? { customText: text } : {}),
        };
      });
      await onSubmit(answers, skippedAll);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="rounded-2xl bg-surface p-3.5 text-xs shadow-sm ring-1 ring-border">
      <div className="mb-2 flex items-center gap-2 text-fg">
        <HelpCircle className="size-4 text-warn" aria-hidden="true" />
        <span>{t("clarify.badge")}</span>
      </div>
      <div className="flex max-h-64 flex-col gap-3 overflow-y-auto pr-0.5">
        {item.questions.map((q) => {
          const picked = selected[q.id] ?? [];
          return (
            <fieldset key={q.id} disabled={busy || !connected} className="flex min-w-0 flex-col gap-1.5">
              <legend className="mb-1 break-words text-sm font-medium text-fg">
                {q.title}
                {q.required ? <span className="ml-1 text-danger">*</span> : null}
                {q.options?.length ? (
                  <span className="ml-1.5 text-xs font-normal text-muted">
                    {t(q.multiple ? "clarify.chooseMultiple" : "clarify.chooseOne")}
                  </span>
                ) : null}
              </legend>
              {q.description ? <p className="break-words text-muted">{q.description}</p> : null}
              {q.options && q.options.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {q.options.map((opt) => {
                    const active = picked.includes(opt.value);
                    return (
                      <label
                        key={opt.value}
                        className={`flex min-h-10 min-w-0 max-w-full cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-sm transition-colors has-[:disabled]:opacity-50 ${active ? "border-accent bg-accent-muted text-fg" : "border-border bg-bg text-fg hover:border-muted"}`}
                      >
                        <input
                          type={q.multiple ? "checkbox" : "radio"}
                          name={`${item.id}:${q.id}`}
                          value={opt.value}
                          className="size-4 shrink-0 accent-accent"
                          checked={active}
                          onChange={() => toggle(q.id, opt.value, q.multiple === true)}
                        />
                        <span className="min-w-0 break-words">
                          {opt.label}
                          {opt.description ? (
                            <span className="mt-0.5 block text-xs text-muted">{opt.description}</span>
                          ) : null}
                        </span>
                      </label>
                    );
                  })}
                  {!q.multiple && picked.length > 0 ? (
                    <button
                      type="button"
                      className="min-h-10 px-2 text-muted underline hover:text-fg"
                      onClick={() => setSelected((prev) => ({ ...prev, [q.id]: [] }))}
                    >
                      {t("clarify.clearChoice")}
                    </button>
                  ) : null}
                </div>
              ) : null}
              {q.allowCustom !== false || !q.options || q.options.length === 0 ? (
                <>
                  <input
                    maxLength={PromptTextLimits.clarification}
                    type="text"
                    aria-label={q.title}
                    disabled={busy || !connected}
                    value={custom[q.id] ?? ""}
                    onChange={(e) => {
                      setError(null);
                      setCustom((prev) => ({ ...prev, [q.id]: e.target.value }));
                    }}
                    placeholder={t("clarify.customPlaceholder")}
                    className="rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs text-fg outline-none focus:border-accent disabled:opacity-50"
                  />
                  <span className="text-right text-[11px] text-muted tabular-nums">
                    {(custom[q.id] ?? "").length}/{PromptTextLimits.clarification}
                  </span>
                </>
              ) : null}
            </fieldset>
          );
        })}
      </div>
      {error !== null ? (
        <p role="alert" className="mt-2 break-words text-[11px] text-danger">
          {error}
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          disabled={busy || !connected}
          onClick={() => void send(true)}
          className="rounded-full bg-surface-2 px-3 py-1 text-muted transition hover:text-fg disabled:opacity-50"
        >
          {t("clarify.skip")}
        </button>
        <button
          type="button"
          disabled={busy || !connected}
          onClick={() => void send(false)}
          className="rounded-full bg-accent px-3.5 py-1 text-accent-fg transition hover:opacity-90 disabled:opacity-50"
        >
          {t("clarify.submit")}
        </button>
      </div>
    </div>
  );
}

function PlanCard({
  plan,
  planMode,
  connected,
  t,
  onRespond,
}: {
  readonly plan: PendingPlan;
  readonly planMode: string | null;
  readonly connected: boolean;
  readonly t: (key: WebMessageKey, params?: Record<string, string | number>) => string;
  readonly onRespond: (decision: PlanDecision, feedback?: string) => Promise<void>;
}) {
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const act = async (decision: PlanDecision): Promise<void> => {
    if (busyRef.current || !connected) return;
    setError(null);
    const fb = feedback.trim();
    if (decision === "revise" && fb.length === 0) {
      setError(t("plan.feedbackRequired"));
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      // Only attach revision feedback when revising (never on approval).
      await onRespond(decision, decision === "revise" ? fb : undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="rounded-2xl bg-surface p-3.5 text-xs shadow-sm ring-1 ring-border">
      <div className="mb-2 flex min-w-0 items-center gap-2 text-fg">
        <FileCheck2 className="size-4 shrink-0 text-ok" aria-hidden="true" />
        <span className="truncate">
          {t("plan.badge")} · {plan.title}
        </span>
      </div>
      <div className="max-h-48 overflow-y-auto rounded-xl border border-border bg-bg p-2.5">
        <MarkdownView content={plan.markdown} copyLabel={t("chat.copy")} copiedLabel={t("chat.copied")} t={t} />
      </div>
      <p className="mt-1.5 text-xs text-muted">
        {planMode ? t("plan.executeMode", { mode: planMode }) : t("plan.unavailable")}
      </p>
      <input
        type="text"
        aria-label={t("plan.feedbackPlaceholder")}
        disabled={busy || !connected}
        maxLength={PromptTextLimits.plan}
        value={feedback}
        onChange={(e) => {
          setError(null);
          setFeedback(e.target.value);
        }}
        placeholder={t("plan.feedbackPlaceholder")}
        className="mt-2.5 w-full rounded-xl border border-border bg-bg px-3 py-1.5 text-xs text-fg outline-none focus:border-accent disabled:opacity-50"
      />
      <div className="text-right text-[11px] text-muted tabular-nums">
        {feedback.length}/{PromptTextLimits.plan}
      </div>
      {error !== null ? (
        <p role="alert" className="mt-1.5 break-words text-[11px] text-danger">
          {error}
        </p>
      ) : null}
      <div className="mt-2.5 flex flex-wrap items-center justify-end gap-1.5">
        <button
          type="button"
          disabled={busy || !connected}
          onClick={() => void act("revise")}
          className="rounded-md border border-border px-2.5 py-1 text-fg hover:bg-surface-2 disabled:opacity-50"
        >
          {t("plan.revise")}
        </button>
        <button
          type="button"
          disabled={busy || !connected || !planMode}
          onClick={() => void act("execute_clear_context")}
          className="rounded-md border border-border px-2.5 py-1 text-fg hover:bg-surface-2 disabled:opacity-50"
        >
          {t("plan.approveClear")}
        </button>
        <button
          type="button"
          disabled={busy || !connected || !planMode}
          onClick={() => void act("execute_keep_context")}
          className="rounded-md bg-accent px-3 py-1 font-medium text-accent-fg hover:opacity-90 disabled:opacity-50"
        >
          {t("plan.approveKeep")}
        </button>
      </div>
    </div>
  );
}

export function PromptsBar({
  connected,
  approvals,
  clarifications,
  plans,
  planMode,
  t,
  onRespondApproval,
  onRespondClarification,
  onRespondPlan,
}: PromptsBarProps) {
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [armedIds, setArmedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [errorsById, setErrorsById] = useState<Readonly<Record<string, string>>>({});
  const busyRef = useRef<Set<string>>(new Set());

  // Always disarm critical confirmation states when the socket disconnects.
  useEffect(() => {
    if (!connected) {
      setArmedIds((prev) => (prev.size === 0 ? prev : new Set()));
    }
  }, [connected]);

  // Prune stale armed keys and per-card errors once approvals resolve or disappear.
  useEffect(() => {
    const activeIds = new Set<string>(approvals.map((a) => a.id));
    setArmedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const key of prev) {
        const baseId = key.includes(":") ? key.slice(0, key.indexOf(":")) : key;
        if (activeIds.has(baseId)) {
          next.add(key);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setErrorsById((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => activeIds.has(k))) return prev;
      const next: Record<string, string> = {};
      for (const k of keys) {
        if (activeIds.has(k) && prev[k] !== undefined) next[k] = prev[k];
      }
      return next;
    });
  }, [approvals]);

  if (approvals.length === 0 && clarifications.length === 0 && plans.length === 0) return null;

  return (
    <div className="sw-prompts mx-auto flex max-h-[48dvh] w-full max-w-3xl shrink-0 flex-col gap-2 overflow-y-auto px-3 py-2 sm:px-4">
      {approvals.map((item) => {
        const busy = busyIds.has(item.id);
        const cardError = errorsById[item.id];
        const respond = async (decision: ApprovalDecision, choiceId?: string): Promise<void> => {
          if (busyRef.current.has(item.id) || !connected) return;
          busyRef.current.add(item.id);
          setBusyIds(new Set(busyRef.current));
          setErrorsById((prev) => {
            if (!Object.hasOwn(prev, item.id)) return prev;
            const { [item.id]: _drop, ...rest } = prev;
            return rest;
          });
          try {
            await onRespondApproval(item.id, decision, choiceId);
          } catch (err) {
            setErrorsById((prev) => ({ ...prev, [item.id]: err instanceof Error ? err.message : String(err) }));
          } finally {
            busyRef.current.delete(item.id);
            setBusyIds(new Set(busyRef.current));
          }
        };
        const isCritical = item.riskLevel === "critical";
        const isArmed = armedIds.has(item.id);
        const remoteChoices =
          item.choices !== undefined ? item.choices.filter((ch) => ch.kind !== "allow_always") : undefined;
        const isExternal = item.choices !== undefined && item.choices.length > 0;
        const localizedDanger =
          item.dangerousReason === undefined
            ? undefined
            : isExternal
              ? item.dangerousReason
              : localizeWebDangerousReason(item.dangerousReason, t);
        const localizedReason = isExternal ? item.reason : localizeWebApprovalReason(item.reason, t, item.riskLevel);
        return (
          <div
            key={item.id}
            data-pending-approval={item.id}
            className={`rounded-2xl bg-surface p-3.5 text-xs shadow-sm ring-1 ${
              isCritical ? "ring-danger/50" : "ring-warn/35"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-fg">
                <ShieldAlert
                  className={`size-4 shrink-0 ${isCritical ? "text-danger" : "text-warn"}`}
                  aria-hidden="true"
                />
                <span className="shrink-0">{t("approval.badge")}</span>
                <span className="max-w-full truncate rounded-md bg-surface-2 px-1.5 py-0.5 font-mono text-[11px]">
                  {item.toolName}
                </span>
                {item.externalAgentName ? (
                  <span className="max-w-full truncate rounded-md bg-surface-2 px-1.5 py-0.5 text-[11px] text-muted">
                    {item.externalAgentName}
                  </span>
                ) : null}
              </div>
              <span className={`rounded-full border px-2 py-0.5 text-[11px] ${RISK_STYLE[item.riskLevel]}`}>
                {t(RISK_KEY[item.riskLevel])}
              </span>
            </div>
            <p className="mt-1.5 wrap-anywhere whitespace-pre-wrap text-fg">{item.summary}</p>
            {localizedDanger ? (
              <p className="mt-1 wrap-anywhere whitespace-pre-wrap rounded border border-danger/30 bg-danger-bg px-2 py-1 text-[11px] text-danger">
                {t("approval.dangerLabel", { reason: localizedDanger })}
              </p>
            ) : null}
            {item.command ? (
              <div
                dir="ltr"
                className="mt-1.5 max-h-32 overflow-auto rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-[11px] text-fg wrap-anywhere whitespace-break-spaces [tab-size:4]"
              >
                {item.command}
              </div>
            ) : null}
            {item.paths && item.paths.length > 0 ? (
              <ul
                dir="ltr"
                className="mt-1 max-h-32 list-disc overflow-auto pl-4 font-mono text-[11px] text-muted wrap-anywhere whitespace-break-spaces"
              >
                {item.paths.map((path, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: immutable approval targets can contain identical paths.
                  <li key={`${index}:${path}`}>{path}</li>
                ))}
              </ul>
            ) : null}
            {item.domain ? (
              <div className="mt-1 break-all font-mono text-[11px] text-muted">
                {t("approval.domainLabel", { domain: item.domain })}
              </div>
            ) : null}
            {item.mcpServer ? (
              <div className="mt-1 break-all font-mono text-[11px] text-muted">
                {t("approval.mcpLabel", { server: item.mcpServer })}
              </div>
            ) : null}
            <p className="mt-1 wrap-anywhere whitespace-pre-wrap text-muted">{localizedReason}</p>
            {item.guardian ? (
              <p className="mt-1 wrap-anywhere whitespace-pre-wrap text-[11px] text-muted">
                {t("approval.guardianLabel", { rationale: item.guardian.rationale })}
              </p>
            ) : null}
            {cardError !== undefined ? (
              <p role="alert" className="mt-1.5 break-words text-[11px] text-danger">
                {cardError}
              </p>
            ) : null}

            <div className="mt-3 flex flex-wrap items-center justify-end gap-1.5">
              {isExternal && !remoteChoices?.length ? (
                <p className="text-muted">{t("approval.desktopOnly")}</p>
              ) : remoteChoices && remoteChoices.length > 0 ? (
                (() => {
                  const anyChoiceArmed = remoteChoices.some(
                    (c) => c.kind !== "reject" && armedIds.has(`${item.id}:${c.id}`),
                  );
                  return remoteChoices.map((ch) => {
                    const armKey = `${item.id}:${ch.id}`;
                    const choiceArmed = armedIds.has(armKey);
                    const isReject = ch.kind === "reject";
                    return (
                      <button
                        key={ch.id}
                        type="button"
                        disabled={busy || !connected}
                        onClick={() => {
                          if (isReject) {
                            setArmedIds((prev) => {
                              let changed = false;
                              const next = new Set(prev);
                              for (const key of prev) {
                                if (key === item.id || key.startsWith(`${item.id}:`)) {
                                  next.delete(key);
                                  changed = true;
                                }
                              }
                              return changed ? next : prev;
                            });
                            void respond("deny", ch.id);
                            return;
                          }
                          if (isCritical && !choiceArmed) {
                            // Disarm any sibling armed choice on the same approval card before arming this choice.
                            setArmedIds((prev) => {
                              const next = new Set<string>();
                              for (const key of prev) {
                                if (key !== item.id && !key.startsWith(`${item.id}:`)) {
                                  next.add(key);
                                }
                              }
                              next.add(armKey);
                              return next;
                            });
                            return;
                          }
                          setArmedIds((prev) => {
                            if (!prev.has(armKey)) return prev;
                            const next = new Set(prev);
                            next.delete(armKey);
                            return next;
                          });
                          void respond("allow_once", ch.id);
                        }}
                        className={`max-w-full rounded-full px-3 py-1 wrap-anywhere whitespace-pre-wrap disabled:opacity-50 ${
                          isReject
                            ? isCritical
                              ? anyChoiceArmed
                                ? "bg-surface-2 text-fg hover:opacity-90"
                                : "bg-danger-solid text-white hover:opacity-90"
                              : "bg-danger-bg text-danger hover:opacity-90"
                            : isCritical
                              ? choiceArmed
                                ? "bg-danger-solid text-white hover:opacity-90"
                                : "border border-border text-fg hover:bg-surface-2"
                              : "bg-accent text-accent-fg hover:opacity-90"
                        }`}
                      >
                        {!isReject && isCritical && choiceArmed
                          ? `${t("approval.confirmCriticalAllow")} · ${ch.label}`
                          : ch.label}
                      </button>
                    );
                  });
                })()
              ) : (
                <>
                  <button
                    type="button"
                    disabled={busy || !connected}
                    onClick={() => {
                      setArmedIds((prev) => {
                        if (!prev.has(item.id)) return prev;
                        const next = new Set(prev);
                        next.delete(item.id);
                        return next;
                      });
                      void respond("deny");
                    }}
                    className={`inline-flex items-center gap-1 rounded-full px-3 py-1 disabled:opacity-50 ${
                      isCritical
                        ? isArmed
                          ? "bg-surface-2 text-fg hover:opacity-90"
                          : "bg-danger-solid text-white hover:opacity-90"
                        : "bg-danger-bg text-danger hover:opacity-90"
                    }`}
                  >
                    <X className="size-3" aria-hidden="true" />
                    <span>{t("approval.deny")}</span>
                  </button>
                  {item.canAllowSession ? (
                    <button
                      type="button"
                      disabled={busy || !connected}
                      onClick={() => void respond("allow_session")}
                      className="rounded-full bg-surface-2 px-3 py-1 text-fg transition hover:opacity-90 disabled:opacity-50"
                    >
                      {t("approval.allowSession")}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={busy || !connected}
                    onClick={() => {
                      if (isCritical && !isArmed) {
                        setArmedIds((prev) => new Set(prev).add(item.id));
                        return;
                      }
                      setArmedIds((prev) => {
                        if (!prev.has(item.id)) return prev;
                        const next = new Set(prev);
                        next.delete(item.id);
                        return next;
                      });
                      void respond("allow_once");
                    }}
                    className={`inline-flex items-center gap-1 rounded-full px-3.5 py-1 disabled:opacity-50 ${
                      isCritical
                        ? isArmed
                          ? "bg-danger-solid text-white hover:opacity-90"
                          : "border border-border text-fg hover:bg-surface-2"
                        : "bg-accent text-accent-fg hover:opacity-90"
                    }`}
                  >
                    <Check className="size-3" aria-hidden="true" />
                    <span>{isCritical && isArmed ? t("approval.confirmCriticalAllow") : t("approval.allowOnce")}</span>
                  </button>
                </>
              )}
            </div>
          </div>
        );
      })}

      {clarifications.map((item) => (
        <ClarificationCard
          key={item.id}
          item={item}
          connected={connected}
          t={t}
          onSubmit={(answers, skippedAll) => onRespondClarification(item.id, answers, skippedAll)}
        />
      ))}

      {plans.map((plan) => (
        <PlanCard
          key={plan.id}
          plan={plan}
          planMode={planMode}
          connected={connected}
          t={t}
          onRespond={(decision, feedback) => onRespondPlan(plan.id, decision, feedback)}
        />
      ))}
    </div>
  );
}
