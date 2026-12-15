// Desktop plugin `models`: the client model of model configuration, ctx.models, the models page of the settings
// view, and the model picker, the reasoning control and the onboarding notice of the input area.

import type { Context } from "@deepseek-ai/cordis";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { type ComponentType, createElement } from "react";
import { z } from "zod";
import { createModelsCommands } from "./commands.ts";
import { ModelPicker } from "./components/model-picker.tsx";
import { ModelsPage } from "./components/models-page.tsx";
import { OnboardingNotice } from "./components/onboarding-notice.tsx";
import { ProtocolControl } from "./components/protocol-control.tsx";
import { ReasoningControl } from "./components/reasoning-control.tsx";
import type { ControlInjected, ControlProps, OnboardingInjected, PageInjected } from "./entries.ts";
import { isNewProviderFormDirty } from "./form.ts";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createModelsModel } from "./model.ts";
import { defaultNames } from "./names.ts";
import { switchFailure } from "./picker.ts";
import { ModelsService } from "./service.ts";
import { createModelsViewStore, hasUnsavedChanges } from "./view-store.ts";

export type { ModelsState, ModelsStatus } from "./model.ts";
export type { ModelSelection, ResolvedSelection } from "./selection.ts";
export type { ModelChoice, ModelsClient } from "./types.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    models: ModelsService;
  }
}

export const name = "models";
export const inject = ["host", "slots", "i18n", "commands", "settings", "sessions"];

export const Config = z.strictObject({});

/**
 * Creates the mirror and the view store, provides the service, and registers the two commands, the page and the
 * three entries of the input area.
 */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const host = ctx.host;
  const settings = ctx.settings;
  const sessions = ctx.sessions;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  const model = createModelsModel({
    request: (method, params, options) => host.request(method, params, options),
    defaultModel: () => settings.get("models.defaultModel"),
    defaultProtocol: () => settings.get("models.defaultProtocol"),
    defaultReasoning: () => settings.get("models.defaultReasoning"),
    sessionSelection: (id) => {
      const session = sessions.get(id);
      return session === undefined
        ? undefined
        : { modelId: session.modelId, protocol: session.protocol, reasoning: session.reasoning };
    },
    // Avoid overwriting the global default (and hijacking a sibling New Session draft in Split View or switching a subagent).
    shouldSaveDefaultForSession: (sessionId) => {
      const session = sessions.get(sessionId);
      if (session?.kind === "subagent") return false;
      const panes = sessions.panesSource.getSnapshot();
      return panes.primary.target?.kind !== "new" && panes.secondary?.target?.kind !== "new";
    },
    logWarn: (message, fields) => logger.warn(message, fields),
    logError: (message, fields) => logger.error(message, fields),
  });
  const store = createModelsViewStore();
  new ModelsService(ctx, model);

  const commands = createModelsCommands({
    model,
    store,
    connected: () => host.connection.getSnapshot().state === "connected",
    names: () => defaultNames(i18n.t),
    openSettingsPage: () => void ctx.commands.run("settings.open", { page: "models" }),
    onFirstModelReady: () => {
      toast.success(i18n.t("models.onboarding.readyToast"), {
        id: "models-first-ready",
        action: {
          label: i18n.t("models.onboarding.startChatting"),
          onClick: () => void ctx.commands.run("settings.close", undefined),
        },
      });
    },
    later: (run, ms) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
  });
  // One teardown, in this order: what the page waits for is cancelled before the requests under it are aborted.
  ctx.effect(() => () => {
    commands.dispose();
    model.dispose();
  });

  // Notifications first, then the read: nothing that happens in between is missed.
  host.onNotification("modelProvider/updated", ({ provider }) => model.applyProviderUpdated(provider));
  host.onNotification("modelProvider/removed", ({ providerId }) => model.applyProviderRemoved(providerId));
  host.onNotification("model/updated", ({ model: updated }) => model.applyModelUpdated(updated));
  host.onNotification("model/removed", ({ providerId, modelId }) => model.applyModelRemoved(providerId, modelId));
  // The first read and the read after every reconnect are the same path.
  host.onConnected(() => model.readAfterConnect());

  // The selection of a place also follows the two default settings and the session summaries.
  ctx.effect(() => {
    const stops = [
      settings.source("models.defaultModel").subscribe(() => model.selectionInputsChanged()),
      settings.source("models.defaultProtocol").subscribe(() => model.selectionInputsChanged()),
      settings.source("models.defaultReasoning").subscribe(() => model.selectionInputsChanged()),
      sessions.listSource.subscribe(() => model.selectionInputsChanged()),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  });

  // The view store follows the mirror: providers and models removed elsewhere, forms without changes.
  ctx.effect(() => {
    const stopProviders = model.providersSource.subscribe(() => commands.sync());
    const stopState = model.stateSource.subscribe(() => commands.sync());
    return () => {
      stopProviders();
      stopState();
    };
  });

  ctx.commands.register({
    id: "models.openSettings",
    title: "models.command.openSettings",
    run: commands.openSettings,
  });
  ctx.commands.register({
    id: "models.addProvider",
    title: "models.command.addProvider",
    enabled: commands.addProviderEnabled,
    watch: [host.connection],
    run: commands.addProvider,
  });

  ctx.effect(() =>
    settings.registerPageGuard("models", {
      isDirty: () => {
        const view = store.getSnapshot();
        if (view.newForm !== null && isNewProviderFormDirty(view.newForm.form)) {
          return true;
        }
        return model.providersSource.getSnapshot().some((provider) => hasUnsavedChanges(view, provider));
      },
      discard: () => {
        const view = store.getSnapshot();
        if (view.newForm !== null && !view.newForm.saving) commands.cancel("new");
        for (const provider of model.providersSource.getSnapshot()) {
          if (hasUnsavedChanges(view, provider) && view.forms[provider.id]?.saving !== true) {
            commands.cancel(provider.id);
          }
        }
        commands.showList();
        store.actions.consumeFocus();
      },
    }),
  );

  ctx.slots.register(
    {
      name: "settings.page",
      key: "models",
      order: 20,
      meta: { title: "models.page.title", icon: "Box", keywords: "models.page.keywords" },
      store,
      inject: (): PageInjected => ({
        sources: {
          providers: model.providersSource,
          model: model.stateSource,
          connection: host.connection,
          proxyMode: settings.source("models.proxyMode"),
          proxyUrl: settings.source("models.proxyUrl"),
          noProxy: settings.source("models.noProxy"),
          retryMaxAttempts: settings.source("models.retryMaxAttempts"),
          retryStrategy: settings.source("models.retryStrategy"),
          retryBaseDelayMs: settings.source("models.retryBaseDelayMs"),
        },
        onSetProxyMode: (mode) => settings.set("models.proxyMode", mode),
        onSetProxyUrl: (url) => settings.set("models.proxyUrl", url),
        onSetNoProxy: (noProxy) => settings.set("models.noProxy", noProxy),
        onSetRetryMaxAttempts: (attempts) => settings.set("models.retryMaxAttempts", attempts),
        onSetRetryStrategy: (strategy) => settings.set("models.retryStrategy", strategy),
        onSetRetryBaseDelayMs: (delayMs) => settings.set("models.retryBaseDelayMs", delayMs),
        onAddProvider: () => void ctx.commands.run("models.addProvider"),
        onRetryLoad: () => void model.reload(),
        onShowList: commands.showList,
        onShowProvider: commands.showProvider,
        onEditForm: commands.editForm,
        onRevalidate: commands.revalidate,
        onSave: (target) => void commands.save(target),
        onOverwrite: (providerId) => void commands.overwrite(providerId),
        onCancel: commands.cancel,
        onCheck: (target) => void commands.check(target),
        onCancelCheck: commands.cancelCheck,
        onCheckModel: (modelId, protocol) => void commands.checkModel(modelId, protocol),
        onCancelModelCheck: commands.cancelModelCheck,
        onRevealApiKey: commands.revealApiKey,
        onOpenRemote: commands.openRemote,
        onRetryRemote: commands.retryRemote,
        onChangeRemote: commands.changeRemote,
        onSubmitRemote: () => void commands.submitRemote(),
        onStopRemote: commands.stopRemote,
        onExportConfig: commands.exportConfig,
        onImportConfig: commands.importConfigText,
        onDismissTransferNotice: commands.dismissTransferNotice,
        onOpenAddModel: commands.openAddModel,
        onOpenEditModel: commands.openEditModel,
        onEditModelForm: commands.editModelForm,
        onSubmitModel: () => void commands.submitModel(),
        onOverwriteModel: () => void commands.overwriteModel(),
        onDiscardModel: commands.discardModel,
        onAskRemoveModel: commands.askRemoveModel,
        onAskRemoveProvider: commands.askRemoveProvider,
        onConfirmRemove: () => void commands.confirmRemove(),
        onCloseDialog: commands.closeDialog,
      }),
    },
    ModelsPage,
  );

  // The input area: the notice above it, and the two controls of its control row.
  ctx.slots.register(
    {
      name: "composer.notice",
      id: "models-onboarding",
      order: 10,
      inject: (): OnboardingInjected => ({
        sources: { model: model.stateSource, providers: model.providersSource, connection: host.connection },
        onAddProvider: () => void ctx.commands.run("models.addProvider"),
        onAddModel: (providerId) =>
          void ctx.commands.run("models.openSettings", providerId === null ? undefined : { providerId }),
        onRetryLoad: () => void model.reload(),
      }),
    },
    OnboardingNotice,
  );
  const controlInjected = (): ControlInjected => ({
    sources: {
      providers: model.providersSource,
      connection: host.connection,
      sessions: sessions.listSource,
      selection: (target) => model.selectionSource(target),
    },
    onSelect: async (target, choice) => {
      try {
        await model.pick(target, choice);
      } catch (error) {
        return switchFailure(error, choice.kind);
      }
      return null;
    },
    onManage: () => void ctx.commands.run("models.openSettings"),
    // The command is the desktop plugin `composer`'s.
    onFocusInput: () => void ctx.commands.run("composer.focus"),
  });
  const nativeOnly = (Component: ComponentType<ControlProps>): ComponentType<ControlProps> =>
    function NativeOnlyControl(props: ControlProps) {
      const target = props.target;
      const hasExternalExecutor = props.useSessions(
        (list) => target.kind === "session" && list.find((s) => s.id === target.sessionId)?.executor != null,
      );
      if (hasExternalExecutor) return null;
      return createElement(Component, props);
    };
  ctx.slots.register(
    { name: "composer.controls", id: "model", order: 10, inject: controlInjected },
    nativeOnly(ModelPicker),
  );
  ctx.slots.register(
    { name: "composer.controls", id: "protocol", order: 15, inject: controlInjected },
    nativeOnly(ProtocolControl),
  );
  ctx.slots.register(
    { name: "composer.controls", id: "reasoning", order: 20, inject: controlInjected },
    nativeOnly(ReasoningControl),
  );
}
