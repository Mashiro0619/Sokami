// The view store of the desktop plugin `models`: what the models page shows beyond the configuration itself.

import type { ModelId, ModelProviderId } from "@sokami/contracts";
import type { Model, ModelProtocol, ModelProvider, RemoteModel } from "@sokami/host-models/protocol";
import { defineStore } from "@sokami/store";
import type { Notice } from "./errors.ts";
import {
  type FormErrors,
  type FormField,
  formFromProvider,
  isDirty,
  isNewProviderFormDirty,
  newProviderForm,
  type ProviderForm,
} from "./form.ts";
import type { ModelForm, ModelFormErrors, ModelFormField } from "./model-form.ts";

/** What the models page shows: the list, one provider, or the form for a new one. */
export type PageView =
  | { readonly kind: "list" }
  | { readonly kind: "provider"; readonly providerId: ModelProviderId }
  | { readonly kind: "new" };

/** Which form: a saved provider's, or the one for a provider being added. */
export type FormTarget = ModelProviderId | "new";

/** The connection check of one form (always checks the provider via its model list endpoint). */
export type CheckState =
  | { readonly status: "idle" }
  | { readonly status: "running" }
  | { readonly status: "ok"; readonly latencyMs: number }
  | { readonly status: "failed"; readonly notice: Notice }
  | { readonly status: "removed" };

/** The per-model connectivity test of one saved model. Absence from the map means idle. */
export type ModelCheckState =
  | { readonly status: "running"; readonly protocol?: ModelProtocol }
  | { readonly status: "ok"; readonly latencyMs: number; readonly protocol?: ModelProtocol }
  | { readonly status: "failed"; readonly notice: Notice; readonly protocol?: ModelProtocol };

/** Why the last save did not go through. A lost connection is not kept here. */
export type FormFailure =
  | { readonly kind: "conflict" }
  | { readonly kind: "removed" }
  | { readonly kind: "error"; readonly notice: Notice };

/** One connection form with everything that happened to it. */
export interface FormState {
  readonly form: ProviderForm;
  /** The provider the form was loaded from; `null` for a provider being added. */
  readonly base: ModelProvider | null;
  readonly errors: FormErrors;
  readonly saving: boolean;
  /** The save just went through: shown for a moment. */
  readonly justSaved: boolean;
  readonly failure: FormFailure | null;
  /** The connection ended while the provider was being added: it may or may not exist. */
  readonly interrupted: boolean;
  /** The provider was deleted elsewhere while the form had changes: the form is read-only. */
  readonly removed: boolean;
  readonly check: CheckState;
}

/** The "fetch from the service" dialog. */
export interface RemoteDialog {
  readonly kind: "remote";
  readonly token: number;
  readonly providerId: ModelProviderId;
  readonly phase:
    | { readonly status: "loading" }
    | { readonly status: "failed"; readonly notice: Notice }
    | { readonly status: "ready"; readonly models: readonly RemoteModel[] };
  readonly query: string;
  /** The upstream ids ticked by the user. */
  readonly selected: readonly string[];
  /** Opt-in toggle: assign native protocol (`Anthropic` / `Responses` / `Gemini`) by model name when adding. */
  readonly autoMatchProtocol: boolean;
  /** The upstream ids added while the dialog was open. */
  readonly added: readonly string[];
  /** The error text of each model whose add failed, by upstream id. */
  readonly failed: Readonly<Record<string, string>>;
  /** The batch under way: which model of how many. */
  readonly adding: { readonly index: number; readonly count: number } | null;
  /** "Stop" was pressed: no request follows the one under way. */
  readonly stopping: boolean;
  /** How many models the last batch left out; `null` before any batch. */
  readonly leftover: number | null;
}

/** The dialog for adding (`base` is `null`) or editing one model. */
export interface ModelDialog {
  readonly kind: "model";
  readonly token: number;
  readonly providerId: ModelProviderId;
  /** The model the dialog was opened with. */
  readonly base: Model | null;
  readonly form: ModelForm;
  readonly errors: ModelFormErrors;
  readonly busy: boolean;
  readonly failure: FormFailure | null;
}

/** The confirmation of a removal. */
export interface RemoveDialog {
  readonly kind: "removeModel" | "removeProvider";
  readonly token: number;
  readonly providerId: ModelProviderId;
  /** The model to remove; `null` when the provider itself goes. */
  readonly modelId: ModelId | null;
  readonly busy: boolean;
  readonly error: Notice | null;
}

export type DialogState = RemoteDialog | ModelDialog | RemoveDialog;

/** One move of the keyboard focus the interface still has to carry out. */
export type FocusTarget =
  | { readonly kind: "field"; readonly field: FormField; readonly select?: boolean }
  | { readonly kind: "modelField"; readonly field: ModelFormField }
  | { readonly kind: "providerRow"; readonly providerId: ModelProviderId }
  /**
   * A button there is one of: "add provider", "all providers", "fetch", "add manually", "remove provider", the
   * fetch dialog's main button, the model dialog's "cancel" (or "close").
   */
  | { readonly kind: "addProvider" | "back" | "fetch" | "addModel" | "removeProvider" | "remoteSubmit" | "modelClose" }
  | { readonly kind: "modelRow" | "modelTest" | "modelEdit" | "modelRemove"; readonly modelId: ModelId }
  | { readonly kind: "remoteItem"; readonly modelId: string };

/** The value of the `data-models-focus` attribute of the element a target names. */
export function focusKey(target: FocusTarget): string {
  switch (target.kind) {
    case "field":
    case "modelField":
      return `${target.kind}:${target.field}`;
    case "providerRow":
      return `${target.kind}:${target.providerId}`;
    case "modelRow":
    case "modelTest":
    case "modelEdit":
    case "modelRemove":
    case "remoteItem":
      return `${target.kind}:${target.modelId}`;
    default:
      return target.kind;
  }
}

/** Transient inline status banner shown on the provider list after config import or export. */
export type TransferNotice =
  | { readonly kind: "ok"; readonly notice: Notice }
  | { readonly kind: "error"; readonly notice: Notice };

export interface ModelsViewState {
  readonly page: PageView;
  /** The forms that were touched, by provider. A provider without one shows its saved content. */
  readonly forms: Readonly<Partial<Record<ModelProviderId, FormState>>>;
  /** The form for a provider being added; `null` when there is none. */
  readonly newForm: FormState | null;
  /** The per-model test state, by model id. Absence means idle. */
  readonly modelChecks: Readonly<Partial<Record<ModelId, ModelCheckState>>>;
  readonly dialog: DialogState | null;
  /** Counts dialogs: a request answers only the dialog that started it. */
  readonly dialogSeq: number;
  readonly pendingFocus: FocusTarget | null;
  /** Last config import/export result shown on the provider list. */
  readonly transferNotice: TransferNotice | null;
}

const IDLE: CheckState = { status: "idle" };

function freshForm(base: ModelProvider | null): FormState {
  return {
    form: base === null ? newProviderForm() : formFromProvider(base),
    base,
    errors: {},
    saving: false,
    justSaved: false,
    failure: null,
    interrupted: false,
    removed: false,
    check: IDLE,
  };
}

/** The form of `target` as the page shows it: the touched one, or a fresh one from `base`. */
export function formStateOf(state: ModelsViewState, target: FormTarget, base: ModelProvider | null): FormState {
  const existing = target === "new" ? state.newForm : state.forms[target];
  return existing ?? freshForm(base);
}

/** Whether the provider's row says "unsaved". */
export function hasUnsavedChanges(state: ModelsViewState, provider: ModelProvider): boolean {
  const entry = state.forms[provider.id];
  return entry !== undefined && entry.base !== null && isDirty(entry.form, entry.base);
}

function withoutKey<T extends object>(object: T, key: keyof T): T {
  const { [key]: _dropped, ...rest } = object;
  return rest as T;
}

function putForm(state: ModelsViewState, target: FormTarget, entry: FormState): ModelsViewState {
  return target === "new" ? { ...state, newForm: entry } : { ...state, forms: { ...state.forms, [target]: entry } };
}

function dropForm(state: ModelsViewState, target: FormTarget): ModelsViewState {
  if (target === "new") return state.newForm === null ? state : { ...state, newForm: null };
  return target in state.forms ? { ...state, forms: withoutKey(state.forms, target) } : state;
}

/** Changes a form that exists; a form that is gone (cancelled, removed) stays gone. */
function change(state: ModelsViewState, target: FormTarget, patch: Partial<FormState>): ModelsViewState {
  const existing = target === "new" ? state.newForm : state.forms[target];
  return existing == null ? state : putForm(state, target, { ...existing, ...patch });
}

/** Whether two forms agree in what a check depends on: a change to any of it makes the result stale. */
export function sameConnection(a: ProviderForm, b: ProviderForm): boolean {
  return (
    a.protocol === b.protocol &&
    a.baseUrl === b.baseUrl &&
    a.fullUrl === b.fullUrl &&
    a.apiKey === b.apiKey &&
    a.apiKeyEnv === b.apiKeyEnv &&
    a.authMode === b.authMode &&
    a.cacheRetention === b.cacheRetention &&
    a.headers === b.headers &&
    a.compat === b.compat &&
    a.proxyMode === b.proxyMode &&
    a.proxyUrl === b.proxyUrl
  );
}

/** Leaving a read-only form of a removed provider clears it. */
function leave(state: ModelsViewState): ModelsViewState {
  if (state.page.kind !== "provider") return state;
  const entry = state.forms[state.page.providerId];
  return entry?.removed === true ? dropForm(state, state.page.providerId) : state;
}

function samePage(a: PageView, b: PageView): boolean {
  return a.kind === b.kind && (a.kind !== "provider" || (b.kind === "provider" && a.providerId === b.providerId));
}

function show(state: ModelsViewState, page: PageView): ModelsViewState {
  if (samePage(state.page, page)) return state;
  return { ...leave(state), page };
}

/** Creates the store the page, the dialogs and the commands share. Every operation returns the same state when nothing changes. */
export function createModelsViewStore() {
  return defineStore({
    init: (): ModelsViewState => ({
      page: { kind: "list" },
      forms: {},
      newForm: null,
      modelChecks: {},
      dialog: null,
      dialogSeq: 0,
      pendingFocus: null,
      transferNotice: null,
    }),
    actions: {
      showList: (state) => show(state, { kind: "list" }),
      showProvider: (state, providerId: ModelProviderId) => show(state, { kind: "provider", providerId }),
      /** Shows the form for a new provider: the one left unsaved, or a fresh one. */
      showNew: (state) => {
        const next = show(state, { kind: "new" });
        return next.newForm === null ? { ...next, newForm: freshForm(null) } : next;
      },
      /**
       * The page is going away (another settings page, the workbench): a read-only form does not survive it,
       * and an untouched new-provider form resets back to the provider list.
       */
      leavePage: (state) => {
        if (state.page.kind === "new" && (state.newForm === null || !isNewProviderFormDirty(state.newForm.form))) {
          return { ...state, newForm: null, page: { kind: "list" } };
        }
        const next = leave(state);
        return next === state ? state : { ...next, page: { kind: "list" } };
      },

      /** Replaces the content of a form, creating its entry on the first edit. A stale check result goes. */
      editForm: (state, target: FormTarget, base: ModelProvider | null, form: ProviderForm) => {
        const entry = formStateOf(state, target, base);
        if (entry.form === form || entry.removed || entry.saving) return state;
        const stale = !sameConnection(entry.form, form) && entry.check.status !== "running";
        return putForm(state, target, { ...entry, form, justSaved: false, check: stale ? IDLE : entry.check });
      },
      setFormErrors: (state, target: FormTarget, base: ModelProvider | null, errors: FormErrors) => {
        const entry = formStateOf(state, target, base);
        const same =
          Object.keys(errors).length === Object.keys(entry.errors).length &&
          Object.entries(errors).every(([field, message]) => entry.errors[field as FormField] === message);
        return same ? state : putForm(state, target, { ...entry, errors });
      },
      saveStarted: (state, target: FormTarget, base: ModelProvider | null) =>
        putForm(state, target, {
          ...formStateOf(state, target, base),
          errors: {},
          saving: true,
          justSaved: false,
          failure: null,
          interrupted: false,
        }),
      saveFailed: (state, target: FormTarget, failure: FormFailure) =>
        change(state, target, { saving: false, failure }),
      /** The connection ended during the save. Only for a new provider is that worth remembering. */
      saveInterrupted: (state, target: FormTarget) =>
        change(state, target, { saving: false, interrupted: target === "new" }),
      /** `modelProvider/update` went through: the form is the saved content again. */
      saveSucceeded: (state, provider: ModelProvider) => {
        const entry = state.forms[provider.id];
        if (entry === undefined) return state;
        return putForm(state, provider.id, { ...freshForm(provider), check: entry.check, justSaved: true });
      },
      /** `modelProvider/create` went through: the new form is done and the page shows the provider. */
      createSucceeded: (state, provider: ModelProvider) => ({
        ...state,
        newForm: null,
        page: { kind: "provider", providerId: provider.id },
      }),
      clearSaved: (state, providerId: ModelProviderId) =>
        state.forms[providerId]?.justSaved === true ? change(state, providerId, { justSaved: false }) : state,
      /** "Cancel": the changes go. A new provider's form goes with them, back to the list. */
      cancelForm: (state, target: FormTarget) => {
        const next = dropForm(state, target);
        return target === "new" && next.page.kind === "new" ? { ...next, page: { kind: "list" } } : next;
      },
      /** Loads the provider as it is now: after "discard my changes", and for a form without changes. */
      rebaseForm: (state, provider: ModelProvider) => {
        const entry = state.forms[provider.id];
        if (entry === undefined || entry.base === provider) return state;
        return putForm(state, provider.id, { ...freshForm(provider), check: entry.check, justSaved: entry.justSaved });
      },
      dismissInterrupted: (state) =>
        state.newForm?.interrupted === true ? change(state, "new", { interrupted: false }) : state,

      checkStarted: (state, target: FormTarget, base: ModelProvider | null) =>
        putForm(state, target, { ...formStateOf(state, target, base), errors: {}, check: { status: "running" } }),
      /** The check ended; `idle` when it was cancelled or its result is of no use any more. */
      checkFinished: (state, target: FormTarget, check: CheckState) => {
        const existing = target === "new" ? state.newForm : state.forms[target];
        return existing == null || existing.check.status !== "running" ? state : change(state, target, { check });
      },

      modelCheckStarted: (state, modelId: ModelId, protocol?: ModelProtocol) =>
        state.modelChecks[modelId]?.status === "running"
          ? state
          : {
              ...state,
              modelChecks: {
                ...state.modelChecks,
                [modelId]: { status: "running", ...(protocol === undefined ? {} : { protocol }) },
              },
            },
      /** The per-model test ended; `null` when cancelled or no longer relevant. */
      modelCheckFinished: (state, modelId: ModelId, result: ModelCheckState | null) => {
        if (state.modelChecks[modelId]?.status !== "running") return state;
        return result === null
          ? { ...state, modelChecks: withoutKey(state.modelChecks, modelId) }
          : { ...state, modelChecks: { ...state.modelChecks, [modelId]: result } };
      },
      clearModelChecks: (state, modelIds: readonly ModelId[]) => {
        const drop = modelIds.filter((id) => id in state.modelChecks);
        if (drop.length === 0) return state;
        const next = { ...state.modelChecks };
        for (const id of drop) delete next[id];
        return { ...state, modelChecks: next };
      },

      /**
       * `modelProvider/removed`. Nothing changes while this page's own removal of it is under way. A form with
       * changes that is being looked at becomes read-only; everything else about the provider is forgotten.
       */
      providerRemoved: (state, providerId: ModelProviderId) => {
        const dialog = state.dialog;
        if (dialog?.kind === "removeProvider" && dialog.providerId === providerId && dialog.busy) return state;
        const viewing = state.page.kind === "provider" && state.page.providerId === providerId;
        const entry = state.forms[providerId];
        const closed = dialog !== null && dialog.providerId === providerId ? { ...state, dialog: null } : state;
        if (viewing && entry !== undefined && entry.base !== null && isDirty(entry.form, entry.base)) {
          if (entry.removed) return closed;
          return putForm(closed, providerId, { ...entry, removed: true, saving: false, failure: null, check: IDLE });
        }
        const next = dropForm(closed, providerId);
        return viewing ? { ...next, page: { kind: "list" } } : next;
      },
      /** This page removed the provider itself: its form goes and the list shows. */
      providerDeleted: (state, providerId: ModelProviderId) => {
        const next = dropForm(state, providerId);
        const viewing = next.page.kind === "provider" && next.page.providerId === providerId;
        const closed = next.dialog !== null && next.dialog.providerId === providerId ? { ...next, dialog: null } : next;
        return viewing ? { ...closed, page: { kind: "list" } } : closed;
      },

      /** Opens a dialog, replacing any other. Its token is `dialogSeq` afterwards. */
      openDialog: (state, dialog: DialogInit) => {
        const token = state.dialogSeq + 1;
        return { ...state, dialogSeq: token, dialog: { ...dialog, token } as DialogState };
      },
      /** Closes the dialog; with a token, only the dialog that has it. */
      closeDialog: (state, token?: number) =>
        state.dialog === null || (token !== undefined && state.dialog.token !== token)
          ? state
          : { ...state, dialog: null },
      /** Changes the dialog with this token; a dialog that was closed or replaced since is left alone. */
      patchRemote: (state, token: number, patch: Partial<Omit<RemoteDialog, "kind" | "token" | "providerId">>) =>
        state.dialog?.kind === "remote" && state.dialog.token === token
          ? { ...state, dialog: { ...state.dialog, ...patch } }
          : state,
      patchModelDialog: (state, token: number, patch: Partial<Omit<ModelDialog, "kind" | "token" | "providerId">>) =>
        state.dialog?.kind === "model" && state.dialog.token === token
          ? { ...state, dialog: { ...state.dialog, ...patch } }
          : state,
      patchRemove: (state, token: number, patch: Partial<Pick<RemoveDialog, "busy" | "error">>) =>
        state.dialog !== null &&
        (state.dialog.kind === "removeModel" || state.dialog.kind === "removeProvider") &&
        state.dialog.token === token
          ? { ...state, dialog: { ...state.dialog, ...patch } }
          : state,
      /** One model of the batch was answered. */
      remoteItemDone: (state, token: number, modelId: string, outcome: "added" | { readonly failed: string }) => {
        const dialog = state.dialog;
        if (dialog?.kind !== "remote" || dialog.token !== token) return state;
        if (outcome === "added") {
          return {
            ...state,
            dialog: {
              ...dialog,
              added: dialog.added.includes(modelId) ? dialog.added : [...dialog.added, modelId],
              failed: modelId in dialog.failed ? withoutKey(dialog.failed, modelId) : dialog.failed,
            },
          };
        }
        return { ...state, dialog: { ...dialog, failed: { ...dialog.failed, [modelId]: outcome.failed } } };
      },

      requestFocus: (state, target: FocusTarget) => ({ ...state, pendingFocus: target }),
      consumeFocus: (state) => (state.pendingFocus === null ? state : { ...state, pendingFocus: null }),
      setTransferNotice: (state, transferNotice: TransferNotice | null) =>
        state.transferNotice === transferNotice ? state : { ...state, transferNotice },
    },
  });
}

/** A dialog before the store gives it its token. */
export type DialogInit = Omit<RemoteDialog, "token"> | Omit<ModelDialog, "token"> | Omit<RemoveDialog, "token">;

/** The store's handle. */
export type ModelsViewStore = ReturnType<typeof createModelsViewStore>;
