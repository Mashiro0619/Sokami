// The two commands of the desktop plugin `models` and the operations of the models page: what a button does.

import type { ModelId, ModelProviderId } from "@sokami/contracts";
import {
  classifiedNotice,
  isCancelled,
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
  validateProviderForm,
} from "./form.ts";
import { hostOf } from "./format.ts";
import type { ModelsModel } from "./model.ts";
import { formFromModel, type ModelForm, newModelForm, validateAdd, validateEdit } from "./model-form.ts";
import { pendingSelection, runBatch } from "./remote.ts";
import {
  type CheckState,
  type DialogState,
  type FocusTarget,
  type FormTarget,
  formStateOf,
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

  openRemote(providerId: ModelProviderId): void;
  retryRemote(): void;
  changeRemote(input: { query?: string; selected?: readonly string[] }): void;
  submitRemote(): Promise<void>;
  stopRemote(): void;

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

/** Creates the handlers. What they want the interface to show goes through the view store. */
export function createModelsCommands(options: ModelsCommandsOptions): ModelsCommands {
  const { model, store } = options;
  const actions = store.actions;
  /** The check under way of each form. Not in the store: a controller is not view state. */
  const checks = new Map<FormTarget, AbortController>();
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
        actions.createSucceeded(provider);
        // A new provider is of no use without models: fetching them is the next step.
        openRemote(provider.id);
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
    if (entry === undefined || entry.removed || entry.check.status === "running") return;
    const result = validateProviderForm(entry.form, options.names(), "check");
    if (!result.ok) {
      actions.setFormErrors(target, entry.base, result.errors);
      actions.requestFocus({ kind: "field", field: result.first });
      return;
    }
    const base = entry.base;
    const draft = checkDraft(result.values, entry.form.apiKey, base);
    // The Host uses the provider's oldest model for the request: the first one of the mirror.
    const checkModel = base === null ? undefined : model.getProvider(base.id)?.models[0];
    const controller = new AbortController();
    checks.set(target, controller);
    actions.checkStarted(target, base);
    // Read back from the store: a provider without a touched form gets its entry only now.
    const checked = entryOf(target)?.form;
    let outcome: CheckState;
    try {
      const answer = await model.checkProvider(draft, controller.signal);
      if (answer.type === "ok") {
        outcome = {
          status: "ok",
          via: answer.via,
          latencyMs: answer.latencyMs,
          modelName: answer.via === "request" ? (checkModel?.name ?? null) : null,
        };
      } else {
        const context = { host: hostOf(result.values.baseUrl), sentKey: draftSendsKey(draft, base) };
        outcome = {
          status: "failed",
          notice: classifiedNotice(
            answer.error,
            checkModel === undefined ? context : { ...context, checkModelId: checkModel.modelId },
          ),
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
                  sentKey: provider.apiKey.set,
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
    if (model.getProvider(providerId) === undefined) return;
    actions.openDialog({
      kind: "remote",
      providerId,
      phase: { status: "loading" },
      query: "",
      selected: [],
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
    const { token, providerId } = dialog;
    const models = dialog.phase.models;
    const pending = pendingSelection(models, dialog.selected, dialog.added);
    if (pending.length === 0) return;
    actions.patchRemote(token, {
      adding: { index: 1, count: pending.length },
      stopping: false,
      failed: {},
      leftover: null,
    });
    const end = await runBatch({
      providerId,
      models: pending,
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
      try {
        const created = await model.createModel(result.input);
        actions.closeDialog(token);
        actions.requestFocus({ kind: "modelRow", modelId: created.id });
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
      actions.closeDialog(token);
      actions.requestFocus(neighbour === undefined ? { kind: "fetch" } : { kind: "modelRow", modelId: neighbour.id });
      return;
    }
    const providers = model.providers();
    const index = providers.findIndex((item) => item.id === providerId);
    const next = index === -1 ? undefined : providers[index + 1];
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

    openRemote,
    retryRemote: () => void loadRemote(),
    changeRemote(input) {
      const dialog = remoteDialog();
      if (dialog === undefined || dialog.adding !== null) return;
      actions.patchRemote(dialog.token, {
        ...(input.query === undefined ? {} : { query: input.query }),
        ...(input.selected === undefined ? {} : { selected: input.selected }),
      });
    },
    submitRemote,
    stopRemote() {
      const dialog = remoteDialog();
      if (dialog !== undefined && dialog.adding !== null) actions.patchRemote(dialog.token, { stopping: true });
    },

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
      if (dialog !== undefined && !dialog.busy) actions.patchModelDialog(dialog.token, { form });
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
        // A form without changes follows the provider; one with changes waits for the conflict at its save.
        if (!entry.saving && !entry.removed && !isDirty(entry.form, entry.base)) actions.rebaseForm(current);
      }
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
      remoteAbort?.abort();
      for (const cancel of [...timers]) cancel();
      timers.clear();
    },
  };
}
