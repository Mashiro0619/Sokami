// The dialogs for adding and editing one model as plain data: validation and the patch.

import type { ModelProviderId } from "@sokami/contracts";
import type { MessageKey } from "@sokami/desktop-i18n";
import type {
  AuthMode,
  CacheRetention,
  Model,
  ModelInput,
  ModelInputKind,
  ModelPatch,
  ModelProtocol,
  SupportedReasoningLevel,
} from "@sokami/host-models/protocol";
import { LIMITS, parseCompat, sameCompat, validateEndpointUrl } from "./form.ts";
import { sortLevels } from "./format.ts";
import type {} from "./locales/zh-CN.ts";

/** What the dialogs hold. The dialog for adding uses `modelId`, `name`, and optional `protocols`/`protocol`. */
export interface ModelForm {
  readonly modelId: string;
  readonly name: string;
  /** Preferred default protocol when explicit; `null` inherits provider default or first of `protocols`. */
  readonly protocol: ModelProtocol | null;
  /** Supported wire protocols (1–4 unique values); `null` = follow provider default protocol. */
  readonly protocols: readonly ModelProtocol[] | null;
  /** Empty = inherit provider's URL (auto-normalizing across protocols). */
  readonly baseUrl: string;
  /** Effective only when `baseUrl` is non-empty. */
  readonly fullUrl: boolean;
  /** The capacities as typed: digits only. */
  readonly contextWindow: string;
  readonly maxOutputTokens: string;
  readonly reasoningLevels: readonly SupportedReasoningLevel[];
  /** `null` = auto, `""` = force omit, non-empty = exact parameter value sent when reasoning is `off`. */
  readonly reasoningOffParam: string | null;
  /** Whether `input` includes `"image"`. */
  readonly supportsImage: boolean;
  /** `null` = inherit provider's `authMode`. */
  readonly authMode: AuthMode | null;
  /** `null` = inherit provider's `cacheRetention`. */
  readonly cacheRetention: CacheRetention | null;
  /** Per-model JSON compat override; blank = none. */
  readonly compat: string;
}

export type ModelFormField =
  | "modelId"
  | "name"
  | "baseUrl"
  | "contextWindow"
  | "maxOutputTokens"
  | "reasoningOffParam"
  | "compat";

export type ModelFormErrors = Readonly<Partial<Record<ModelFormField, MessageKey>>>;

/** The empty dialog for adding. */
export function newModelForm(): ModelForm {
  return {
    modelId: "",
    name: "",
    protocol: null,
    protocols: null,
    baseUrl: "",
    fullUrl: false,
    contextWindow: "",
    maxOutputTokens: "",
    reasoningLevels: [],
    reasoningOffParam: null,
    supportsImage: false,
    authMode: null,
    cacheRetention: null,
    compat: "",
  };
}

/** The dialog for editing, showing a model. */
export function formFromModel(model: Model): ModelForm {
  const protocols =
    model.protocols !== null && model.protocols.length > 0
      ? [...model.protocols]
      : model.protocol !== null
        ? [model.protocol]
        : null;
  const protocol =
    protocols === null
      ? null
      : model.protocol !== null && protocols.includes(model.protocol)
        ? model.protocol
        : (protocols[0] ?? null);
  return {
    modelId: model.modelId,
    name: model.name,
    protocol,
    protocols,
    baseUrl: model.baseUrl ?? "",
    fullUrl: model.baseUrl !== null && model.fullUrl,
    contextWindow: String(model.contextWindow),
    maxOutputTokens: String(model.maxOutputTokens),
    reasoningLevels: sortLevels(model.reasoningLevels),
    reasoningOffParam: model.reasoningOffParam,
    supportsImage: model.input.includes("image"),
    authMode: model.authMode,
    cacheRetention: model.cacheRetention,
    compat: model.compat === null ? "" : JSON.stringify(model.compat, null, 2),
  };
}

/** Whether any field inside the collapsible Advanced section of the Edit Model dialog is non-default. */
export function hasAdvancedModelConfig(form: ModelForm): boolean {
  return (
    form.baseUrl.trim() !== "" ||
    form.reasoningOffParam !== null ||
    form.authMode !== null ||
    form.cacheRetention !== null ||
    form.compat.trim() !== ""
  );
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

const ORDER: readonly ModelFormField[] = [
  "modelId",
  "name",
  "contextWindow",
  "maxOutputTokens",
  "baseUrl",
  "reasoningOffParam",
  "compat",
];

function firstOf(errors: ModelFormErrors): ModelFormField | undefined {
  return ORDER.find((field) => errors[field] !== undefined);
}

export type AddValidation =
  | { ok: true; input: ModelInput }
  | { ok: false; errors: ModelFormErrors; first: ModelFormField };

function sameProtocols(a: readonly ModelProtocol[] | null, b: readonly ModelProtocol[] | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((protocol, index) => protocol === right[index]);
}

function normalizeFormProtocols(form: Pick<ModelForm, "protocol" | "protocols">): {
  readonly protocol: ModelProtocol | null;
  readonly protocols: ModelProtocol[] | null;
} {
  if (form.protocols === null || form.protocols.length === 0) {
    return { protocol: form.protocol, protocols: null };
  }
  const unique = [...new Set(form.protocols)];
  const defaultProtocol =
    form.protocol !== null && unique.includes(form.protocol) ? form.protocol : (unique[0] ?? null);
  return { protocol: defaultProtocol, protocols: unique };
}

/** Checks the dialog for adding and gives the params of `model/create`: name and protocols only when set. */
export function validateAdd(form: ModelForm, providerId: ModelProviderId): AddValidation {
  const errors = nameErrors(form);
  const first = firstOf(errors);
  if (first !== undefined) return { ok: false, errors, first };
  const input: ModelInput = { providerId, modelId: form.modelId.trim() };
  const name = form.name.trim();
  if (name !== "") input.name = name;
  const normalized = normalizeFormProtocols(form);
  if (normalized.protocol !== null) input.protocol = normalized.protocol;
  if (normalized.protocols !== null) input.protocols = normalized.protocols;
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

  const trimmedUrl = form.baseUrl.trim();
  const effectiveFullUrl = trimmedUrl !== "" && form.fullUrl;
  const urlError = validateEndpointUrl(trimmedUrl, effectiveFullUrl, false);
  if (urlError !== undefined) errors.baseUrl = urlError;

  const offNormalized = form.reasoningOffParam === null ? null : form.reasoningOffParam.trim();
  if (offNormalized !== null && offNormalized.length > LIMITS.reasoningOffParamMaxLength) {
    errors.reasoningOffParam = "models.modelForm.error.reasoningOffTooLong";
  }

  const compat = parseCompat(form.compat);
  if (!compat.ok) errors.compat = compat.error;

  const first = firstOf(errors);
  if (first !== undefined || contextWindow === undefined || maxOutputTokens === undefined || !compat.ok) {
    return { ok: false, errors, first: first ?? "contextWindow" };
  }

  const patch: ModelPatch = {};
  const modelId = form.modelId.trim();
  const name = form.name.trim() === "" ? modelId : form.name.trim();
  const nextBaseUrl = trimmedUrl === "" ? null : trimmedUrl;
  const nextFullUrl = nextBaseUrl !== null && form.fullUrl;
  const nextInput: ModelInputKind[] = form.supportsImage ? ["text", "image"] : ["text"];
  const baseHasImage = base.input.includes("image");

  const normalized = normalizeFormProtocols(form);
  const baseNormalized = normalizeFormProtocols(formFromModel(base));

  if (modelId !== base.modelId) patch.modelId = modelId;
  if (name !== base.name) patch.name = name;
  if (normalized.protocol !== baseNormalized.protocol) {
    patch.protocol = normalized.protocol;
  }
  if (!sameProtocols(normalized.protocols, baseNormalized.protocols)) {
    patch.protocols = normalized.protocols;
  }
  if (nextBaseUrl !== base.baseUrl) patch.baseUrl = nextBaseUrl;
  if (nextFullUrl !== base.fullUrl) patch.fullUrl = nextFullUrl;
  if (contextWindow !== base.contextWindow) patch.contextWindow = contextWindow;
  if (maxOutputTokens !== base.maxOutputTokens) patch.maxOutputTokens = maxOutputTokens;
  if (!sameLevels(form.reasoningLevels, base.reasoningLevels)) patch.reasoningLevels = sortLevels(form.reasoningLevels);
  if (offNormalized !== base.reasoningOffParam) patch.reasoningOffParam = offNormalized;
  if (form.supportsImage !== baseHasImage) patch.input = nextInput;
  if (!sameCompat(compat.value, base.compat)) patch.compat = compat.value;
  if (form.authMode !== base.authMode) patch.authMode = form.authMode;
  if (form.cacheRetention !== base.cacheRetention) patch.cacheRetention = form.cacheRetention;
  return { ok: true, patch };
}

/** Whether the dialog for editing differs from `base`. An invalid form counts as changed: saving shows why. */
export function modelFormDirty(form: ModelForm, base: Model): boolean {
  const result = validateEdit(form, base);
  return !result.ok || Object.keys(result.patch).length > 0;
}
