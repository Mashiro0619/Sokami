// The "fetch from the service" dialog: the provider's own list of models, searched, ticked and added in one go.

import type { Translate } from "@sokami/desktop-i18n";
import type { ModelProtocol, RemoteModel } from "@sokami/host-models/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Combobox, ComboboxInput, ComboboxItem, ComboboxList } from "@sokami/ui-desktop/components/combobox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@sokami/ui-desktop/components/dialog";
import { Empty, EmptyDescription, EmptyHeader } from "@sokami/ui-desktop/components/empty";
import { Label } from "@sokami/ui-desktop/components/label";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Details } from "@sokami/ui-desktop/composed/details";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { CircleAlert } from "lucide-react";
import { useEffect, useId, useRef } from "react";
import type { PageHandlers } from "../entries.ts";
import { formatCapacity } from "../format.ts";
import {
  deselectVisible,
  effectiveRemoteProtocols,
  isAdded,
  pendingSelection,
  selectVisible,
  visibleRemote,
} from "../remote.ts";
import { focusKey, type RemoteDialog } from "../view-store.ts";
import { NoticeText } from "./notice.tsx";
import { RequestButton } from "./request-button.tsx";
import { useFocusAfter } from "./use-focus-after.ts";

const CLOSE_BUTTON = "[data-remote-close]";

interface ReadyBodyProps {
  dialog: RemoteDialog;
  providerProtocol: ModelProtocol;
  models: readonly RemoteModel[];
  t: Translate;
  handlers: PageHandlers;
}

/** The list once the service has answered. Mounted when it arrives: the search box takes the focus then. */
function ReadyBody({ dialog, providerProtocol, models, t, handlers }: ReadyBodyProps) {
  const search = useRef<HTMLInputElement>(null);
  const autoMatchId = useId();
  // Focus is the browser's: taken once, when the list appears in place of the spinner.
  useEffect(() => {
    search.current?.focus();
  }, []);

  const adding = dialog.adding !== null;
  const visible = visibleRemote(models, dialog.query);
  const byId = new Map(models.map((model) => [model.modelId, model]));
  const addedIds = models.filter((model) => isAdded(model, dialog.added)).map((model) => model.modelId);
  const pending = pendingSelection(models, dialog.selected, dialog.added);
  const failedLines = models
    .filter((model) => model.modelId in dialog.failed && !isAdded(model, dialog.added))
    .map((model) =>
      t("models.remote.failedItem", { modelId: model.modelId, error: dialog.failed[model.modelId] ?? "" }),
    );

  return (
    <Combobox
      multiple
      inline
      open
      disabled={adding}
      items={models.map((model) => model.modelId)}
      // The search is this plugin's own: every word has to match the id or the name.
      filteredItems={visible.map((model) => model.modelId)}
      // A model that is added already shows its tick and cannot lose it.
      value={[...addedIds, ...dialog.selected.filter((modelId) => !addedIds.includes(modelId))]}
      onValueChange={(value) =>
        handlers.onChangeRemote({ selected: value.filter((modelId) => !addedIds.includes(modelId)) })
      }
      inputValue={dialog.query}
      onInputValueChange={(value, details) => {
        // Ticking a model clears the input of a multiple combobox; here the search stays.
        if (details.reason !== "input-clear") handlers.onChangeRemote({ query: value });
      }}
      onOpenChange={(open, details) => {
        // The list has no popup of its own to close: Esc in the search box closes the dialog.
        if (!open && details.reason === "escape-key" && !adding) handlers.onCloseDialog();
      }}
    >
      <ComboboxInput
        ref={search}
        showTrigger={false}
        placeholder={t("models.remote.search")}
        aria-label={t("models.remote.search")}
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
      />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="min-w-0 flex-1 text-xs text-muted-foreground" aria-live="polite">
          {t("models.remote.selected", { count: pending.length })}
        </span>
        <div className="flex items-center gap-1.5">
          <Switch
            id={autoMatchId}
            size="sm"
            checked={dialog.autoMatchProtocol}
            disabled={adding}
            onCheckedChange={(checked) => handlers.onChangeRemote({ autoMatchProtocol: checked })}
          />
          <Label htmlFor={autoMatchId} className="cursor-default text-xs font-normal text-muted-foreground">
            {t("models.remote.autoMatchProtocol")}
          </Label>
        </div>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="xs"
            disabled={adding}
            onClick={() => handlers.onChangeRemote({ selected: selectVisible(dialog.selected, visible, dialog.added) })}
          >
            {t("models.remote.selectAll")}
          </Button>
          <Button
            variant="ghost"
            size="xs"
            disabled={adding}
            onClick={() =>
              handlers.onChangeRemote({ selected: deselectVisible(dialog.selected, visible, dialog.added) })
            }
          >
            {t("models.remote.selectNone")}
          </Button>
        </div>
      </div>
      {/* The scroll container is this element: the list's own hides its scroll bar. */}
      <div className="max-h-90 min-h-16 flex-1 overflow-y-auto rounded-lg border">
        {visible.length === 0 ? (
          <p className="px-3 py-4 text-center text-sm text-muted-foreground">{t("models.remote.noMatch")}</p>
        ) : null}
        <ComboboxList aria-label={t("models.remote.listLabel")} className="max-h-none overflow-visible">
          {(modelId: string) => {
            const model = byId.get(modelId);
            if (model === undefined) return null;
            const added = isAdded(model, dialog.added);
            const failed = !added && modelId in dialog.failed;
            const matchedBadges = added
              ? []
              : effectiveRemoteProtocols(model, providerProtocol, dialog.autoMatchProtocol).badges;
            return (
              <ComboboxItem
                key={modelId}
                value={modelId}
                disabled={added}
                data-models-focus={focusKey({ kind: "remoteItem", modelId })}
                className="data-disabled:opacity-100"
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="flex items-baseline gap-2">
                    <span className="truncate font-mono text-code">{modelId}</span>
                    {model.name === modelId ? null : (
                      <span className="truncate text-xs text-muted-foreground">{model.name}</span>
                    )}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {t("models.modelList.capacity", {
                      context: formatCapacity(model.contextWindow),
                      output: formatCapacity(model.maxOutputTokens),
                    })}
                  </span>
                </span>
                {matchedBadges.length === 0 ? null : (
                  <span className="flex shrink-0 flex-wrap items-center gap-1">
                    {matchedBadges.map((protocol) => (
                      <Badge key={protocol} variant="outline" className="shrink-0 font-normal">
                        {t(`models.protocol.short.${protocol}`)}
                      </Badge>
                    ))}
                  </span>
                )}
                {added ? <Badge variant="secondary">{t("models.remote.added")}</Badge> : null}
                {failed ? (
                  <span className="flex shrink-0 items-center gap-1 text-xs text-destructive">
                    <CircleAlert aria-hidden="true" className="size-3.5" />
                    {t("models.remote.notAdded")}
                  </span>
                ) : null}
              </ComboboxItem>
            );
          }}
        </ComboboxList>
      </div>
      {dialog.leftover === null || adding ? null : (
        <div role="alert">
          <p className="flex items-start gap-1 text-sm text-destructive">
            <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <span>{t("models.remote.leftover", { count: dialog.leftover })}</span>
          </p>
          {failedLines.length === 0 ? null : <Details className="mt-1 ml-5" text={failedLines.join("\n")} />}
        </div>
      )}
    </Combobox>
  );
}

export interface RemoteDialogViewProps {
  open: boolean;
  dialog: RemoteDialog;
  /** The name of the provider the models come from. */
  providerName: string;
  providerProtocol: ModelProtocol;
  connected: boolean;
  t: Translate;
  handlers: PageHandlers;
  onExited?(): void;
}

/** Mounted for one opening of the dialog. While models are being added it cannot be closed, only stopped. */
export function RemoteDialogView({
  open,
  dialog,
  providerName,
  providerProtocol,
  connected,
  t,
  handlers,
  onExited,
}: RemoteDialogViewProps) {
  const { phase } = dialog;
  const adding = dialog.adding;
  const stoppingSlow = useLasting(dialog.stopping);
  const loadingSlow = useLasting(phase.status === "loading");
  const reason = connected ? null : t("models.common.disconnected");
  const [content, focusAfter] = useFocusAfter<HTMLDivElement>();
  const pending = phase.status === "ready" ? pendingSelection(phase.models, dialog.selected, dialog.added) : [];
  const listed = phase.status === "ready" && phase.models.length > 0;
  const addManually = (
    <Button variant="outline" onClick={() => handlers.onOpenAddModel(dialog.providerId)}>
      {t("models.modelList.addManually")}
    </Button>
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen, details) => {
        if (nextOpen || adding !== null) return;
        // Accidental clicks beside the dialog do not throw away what was ticked (README: Escape still closes).
        if (details.reason === "outside-press" && pending.length > 0) return;
        handlers.onCloseDialog();
      }}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) onExited?.();
      }}
    >
      {/* Where the focus goes afterwards is the page's: the dialog is gone the moment it closes. */}
      <DialogContent ref={content} finalFocus={false} className="flex max-h-[calc(100dvh-48px)] flex-col sm:max-w-130">
        <DialogHeader>
          <DialogTitle>{t("models.remote.title", { name: providerName })}</DialogTitle>
          {/* The dialog's description for a screen reader is what the body says. */}
          <DialogDescription className="sr-only">{t("models.detail.models")}</DialogDescription>
        </DialogHeader>

        {phase.status === "loading" ? (
          loadingSlow ? (
            <p role="status" className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
              <Spinner />
              {t("models.remote.loading")}
            </p>
          ) : (
            <div className="py-4" aria-busy="true" />
          )
        ) : phase.status === "failed" ? (
          <div className="flex flex-col gap-2">
            <NoticeText notice={{ message: "models.remote.failed", details: null }} t={t} />
            <div className="ml-5 flex flex-col gap-2">
              <p className="text-sm">{t(phase.notice.message, phase.notice.params)}</p>
              {phase.notice.details === null || phase.notice.details === "" ? null : (
                <Details text={phase.notice.details} defaultOpen={phase.notice.detailsOpen === true} />
              )}
              <p className="text-xs text-muted-foreground">{t("models.remote.failedHint")}</p>
            </div>
          </div>
        ) : listed ? (
          <ReadyBody
            dialog={dialog}
            providerProtocol={providerProtocol}
            models={phase.models}
            t={t}
            handlers={handlers}
          />
        ) : (
          <Empty className="border-0 py-6">
            <EmptyHeader>
              <EmptyDescription>{t("models.remote.empty")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}

        {reason === null ? null : (
          <p role="status" className="text-xs text-muted-foreground">
            {reason}
          </p>
        )}
        <DialogFooter>
          {adding !== null ? (
            <Button
              data-remote-close=""
              variant="outline"
              disabled={dialog.stopping}
              // Pressed once it waits for the request under way: it keeps the focus until it is "cancel" again.
              focusableWhenDisabled
              onClick={handlers.onStopRemote}
            >
              {stoppingSlow ? <Spinner /> : null}
              {dialog.stopping ? t("models.remote.stopping") : t("models.remote.stop")}
            </Button>
          ) : (
            <Button data-remote-close="" variant="outline" onClick={handlers.onCloseDialog}>
              {t(phase.status === "loading" || listed ? "models.common.cancel" : "models.common.close")}
            </Button>
          )}
          {phase.status === "failed" ? (
            <>
              <RequestButton
                variant="outline"
                reason={reason}
                onClick={() => {
                  handlers.onRetryRemote();
                  // The button goes while the list is fetched again.
                  focusAfter(CLOSE_BUTTON);
                }}
              >
                {t("models.common.retry")}
              </RequestButton>
              {addManually}
            </>
          ) : null}
          {phase.status === "ready" && !listed ? addManually : null}
          {listed ? (
            <RequestButton
              reason={reason}
              busy={adding !== null}
              disabled={pending.length === 0}
              data-models-focus={focusKey({ kind: "remoteSubmit" })}
              onClick={handlers.onSubmitRemote}
            >
              {adding === null
                ? t("models.remote.submit", { count: pending.length })
                : t("models.remote.progress", { index: adding.index, count: adding.count })}
            </RequestButton>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
