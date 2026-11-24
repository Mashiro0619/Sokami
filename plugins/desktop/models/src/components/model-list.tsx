// The models of one provider on its page: the list, and the two ways to add to it.

import type { Translate } from "@sokami/desktop-i18n";
import type { Model, ModelProvider } from "@sokami/host-models/protocol";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card } from "@sokami/ui-desktop/components/card";
import { Pencil, Plus, Trash2 } from "lucide-react";
import type { PageHandlers } from "../entries.ts";
import { formatCapacity, sortLevels } from "../format.ts";
import { focusKey } from "../view-store.ts";
import { IconButton, RequestButton } from "./request-button.tsx";

interface ModelRowProps {
  model: Model;
  /** Why the model cannot be removed now; `null` when it can. */
  reason: string | null;
  t: Translate;
  onEdit(): void;
  onRemove(): void;
}

/** One model. The row itself takes the focus only when the page moves it there: after an add or a removal. */
function ModelRow({ model, reason, t, onEdit, onRemove }: ModelRowProps) {
  const levels = sortLevels(model.reasoningLevels);
  return (
    // biome-ignore lint/a11y/useSemanticElements: an item of the list; `li` would need the card to be a `ul`.
    <div
      role="listitem"
      tabIndex={-1}
      data-models-focus={focusKey({ kind: "modelRow", modelId: model.id })}
      className="flex items-center gap-1 px-4 py-3 outline-none not-first:border-t focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="truncate text-sm">{model.name}</span>
          {model.name === model.modelId ? null : (
            <span className="truncate font-mono text-xs text-muted-foreground">{model.modelId}</span>
          )}
        </div>
        <div className="text-xs text-muted-foreground">
          {t("models.modelList.summary", {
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
          })}
        </div>
      </div>
      <IconButton
        label={t("models.modelList.editLabel", { name: model.name })}
        hint={t("models.modelList.edit")}
        data-models-focus={focusKey({ kind: "modelEdit", modelId: model.id })}
        onClick={onEdit}
      >
        <Pencil />
      </IconButton>
      <IconButton
        label={t("models.modelList.removeLabel", { name: model.name })}
        hint={t("models.modelList.remove")}
        reason={reason}
        data-models-focus={focusKey({ kind: "modelRemove", modelId: model.id })}
        onClick={onRemove}
      >
        <Trash2 />
      </IconButton>
    </div>
  );
}

export interface ModelListProps {
  /** The saved provider, with its models oldest first. */
  provider: ModelProvider;
  /** The connection form has changes that are not saved. */
  dirty: boolean;
  connected: boolean;
  t: Translate;
  handlers: PageHandlers;
}

/** The section "models". Fetching uses the saved connection, so it waits for unsaved changes to be saved. */
export function ModelList({ provider, dirty, connected, t, handlers }: ModelListProps) {
  const reason = connected ? null : t("models.common.disconnected");
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h2 className="min-w-0 flex-1 px-1 text-xs text-muted-foreground">{t("models.detail.models")}</h2>
        <RequestButton
          variant="outline"
          size="sm"
          reason={reason ?? (dirty ? t("models.modelList.unsavedHint") : null)}
          data-models-focus={focusKey({ kind: "fetch" })}
          onClick={() => handlers.onOpenRemote(provider.id)}
        >
          {t("models.modelList.fetch")}
        </RequestButton>
        <Button
          variant="outline"
          size="sm"
          data-models-focus={focusKey({ kind: "addModel" })}
          onClick={() => handlers.onOpenAddModel(provider.id)}
        >
          <Plus />
          {t("models.modelList.addManually")}
        </Button>
      </div>
      {dirty ? <p className="px-1 text-xs text-muted-foreground">{t("models.modelList.unsavedHint")}</p> : null}
      <Card role="list" aria-label={t("models.detail.models")} className="gap-0 py-0">
        {provider.models.length === 0 ? (
          <p className="px-4 py-3 text-sm text-muted-foreground">{t("models.modelList.empty")}</p>
        ) : (
          provider.models.map((model) => (
            <ModelRow
              key={model.id}
              model={model}
              reason={reason}
              t={t}
              onEdit={() => handlers.onOpenEditModel(model.id)}
              onRemove={() => handlers.onAskRemoveModel(model.id)}
            />
          ))
        )}
      </Card>
    </section>
  );
}
