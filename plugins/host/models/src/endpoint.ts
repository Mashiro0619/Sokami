// Pure endpoint URL validation and two-layer provider/model resolution helpers.

import type { Model, ModelProtocol, ModelProvider } from "./protocol.ts";

/** The most characters a base URL can have. */
export const BASE_URL_MAX_LENGTH = 2048;

/** POSIX environment variable name pattern used for `apiKeyEnv`. */
export const API_KEY_ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Checks whether `value` is a valid HTTP(S) endpoint URL. Query strings require `fullUrl = true`. */
export function isValidEndpointUrl(value: string, fullUrl: boolean): boolean {
  if (value.length > BASE_URL_MAX_LENGTH) return false;
  const text = value.trim();
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  // `search` and `hash` are empty for a bare "?" or "#": check the raw text too.
  if (text.includes("#")) return false;
  if (!fullUrl && text.includes("?")) return false;
  return true;
}

/** Checks whether `value` is a valid http(s) or socks5(h) proxy URL without query string or fragment. */
export function isValidProxyUrl(value: string, options?: { readonly allowEmpty?: boolean }): boolean {
  const text = value.trim();
  if (text === "") return options?.allowEmpty === true;
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  return (
    (url.protocol === "http:" ||
      url.protocol === "https:" ||
      url.protocol === "socks5:" ||
      url.protocol === "socks5h:") &&
    url.hostname !== "" &&
    !text.includes("?") &&
    !text.includes("#")
  );
}

/**
 * Resolves the supported wire protocols and preferred default protocol for a model under a provider.
 *
 * - `model.protocols` non-empty: explicit 1–4 supported protocols; default is `model.protocol` if included else first.
 * - `model.protocols === null` and `model.protocol !== null`: single-protocol override `[model.protocol]`.
 * - Both `null`: inherits `[providerProtocol]`.
 */
export function resolveModelProtocols(
  providerProtocol: ModelProtocol,
  model: { protocol: ModelProtocol | null; protocols?: readonly ModelProtocol[] | null },
): { supported: ModelProtocol[]; defaultProtocol: ModelProtocol } {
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

/**
 * Resolves the effective protocol, base URL, and `fullUrl` flag for a model under a provider.
 *
 * - An explicit `model.baseUrl` is used verbatim with `model.fullUrl`.
 * - A provider with `fullUrl: true` passes its URL verbatim without path manipulation.
 * - Inheriting `provider.baseUrl` under the same protocol keeps the URL verbatim.
 * - Inheriting `provider.baseUrl` across protocols normalizes only the trailing `/v1` or `/v1beta` segment.
 */
export function resolveEffectiveBaseUrl(
  provider: Pick<ModelProvider, "protocol" | "baseUrl" | "fullUrl">,
  model: Pick<Model, "protocol" | "baseUrl" | "fullUrl"> & { protocols?: readonly ModelProtocol[] | null },
  protocolOverride?: ModelProtocol,
): { protocol: ModelProtocol; baseUrl: string; fullUrl: boolean } {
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
