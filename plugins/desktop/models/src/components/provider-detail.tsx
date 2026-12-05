// The page of one model provider, saved or being added: the connection, its models, and its removal.

import type { ModelId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { ModelProvider } from "@sokami/host-models/protocol";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card } from "@sokami/ui-desktop/components/card";
import { ArrowLeft } from "lucide-react";
import type { PageHandlers } from "../entries.ts";
import { isDirty } from "../form.ts";
import { type FormState, type FormTarget, focusKey, type ModelCheckState } from "../view-store.ts";
import { ConnectionForm } from "./connection-form.tsx";
import { ModelList } from "./model-list.tsx";
import { NoticeAlert } from "./notice.tsx";
import { RequestButton } from "./request-button.tsx";

export interface ProviderDetailProps {
  target: FormTarget;
  /** The form as the view store has it, or a fresh one for a provider nobody touched. */
  entry: FormState;
  /** The provider as the mirror has it now; `undefined` while adding one, and once it is gone. */
  provider: ModelProvider | undefined;
  modelChecks: Readonly<Partial<Record<ModelId, ModelCheckState>>>;
  connected: boolean;
  t: Translate;
  handlers: PageHandlers;
}

/** The sections below the connection exist once the provider is saved, and go when it is removed elsewhere. */
export function ProviderDetail({ target, entry, provider, modelChecks, connected, t, handlers }: ProviderDetailProps) {
  const title = target === "new" ? t("models.detail.newTitle") : (provider?.name ?? entry.base?.name ?? "");
  const saved = entry.removed ? undefined : provider;
  const reason = connected ? null : t("models.common.disconnected");
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col items-start gap-2">
        <Button
          variant="ghost"
          size="sm"
          className="-ml-2.5 font-normal text-muted-foreground"
          data-models-focus={focusKey({ kind: "back" })}
          onClick={handlers.onShowList}
        >
          <ArrowLeft />
          {t("models.detail.back")}
        </Button>
        <h2 className="w-full truncate text-base">{title}</h2>
        {connected ? null : <p className="text-xs text-muted-foreground">{t("models.common.disconnected")}</p>}
      </div>

      {entry.removed ? (
        <NoticeAlert
          variant="warning"
          title={t("models.common.providerRemoved")}
          actions={
            <Button variant="outline" size="sm" onClick={handlers.onShowList}>
              {t("models.common.backToPage")}
            </Button>
          }
        />
      ) : null}

      <section className="flex flex-col gap-2">
        <h2 className="px-1 text-xs text-muted-foreground">{t("models.detail.connection")}</h2>
        <Card className="gap-0 overflow-clip py-0">
          <ConnectionForm
            target={target}
            entry={entry}
            current={provider}
            connected={connected}
            t={t}
            handlers={handlers}
          />
        </Card>
      </section>

      {saved === undefined ? null : (
        <>
          <ModelList
            provider={saved}
            dirty={entry.base !== null && isDirty(entry.form, entry.base)}
            connected={connected}
            modelChecks={modelChecks}
            t={t}
            handlers={handlers}
          />
          <section className="flex flex-col gap-2">
            <h2 className="px-1 text-xs text-muted-foreground">{t("models.detail.removeHeading")}</h2>
            <Card className="flex-row items-center gap-4 px-4 py-3">
              <p className="min-w-0 flex-1 text-sm text-muted-foreground">{t("models.detail.removeDescription")}</p>
              <RequestButton
                variant="destructive"
                reason={reason}
                data-models-focus={focusKey({ kind: "removeProvider" })}
                onClick={() => handlers.onAskRemoveProvider(saved.id)}
              >
                {t("models.detail.removeButton")}
              </RequestButton>
            </Card>
          </section>
        </>
      )}
    </div>
  );
}
