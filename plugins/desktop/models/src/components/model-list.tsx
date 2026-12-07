// The models of one provider on its page: the list, and the two ways to add to it.

import type { ModelId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { Model, ModelProtocol, ModelProvider } from "@sokami/host-models/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card } from "@sokami/ui-desktop/components/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@sokami/ui-desktop/components/dropdown-menu";
import { Empty, EmptyDescription, EmptyHeader } from "@sokami/ui-desktop/components/empty";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { Check, Pencil, Plus, Trash2, Zap } from "lucide-react";
import type { PageHandlers } from "../entries.ts";
import { resolveModelProtocols } from "../form.ts";
import { formatCapacity, sortLevels } from "../format.ts";
import { focusKey, type ModelCheckState } from "../view-store.ts";
import { NoticeText } from "./notice.tsx";
import { RequestButton } from "./request-button.tsx";

interface ModelRowProps {
  model: Model;
  providerProtocol: ModelProtocol;
  /** Why the model cannot be removed now; `null` when it can. */
  reason: string | null;
  /** Why the model cannot be tested now; `null` when it can. */
  testReason: string | null;
  check: ModelCheckState | undefined;
  t: Translate;
  onTest(protocol?: ModelProtocol): void;
  onCancelTest(): void;
  onEdit(): void;
  onRemove(): void;
}

/** One model. The row itself takes the focus only when the page moves it there: after an add or a removal. */
function ModelRow({
  model,
  providerProtocol,
  reason,
  testReason,
  check,
  t,
  onTest,
  onCancelTest,
  onEdit,
  onRemove,
}: ModelRowProps) {
  const levels = sortLevels(model.reasoningLevels);
  const running = check?.status === "running";
  const runningSlow = useLasting(running);
  const { supported: supportedProtocols, defaultProtocol } = resolveModelProtocols(providerProtocol, model);
  const orderedProtocols = [defaultProtocol, ...supportedProtocols.filter((item) => item !== defaultProtocol)];
  const protocolBadges = supportedProtocols.length > 1 || defaultProtocol !== providerProtocol ? orderedProtocols : [];
  const summaryParts = [
    t("models.modelList.summary", {
      capacity: t("models.modelList.capacity", {
        context: formatCapacity(model.contextWindow),
        output: formatCapacity(model.maxOutputTokens),
      }),
      reasoning:
        levels.length === 0
          ? t("models.modelList.noReasoning")
          : t("models.modelList.reasoning", {
              levels: levels.map((level) => t(`models.reasoning.${level}`)).join(t("models.reasoning.separator")),
            }),
    }),
  ];
  if (model.input.includes("image")) summaryParts.push(t("models.modelList.vision"));
  if (model.baseUrl !== null) summaryParts.push(t("models.modelList.customUrl"));

  const multiProtocolTest = orderedProtocols.length > 1 && !running && testReason === null;

  return (
    // biome-ignore lint/a11y/useSemanticElements: an item of the list; `li` would need the card to be a `ul`.
    <div
      role="listitem"
      tabIndex={-1}
      data-models-focus={focusKey({ kind: "modelRow", modelId: model.id })}
      className="relative flex flex-col gap-2 px-4 py-3 outline-none not-first:before:absolute not-first:before:inset-x-4 not-first:before:top-0 not-first:before:h-px not-first:before:bg-border/60 focus-visible:ring-2 focus-visible:ring-ring/25 focus-visible:ring-inset"
    >
      <div className="flex items-center gap-1">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-sm">{model.name}</span>
            {model.name === model.modelId ? null : (
              <span className="truncate font-mono text-xs text-muted-foreground">{model.modelId}</span>
            )}
            {protocolBadges.map((protocol, index) => (
              <Badge key={protocol} variant={index === 0 ? "secondary" : "outline"} className="shrink-0 font-normal">
                {t(`models.protocol.short.${protocol}`)}
              </Badge>
            ))}
          </div>
          <div className="text-xs text-muted-foreground">{summaryParts.join(" · ")}</div>
        </div>
        {multiProtocolTest ? (
          <DropdownMenu>
            <Tooltip>
              <TooltipTrigger render={<span className="inline-flex shrink-0" />}>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t("models.modelList.testLabel", { name: model.name })}
                      data-models-focus={focusKey({ kind: "modelTest", modelId: model.id })}
                    />
                  }
                >
                  <Zap aria-hidden="true" />
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent>{t("models.modelList.test")}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end" className="w-auto min-w-44">
              {orderedProtocols.map((protocol) => (
                <DropdownMenuItem key={protocol} onClick={() => onTest(protocol)}>
                  {t("models.modelList.testWithProtocol", { protocol: t(`models.protocol.short.${protocol}`) })}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <IconActionButton
            label={t(running ? "models.modelList.cancelTestLabel" : "models.modelList.testLabel", { name: model.name })}
            tooltip={
              (!running && testReason !== null ? testReason : null) ??
              t(running ? "models.modelList.cancelTest" : "models.modelList.test")
            }
            disabled={!running && testReason !== null}
            focusableWhenDisabled
            data-models-focus={focusKey({ kind: "modelTest", modelId: model.id })}
            onClick={running ? onCancelTest : () => onTest()}
          >
            {runningSlow ? <Spinner /> : <Zap aria-hidden="true" />}
          </IconActionButton>
        )}
        <IconActionButton
          label={t("models.modelList.editLabel", { name: model.name })}
          tooltip={t("models.modelList.edit")}
          data-models-focus={focusKey({ kind: "modelEdit", modelId: model.id })}
          onClick={onEdit}
        >
          <Pencil />
        </IconActionButton>
        <IconActionButton
          label={t("models.modelList.removeLabel", { name: model.name })}
          tooltip={reason ?? t("models.modelList.remove")}
          disabled={reason !== null}
          focusableWhenDisabled
          className="text-muted-foreground hover:text-destructive"
          data-models-focus={focusKey({ kind: "modelRemove", modelId: model.id })}
          onClick={onRemove}
        >
          <Trash2 />
        </IconActionButton>
      </div>
      <div aria-live="polite" className="empty:hidden">
        {check?.status === "ok" ? (
          <p className="flex items-center gap-1 text-xs text-muted-foreground tabular-nums">
            <Check aria-hidden="true" className="size-3.5 text-success" />
            <span>
              {check.protocol === undefined
                ? t("models.modelList.testOk", { latency: check.latencyMs })
                : t("models.modelList.testOkProtocol", {
                    protocol: t(`models.protocol.short.${check.protocol}`),
                    latency: check.latencyMs,
                  })}
            </span>
          </p>
        ) : check?.status === "failed" ? (
          <NoticeText notice={check.notice} t={t} live={false} />
        ) : null}
      </div>
    </div>
  );
}

export interface ModelListProps {
  /** The saved provider, with its models oldest first. */
  provider: ModelProvider;
  /** The connection form has changes that are not saved. */
  dirty: boolean;
  connected: boolean;
  modelChecks: Readonly<Partial<Record<ModelId, ModelCheckState>>>;
  t: Translate;
  handlers: PageHandlers;
}

/** The section "models". Fetching and per-model testing use the saved connection, so they wait for unsaved changes to be saved. */
export function ModelList({ provider, dirty, connected, modelChecks, t, handlers }: ModelListProps) {
  const reason = connected ? null : t("models.common.disconnected");
  const savedActionReason = reason ?? (dirty ? t("models.modelList.unsavedHint") : null);
  const fetchReason = savedActionReason ?? (provider.fullUrl ? t("models.modelList.fetchDisabledFullUrl") : null);
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h2 className="min-w-0 flex-1 px-1 text-xs text-muted-foreground">{t("models.detail.models")}</h2>
        <RequestButton
          variant="secondary"
          size="sm"
          reason={fetchReason}
          data-models-focus={focusKey({ kind: "fetch" })}
          onClick={() => handlers.onOpenRemote(provider.id)}
        >
          {t("models.modelList.fetch")}
        </RequestButton>
        <Button
          variant="secondary"
          size="sm"
          data-models-focus={focusKey({ kind: "addModel" })}
          onClick={() => handlers.onOpenAddModel(provider.id)}
        >
          <Plus />
          {t("models.modelList.addManually")}
        </Button>
      </div>
      {dirty ? <p className="px-1 text-xs text-muted-foreground">{t("models.modelList.unsavedHint")}</p> : null}
      <Card
        role="list"
        aria-label={t("models.detail.models")}
        className="gap-0 overflow-hidden rounded-2xl border-0 bg-secondary/35 py-0 shadow-none ring-1 ring-foreground/6 dark:bg-card/85 dark:ring-foreground/8"
      >
        {provider.models.length === 0 ? (
          <Empty className="border-0 py-6">
            <EmptyHeader>
              <EmptyDescription>{t("models.modelList.empty")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          provider.models.map((model) => (
            <ModelRow
              key={model.id}
              model={model}
              providerProtocol={provider.protocol}
              reason={reason}
              testReason={savedActionReason}
              check={modelChecks[model.id]}
              t={t}
              onTest={(protocol) => handlers.onCheckModel(model.id, protocol)}
              onCancelTest={() => handlers.onCancelModelCheck(model.id)}
              onEdit={() => handlers.onOpenEditModel(model.id)}
              onRemove={() => handlers.onAskRemoveModel(model.id)}
            />
          ))
        )}
      </Card>
    </section>
  );
}
