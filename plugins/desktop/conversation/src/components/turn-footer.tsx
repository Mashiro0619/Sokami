// What stands below a turn's items: the status line, "copy", "retry" and "fork from here", the model and time
// taken, and a retry or a fork that failed.

import type { Translate } from "@sokami/desktop-i18n";
import type { AssistantMessageItem } from "@sokami/host-sessions/protocol";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Button } from "@sokami/ui-desktop/components/button";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { GitFork, RotateCw, TriangleAlert } from "lucide-react";
import type { ShownError } from "../errors.ts";
import { inputTokens, type TurnFooter as TurnFooterModel } from "../turn-view.ts";
import { CopyButton } from "./copy-button.tsx";

const REASONING = {
  off: "conversation.reasoning.off",
  minimal: "conversation.reasoning.minimal",
  low: "conversation.reasoning.low",
  medium: "conversation.reasoning.medium",
  high: "conversation.reasoning.high",
  xhigh: "conversation.reasoning.xhigh",
  max: "conversation.reasoning.max",
} as const satisfies Record<AssistantMessageItem["request"]["reasoning"], string>;

/** The model's name as a text button; what the request was made with shows when pointing at it. */
function ModelInfo({ item, t }: { item: AssistantMessageItem; t: Translate }) {
  const { provider, model, reasoning } = item.request;
  const usage = item.usage;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className="min-w-0 cursor-default truncate rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        }
      >
        {model.name}
      </TooltipTrigger>
      <TooltipContent className="flex-col items-start gap-0.5">
        <span>{t("conversation.status.provider", { name: provider.name })}</span>
        <span>
          {model.name === model.modelId
            ? t("conversation.status.model", { name: model.name })
            : t("conversation.status.modelWithId", { name: model.name, modelId: model.modelId })}
        </span>
        <span>{t("conversation.status.reasoning", { level: t(REASONING[reasoning]) })}</span>
        {usage === undefined ? null : (
          <span>{t("conversation.status.usage", { input: inputTokens(usage), output: usage.outputTokens })}</span>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

/** The error of an operation of this turn that failed, with its details when the sentence does not say it all. */
function OperationError({ error, t }: { error: ShownError; t: Translate }) {
  return (
    <div>
      <RowError className="mt-0">{t(error.message)}</RowError>
      {error.details === null ? null : <Details className="mt-1" text={error.details} />}
    </div>
  );
}

export interface TurnFooterProps {
  footer: TurnFooterModel;
  /** The turn is the last of the session: its actions are always there. */
  last: boolean;
  /** The retry of this turn that is under way. */
  retryPending: boolean;
  /** The retry of this turn that failed. */
  retryError: ShownError | null;
  /** The fork at this turn that is under way. */
  forkPending: boolean;
  /** A fork of this session is under way, at this turn or another: no second one is started. */
  forkBusy: boolean;
  /** The fork at this turn that failed. */
  forkError: ShownError | null;
  t: Translate;
  formatDuration(ms: number): string;
  onCopy(): Promise<boolean>;
  onRetry(): void;
  onFork(): void;
}

/** One row that does not wrap: the actions keep their size, the model's name is what gets cut. */
export function TurnFooter({
  footer,
  last,
  retryPending,
  retryError,
  forkPending,
  forkBusy,
  forkError,
  t,
  formatDuration,
  onCopy,
  onRetry,
  onFork,
}: TurnFooterProps) {
  const { line, info } = footer;
  // A request that answers at once shows no progress.
  const retrySlow = useLasting(retryPending);
  const forkSlow = useLasting(forkPending);
  const actions = footer.copy || footer.retry !== "hidden" || footer.fork !== "hidden";
  const retryReasonKey = (code: string) =>
    code === "model.rate_limited"
      ? "conversation.status.retryReason.rateLimited"
      : code === "model.server_error"
        ? "conversation.status.retryReason.serverError"
        : code === "model.network"
          ? "conversation.status.retryReason.network"
          : code === "model.timeout"
            ? "conversation.status.retryReason.timeout"
            : "conversation.status.retryReason.other";
  const text =
    line.kind === "waiting"
      ? line.seconds === null
        ? t("conversation.status.waiting")
        : t("conversation.status.waitingFor", { seconds: line.seconds })
      : line.kind === "retrying"
        ? line.secondsLeft > 0
          ? t("conversation.status.retryingCountdown", {
              reason: t(retryReasonKey(line.errorCode)),
              seconds: line.secondsLeft,
              attempt: line.attempt,
              max: line.maxAttempts,
            })
          : t("conversation.status.retryingNow", {
              reason: t(retryReasonKey(line.errorCode)),
              attempt: line.attempt,
              max: line.maxAttempts,
            })
        : line.kind === "disconnected"
          ? t("conversation.status.disconnected")
          : line.kind === "stopped"
            ? t("conversation.status.stopped")
            : line.kind === "interrupted"
              ? t("conversation.status.interrupted")
              : null;
  const spinnerLine = line.kind === "waiting" || line.kind === "retrying";
  const row = text !== null || actions || info !== null;

  return (
    <div className="flex flex-col gap-2">
      {footer.truncated ? (
        <Alert variant="warning">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription>{t("conversation.status.truncated")}</AlertDescription>
        </Alert>
      ) : null}
      {text === null || spinnerLine ? null : <p className="text-sm text-muted-foreground">{text}</p>}
      {spinnerLine ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner className="size-3.5" />
          {text}
        </p>
      ) : null}
      {row && (actions || info !== null) ? (
        <div className="flex h-6 min-w-0 items-center gap-1 text-xs text-muted-foreground">
          {actions ? (
            <div
              className={cn(
                "-ml-1 flex shrink-0 items-center gap-0.5",
                // Earlier turns show their actions to the pointer and to the keyboard, and while one of them runs.
                !last && !forkPending && "opacity-0 group-focus-within/turn:opacity-100 group-hover/turn:opacity-100",
              )}
            >
              {footer.copy ? <CopyButton label={t("conversation.status.copy")} variant="icon" onCopy={onCopy} /> : null}
              {footer.retry === "hidden" ? null : (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t("conversation.status.retry")}
                        disabled={footer.retry === "disabled" || retryPending}
                        onClick={onRetry}
                      />
                    }
                  >
                    {retrySlow ? <Spinner className="size-3" /> : <RotateCw />}
                  </TooltipTrigger>
                  <TooltipContent>{t("conversation.status.retry")}</TooltipContent>
                </Tooltip>
              )}
              {footer.fork === "hidden" ? null : (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t("conversation.fork.action")}
                        disabled={footer.fork === "disabled" || forkBusy}
                        // The focus stays on the button while its request runs.
                        focusableWhenDisabled={forkPending}
                        onClick={onFork}
                      />
                    }
                  >
                    {forkSlow ? <Spinner className="size-3" /> : <GitFork />}
                  </TooltipTrigger>
                  <TooltipContent>{t("conversation.fork.action")}</TooltipContent>
                </Tooltip>
              )}
            </div>
          ) : null}
          {info === null ? null : (
            <div className="ml-auto flex min-w-0 items-center gap-1">
              <ModelInfo item={info.item} t={t} />
              <span aria-hidden="true">·</span>
              <span className="shrink-0">{formatDuration(info.durationMs)}</span>
            </div>
          )}
        </div>
      ) : null}
      {retryError === null ? null : <OperationError error={retryError} t={t} />}
      {forkError === null ? null : <OperationError error={forkError} t={t} />}
    </div>
  );
}
