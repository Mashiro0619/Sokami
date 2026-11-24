// The dialogs for adding and editing one model as plain data: validation and the patch.

import type { ModelProviderId } from "@sokami/contracts";
import type { MessageKey } from "@sokami/desktop-i18n";
import type { Model, ModelInput, ModelPatch, SupportedReasoningLevel } from "@sokami/host-models/protocol";
import { LIMITS } from "./form.ts";
import { sortLevels } from "./format.ts";
import type {} from "./locales/zh-CN.ts";

/** What the dialogs hold. The dialog for adding only uses the first two. */
export interface ModelForm {
  readonly modelId: string;
  readonly name: string;
  /** The capacities as typed: digits only. */
  readonly contextWindow: string;
  readonly maxOutputTokens: string;
  readonly reasoningLevels: readonly SupportedReasoningLevel[];
}

export type ModelFormField = "modelId" | "name" | "contextWindow" | "maxOutputTokens";

export type ModelFormErrors = Readonly<Partial<Record<ModelFormField, MessageKey>>>;

/** The empty dialog for adding. */
export function newModelForm(): ModelForm {
  return { modelId: "", name: "", contextWindow: "", maxOutputTokens: "", reasoningLevels: [] };
}

/** The dialog for editing, showing a model. */
export function formFromModel(model: Model): ModelForm {
  return {
    modelId: model.modelId,
    name: model.name,
    contextWindow: String(model.contextWindow),
    maxOutputTokens: String(model.maxOutputTokens),
    reasoningLevels: sortLevels(model.reasoningLevels),
  };
}

/** A typed capacity as a number; `undefined` unless it is a positive integer. */
export function parseTokens(text: string): number | undefined {
  const trimmed = text.trim();
  if (!/^[0-9]+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function nameErrors(form: ModelForm): Partial<Record<ModelFormField, MessageKey>> {
  const errors: Partial<Record<ModelFormField, MessageKey>> = {};
  const modelId = form.modelId.trim();
  if (modelId === "") errors.modelId = "models.modelForm.error.idRequired";
  else if (modelId.length > LIMITS.modelIdMaxLength) errors.modelId = "models.modelForm.error.tooLong";
  if (form.name.trim().length > LIMITS.modelNameMaxLength) errors.name = "models.modelForm.error.tooLong";
  return errors;
}

const ORDER: readonly ModelFormField[] = ["modelId", "name", "contextWindow", "maxOutputTokens"];

function firstOf(errors: ModelFormErrors): ModelFormField | undefined {
  return ORDER.find((field) => errors[field] !== undefined);
}

export type AddValidation =
  | { ok: true; input: ModelInput }
  | { ok: false; errors: ModelFormErrors; first: ModelFormField };

/** Checks the dialog for adding and gives the params of `model/create`: the name only when one was typed. */
export function validateAdd(form: ModelForm, providerId: ModelProviderId): AddValidation {
  const errors = nameErrors(form);
  const first = firstOf(errors);
  if (first !== undefined) return { ok: false, errors, first };
  const input: ModelInput = { providerId, modelId: form.modelId.trim() };
  const name = form.name.trim();
  if (name !== "") input.name = name;
  return { ok: true, input };
}

export type EditValidation =
  | { ok: true; patch: ModelPatch }
  | { ok: false; errors: ModelFormErrors; first: ModelFormField };

function sameLevels(a: readonly SupportedReasoningLevel[], b: readonly SupportedReasoningLevel[]): boolean {
  const left = sortLevels(a);
  const right = sortLevels(b);
  return left.length === right.length && left.every((level, index) => level === right[index]);
}

/**
 * Checks the dialog for editing and gives the patch of `model/update`: only what differs from `base`, the
 * model the dialog was opened with. A cleared name is saved as the model id.
 */
export function validateEdit(form: ModelForm, base: Model): EditValidation {
  const errors = nameErrors(form);
  const contextWindow = parseTokens(form.contextWindow);
  const maxOutputTokens = parseTokens(form.maxOutputTokens);
  if (contextWindow === undefined) errors.contextWindow = "models.modelForm.error.notPositive";
  if (maxOutputTokens === undefined) errors.maxOutputTokens = "models.modelForm.error.notPositive";
  else if (contextWindow !== undefined && maxOutputTokens > contextWindow) {
    errors.maxOutputTokens = "models.modelForm.error.outputTooLarge";
  }
  const first = firstOf(errors);
  if (first !== undefined || contextWindow === undefined || maxOutputTokens === undefined) {
    return { ok: false, errors, first: first ?? "contextWindow" };
  }
  const patch: ModelPatch = {};
  const modelId = form.modelId.trim();
  const name = form.name.trim() === "" ? modelId : form.name.trim();
  if (modelId !== base.modelId) patch.modelId = modelId;
  if (name !== base.name) patch.name = name;
  if (contextWindow !== base.contextWindow) patch.contextWindow = contextWindow;
  if (maxOutputTokens !== base.maxOutputTokens) patch.maxOutputTokens = maxOutputTokens;
  if (!sameLevels(form.reasoningLevels, base.reasoningLevels)) patch.reasoningLevels = sortLevels(form.reasoningLevels);
  return { ok: true, patch };
}

/** Whether the dialog for editing differs from `base`. An invalid form counts as changed: saving shows why. */
export function modelFormDirty(form: ModelForm, base: Model): boolean {
  const result = validateEdit(form, base);
  return !result.ok || Object.keys(result.patch).length > 0;
}
