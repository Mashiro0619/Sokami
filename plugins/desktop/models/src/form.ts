// The connection form of a model provider as plain data: validation, the patch, the draft and the conflict comparison.

import type { JsonObject, JsonValue } from "@sokami/contracts";
import type { MessageKey } from "@sokami/desktop-i18n";
import type {
  ModelLimits,
  ModelProtocol,
  ModelProvider,
  ModelProviderDraft,
  ModelProviderInput,
  ModelProviderPatch,
} from "@sokami/host-models/protocol";
import type {} from "./locales/zh-CN.ts";

/** The Host's limits; the two ends disagreeing is a type error. */
export const LIMITS: ModelLimits = {
  providerNameMaxLength: 100,
  modelNameMaxLength: 200,
  modelIdMaxLength: 200,
  maxHeaders: 32,
  headerValueMaxLength: 8192,
  compatMaxBytes: 16384,
};

/** The most characters an API key can have; the Host's `API_KEY_MAX_LENGTH`. */
export const API_KEY_MAX_LENGTH = 8192;

/** The protocols in the order the form offers them. */
export const PROTOCOLS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
] as const satisfies readonly ModelProtocol[];

/** The default name of each protocol, in the current language. */
export type DefaultNames = Readonly<Record<ModelProtocol, string>>;

/** One custom header of the form. `id` only tells the rows apart. */
export interface HeaderRow {
  readonly id: number;
  readonly name: string;
  readonly value: string;
}

/** What the form does to the saved API key. `replace` with a blank value changes nothing. */
export type KeyEdit =
  | { readonly mode: "keep" }
  | { readonly mode: "replace"; readonly value: string }
  | { readonly mode: "clear" };

export interface ProviderForm {
  /** `null`: not touched yet, the default name of the protocol stands in. */
  readonly name: string | null;
  readonly protocol: ModelProtocol;
  readonly baseUrl: string;
  readonly apiKey: KeyEdit;
  readonly headers: readonly HeaderRow[];
  /** The compat settings as the user typed them; blank is "decide automatically". */
  readonly compat: string;
}

/** A field an error can stand below. */
export type FormField = "name" | "baseUrl" | "apiKey" | "compat" | `header.${number}.name` | `header.${number}.value`;

export type FormErrors = Readonly<Partial<Record<FormField, MessageKey>>>;

/** The form's content once it is valid. */
export interface FormValues {
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  /** A key typed in; `undefined` when none was. */
  newKey: string | undefined;
  headers: Record<string, string>;
  compat: JsonObject | null;
}

export type FormValidation = { ok: true; values: FormValues } | { ok: false; errors: FormErrors; first: FormField };

const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_VALUE_FORBIDDEN = /[\r\n\0]/;
const KEY_CHARACTERS = /^[\x21-\x7E]+$/;

/** The form for a provider that does not exist yet. */
export function newProviderForm(): ProviderForm {
  return {
    name: null,
    protocol: "openai-completions",
    baseUrl: "",
    apiKey: { mode: "replace", value: "" },
    headers: [],
    compat: "",
  };
}

/** The form showing a saved provider. */
export function formFromProvider(provider: ModelProvider): ProviderForm {
  return {
    name: provider.name,
    protocol: provider.protocol,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey.set ? { mode: "keep" } : { mode: "replace", value: "" },
    headers: Object.entries(provider.headers).map(([name, value], id) => ({ id, name, value })),
    compat: provider.compat === null ? "" : JSON.stringify(provider.compat, null, 2),
  };
}

/** The name the form stands for. */
export function formName(form: ProviderForm, names: DefaultNames): string {
  return form.name ?? names[form.protocol];
}

/** The id for a header row added to `form`. */
export function nextHeaderId(form: ProviderForm): number {
  return form.headers.reduce((max, row) => Math.max(max, row.id), -1) + 1;
}

function validateUrl(text: string): MessageKey | undefined {
  if (text === "") return "models.form.error.urlRequired";
  if (!URL.canParse(text)) return "models.form.error.urlInvalid";
  const url = new URL(text);
  if (url.protocol !== "http:" && url.protocol !== "https:") return "models.form.error.urlInvalid";
  // `search` and `hash` are empty for a bare "?" or "#": the text itself is checked.
  if (text.includes("?") || text.includes("#")) return "models.form.error.urlQuery";
  if (url.username !== "" || url.password !== "") return "models.form.error.urlCredentials";
  return undefined;
}

type CompatResult = { ok: true; value: JsonObject | null } | { ok: false; error: MessageKey };

function parseCompat(text: string): CompatResult {
  if (text.trim() === "") return { ok: true, value: null };
  let value: JsonValue;
  try {
    value = JSON.parse(text) as JsonValue;
  } catch {
    return { ok: false, error: "models.form.error.compatSyntax" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "models.form.error.compatShape" };
  }
  if (new TextEncoder().encode(JSON.stringify(value)).length > LIMITS.compatMaxBytes) {
    return { ok: false, error: "models.form.error.compatShape" };
  }
  return { ok: true, value };
}

/**
 * Checks the form by the rules of the Host's params schemas, plus one of its own: header names do not repeat.
 * `scope` is what the values are for: checking the connection does not look at the name.
 */
export function validateProviderForm(form: ProviderForm, names: DefaultNames, scope: "save" | "check"): FormValidation {
  const errors: Partial<Record<FormField, MessageKey>> = {};
  const name = formName(form, names).trim();
  if (scope === "save") {
    if (name === "") errors.name = "models.form.error.nameRequired";
    else if (name.length > LIMITS.providerNameMaxLength) errors.name = "models.form.error.nameTooLong";
  }
  const baseUrl = form.baseUrl.trim();
  const urlError = validateUrl(baseUrl);
  if (urlError !== undefined) errors.baseUrl = urlError;

  let newKey: string | undefined;
  if (form.apiKey.mode === "replace") {
    const key = form.apiKey.value.trim();
    if (key !== "") {
      if (!KEY_CHARACTERS.test(key) || key.length > API_KEY_MAX_LENGTH)
        errors.apiKey = "models.form.error.keyCharacters";
      else newKey = key;
    }
  }

  const headers: Record<string, string> = {};
  const seen = new Set<string>();
  for (const row of form.headers) {
    const headerName = row.name.trim();
    if (!HTTP_TOKEN.test(headerName)) errors[`header.${row.id}.name`] = "models.form.error.headerName";
    else if (seen.has(headerName.toLowerCase())) errors[`header.${row.id}.name`] = "models.form.error.headerDuplicate";
    seen.add(headerName.toLowerCase());
    if (HEADER_VALUE_FORBIDDEN.test(row.value) || row.value.length > LIMITS.headerValueMaxLength) {
      errors[`header.${row.id}.value`] = "models.form.error.headerValue";
    }
    headers[headerName] = row.value;
  }

  const compat = parseCompat(form.compat);
  if (!compat.ok) errors.compat = compat.error;

  const first = fieldOrder(form).find((field) => errors[field] !== undefined);
  if (first !== undefined || !compat.ok) return { ok: false, errors, first: first ?? "compat" };
  return { ok: true, values: { name, protocol: form.protocol, baseUrl, newKey, headers, compat: compat.value } };
}

/** The fields in the order the form shows them. */
export function fieldOrder(form: ProviderForm): FormField[] {
  return [
    "name",
    "baseUrl",
    "apiKey",
    ...form.headers.flatMap((row): FormField[] => [`header.${row.id}.name`, `header.${row.id}.value`]),
    "compat",
  ];
}

/** A hint below the base URL. None of them stops a save. */
export interface UrlWarning {
  message: MessageKey;
  params?: { url: string };
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

/** The hints for a base URL; none while it does not parse. */
export function urlWarnings(protocol: ModelProtocol, baseUrl: string): UrlWarning[] {
  const text = baseUrl.trim();
  if (validateUrl(text) !== undefined) return [];
  const url = new URL(text);
  const warnings: UrlWarning[] = [];
  if (url.protocol === "http:" && !isLoopback(url.hostname)) warnings.push({ message: "models.form.warnPlainHttp" });
  const path = url.pathname.replace(/\/+$/, "");
  if (protocol === "anthropic-messages") {
    if (path.endsWith("/v1")) warnings.push({ message: "models.form.warnAnthropicV1" });
  } else if (path === "") {
    warnings.push({ message: "models.form.warnOpenAiNoPath", params: { url: text.replace(/\/+$/, "") } });
  }
  return warnings;
}

/** JSON text that does not depend on the order of object keys. */
function canonical(value: JsonValue): string {
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const object: JsonObject = value;
  const members = Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(object[key] ?? null)}`);
  return `{${members.join(",")}}`;
}

function sameHeaders(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

function sameCompat(a: JsonObject | null, b: JsonObject | null): boolean {
  return canonical(a) === canonical(b);
}

/** The params of `modelProvider/create`. */
export function providerInput(values: FormValues): ModelProviderInput {
  const input: ModelProviderInput = {
    name: values.name,
    protocol: values.protocol,
    baseUrl: values.baseUrl,
    headers: values.headers,
    compat: values.compat,
  };
  if (values.newKey !== undefined) input.apiKey = values.newKey;
  return input;
}

/** The patch of `modelProvider/update`: only what differs from `base`, the provider the form was loaded from. */
export function providerPatch(values: FormValues, keyEdit: KeyEdit, base: ModelProvider): ModelProviderPatch {
  const patch: ModelProviderPatch = {};
  if (values.name !== base.name) patch.name = values.name;
  if (values.protocol !== base.protocol) patch.protocol = values.protocol;
  if (values.baseUrl !== base.baseUrl) patch.baseUrl = values.baseUrl;
  if (keyEdit.mode === "clear") {
    if (base.apiKey.set) patch.apiKey = null;
  } else if (values.newKey !== undefined) {
    patch.apiKey = values.newKey;
  }
  if (!sameHeaders(values.headers, base.headers)) patch.headers = values.headers;
  if (!sameCompat(values.compat, base.compat)) patch.compat = values.compat;
  return patch;
}

/** Whether the form differs from `base`. It does not need a valid form: what cannot be compared counts as changed. */
export function isDirty(form: ProviderForm, base: ModelProvider): boolean {
  if ((form.name ?? base.name).trim() !== base.name) return true;
  if (form.protocol !== base.protocol || form.baseUrl.trim() !== base.baseUrl) return true;
  if (form.apiKey.mode === "clear" && base.apiKey.set) return true;
  if (form.apiKey.mode === "replace" && form.apiKey.value.trim() !== "") return true;
  const headers: Record<string, string> = {};
  for (const row of form.headers) headers[row.name.trim()] = row.value;
  if (Object.keys(headers).length !== form.headers.length || !sameHeaders(headers, base.headers)) return true;
  const compat = parseCompat(form.compat);
  return !compat.ok || !sameCompat(compat.value, base.compat);
}

/**
 * The params of `modelProvider/check` for the form as it stands. `base` is the saved provider, `null` while
 * adding one.
 */
export function checkDraft(values: FormValues, keyEdit: KeyEdit, base: ModelProvider | null): ModelProviderDraft {
  const draft: ModelProviderDraft = {
    protocol: values.protocol,
    baseUrl: values.baseUrl,
    headers: values.headers,
    compat: values.compat,
  };
  if (base !== null) draft.providerId = base.id;
  if (values.newKey !== undefined) draft.apiKey = values.newKey;
  // A saved key that was not touched is left to the Host; everything else is "no key".
  else if (base === null || !base.apiKey.set || keyEdit.mode === "clear") draft.apiKey = null;
  return draft;
}

/** Whether a request made from `draft` carries a key. */
export function draftSendsKey(draft: ModelProviderDraft, base: ModelProvider | null): boolean {
  if (typeof draft.apiKey === "string") return true;
  return draft.apiKey === undefined && base !== null && base.apiKey.set;
}

/** The params of `modelProvider/listRemoteModels`: the saved connection, with the saved key. */
export function remoteDraft(provider: ModelProvider): ModelProviderDraft {
  return {
    providerId: provider.id,
    protocol: provider.protocol,
    baseUrl: provider.baseUrl,
    headers: provider.headers,
    compat: provider.compat,
  };
}

/** One field somebody else changed since the form was loaded, with its value now. The key never shows its content. */
export type ConflictField =
  | { field: "name" | "baseUrl"; value: string }
  | { field: "protocol"; value: ModelProtocol }
  | { field: "apiKey"; change: "replaced" | "cleared" | "set" }
  | { field: "headers"; value: Record<string, string> }
  | { field: "compat"; value: JsonObject | null };

/** What differs between the provider the form was loaded from and the mirror's now, in the order of the form. */
export function conflictFields(loaded: ModelProvider, current: ModelProvider): ConflictField[] {
  const fields: ConflictField[] = [];
  if (loaded.name !== current.name) fields.push({ field: "name", value: current.name });
  if (loaded.protocol !== current.protocol) fields.push({ field: "protocol", value: current.protocol });
  if (loaded.baseUrl !== current.baseUrl) fields.push({ field: "baseUrl", value: current.baseUrl });
  if (loaded.apiKey.set !== current.apiKey.set) {
    fields.push({ field: "apiKey", change: current.apiKey.set ? "set" : "cleared" });
  } else if (loaded.apiKey.hint !== current.apiKey.hint) {
    fields.push({ field: "apiKey", change: "replaced" });
  }
  if (!sameHeaders(loaded.headers, current.headers)) fields.push({ field: "headers", value: current.headers });
  if (!sameCompat(loaded.compat, current.compat)) fields.push({ field: "compat", value: current.compat });
  return fields;
}
