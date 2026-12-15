// The two commands of the desktop plugin `models` and the operations of the models page: what a button does.

import type { ModelId, ModelProviderId } from "@sokami/contracts";
import type { ExportedModelsConfig, ModelProtocol, ModelProvider } from "@sokami/host-models/protocol";
import {
  classifiedNotice,
  errorText,
  isCancelled,
  isDisconnected,
  modelFailure,
  removeModelOutcome,
  removeProviderOutcome,
  requestRejection,
  saveFailure,
} from "./errors.ts";
import {
  checkDraft,
  type DefaultNames,
  draftSendsKey,
  isDirty,
  type ProviderForm,
  providerInput,
  providerPatch,
  remoteDraft,
  resolveEffectiveModelUrl,
  validateProviderForm,
} from "./form.ts";
import { hostOf } from "./format.ts";
import type { ModelsModel } from "./model.ts";
import { formFromModel, type ModelForm, newModelForm, validateAdd, validateEdit } from "./model-form.ts";
import { effectiveRemoteProtocols, pendingSelection, runBatch } from "./remote.ts";
import {
  type CheckState,
  type DialogState,
  type FocusTarget,
  type FormTarget,
  formStateOf,
  type ModelCheckState,
  type ModelDialog,
  type ModelsViewStore,
  type RemoteDialog,
  type RemoveDialog,
  sameConnection,
} from "./view-store.ts";

declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "models.openSettings": { providerId?: ModelProviderId } | undefined;
    "models.addProvider": undefined;
  }
}

/** How long "saved" stays next to the save button. */
export const SAVED_NOTICE_MS = 2000;

export interface ModelsCommandsOptions {
  model: ModelsModel;
  store: ModelsViewStore;
  connected(): boolean;
  /** The default provider names in the current language. */
  names(): DefaultNames;
  /** Runs `settings.open` for the models page. */
  openSettingsPage(): void;
  /** Optional callback fired once when the very first usable model is added (F-P2-36). */
  onFirstModelReady?(): void;
  /** Runs `run` after `ms`; returns the cancellation. */
  later(run: () => void, ms: number): () => void;
}

/** The handlers of the commands and of the page. None of them rejects: what went wrong is in the view store. */
export interface ModelsCommands {
  openSettings(args: { providerId?: ModelProviderId } | undefined): void;
  addProvider(): void;
  addProviderEnabled(): boolean;

  showList(): void;
  showProvider(providerId: ModelProviderId): void;
  /** The page is unmounted. */
  leavePage(): void;
  editForm(target: FormTarget, form: ProviderForm): void;
  /** Checks the fields again after one that had an error lost the focus. */
  revalidate(target: FormTarget): void;
  save(target: FormTarget): Promise<void>;
  /** Sends the same changes again with the revision the mirror has now. */
  overwrite(providerId: ModelProviderId): Promise<void>;
  /** Drops the changes; a new provider's form goes with them. */
  cancel(target: FormTarget): void;
  dismissInterrupted(): void;
  check(target: FormTarget): Promise<void>;
  cancelCheck(target: FormTarget): void;
  checkModel(modelId: ModelId, protocol?: ModelProtocol): Promise<void>;
  cancelModelCheck(modelId: ModelId): void;
  revealApiKey(providerId: ModelProviderId): Promise<string | null>;

  openRemote(providerId: ModelProviderId): void;
  retryRemote(): void;
  changeRemote(input: { query?: string; selected?: readonly string[]; autoMatchProtocol?: boolean }): void;
  submitRemote(): Promise<void>;
  stopRemote(): void;

  exportConfig(): Promise<ExportedModelsConfig | null>;
  importConfigText(text: string): Promise<void>;
  dismissTransferNotice(): void;

  openAddModel(providerId: ModelProviderId): void;
  openEditModel(modelId: ModelId): void;
  editModelForm(form: ModelForm): void;
  submitModel(): Promise<void>;
  overwriteModel(): Promise<void>;
  discardModel(): void;

  askRemoveModel(modelId: ModelId): void;
  askRemoveProvider(providerId: ModelProviderId): void;
  confirmRemove(): Promise<void>;

  /** Closes the open dialog and cancels what it was waiting for. */
  closeDialog(): void;
  consumeFocus(): void;

  /** Brings the view store in line with the mirror: removed providers, and forms without changes. */
  sync(): void;
  /** Aborts and cancels everything under way. */
  dispose(): void;
}

const IDLE: CheckState = { status: "idle" };

function sameProviderConnection(a: ModelProvider, b: ModelProvider): boolean {
  return (
    a.protocol === b.protocol &&
    a.baseUrl === b.baseUrl &&
    a.fullUrl === b.fullUrl &&
    a.apiKey.set === b.apiKey.set &&
    a.apiKey.hint === b.apiKey.hint &&
    a.apiKey.envVar === b.apiKey.envVar &&
    a.apiKey.envSet === b.apiKey.envSet &&
    a.authMode === b.authMode &&
    a.cacheRetention === b.cacheRetention &&
    JSON.stringify(a.headers) === JSON.stringify(b.headers) &&
    JSON.stringify(a.compat) === JSON.stringify(b.compat) &&
    JSON.stringify(a.proxy) === JSON.stringify(b.proxy)
  );
}

/** Creates the handlers. What they want the interface to show goes through the view store. */
export function createModelsCommands(options: ModelsCommandsOptions): ModelsCommands {
  const { model, store } = options;
  const actions = store.actions;
  /** The check under way of each form. Not in the store: a controller is not view state. */
  const checks = new Map<FormTarget, AbortController>();
  /** The per-model test under way of each model. */
  const modelChecks = new Map<ModelId, AbortController>();
  let remoteAbort: AbortController | undefined;
  const timers = new Set<() => void>();

  const baseOf = (target: FormTarget) => (target === "new" ? null : (model.getProvider(target) ?? null));
  /** The form of `target`; `undefined` for a saved provider that is gone and has no form left. */
  const entryOf = (target: FormTarget) => {
    const state = store.getSnapshot();
    const existing = target === "new" ? state.newForm : state.forms[target];
    if (existing != null) return existing;
    const base = baseOf(target);
    return target !== "new" && base === null ? undefined : formStateOf(state, target, base);
  };

  const remoteDialog = (): RemoteDialog | undefined => {
    const dialog = store.getSnapshot().dialog;
    return dialog?.kind === "remote" ? dialog : undefined;
  };
  const modelDialog = (): ModelDialog | undefined => {
    const dialog = store.getSnapshot().dialog;
    return dialog?.kind === "model" ? dialog : undefined;
  };
  const removeDialog = (): RemoveDialog | undefined => {
    const dialog = store.getSnapshot().dialog;
    return dialog?.kind === "removeModel" || dialog?.kind === "removeProvider" ? dialog : undefined;
  };

  /** Where the focus belongs once `dialog` is closed without having done anything: the control that opened it. */
  const originOf = (dialog: DialogState): FocusTarget => {
    if (dialog.kind === "remote") return { kind: "fetch" };
    if (dialog.kind === "model") {
      return dialog.base === null ? { kind: "addModel" } : { kind: "modelEdit", modelId: dialog.base.id };
    }
    if (dialog.modelId !== null) return { kind: "modelRemove", modelId: dialog.modelId };
    // A provider is removed from its row's menu, or from the button of its own page.
    return store.getSnapshot().page.kind === "list"
      ? { kind: "providerRow", providerId: dialog.providerId }
      : { kind: "removeProvider" };
  };

  const abortCheck = (target: FormTarget): void => {
    checks.get(target)?.abort();
    checks.delete(target);
  };

  const abortModelCheck = (modelId: ModelId): void => {
    modelChecks.get(modelId)?.abort();
    modelChecks.delete(modelId);
  };

  const clearModelChecksFor = (modelIds: readonly ModelId[]): void => {
    for (const modelId of modelIds) abortModelCheck(modelId);
    if (modelIds.length > 0) actions.clearModelChecks(modelIds);
  };

  async function save(target: FormTarget, revision?: string): Promise<void> {
    const entry = entryOf(target);
    if (entry === undefined || entry.saving || entry.removed) return;
    const result = validateProviderForm(entry.form, options.names(), "save");
    if (!result.ok) {
      actions.setFormErrors(target, entry.base, result.errors);
      actions.requestFocus({ kind: "field", field: result.first });
      return;
    }
    const base = entry.base;
    if (base === null) {
      actions.saveStarted(target, null);
      try {
        const provider = await model.createProvider(providerInput(result.values));
        abortCheck("new");
        const stillOnNew = store.getSnapshot().page.kind === "new";
        actions.createSucceeded(provider);
        // Only hijack into remote model listing when the user is still waiting on the new-provider view.
        if (stillOnNew && !provider.fullUrl) openRemote(provider.id);
        if (!stillOnNew) actions.showList();
      } catch (error) {
        const failure = saveFailure(error);
        if (failure.kind === "disconnected") actions.saveInterrupted(target);
        else actions.saveFailed(target, failure);
      }
      return;
    }
    const patch = providerPatch(result.values, entry.form.apiKey, base);
    if (Object.keys(patch).length === 0) {
      // Nothing differs from what is saved (white space at most): the form is the saved content again.
      actions.cancelForm(target);
      return;
    }
    actions.saveStarted(target, base);
    try {
      const provider = await model.updateProvider(base.id, revision ?? base.revision, patch);
      actions.saveSucceeded(provider);
      if (Object.keys(patch).some((key) => key !== "name")) {
        clearModelChecksFor(provider.models.map((item) => item.id));
      }
      // "Overwrite" stood in the conflict notice, which is gone now: the focus starts over at the top of the form.
      if (revision !== undefined) actions.requestFocus({ kind: "field", field: "name" });
      const cancel = options.later(() => {
        timers.delete(cancel);
        actions.clearSaved(provider.id);
      }, SAVED_NOTICE_MS);
      timers.add(cancel);
    } catch (error) {
      const failure = saveFailure(error);
      if (failure.kind === "disconnected") actions.saveInterrupted(target);
      else actions.saveFailed(target, failure);
    }
  }

  async function check(target: FormTarget): Promise<void> {
    const entry = entryOf(target);
    if (entry === undefined || entry.removed || entry.check.status === "running" || entry.form.fullUrl) return;
    const result = validateProviderForm(entry.form, options.names(), "check");
    if (!result.ok) {
      actions.setFormErrors(target, entry.base, result.errors);
      actions.requestFocus({ kind: "field", field: result.first });
      return;
    }
    const base = entry.base;
    const draft = checkDraft(result.values, entry.form.apiKey, base);
    const controller = new AbortController();
    checks.set(target, controller);
    actions.checkStarted(target, base);
    // Read back from the store: a provider without a touched form gets its entry only now.
    const checked = entryOf(target)?.form;
    let outcome: CheckState;
    try {
      const answer = await model.checkProvider(draft, controller.signal);
      if (answer.type === "ok") {
        outcome = { status: "ok", latencyMs: answer.latencyMs };
      } else {
        outcome = {
          status: "failed",
          notice: classifiedNotice(answer.error, {
            host: hostOf(result.values.baseUrl),
            sentKey: draftSendsKey(draft, base),
          }),
        };
      }
    } catch (error) {
      if (isCancelled(error, controller.signal)) outcome = IDLE;
      else {
        const rejection = requestRejection(error);
        outcome =
          rejection.kind === "disconnected"
            ? IDLE
            : rejection.kind === "removed"
              ? { status: "removed" }
              : { status: "failed", notice: rejection.notice };
      }
    }
    if (checks.get(target) === controller) checks.delete(target);
    // A result for a connection that was edited meanwhile says nothing about the form as it is now.
    const now = entryOf(target);
    const current = now !== undefined && checked !== undefined && sameConnection(now.form, checked);
    actions.checkFinished(target, current ? outcome : IDLE);
  }

  async function checkModel(modelId: ModelId, protocol?: ModelProtocol): Promise<void> {
    const targetModel = model.getModel(modelId);
    if (targetModel === undefined) return;
    const provider = model.getProvider(targetModel.providerId);
    if (provider === undefined) return;
    if (store.getSnapshot().modelChecks[modelId]?.status === "running") return;
    const checkedRevision = targetModel.revision;
    const providerRevision = provider.revision;
    const controller = new AbortController();
    modelChecks.set(modelId, controller);
    actions.modelCheckStarted(modelId, protocol);
    let outcome: ModelCheckState | null;
    try {
      const answer = await model.checkModel(modelId, controller.signal, protocol);
      if (answer.type === "ok") {
        outcome = { status: "ok", latencyMs: answer.latencyMs, ...(protocol === undefined ? {} : { protocol }) };
      } else {
        const effective = resolveEffectiveModelUrl(provider, targetModel, protocol);
        outcome = {
          status: "failed",
          ...(protocol === undefined ? {} : { protocol }),
          notice: classifiedNotice(answer.error, {
            host: hostOf(effective.baseUrl),
            sentKey: provider.apiKey.set || provider.apiKey.envSet,
            checkModelId: targetModel.modelId,
          }),
        };
      }
    } catch (error) {
      if (isCancelled(error, controller.signal)) outcome = null;
      else {
        const rejection = requestRejection(error);
        outcome =
          rejection.kind === "disconnected"
            ? null
            : rejection.kind === "removed"
              ? { status: "failed", notice: { message: "models.modelForm.removed", details: null } }
              : { status: "failed", ...(protocol === undefined ? {} : { protocol }), notice: rejection.notice };
      }
    }
    if (modelChecks.get(modelId) === controller) modelChecks.delete(modelId);
    const nowModel = model.getModel(modelId);
    const nowProvider = nowModel === undefined ? undefined : model.getProvider(nowModel.providerId);
    const current =
      nowModel !== undefined &&
      nowProvider !== undefined &&
      nowModel.revision === checkedRevision &&
      nowProvider.revision === providerRevision;
    actions.modelCheckFinished(modelId, current ? outcome : null);
  }

  async function loadRemote(): Promise<void> {
    const dialog = remoteDialog();
    if (dialog === undefined) return;
    const provider = model.getProvider(dialog.providerId);
    if (provider === undefined) {
      actions.closeDialog(dialog.token);
      return;
    }
    remoteAbort?.abort();
    const controller = new AbortController();
    remoteAbort = controller;
    actions.patchRemote(dialog.token, { phase: { status: "loading" } });
    try {
      const answer = await model.listRemoteModels(remoteDraft(provider), controller.signal);
      actions.patchRemote(dialog.token, {
        phase:
          answer.type === "ok"
            ? { status: "ready", models: answer.models }
            : {
                status: "failed",
                notice: classifiedNotice(answer.error, {
                  host: hostOf(provider.baseUrl),
                  sentKey: provider.apiKey.set || provider.apiKey.envSet,
                }),
              },
      });
    } catch (error) {
      if (isCancelled(error, controller.signal)) return;
      const rejection = requestRejection(error);
      if (rejection.kind === "removed") actions.closeDialog(dialog.token);
      else {
        actions.patchRemote(dialog.token, {
          phase: {
            status: "failed",
            notice:
              rejection.kind === "disconnected"
                ? { message: "models.common.disconnected", details: null }
                : rejection.notice,
          },
        });
      }
    } finally {
      if (remoteAbort === controller) remoteAbort = undefined;
    }
  }

  function openRemote(providerId: ModelProviderId): void {
    const provider = model.getProvider(providerId);
    if (provider === undefined || provider.fullUrl) return;
    actions.openDialog({
      kind: "remote",
      providerId,
      phase: { status: "loading" },
      query: "",
      selected: [],
      autoMatchProtocol: false,
      added: [],
      failed: {},
      adding: null,
      stopping: false,
      leftover: null,
    });
    void loadRemote();
  }

  async function submitRemote(): Promise<void> {
    const dialog = remoteDialog();
    if (dialog === undefined || dialog.phase.status !== "ready" || dialog.adding !== null) return;
    const { token, providerId, autoMatchProtocol } = dialog;
    const provider = model.getProvider(providerId);
    if (provider === undefined) {
      actions.closeDialog(token);
      return;
    }
    const models = dialog.phase.models;
    const pending = pendingSelection(models, dialog.selected, dialog.added);
    if (pending.length === 0) return;
    const hadNoModelsBefore = model.models().length === 0;
    actions.patchRemote(token, {
      adding: { index: 1, count: pending.length },
      stopping: false,
      failed: {},
      leftover: null,
    });
    const end = await runBatch({
      providerId,
      models: pending,
      protocolsFor: (item) => effectiveRemoteProtocols(item, provider.protocol, autoMatchProtocol),
      createModel: (input) => model.createModel(input),
      // A dialog that is gone stops the batch as well.
      stopped: () => store.getSnapshot().dialog?.token !== token || remoteDialog()?.stopping === true,
      onProgress: (index) => actions.patchRemote(token, { adding: { index, count: pending.length } }),
      onItem: (modelId, outcome) => actions.remoteItemDone(token, modelId, outcome),
    });
    const after = remoteDialog();
    if (after === undefined || after.token !== token) return;
    if (end === "providerRemoved") {
      actions.closeDialog(token);
      return;
    }
    const left = pendingSelection(models, after.selected, after.added);
    if (hadNoModelsBefore && Object.keys(after.added).length > 0) {
      options.onFirstModelReady?.();
    }
    if (left.length === 0) {
      actions.closeDialog(token);
      actions.requestFocus({ kind: "fetch" });
      return;
    }
    // A lost connection is not a failure: the models stay ticked and nothing is said about them here.
    actions.patchRemote(token, {
      adding: null,
      stopping: false,
      leftover: end === "disconnected" ? null : left.length,
    });
    const firstFailed = left.find((item) => item.modelId in after.failed);
    actions.requestFocus(
      firstFailed === undefined ? { kind: "remoteSubmit" } : { kind: "remoteItem", modelId: firstFailed.modelId },
    );
  }

  /** The model a dialog is about is gone: "close" is all that is left of the dialog, and gets the focus. */
  function modelGone(token: ModelDialog["token"]): void {
    actions.patchModelDialog(token, { busy: false, failure: { kind: "removed" } });
    actions.requestFocus({ kind: "modelClose" });
  }

  async function submitModel(revision?: string): Promise<void> {
    const dialog = modelDialog();
    if (dialog === undefined || dialog.busy) return;
    const { token, base } = dialog;
    const invalid = (errors: ModelDialog["errors"], field: keyof ModelDialog["errors"]): void => {
      actions.patchModelDialog(token, { errors, busy: false });
      actions.requestFocus({ kind: "modelField", field });
    };
    const failed = (error: unknown): void => {
      const failure = modelFailure(error, base === null ? "add" : "edit");
      if (failure.kind === "disconnected") actions.patchModelDialog(token, { busy: false });
      else if (failure.kind === "field") invalid({ [failure.field]: failure.message }, failure.field);
      else if (failure.kind === "providerRemoved") actions.closeDialog(token);
      else if (failure.kind === "removed") modelGone(token);
      else actions.patchModelDialog(token, { busy: false, failure });
    };
    if (base === null) {
      const result = validateAdd(dialog.form, dialog.providerId);
      if (!result.ok) return invalid(result.errors, result.first);
      actions.patchModelDialog(token, { busy: true, errors: {}, failure: null });
      const hadNoModelsBefore = model.models().length === 0;
      try {
        const created = await model.createModel(result.input);
        actions.closeDialog(token);
        actions.requestFocus({ kind: "modelRow", modelId: created.id });
        if (hadNoModelsBefore) options.onFirstModelReady?.();
      } catch (error) {
        failed(error);
      }
      return;
    }
    const result = validateEdit(dialog.form, base);
    if (!result.ok) return invalid(result.errors, result.first);
    if (Object.keys(result.patch).length === 0) {
      actions.closeDialog(token);
      return;
    }
    actions.patchModelDialog(token, { busy: true, errors: {}, failure: null });
    try {
      await model.updateModel(base.id, revision ?? base.revision, result.patch);
      clearModelChecksFor([base.id]);
      actions.closeDialog(token);
      actions.requestFocus({ kind: "modelEdit", modelId: base.id });
    } catch (error) {
      failed(error);
    }
  }

  async function confirmRemove(): Promise<void> {
    const dialog = removeDialog();
    if (dialog === undefined || dialog.busy) return;
    const { token, providerId, modelId } = dialog;
    actions.patchRemove(token, { busy: true, error: null });
    if (modelId !== null) {
      const siblings = model.getProvider(providerId)?.models ?? [];
      const index = siblings.findIndex((item) => item.id === modelId);
      const neighbour = index === -1 ? undefined : (siblings[index + 1] ?? siblings[index - 1]);
      try {
        await model.deleteModel(modelId);
      } catch (error) {
        const outcome = removeModelOutcome(error);
        if (outcome !== null) {
          actions.patchRemove(token, outcome === "disconnected" ? { busy: false } : { busy: false, error: outcome });
          return;
        }
      }
      clearModelChecksFor([modelId]);
      actions.closeDialog(token);
      actions.requestFocus(neighbour === undefined ? { kind: "fetch" } : { kind: "modelRow", modelId: neighbour.id });
      return;
    }
    const providers = model.providers();
    const index = providers.findIndex((item) => item.id === providerId);
    const next = index === -1 ? undefined : providers[index + 1];
    const providerModelIds = model.getProvider(providerId)?.models.map((item) => item.id) ?? [];
    try {
      await model.deleteProvider(providerId);
    } catch (error) {
      const outcome = removeProviderOutcome(error);
      if (outcome !== null) {
        actions.patchRemove(token, outcome === "disconnected" ? { busy: false } : { busy: false, error: outcome });
        return;
      }
    }
    abortCheck(providerId);
    clearModelChecksFor(providerModelIds);
    actions.providerDeleted(providerId);
    actions.requestFocus(next === undefined ? { kind: "addProvider" } : { kind: "providerRow", providerId: next.id });
  }

  return {
    openSettings(args) {
      options.openSettingsPage();
      const providerId = args?.providerId;
      if (providerId !== undefined && model.getProvider(providerId) !== undefined) actions.showProvider(providerId);
      else actions.showList();
    },
    addProvider() {
      options.openSettingsPage();
      actions.showNew();
      actions.requestFocus({ kind: "field", field: "name", select: true });
    },
    addProviderEnabled: () => options.connected(),

    showList() {
      const page = store.getSnapshot().page;
      actions.showList();
      // Back where the user came from: the row of the provider, or the button that started the new one.
      if (page.kind === "provider" && model.getProvider(page.providerId) !== undefined) {
        actions.requestFocus({ kind: "providerRow", providerId: page.providerId });
      } else if (page.kind !== "list") actions.requestFocus({ kind: "addProvider" });
    },
    showProvider(providerId) {
      if (model.getProvider(providerId) === undefined) return;
      actions.showProvider(providerId);
      actions.requestFocus({ kind: "back" });
    },
    leavePage: () => actions.leavePage(),
    editForm(target, form) {
      const entry = entryOf(target);
      if (entry !== undefined) actions.editForm(target, entry.base, form);
    },
    revalidate(target) {
      const entry = entryOf(target);
      if (entry === undefined || Object.keys(entry.errors).length === 0) return;
      const result = validateProviderForm(entry.form, options.names(), "save");
      // Only the fields that showed an error are looked at again: the rest waits for the next save.
      const errors = result.ok
        ? {}
        : Object.fromEntries(Object.entries(result.errors).filter(([field]) => field in entry.errors));
      actions.setFormErrors(target, entry.base, errors);
    },
    save: (target) => save(target),
    async overwrite(providerId) {
      const current = model.getProvider(providerId);
      if (current === undefined) actions.saveFailed(providerId, { kind: "removed" });
      else await save(providerId, current.revision);
    },
    cancel(target) {
      const failed = entryOf(target)?.failure != null;
      abortCheck(target);
      actions.cancelForm(target);
      // The form of a new provider is gone with its fields: the list shows again.
      if (target === "new") actions.requestFocus({ kind: "addProvider" });
      // "Discard my changes" stood in a notice that is gone now: the focus starts over at the top of the form.
      else if (failed) actions.requestFocus({ kind: "field", field: "name" });
    },
    dismissInterrupted: () => actions.dismissInterrupted(),
    check,
    cancelCheck(target) {
      abortCheck(target);
      actions.checkFinished(target, IDLE);
    },
    checkModel,
    cancelModelCheck(modelId) {
      abortModelCheck(modelId);
      actions.modelCheckFinished(modelId, null);
    },
    revealApiKey: (providerId) => model.revealApiKey(providerId),

    openRemote,
    retryRemote: () => void loadRemote(),
    changeRemote(input) {
      const dialog = remoteDialog();
      if (dialog === undefined || dialog.adding !== null) return;
      actions.patchRemote(dialog.token, {
        ...(input.query === undefined ? {} : { query: input.query }),
        ...(input.selected === undefined ? {} : { selected: input.selected }),
        ...(input.autoMatchProtocol === undefined ? {} : { autoMatchProtocol: input.autoMatchProtocol }),
      });
    },
    submitRemote,
    stopRemote() {
      const dialog = remoteDialog();
      if (dialog !== undefined && dialog.adding !== null) actions.patchRemote(dialog.token, { stopping: true });
    },

    async exportConfig() {
      actions.setTransferNotice(null);
      try {
        return await model.exportConfig();
      } catch (error) {
        if (!isDisconnected(error)) {
          actions.setTransferNotice({
            kind: "error",
            notice: { message: "models.list.exportFailed", details: errorText(error) },
          });
        }
        return null;
      }
    },

    async importConfigText(text) {
      actions.setTransferNotice(null);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        actions.setTransferNotice({
          kind: "error",
          notice: { message: "models.list.importInvalid", details: null },
        });
        return;
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed) ||
        (parsed as { version?: unknown }).version !== 1 ||
        !Array.isArray((parsed as { providers?: unknown }).providers)
      ) {
        actions.setTransferNotice({
          kind: "error",
          notice: { message: "models.list.importInvalid", details: null },
        });
        return;
      }
      try {
        const result = await model.importConfig(parsed as ExportedModelsConfig);
        const { importedProviders, importedModels, skippedModels, needsApiKeyCount } = result;
        if (importedProviders === 0 && importedModels === 0) {
          actions.setTransferNotice({
            kind: "ok",
            notice: {
              message: "models.list.importNothing",
              params: { skipped: skippedModels },
              details: null,
            },
          });
        } else if (skippedModels > 0) {
          actions.setTransferNotice({
            kind: "ok",
            notice: {
              message: needsApiKeyCount > 0 ? "models.list.importSkippedNeedsKey" : "models.list.importSkipped",
              params: {
                providers: importedProviders,
                models: importedModels,
                skipped: skippedModels,
                needsKey: needsApiKeyCount,
              },
              details: null,
            },
          });
        } else {
          actions.setTransferNotice({
            kind: "ok",
            notice: {
              message: needsApiKeyCount > 0 ? "models.list.importOkNeedsKey" : "models.list.importOk",
              params: { providers: importedProviders, models: importedModels, needsKey: needsApiKeyCount },
              details: null,
            },
          });
        }
      } catch (error) {
        if (!isDisconnected(error)) {
          actions.setTransferNotice({
            kind: "error",
            notice: { message: "models.list.importFailed", details: errorText(error) },
          });
        }
      }
    },

    dismissTransferNotice: () => actions.setTransferNotice(null),

    openAddModel(providerId) {
      if (model.getProvider(providerId) === undefined) return;
      actions.openDialog({
        kind: "model",
        providerId,
        base: null,
        form: newModelForm(),
        errors: {},
        busy: false,
        failure: null,
      });
    },
    openEditModel(modelId) {
      const base = model.getModel(modelId);
      if (base === undefined) return;
      actions.openDialog({
        kind: "model",
        providerId: base.providerId,
        base,
        form: formFromModel(base),
        errors: {},
        busy: false,
        failure: null,
      });
    },
    editModelForm(form) {
      const dialog = modelDialog();
      if (dialog === undefined || dialog.busy) return;
      const nextErrors = { ...dialog.errors };
      let errorsChanged = false;
      for (const field of Object.keys(nextErrors) as (keyof typeof nextErrors)[]) {
        if (dialog.form[field] !== form[field]) {
          delete nextErrors[field];
          errorsChanged = true;
        }
      }
      actions.patchModelDialog(dialog.token, errorsChanged ? { form, errors: nextErrors } : { form });
    },
    submitModel: () => submitModel(),
    async overwriteModel() {
      const dialog = modelDialog();
      if (dialog === undefined || dialog.base === null) return;
      const current = model.getModel(dialog.base.id);
      if (current === undefined) modelGone(dialog.token);
      else await submitModel(current.revision);
    },
    discardModel() {
      const dialog = modelDialog();
      if (dialog === undefined || dialog.base === null || dialog.busy) return;
      const current = model.getModel(dialog.base.id);
      if (current === undefined) modelGone(dialog.token);
      else {
        actions.patchModelDialog(dialog.token, {
          base: current,
          form: formFromModel(current),
          errors: {},
          failure: null,
        });
        // The button stood in the conflict notice, which is gone now.
        actions.requestFocus({ kind: "modelField", field: "modelId" });
      }
    },

    askRemoveModel(modelId) {
      const target = model.getModel(modelId);
      if (target === undefined) return;
      actions.openDialog({ kind: "removeModel", providerId: target.providerId, modelId, busy: false, error: null });
    },
    askRemoveProvider(providerId) {
      if (model.getProvider(providerId) === undefined) return;
      actions.openDialog({ kind: "removeProvider", providerId, modelId: null, busy: false, error: null });
    },
    confirmRemove,

    closeDialog() {
      const dialog = store.getSnapshot().dialog;
      if (dialog === null) return;
      if (dialog.kind === "remote") remoteAbort?.abort();
      actions.closeDialog();
      actions.requestFocus(originOf(dialog));
    },
    consumeFocus: () => actions.consumeFocus(),

    sync() {
      if (model.stateSource.getSnapshot().status !== "ready") return;
      const state = store.getSnapshot();
      const ids = new Set(Object.keys(state.forms) as ModelProviderId[]);
      if (state.page.kind === "provider") ids.add(state.page.providerId);
      if (state.dialog !== null) ids.add(state.dialog.providerId);
      for (const id of ids) {
        const current = model.getProvider(id);
        if (current === undefined) {
          const busy = store.getSnapshot().dialog;
          // This page's own removal is under way: its response settles everything.
          if (busy?.kind === "removeProvider" && busy.providerId === id && busy.busy) continue;
          abortCheck(id);
          if (remoteDialog()?.providerId === id) remoteAbort?.abort();
          actions.providerRemoved(id);
          continue;
        }
        const entry = state.forms[id];
        if (entry === undefined || entry.base === null || entry.base === current) continue;
        if (!sameProviderConnection(entry.base, current)) {
          clearModelChecksFor(current.models.map((item) => item.id));
        }
        // A form without changes follows the provider; one with changes waits for the conflict at its save.
        if (!entry.saving && !entry.removed && !isDirty(entry.form, entry.base)) actions.rebaseForm(current);
      }
      // Drop per-model checks whose model is gone from the mirror.
      const staleModelIds = (Object.keys(store.getSnapshot().modelChecks) as ModelId[]).filter(
        (id) => model.getModel(id) === undefined,
      );
      if (staleModelIds.length > 0) clearModelChecksFor(staleModelIds);
      // A dialog about one model, when that model went elsewhere. Its own request under way settles it itself.
      const dialog = store.getSnapshot().dialog;
      if (dialog === null || dialog.kind === "remote" || dialog.kind === "removeProvider" || dialog.busy) return;
      if (dialog.kind === "model") {
        if (
          dialog.base !== null &&
          model.getModel(dialog.base.id) === undefined &&
          dialog.failure?.kind !== "removed"
        ) {
          modelGone(dialog.token);
        }
      } else if (dialog.modelId !== null && model.getModel(dialog.modelId) === undefined) {
        // There is nothing left to confirm, and the button that asked is gone with the row.
        actions.closeDialog(dialog.token);
        actions.requestFocus({ kind: "fetch" });
      }
    },

    dispose() {
      for (const controller of checks.values()) controller.abort();
      checks.clear();
      for (const controller of modelChecks.values()) controller.abort();
      modelChecks.clear();
      remoteAbort?.abort();
      for (const cancel of [...timers]) cancel();
      timers.clear();
    },
  };
}
