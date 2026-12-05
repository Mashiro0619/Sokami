// The models page of the settings view: the list of providers or one provider's page, and the dialog on top.

import type { Translate } from "@sokami/desktop-i18n";
import type { ModelProvider } from "@sokami/host-models/protocol";
import { useEffect, useLayoutEffect, useState } from "react";
import type { ModelsPageProps, PageHandlers } from "../entries.ts";
import { type DialogState, focusKey, formStateOf, hasUnsavedChanges } from "../view-store.ts";
import { ModelDialogView } from "./model-dialog.tsx";
import { NetworkRetrySettings } from "./network-retry-settings.tsx";
import { ProviderDetail } from "./provider-detail.tsx";
import { ProviderList } from "./provider-list.tsx";
import { RemoteDialogView } from "./remote-dialog.tsx";
import { RemoveDialogView } from "./remove-dialog.tsx";

interface PageDialogProps {
  dialog: DialogState;
  open: boolean;
  providers: readonly ModelProvider[];
  connected: boolean;
  t: Translate;
  handlers: PageHandlers;
  onExited(): void;
}

/** The open dialog. Each opening is a mount of its own: the token is the key. */
function PageDialog({ dialog, open, providers, connected, t, handlers, onExited }: PageDialogProps) {
  const provider = providers.find((item) => item.id === dialog.providerId);
  if (dialog.kind === "model") {
    return (
      <ModelDialogView
        key={dialog.token}
        open={open}
        dialog={dialog}
        provider={provider}
        connected={connected}
        t={t}
        handlers={handlers}
        onExited={onExited}
      />
    );
  }
  // Gone from the mirror while this page's own removal is answered: the response closes the dialog.
  if (provider === undefined) return null;
  if (dialog.kind === "remote") {
    return (
      <RemoteDialogView
        key={dialog.token}
        open={open}
        dialog={dialog}
        providerName={provider.name}
        providerProtocol={provider.protocol}
        connected={connected}
        t={t}
        handlers={handlers}
        onExited={onExited}
      />
    );
  }
  if (dialog.modelId !== null) {
    const model = provider.models.find((item) => item.id === dialog.modelId);
    if (model === undefined) return null;
    return (
      <RemoveDialogView
        key={dialog.token}
        open={open}
        dialog={dialog}
        title={t("models.removeModel.title", { name: model.name })}
        body={t("models.removeModel.body")}
        confirmLabel={t("models.removeModel.confirm")}
        connected={connected}
        t={t}
        handlers={handlers}
        onExited={onExited}
      />
    );
  }
  const count = provider.models.length;
  const body =
    count > 0
      ? t(provider.apiKey.set ? "models.removeProvider.bodyBoth" : "models.removeProvider.bodyModels", { count })
      : t(provider.apiKey.set ? "models.removeProvider.bodyKey" : "models.removeProvider.bodyNone");
  return (
    <RemoveDialogView
      key={dialog.token}
      open={open}
      dialog={dialog}
      title={t("models.removeProvider.title", { name: provider.name })}
      body={body}
      confirmLabel={t("models.removeProvider.confirm")}
      connected={connected}
      t={t}
      handlers={handlers}
      onExited={onExited}
    />
  );
}

/** What is on display is the view store's; the providers and models are the mirror's. Nothing is kept here. */
export function ModelsPage({
  t,
  useProviders,
  useModel,
  useConnection,
  useProxyMode,
  useProxyUrl,
  useNoProxy,
  useRetryMaxAttempts,
  useRetryStrategy,
  useRetryBaseDelayMs,
  onSetProxyMode,
  onSetProxyUrl,
  onSetNoProxy,
  onSetRetryMaxAttempts,
  onSetRetryStrategy,
  onSetRetryBaseDelayMs,
  useStore,
  actions,
  ...handlers
}: ModelsPageProps) {
  const providers = useProviders();
  const model = useModel();
  const connected = useConnection((connection) => connection.state === "connected");
  const proxyMode = useProxyMode();
  const proxyUrl = useProxyUrl();
  const noProxy = useNoProxy();
  const retryMaxAttempts = useRetryMaxAttempts();
  const retryStrategy = useRetryStrategy();
  const retryBaseDelayMs = useRetryBaseDelayMs();
  const view = useStore();
  // Retain the last open dialog snapshot until Base UI's exit transition completes.
  const [renderedDialog, setRenderedDialog] = useState<DialogState | null>(view.dialog);
  useEffect(() => {
    if (view.dialog !== null) {
      setRenderedDialog(view.dialog);
      return;
    }
    if (renderedDialog === null || renderedDialog.kind === "model") return;
    const provider = providers.find((item) => item.id === renderedDialog.providerId);
    const missingModel =
      renderedDialog.kind === "removeModel" &&
      renderedDialog.modelId !== null &&
      provider?.models.every((item) => item.id !== renderedDialog.modelId);
    if (provider === undefined || missingModel) {
      setRenderedDialog(null);
    }
  }, [view.dialog, renderedDialog, providers]);
  const activeDialog = view.dialog ?? renderedDialog;

  // Focus is the browser's: a move the data layer asked for is carried out once its target is in the document.
  const pending = view.pendingFocus;
  const consumeFocus = actions.consumeFocus;
  useLayoutEffect(() => {
    if (pending === null) return;
    const move = (): boolean => {
      // Dialogs are rendered outside the page: the whole document is searched.
      const target = document.querySelector<HTMLElement>(`[data-models-focus="${CSS.escape(focusKey(pending))}"]`);
      if (target === null) return false;
      target.focus();
      if (pending.kind === "field" && pending.select === true && target instanceof HTMLInputElement) target.select();
      return true;
    };
    if (move()) {
      consumeFocus();
      return;
    }
    // A part that mounts a moment later gets one more chance; after that the request is dropped.
    const frame = requestAnimationFrame(() => {
      move();
      consumeFocus();
    });
    return () => cancelAnimationFrame(frame);
  }, [pending, consumeFocus]);

  // The page going away is an event of its own: a read-only form of a removed provider does not survive it.
  const leavePage = actions.leavePage;
  useEffect(
    () => () => {
      leavePage();
    },
    [leavePage],
  );

  const page = view.page;
  const provider = page.kind === "provider" ? providers.find((item) => item.id === page.providerId) : undefined;
  const removedEntry = page.kind === "provider" ? view.forms[page.providerId] : undefined;
  // A provider that is gone and left no read-only form behind: the list shows instead.
  const detail =
    page.kind === "new"
      ? { target: "new" as const, entry: formStateOf(view, "new", null) }
      : page.kind === "provider" && (provider !== undefined || removedEntry?.removed === true)
        ? { target: page.providerId, entry: formStateOf(view, page.providerId, provider ?? null) }
        : null;

  return (
    <>
      {detail === null ? (
        <div className="flex flex-col gap-6">
          <ProviderList
            providers={providers}
            model={model}
            connected={connected}
            unsaved={new Set(providers.filter((item) => hasUnsavedChanges(view, item)).map((item) => item.id))}
            transferNotice={view.transferNotice}
            t={t}
            handlers={handlers}
          />
          <NetworkRetrySettings
            connected={connected}
            proxyMode={proxyMode}
            proxyUrl={proxyUrl}
            noProxy={noProxy}
            retryMaxAttempts={retryMaxAttempts}
            retryStrategy={retryStrategy}
            retryBaseDelayMs={retryBaseDelayMs}
            t={t}
            onSetProxyMode={onSetProxyMode}
            onSetProxyUrl={onSetProxyUrl}
            onSetNoProxy={onSetNoProxy}
            onSetRetryMaxAttempts={onSetRetryMaxAttempts}
            onSetRetryStrategy={onSetRetryStrategy}
            onSetRetryBaseDelayMs={onSetRetryBaseDelayMs}
          />
        </div>
      ) : (
        <ProviderDetail
          // One form per provider: another provider's page is another mount.
          key={detail.target}
          target={detail.target}
          entry={detail.entry}
          provider={provider}
          modelChecks={view.modelChecks}
          connected={connected}
          t={t}
          handlers={handlers}
        />
      )}
      {activeDialog === null ? null : (
        <PageDialog
          dialog={activeDialog}
          open={view.dialog !== null}
          providers={providers}
          connected={connected}
          t={t}
          handlers={handlers}
          onExited={() => {
            if (view.dialog === null) setRenderedDialog(null);
          }}
        />
      )}
    </>
  );
}
