// The connection form of a model provider as plain data: validation, the patch, the draft and the conflict comparison.

import type { JsonObject, JsonValue } from "@sokami/contracts";
import type { MessageKey } from "@sokami/desktop-i18n";
import type {
  AuthMode,
  CacheRetention,
  ModelLimits,
  ModelProtocol,
  ModelProvider,
  ModelProviderDraft,
  ModelProviderInput,
  ModelProviderPatch,
  ProviderProxy,
} from "@sokami/host-models/protocol";
import type {} from "./locales/zh-CN.ts";

/** The Host's limits; the two ends disagreeing is a type error. */
export const LIMITS: ModelLimits = {
  providerNameMaxLength: 100,
  modelNameMaxLength: 200,
  modelIdMaxLength: 200,
  apiKeyEnvMaxLength: 128,
  reasoningOffParamMaxLength: 64,
  proxyUrlMaxLength: 2048,
  noProxyMaxLength: 4096,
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
  "google-generative-ai",
] as const satisfies readonly ModelProtocol[];

/** The auth header modes offered by the form. */
export const AUTH_MODES = ["default", "bearer"] as const satisfies readonly AuthMode[];

/** Prompt cache retention modes offered by the form. */
export const CACHE_RETENTIONS = ["none", "short", "long"] as const satisfies readonly CacheRetention[];

/**
 * Whether routing `modelId` over `protocol` on `baseUrl` is likely to strip Prompt Cache breakpoints
 * (e.g. a Claude model sent via OpenAI Chat/Responses through a third-party gateway instead of Anthropic native).
 */
export function shouldWarnCrossProtocolCache(protocol: ModelProtocol, baseUrl: string, modelId: string): boolean {
  if (protocol !== "openai-completions" && protocol !== "openai-responses") return false;
  if (!/claude/i.test(modelId.trim())) return false;
  if (!URL.canParse(baseUrl.trim())) return false;
  const host = new URL(baseUrl.trim()).hostname.toLowerCase();
  return host !== "api.openai.com" && host !== "openrouter.ai" && host !== "api.anthropic.com";
}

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
  readonly fullUrl: boolean;
  readonly apiKey: KeyEdit;
  /** POSIX environment variable name fallback; blank means none. */
  readonly apiKeyEnv: string;
  readonly authMode: AuthMode;
  readonly cacheRetention: CacheRetention;
  readonly headers: readonly HeaderRow[];
  /** The compat settings as the user typed them; blank is "decide automatically". */
  readonly compat: string;
  /** Per-provider outbound proxy override mode. */
  readonly proxyMode: ProviderProxy["mode"];
  /** Custom proxy URL when `proxyMode === "custom"`. */
  readonly proxyUrl: string;
}

/** A field an error can stand below. */
export type FormField =
  | "name"
  | "baseUrl"
  | "apiKey"
  | "apiKeyEnv"
  | "compat"
  | "proxyUrl"
  | `header.${number}.name`
  | `header.${number}.value`;

export type FormErrors = Readonly<Partial<Record<FormField, MessageKey>>>;

/** The form's content once it is valid. */
export interface FormValues {
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  fullUrl: boolean;
  /** A key typed in; `undefined` when none was. */
  newKey: string | undefined;
  apiKeyEnv: string | null;
  authMode: AuthMode;
  cacheRetention: CacheRetention;
  headers: Record<string, string>;
  compat: JsonObject | null;
  proxy: ProviderProxy;
}

export type FormValidation = { ok: true; values: FormValues } | { ok: false; errors: FormErrors; first: FormField };

const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_VALUE_FORBIDDEN = /[\r\n\0]/;
const KEY_CHARACTERS = /^[\x21-\x7E]+$/;
const API_KEY_ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The form for a provider that does not exist yet. */
export function newProviderForm(): ProviderForm {
  return {
    name: null,
    protocol: "openai-completions",
    baseUrl: "",
    fullUrl: false,
    apiKey: { mode: "replace", value: "" },
    apiKeyEnv: "",
    authMode: "default",
    cacheRetention: "short",
    headers: [],
    compat: "",
    proxyMode: "inherit",
    proxyUrl: "",
  };
}

/** The form showing a saved provider. */
export function formFromProvider(provider: ModelProvider): ProviderForm {
  return {
    name: provider.name,
    protocol: provider.protocol,
    baseUrl: provider.baseUrl,
    fullUrl: provider.fullUrl,
    apiKey: provider.apiKey.set ? { mode: "keep" } : { mode: "replace", value: "" },
    apiKeyEnv: provider.apiKey.envVar ?? "",
    authMode: provider.authMode,
    cacheRetention: provider.cacheRetention,
    headers: Object.entries(provider.headers).map(([name, value], id) => ({ id, name, value })),
    compat: provider.compat === null ? "" : JSON.stringify(provider.compat, null, 2),
    proxyMode: provider.proxy.mode,
    proxyUrl: provider.proxy.mode === "custom" ? provider.proxy.url : "",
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

/** Validates an HTTP(S) endpoint URL. Query strings require `fullUrl = true`; credentials and `#` are never allowed. */
export function validateEndpointUrl(text: string, fullUrl: boolean, required = true): MessageKey | undefined {
  if (text === "") return required ? "models.form.error.urlRequired" : undefined;
  if (!URL.canParse(text)) return "models.form.error.urlInvalid";
  const url = new URL(text);
  if (url.protocol !== "http:" && url.protocol !== "https:") return "models.form.error.urlInvalid";
  if (text.includes("#")) return fullUrl ? "models.form.error.urlFragment" : "models.form.error.urlQuery";
  if (!fullUrl && text.includes("?")) return "models.form.error.urlQuery";
  if (url.username !== "" || url.password !== "") return "models.form.error.urlCredentials";
  return undefined;
}

/** Mirrors Host `resolveModelProtocols`: returns supported wire protocols and preferred default protocol. */
export function resolveModelProtocols(
  providerProtocol: ModelProtocol,
  model: { readonly protocol: ModelProtocol | null; readonly protocols?: readonly ModelProtocol[] | null },
): { readonly supported: ModelProtocol[]; readonly defaultProtocol: ModelProtocol } {
  const list = model.protocols;
  if (list !== undefined && list !== null && list.length > 0) {
    const supported = [...new Set(list)];
    const first = supported[0] ?? providerProtocol;
    const defaultProtocol = model.protocol !== null && supported.includes(model.protocol) ? model.protocol : first;
    return { supported, defaultProtocol };
  }
  const single = model.protocol ?? providerProtocol;
  return { supported: [single], defaultProtocol: single };
}

/** Mirrors Host `resolveEffectiveBaseUrl` so the Edit Model dialog shows the exact live effective URL. */
export function resolveEffectiveModelUrl(
  provider: Pick<ModelProvider, "protocol" | "baseUrl" | "fullUrl">,
  model: {
    readonly protocol: ModelProtocol | null;
    readonly protocols?: readonly ModelProtocol[] | null;
    readonly baseUrl: string | null;
    readonly fullUrl: boolean;
  },
  protocolOverride?: ModelProtocol,
): { readonly protocol: ModelProtocol; readonly baseUrl: string; readonly fullUrl: boolean } {
  const protocol = protocolOverride ?? resolveModelProtocols(provider.protocol, model).defaultProtocol;
  if (model.baseUrl !== null) {
    return { protocol, baseUrl: model.baseUrl, fullUrl: model.fullUrl };
  }
  if (provider.fullUrl) {
    return { protocol, baseUrl: provider.baseUrl, fullUrl: true };
  }
  if (protocol === provider.protocol) {
    return { protocol, baseUrl: provider.baseUrl, fullUrl: false };
  }
  const root = provider.baseUrl.replace(/\/+$/, "").replace(/\/(?:v1beta|v1)$/i, "");
  const baseUrl =
    protocol === "anthropic-messages" ? root : protocol === "google-generative-ai" ? `${root}/v1beta` : `${root}/v1`;
  return { protocol, baseUrl, fullUrl: false };
}

export function validateProxyUrl(text: string): MessageKey | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return "models.form.error.proxyRequired";
  if (trimmed.length > LIMITS.proxyUrlMaxLength || !URL.canParse(trimmed)) return "models.form.error.proxyInvalid";
  const url = new URL(trimmed);
  if (
    (url.protocol !== "http:" &&
      url.protocol !== "https:" &&
      url.protocol !== "socks5:" &&
      url.protocol !== "socks5h:") ||
    url.hostname === "" ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    return "models.form.error.proxyInvalid";
  }
  return undefined;
}

export type CompatResult = { ok: true; value: JsonObject | null } | { ok: false; error: MessageKey };

export function parseCompat(text: string): CompatResult {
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
  const urlError = validateEndpointUrl(baseUrl, form.fullUrl, true);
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

  const trimmedEnv = form.apiKeyEnv.trim();
  let apiKeyEnv: string | null = null;
  if (trimmedEnv !== "") {
    if (!API_KEY_ENV_PATTERN.test(trimmedEnv) || trimmedEnv.length > LIMITS.apiKeyEnvMaxLength) {
      errors.apiKeyEnv = "models.form.error.apiKeyEnv";
    } else {
      apiKeyEnv = trimmedEnv;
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

  let proxy: ProviderProxy;
  if (form.proxyMode === "custom") {
    const proxyError = validateProxyUrl(form.proxyUrl);
    if (proxyError !== undefined) errors.proxyUrl = proxyError;
    proxy = { mode: "custom", url: form.proxyUrl.trim() };
  } else if (form.proxyMode === "direct") {
    proxy = { mode: "direct" };
  } else {
    proxy = { mode: "inherit" };
  }

  const first = fieldOrder(form).find((field) => errors[field] !== undefined);
  if (first !== undefined || !compat.ok) return { ok: false, errors, first: first ?? "compat" };
  return {
    ok: true,
    values: {
      name,
      protocol: form.protocol,
      baseUrl,
      fullUrl: form.fullUrl,
      newKey,
      apiKeyEnv,
      authMode: form.authMode,
      cacheRetention: form.cacheRetention,
      headers,
      compat: compat.value,
      proxy,
    },
  };
}

/** The fields in the order the form shows them. */
export function fieldOrder(form: ProviderForm): FormField[] {
  return [
    "name",
    "baseUrl",
    "apiKey",
    "apiKeyEnv",
    "proxyUrl",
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
export function urlWarnings(protocol: ModelProtocol, baseUrl: string, fullUrl = false): UrlWarning[] {
  const text = baseUrl.trim();
  if (validateEndpointUrl(text, fullUrl, true) !== undefined) return [];
  const url = new URL(text);
  const warnings: UrlWarning[] = [];
  if (url.protocol === "http:" && !isLoopback(url.hostname)) warnings.push({ message: "models.form.warnPlainHttp" });
  if (fullUrl) return warnings;
  const path = url.pathname.replace(/\/+$/, "");
  if (protocol === "anthropic-messages") {
    if (path.endsWith("/v1")) warnings.push({ message: "models.form.warnAnthropicV1" });
  } else if (protocol === "google-generative-ai") {
    if (path === "")
      warnings.push({ message: "models.form.warnGeminiNoPath", params: { url: text.replace(/\/+$/, "") } });
  } else if (path === "") {
    warnings.push({ message: "models.form.warnOpenAiNoPath", params: { url: text.replace(/\/+$/, "") } });
  }
  return warnings;
}

/** JSON text that does not depend on the order of object keys. */
export function canonicalJson(value: JsonValue): string {
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const object: JsonObject = value;
  const members = Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key] ?? null)}`);
  return `{${members.join(",")}}`;
}

function sameHeaders(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

export function sameCompat(a: JsonObject | null, b: JsonObject | null): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function sameProxy(a: ProviderProxy, b: ProviderProxy): boolean {
  if (a.mode !== b.mode) return false;
  return a.mode !== "custom" || (b.mode === "custom" && a.url === b.url);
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
  if (values.fullUrl) input.fullUrl = true;
  if (values.apiKeyEnv !== null) input.apiKeyEnv = values.apiKeyEnv;
  if (values.authMode !== "default") input.authMode = values.authMode;
  if (values.cacheRetention !== "short") input.cacheRetention = values.cacheRetention;
  if (values.proxy.mode !== "inherit") input.proxy = values.proxy;
  if (values.newKey !== undefined) input.apiKey = values.newKey;
  return input;
}

/** The patch of `modelProvider/update`: only what differs from `base`, the provider the form was loaded from. */
export function providerPatch(values: FormValues, keyEdit: KeyEdit, base: ModelProvider): ModelProviderPatch {
  const patch: ModelProviderPatch = {};
  if (values.name !== base.name) patch.name = values.name;
  if (values.protocol !== base.protocol) patch.protocol = values.protocol;
  if (values.baseUrl !== base.baseUrl) patch.baseUrl = values.baseUrl;
  if (values.fullUrl !== base.fullUrl) patch.fullUrl = values.fullUrl;
  if (keyEdit.mode === "clear") {
    if (base.apiKey.set) patch.apiKey = null;
  } else if (values.newKey !== undefined) {
    patch.apiKey = values.newKey;
  }
  if (values.apiKeyEnv !== base.apiKey.envVar) patch.apiKeyEnv = values.apiKeyEnv;
  if (values.authMode !== base.authMode) patch.authMode = values.authMode;
  if (values.cacheRetention !== base.cacheRetention) patch.cacheRetention = values.cacheRetention;
  if (!sameHeaders(values.headers, base.headers)) patch.headers = values.headers;
  if (!sameCompat(values.compat, base.compat)) patch.compat = values.compat;
  if (!sameProxy(values.proxy, base.proxy)) patch.proxy = values.proxy;
  return patch;
}

/** Whether a brand-new provider draft differs from the untouched initial form. */
export function isNewProviderFormDirty(form: ProviderForm): boolean {
  if (form.protocol !== "openai-completions") return true;
  if (form.name !== null && form.name.trim() !== "") return true;
  if (form.baseUrl.trim() !== "" || form.fullUrl) return true;
  if (form.apiKey.mode === "replace" && form.apiKey.value.trim() !== "") return true;
  if (form.apiKeyEnv.trim() !== "") return true;
  if (form.authMode !== "default" || form.cacheRetention !== "short") return true;
  if (form.headers.some((row) => row.name.trim() !== "" || row.value.trim() !== "")) return true;
  if (form.compat.trim() !== "") return true;
  if (form.proxyMode !== "inherit" || form.proxyUrl.trim() !== "") return true;
  return false;
}

/** Whether the form differs from `base`. It does not need a valid form: what cannot be compared counts as changed. */
export function isDirty(form: ProviderForm, base: ModelProvider): boolean {
  if ((form.name ?? base.name).trim() !== base.name) return true;
  if (form.protocol !== base.protocol || form.baseUrl.trim() !== base.baseUrl || form.fullUrl !== base.fullUrl) {
    return true;
  }
  if (form.apiKey.mode === "clear" && base.apiKey.set) return true;
  if (form.apiKey.mode === "replace" && form.apiKey.value.trim() !== "") return true;
  const envTrimmed = form.apiKeyEnv.trim();
  if ((envTrimmed === "" ? null : envTrimmed) !== base.apiKey.envVar) return true;
  if (form.authMode !== base.authMode || form.cacheRetention !== base.cacheRetention) return true;
  const formProxy: ProviderProxy =
    form.proxyMode === "custom" ? { mode: "custom", url: form.proxyUrl.trim() } : { mode: form.proxyMode };
  if (!sameProxy(formProxy, base.proxy)) return true;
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
  if (values.fullUrl) draft.fullUrl = true;
  if (values.apiKeyEnv !== null) draft.apiKeyEnv = values.apiKeyEnv;
  else if (base !== null && base.apiKey.envVar !== null) draft.apiKeyEnv = null;
  if (values.authMode !== "default") draft.authMode = values.authMode;
  if (values.cacheRetention !== "short" || (base !== null && base.cacheRetention !== "short")) {
    draft.cacheRetention = values.cacheRetention;
  }
  if (values.proxy.mode !== "inherit") draft.proxy = values.proxy;
  if (base !== null) draft.providerId = base.id;
  if (values.newKey !== undefined) draft.apiKey = values.newKey;
  // A saved key that was not touched is left to the Host; everything else is "no local key".
  else if (base === null || !base.apiKey.set || keyEdit.mode === "clear") draft.apiKey = null;
  return draft;
}

/** Whether a request made from `draft` carries a key (saved, typed, or via `apiKeyEnv`). */
export function draftSendsKey(draft: ModelProviderDraft, base: ModelProvider | null): boolean {
  if (typeof draft.apiKey === "string") return true;
  if (draft.apiKey === undefined && base !== null && base.apiKey.set) return true;
  if (typeof draft.apiKeyEnv === "string" && draft.apiKeyEnv.trim() !== "") return true;
  return draft.apiKeyEnv === undefined && base !== null && base.apiKey.envVar !== null;
}

/** The params of `modelProvider/listRemoteModels`: the saved connection, with the saved key. */
export function remoteDraft(provider: ModelProvider): ModelProviderDraft {
  return {
    providerId: provider.id,
    protocol: provider.protocol,
    baseUrl: provider.baseUrl,
    ...(provider.fullUrl ? { fullUrl: true } : {}),
    ...(provider.apiKey.envVar !== null ? { apiKeyEnv: provider.apiKey.envVar } : {}),
    ...(provider.authMode !== "default" ? { authMode: provider.authMode } : {}),
    ...(provider.cacheRetention !== "short" ? { cacheRetention: provider.cacheRetention } : {}),
    headers: provider.headers,
    compat: provider.compat,
    ...(provider.proxy.mode === "inherit" ? {} : { proxy: provider.proxy }),
  };
}

/** One field somebody else changed since the form was loaded, with its value now. The key never shows its content. */
export type ConflictField =
  | { field: "name" | "baseUrl"; value: string }
  | { field: "protocol"; value: ModelProtocol }
  | { field: "fullUrl"; value: boolean }
  | { field: "apiKey"; change: "replaced" | "cleared" | "set" }
  | { field: "apiKeyEnv"; value: string | null }
  | { field: "authMode"; value: AuthMode }
  | { field: "cacheRetention"; value: CacheRetention }
  | { field: "headers"; value: Record<string, string> }
  | { field: "compat"; value: JsonObject | null }
  | { field: "proxy"; value: ProviderProxy };

/** What differs between the provider the form was loaded from and the mirror's now, in the order of the form. */
export function conflictFields(loaded: ModelProvider, current: ModelProvider): ConflictField[] {
  const fields: ConflictField[] = [];
  if (loaded.name !== current.name) fields.push({ field: "name", value: current.name });
  if (loaded.protocol !== current.protocol) fields.push({ field: "protocol", value: current.protocol });
  if (loaded.baseUrl !== current.baseUrl) fields.push({ field: "baseUrl", value: current.baseUrl });
  if (loaded.fullUrl !== current.fullUrl) fields.push({ field: "fullUrl", value: current.fullUrl });
  if (loaded.apiKey.set !== current.apiKey.set) {
    fields.push({ field: "apiKey", change: current.apiKey.set ? "set" : "cleared" });
  } else if (loaded.apiKey.hint !== current.apiKey.hint) {
    fields.push({ field: "apiKey", change: "replaced" });
  }
  if (loaded.apiKey.envVar !== current.apiKey.envVar) {
    fields.push({ field: "apiKeyEnv", value: current.apiKey.envVar });
  }
  if (loaded.authMode !== current.authMode) fields.push({ field: "authMode", value: current.authMode });
  if (loaded.cacheRetention !== current.cacheRetention) {
    fields.push({ field: "cacheRetention", value: current.cacheRetention });
  }
  if (!sameProxy(loaded.proxy, current.proxy)) fields.push({ field: "proxy", value: current.proxy });
  if (!sameHeaders(loaded.headers, current.headers)) fields.push({ field: "headers", value: current.headers });
  if (!sameCompat(loaded.compat, current.compat)) fields.push({ field: "compat", value: current.compat });
  return fields;
}

/** Bounds for the global transient-error retry settings (aligned with Host `models`). */
export const RETRY_ATTEMPTS_MIN = 0;
export const RETRY_ATTEMPTS_MAX = 100;
export const RETRY_BASE_DELAY_MIN_MS = 100;
export const RETRY_BASE_DELAY_MAX_MS = 300_000;

/** Parses a custom max-retry-attempts input (`0` disables retries; up to `100`). */
export function parseRetryMaxAttempts(
  raw: string,
): { readonly ok: true; readonly value: number } | { readonly ok: false; readonly error: MessageKey } {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { ok: false, error: "models.global.retryAttemptsInvalid" };
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < RETRY_ATTEMPTS_MIN || value > RETRY_ATTEMPTS_MAX) {
    return { ok: false, error: "models.global.retryAttemptsInvalid" };
  }
  return { ok: true, value };
}

/** Parses a custom retry base delay in seconds (0.1–300 s) into integer milliseconds. */
export function parseRetryBaseDelaySeconds(
  raw: string,
): { readonly ok: true; readonly value: number } | { readonly ok: false; readonly error: MessageKey } {
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return { ok: false, error: "models.global.retryDelayInvalid" };
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds)) return { ok: false, error: "models.global.retryDelayInvalid" };
  const ms = Math.round(seconds * 1000);
  if (ms < RETRY_BASE_DELAY_MIN_MS || ms > RETRY_BASE_DELAY_MAX_MS) {
    return { ok: false, error: "models.global.retryDelayInvalid" };
  }
  return { ok: true, value: ms };
}

/** Formats milliseconds as a compact seconds string without trailing zeros (`2000` -> `"2"`, `1500` -> `"1.5"`). */
export function formatDelaySeconds(ms: number): string {
  return String(Number((ms / 1000).toFixed(3)));
}
