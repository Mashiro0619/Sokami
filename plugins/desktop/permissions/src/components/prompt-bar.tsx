// Bottom-docked Approval Bar and Clarification Bar registered into `composer.notice`.
// ApprovalCard uses the official shadcn AI Elements `Confirmation` composition verbatim (`Item` variant="outline"
// + `Button` size="sm"), keeping secondary options (`allow_session`, `allow_always`, deny reason) inside a quiet
// trailing `DropdownMenu` and expanding a flat `CodeBlock` only for multiline, long, critical, external, or unsafe-char payloads.

import { type ApprovalId, type ClarificationId, PromptTextLimits } from "@sokami/contracts";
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@sokami/ui-desktop/components/dropdown-menu";
import { Input } from "@sokami/ui-desktop/components/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemFooter,
  ItemMedia,
  ItemTitle,
} from "@sokami/ui-desktop/components/item";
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
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { CircleAlert, Ellipsis, FilePenLine, HelpCircle, ShieldAlert, ShieldCheck, Terminal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { localizeApprovalReason, localizeDangerousReason } from "../approval-text.ts";
import type { PermissionsStore } from "../store.ts";

export interface PromptBarInjected {
  sources: {
    connection: Source<ConnectionState>;
  };
  onRetryPending(): void;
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

const MAX_INLINE_TARGET_CHARS = 160;

/** Returns true if `value` contains C0/C1 control characters or Unicode BiDi override/isolate marks. */
function hasUnsafeInlineChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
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
  const [reasonOpen, setReasonOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [armedChoice, setArmedChoice] = useState<string | null>(null);
  const criticalArmed = armedChoice === "allow_once";
  const [errorText, setErrorText] = useState<string | null>(null);
  const busyRef = useRef(false);
  const reasonInputRef = useRef<HTMLInputElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const focusReasonOnCloseRef = useRef(false);

  const disabled = !connected || busy;
  const busySlow = useLasting(busy);

  // Reset 2-step critical confirmation when switching to another queued approval or disconnecting.
  // biome-ignore lint/correctness/useExhaustiveDependencies: approval.id resets arm state when queue advances.
  useEffect(() => {
    setArmedChoice(null);
  }, [approval.id, connected]);

  const handleMenuOpenChangeComplete = (open: boolean): void => {
    if (!open && focusReasonOnCloseRef.current) {
      focusReasonOnCloseRef.current = false;
      reasonInputRef.current?.focus();
    }
  };

  const submit = (decision: ApprovalDecision, choiceId?: string): void => {
    if (busyRef.current || !connected) return;
    busyRef.current = true;
    setBusy(true);
    setArmedChoice(null);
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
        setReasonOpen(false);
        onResolved();
      })
      .catch(() => {
        setErrorText(t("permissions.approval.submitFailed"));
      })
      .finally(() => {
        busyRef.current = false;
        setBusy(false);
      });
  };

  const submitExternalChoice = (choice: ExternalApprovalChoice): void => {
    const decision: ApprovalDecision =
      choice.kind === "reject" ? "deny" : choice.kind === "allow_always" ? "allow_always" : "allow_once";
    if (approval.riskLevel === "critical" && choice.kind !== "reject" && armedChoice !== choice.id) {
      setArmedChoice(choice.id);
      return;
    }
    submit(decision, choice.id);
  };

  const externalChoices = approval.choices !== undefined && approval.choices.length > 0 ? approval.choices : null;
  const isCritical = approval.riskLevel === "critical";
  const localizedReason =
    externalChoices !== null ? approval.reason : localizeApprovalReason(approval.reason, t, approval.riskLevel);
  const localizedDanger =
    approval.dangerousReason === undefined
      ? undefined
      : externalChoices !== null
        ? approval.dangerousReason
        : localizeDangerousReason(approval.dangerousReason, t);
  const isShell = approval.toolName === "shell";
  const isFileTool = approval.toolName === "write" || approval.toolName === "edit";
  const targetPreview =
    approval.command !== undefined
      ? approval.command
      : approval.paths !== undefined && approval.paths.length > 0
        ? approval.paths.join("\n")
        : approval.summary;
  const isCleanInlineTarget =
    targetPreview.length > 0 &&
    targetPreview.length <= MAX_INLINE_TARGET_CHARS &&
    !hasUnsafeInlineChars(targetPreview) &&
    targetPreview === targetPreview.trim().replace(/ +/g, " ");
  const hasMultiplePaths = !isShell && approval.paths !== undefined && approval.paths.length > 1;
  const isExternal = externalChoices !== null || approval.externalAgentName !== undefined;
  const showTargetPaths = approval.command !== undefined && (approval.paths?.length ?? 0) > 0;
  const showCodePreview = !isCleanInlineTarget || isCritical || isExternal || hasMultiplePaths || showTargetPaths;
  const headline =
    approval.externalAgentName !== undefined
      ? t("permissions.approval.externalTitle", { agent: approval.externalAgentName })
      : isShell && !showCodePreview
        ? t("permissions.approval.runCommand", { command: targetPreview })
        : isShell
          ? t("permissions.approval.runShell")
          : t("permissions.approval.allowTool", { tool: approval.toolName });
  const showInlineTargetInDesc = !isShell && !showCodePreview && targetPreview !== approval.toolName;

  const regionTitle =
    approval.externalAgentName !== undefined
      ? t("permissions.approval.externalTitle", { agent: approval.externalAgentName })
      : t("permissions.approval.title");

  const alwaysAllowLabel =
    approval.suggestedPrefix !== undefined
      ? t("permissions.approval.allowAlways", { prefix: approval.suggestedPrefix.join(" ") })
      : approval.domain !== undefined && approval.domain !== ""
        ? t("permissions.approval.allowAlwaysDomain", { domain: approval.domain })
        : approval.mcpServer !== undefined && approval.mcpServer !== ""
          ? t("permissions.approval.allowAlwaysMcp", { server: approval.mcpServer })
          : approval.paths !== undefined && approval.paths.length > 0
            ? t("permissions.approval.allowAlwaysPath")
            : t("permissions.approval.allowAlwaysTool");

  const hasPreviewContent =
    showCodePreview || approval.guardian !== undefined || !!approval.domain || !!approval.mcpServer;
  const hasFooterContent = errorText !== null || reasonOpen;

  const leadingIcon = isCritical ? (
    <ShieldAlert className="text-destructive" aria-hidden="true" />
  ) : isShell ? (
    <Terminal aria-hidden="true" />
  ) : isFileTool ? (
    <FilePenLine aria-hidden="true" />
  ) : (
    <ShieldCheck aria-hidden="true" />
  );

  return (
    <Item
      variant="default"
      size="sm"
      role="region"
      aria-label={regionTitle}
      data-slot="approval-confirmation"
      className={cn(
        "gap-x-3 gap-y-2.5 rounded-2xl bg-card px-3.5 py-2.5 shadow-sm ring-1 ring-foreground/8 dark:ring-foreground/10",
        isCritical && "bg-destructive/[0.04] ring-destructive/35",
      )}
    >
      <ItemMedia variant="icon">{leadingIcon}</ItemMedia>

      <ItemContent className="min-w-44 gap-0.5">
        <ItemTitle className="line-clamp-none w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-normal [display:flex]">
          <span className="min-w-0 wrap-anywhere">{headline}</span>
          {isCritical && <Badge variant="destructive">{t("permissions.approval.criticalRisk")}</Badge>}
          {remainingCount > 0 && (
            <span className="text-xs font-normal text-muted-foreground tabular-nums">
              {t("permissions.approval.queueCount", { count: remainingCount })}
            </span>
          )}
        </ItemTitle>
        <ItemDescription className="line-clamp-none text-xs leading-normal wrap-anywhere whitespace-pre-wrap">
          {showInlineTargetInDesc ? (
            <>
              <span className="font-mono text-foreground/85 wrap-anywhere">{targetPreview}</span>
              {" · "}
              {localizedReason}
            </>
          ) : (
            localizedReason
          )}
        </ItemDescription>
        {localizedDanger !== undefined && (
          <p className="text-xs leading-normal text-destructive wrap-anywhere whitespace-pre-wrap dark:text-destructive/90">
            {localizedDanger}
          </p>
        )}
      </ItemContent>

      {/* Show full command/path preview & guardian rationale BEFORE action buttons so users inspect before approving. */}
      {hasPreviewContent && (
        <div className="flex w-full flex-col gap-2 text-xs">
          {isExternal && approval.summary !== targetPreview && approval.summary !== localizedReason && (
            <p className="wrap-anywhere whitespace-pre-wrap">{approval.summary}</p>
          )}
          {showCodePreview && (
            <CodeBlock
              size="sm"
              variant={isCritical ? "destructive" : "default"}
              className={cn(!isCritical && "bg-muted/50 ring-0")}
            >
              <CodeBlockContent
                wrap
                dir="ltr"
                className="max-h-28 group-data-[size=sm]/code-block:py-2 whitespace-break-spaces [tab-size:4]"
              >
                {targetPreview}
              </CodeBlockContent>
            </CodeBlock>
          )}

          {showTargetPaths && (
            <ul
              dir="ltr"
              className="max-h-28 list-disc overflow-auto pl-4 font-mono text-muted-foreground wrap-anywhere whitespace-break-spaces"
            >
              {approval.paths?.map((path, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: immutable approval targets can contain identical paths.
                <li key={`${index}:${path}`}>{path}</li>
              ))}
            </ul>
          )}
          {approval.domain && (
            <p className="wrap-anywhere whitespace-pre-wrap">
              {t("permissions.approval.domain", { domain: approval.domain })}
            </p>
          )}
          {approval.mcpServer && (
            <p className="wrap-anywhere whitespace-pre-wrap">
              {t("permissions.approval.mcp", { server: approval.mcpServer })}
            </p>
          )}
          {approval.guardian !== undefined && (
            <p className="rounded-xl bg-muted/50 px-3 py-1.5 text-xs text-muted-foreground wrap-anywhere whitespace-pre-wrap">
              <span className="text-foreground">{t("permissions.approval.guardianNote")}</span>
              {approval.guardian.rationale}
            </p>
          )}
        </div>
      )}

      <ItemActions className="ml-auto max-w-full flex-wrap justify-end gap-2">
        {busySlow ? <Spinner className="size-3.5 text-muted-foreground" /> : null}
        {externalChoices !== null ? (
          externalChoices.map((choice) => {
            const confirm = isCritical && choice.kind !== "reject" && armedChoice === choice.id;
            return (
              <Button
                key={choice.id}
                type="button"
                size="sm"
                className="h-auto min-h-7 max-w-full py-1 wrap-anywhere whitespace-normal"
                variant={
                  choice.kind === "reject"
                    ? isCritical
                      ? "default"
                      : "secondary"
                    : isCritical
                      ? confirm
                        ? "destructive-solid"
                        : "destructive"
                      : choice.kind === "allow_always"
                        ? "secondary"
                        : "default"
                }
                disabled={disabled}
                onClick={() => submitExternalChoice(choice)}
              >
                {confirm ? `${t("permissions.approval.confirmCriticalAllow")} · ${choice.label}` : choice.label}
              </Button>
            );
          })
        ) : (
          <>
            <Button
              type="button"
              size="sm"
              variant={isCritical ? (criticalArmed ? "secondary" : "default") : "secondary"}
              disabled={disabled}
              onClick={() => submit("deny")}
            >
              {t("permissions.approval.deny")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={isCritical ? (criticalArmed ? "destructive-solid" : "destructive") : "default"}
              disabled={disabled}
              onClick={() => {
                if (isCritical && !criticalArmed) {
                  setArmedChoice("allow_once");
                  return;
                }
                submit("allow_once");
              }}
            >
              {isCritical
                ? criticalArmed
                  ? t("permissions.approval.confirmCriticalAllow")
                  : t("permissions.approval.allowOnce")
                : t("permissions.approval.approve")}
            </Button>
            <DropdownMenu onOpenChangeComplete={handleMenuOpenChangeComplete}>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <DropdownMenuTrigger
                      render={
                        <Button
                          ref={moreTriggerRef}
                          type="button"
                          size="icon-sm"
                          variant={reasonOpen ? "secondary" : "ghost"}
                          aria-label={t("permissions.approval.moreActions")}
                          disabled={disabled}
                          className="text-muted-foreground hover:text-foreground"
                        />
                      }
                    />
                  }
                >
                  <Ellipsis aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent side="top">{t("permissions.approval.moreActions")}</TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="end" side="top" className="max-w-80 min-w-44">
                {(approval.canAllowSession || approval.canAlwaysAllow) && (
                  <>
                    {approval.canAllowSession && (
                      <DropdownMenuItem onClick={() => submit("allow_session")}>
                        {t("permissions.approval.allowSession")}
                      </DropdownMenuItem>
                    )}
                    {approval.canAlwaysAllow && (
                      <DropdownMenuItem
                        className="text-xs wrap-anywhere whitespace-normal"
                        onClick={() => submit("allow_always")}
                      >
                        {alwaysAllowLabel}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                  </>
                )}
                <DropdownMenuItem
                  onClick={() => {
                    setReasonOpen((prev) => {
                      const next = !prev;
                      if (next) focusReasonOnCloseRef.current = true;
                      else setDenyReason("");
                      return next;
                    });
                  }}
                >
                  {t("permissions.approval.denyWithReason")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </ItemActions>

      {hasFooterContent && (
        <ItemFooter className="flex-col items-stretch gap-2 text-xs">
          {errorText !== null && (
            <Alert variant="destructive">
              <CircleAlert aria-hidden="true" />
              <AlertDescription className="text-xs">{errorText}</AlertDescription>
            </Alert>
          )}

          {reasonOpen && externalChoices === null && (
            <div className="flex items-center gap-2">
              <Input
                ref={reasonInputRef}
                type="text"
                aria-label={t("permissions.approval.denyInputLabel")}
                maxLength={PromptTextLimits.denial}
                value={denyReason}
                disabled={disabled}
                placeholder={t("permissions.approval.denyPlaceholder")}
                onChange={(e) => setDenyReason(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeEvent(e)) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    submit("deny");
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setDenyReason("");
                    setReasonOpen(false);
                    queueMicrotask(() => moreTriggerRef.current?.focus());
                  }
                }}
                className="h-7 min-w-0 flex-1 px-3 text-xs"
              />
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                {denyReason.length}/{PromptTextLimits.denial}
              </span>
              <Button
                type="button"
                size="sm"
                variant={isCritical ? "default" : "destructive"}
                disabled={disabled}
                onClick={() => submit("deny")}
              >
                {t("permissions.approval.submitDeny")}
              </Button>
            </div>
          )}
        </ItemFooter>
      )}
    </Item>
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
    <Card
      size="sm"
      role="region"
      aria-label={t("permissions.clarification.title")}
      className="rounded-2xl border-0 shadow-sm ring-1 ring-foreground/8 dark:ring-foreground/10"
    >
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm font-normal">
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

          <div className="max-h-72 overflow-y-auto scroll-fade-y pr-1">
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
                  <QuestionnaireTitle className="text-sm font-normal [&:not(:has(~[data-slot=questionnaire-description]))]:mb-0">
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
                    <>
                      <QuestionnaireInput
                        aria-label={q.title}
                        maxLength={PromptTextLimits.clarification}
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
                      <span className="text-right text-xs text-muted-foreground tabular-nums">
                        {(customByQ[q.id] ?? "").length}/{PromptTextLimits.clarification}
                      </span>
                    </>
                  )}
                  <QuestionnaireError className="mt-0 text-xs">
                    {q.required === true
                      ? t("permissions.clarification.errorRequired")
                      : t("permissions.clarification.errorOptional")}
                  </QuestionnaireError>
                </QuestionnaireItem>
              );
            })}
          </div>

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
  onRetryPending,
}: PromptBarProps) {
  const connected = useConnection((c) => c.state === "connected");
  const sessionId = target.kind === "session" ? target.sessionId : null;
  // Subscribe to stable store arrays (NEVER allocate `.filter(...)` inside `useSyncExternalStore` selector!).
  const pendingFailed = usePermState((s) => s.pendingFailed);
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
        }: ${activeApproval.toolName}`
      : activeClarification !== undefined
        ? t("permissions.clarification.title")
        : "";

  return (
    <>
      {pendingFailed && (
        <Button type="button" variant="outline" size="sm" disabled={!connected} onClick={onRetryPending}>
          {t("permissions.pending.retry")}
        </Button>
      )}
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
