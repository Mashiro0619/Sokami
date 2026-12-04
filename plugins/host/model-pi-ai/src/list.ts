// The remote model list: one plain `fetch` to the provider's list endpoint, without pi-ai.

import { SokamiError } from "@sokami/contracts";
import type { AdapterEndpoint, AdapterRemoteModel } from "@sokami/host-models";
import { ModelErrorCode, ModelErrorMessage, type ModelProtocol } from "@sokami/host-models/protocol";
import { z } from "zod";
import { classifyError } from "./classify.ts";

/** The most characters of a response body kept in `rawMessage`. */
export const RAW_BODY_MAX_LENGTH = 2000;

/** The `anthropic-version` sent with the Anthropic list request. */
export const ANTHROPIC_VERSION = "2023-06-01";

// The response is the provider's JSON: checked once, here. Unknown fields are the provider's business.
const listResponse = z.object({ data: z.array(z.unknown()) });
const listItem = z.object({
  id: z.string().min(1),
  display_name: z.string().min(1).optional(),
  owned_by: z.string().min(1).optional(),
  supported_endpoint_types: z.array(z.string()).optional(),
});

const ENDPOINT_TYPE_MAP: Readonly<Record<string, ModelProtocol>> = {
  openai: "openai-completions",
  "openai-completions": "openai-completions",
  chat: "openai-completions",
  "openai-response": "openai-responses",
  "openai-responses": "openai-responses",
  responses: "openai-responses",
  anthropic: "anthropic-messages",
  "anthropic-messages": "anthropic-messages",
  claude: "anthropic-messages",
  gemini: "google-generative-ai",
  google: "google-generative-ai",
  "google-generative-ai": "google-generative-ai",
};

/** Maps gateway `supported_endpoint_types` (e.g. new-api) into Sokami wire protocols, preserving order. */
export function parseSupportedEndpointTypes(types: readonly string[] | undefined): ModelProtocol[] {
  if (types === undefined || types.length === 0) return [];
  const result: ModelProtocol[] = [];
  for (const raw of types) {
    const mapped = ENDPOINT_TYPE_MAP[raw.trim().toLowerCase()];
    if (mapped !== undefined && !result.includes(mapped)) result.push(mapped);
  }
  return result;
}

/** Infers unambiguous native protocols from gateway `owned_by` metadata (e.g. Anthropic/Google aliases). */
export function protocolsFromOwnedBy(ownedBy: string | undefined): ModelProtocol[] {
  if (ownedBy === undefined) return [];
  const owner = ownedBy.trim().toLowerCase();
  if (owner === "anthropic" || owner === "claude") return ["anthropic-messages"];
  if (
    owner === "google" ||
    owner === "gemini" ||
    owner === "google-gemini" ||
    owner === "vertex" ||
    owner === "google-vertex" ||
    owner === "vertexai" ||
    owner === "vertex-ai"
  ) {
    return ["google-generative-ai"];
  }
  return [];
}

const googleListResponse = z.object({ models: z.array(z.unknown()) });
const googleListItem = z.object({
  name: z.string().min(1),
  displayName: z.string().min(1).optional(),
  inputTokenLimit: z.number().int().positive().optional(),
  outputTokenLimit: z.number().int().positive().optional(),
  supportedGenerationMethods: z.array(z.string()).optional(),
});

function failure(code: ModelErrorCode, rawMessage: string): SokamiError {
  return new SokamiError(code, ModelErrorMessage[code], { details: { rawMessage } });
}

/** The list address of an endpoint. Only here is the base URL tidied; model requests use it as it was saved. */
export function listUrl(endpoint: Pick<AdapterEndpoint, "protocol" | "baseUrl">): string {
  const base = endpoint.baseUrl.replace(/\/+$/, "");
  if (endpoint.protocol === "anthropic-messages") {
    return `${base.replace(/\/v1$/, "")}/v1/models?limit=1000`;
  }
  if (endpoint.protocol === "google-generative-ai") {
    return `${base}/models?pageSize=1000`;
  }
  return `${base}/models`;
}

/** The headers of the list request; the endpoint's own win over the defaults of the same name. */
export function listHeaders(endpoint: Pick<AdapterEndpoint, "protocol" | "apiKey" | "authMode" | "headers">): Headers {
  const headers = new Headers({ Accept: "application/json" });
  const bearer = endpoint.authMode === "bearer";
  if (endpoint.protocol === "anthropic-messages") {
    headers.set("anthropic-version", ANTHROPIC_VERSION);
    if (endpoint.apiKey !== undefined) {
      if (bearer) headers.set("Authorization", `Bearer ${endpoint.apiKey}`);
      else headers.set("x-api-key", endpoint.apiKey);
    }
  } else if (endpoint.protocol === "google-generative-ai") {
    if (endpoint.apiKey !== undefined) {
      if (bearer) headers.set("Authorization", `Bearer ${endpoint.apiKey}`);
      else headers.set("x-goog-api-key", endpoint.apiKey);
    }
  } else if (endpoint.apiKey !== undefined) {
    headers.set("Authorization", `Bearer ${endpoint.apiKey}`);
  }
  for (const [name, value] of Object.entries(endpoint.headers)) headers.set(name, value);
  return headers;
}

function parseGoogleModels(json: unknown, raw: string): AdapterRemoteModel[] {
  const parsed = googleListResponse.safeParse(json);
  if (!parsed.success) throw failure(ModelErrorCode.unknown, raw);
  const models: AdapterRemoteModel[] = [];
  const seen = new Set<string>();
  for (const item of parsed.data.models) {
    const entry = googleListItem.safeParse(item);
    if (!entry.success) continue;
    const methods = entry.data.supportedGenerationMethods;
    if (methods !== undefined && !methods.includes("generateContent")) continue;
    const modelId = entry.data.name.replace(/^models\//, "");
    if (modelId === "" || seen.has(modelId)) continue;
    seen.add(modelId);
    const model: AdapterRemoteModel = { modelId };
    if (entry.data.displayName !== undefined) model.name = entry.data.displayName;
    if (entry.data.inputTokenLimit !== undefined) model.contextWindow = entry.data.inputTokenLimit;
    if (entry.data.outputTokenLimit !== undefined) model.maxOutputTokens = entry.data.outputTokenLimit;
    models.push(model);
  }
  return models;
}

/**
 * Asks the provider for its models: one request, no retry, no paging. Rejects with a `SokamiError` whose code
 * is a `ModelErrorCode`, or with `signal.reason` when aborted.
 */
export async function listRemoteModels(
  endpoint: AdapterEndpoint,
  signal: AbortSignal,
  fetch: typeof globalThis.fetch,
): Promise<AdapterRemoteModel[]> {
  // Not left to `fetch`: an aborted call sends nothing.
  if (signal.aborted) throw signal.reason;
  let status: number;
  let body: string;
  try {
    const response = await fetch(listUrl(endpoint), { method: "GET", headers: listHeaders(endpoint), signal });
    status = response.status;
    body = await response.text();
  } catch (thrown) {
    // Who aborted decides what the caller sees: Host `models` tells a timeout from a cancellation by the reason.
    if (signal.aborted) throw signal.reason;
    const cause = thrown instanceof Error && thrown.cause instanceof Error ? `: ${thrown.cause.message}` : "";
    throw failure(ModelErrorCode.network, `${thrown instanceof Error ? thrown.message : String(thrown)}${cause}`);
  }
  const raw = `${status}: ${body.slice(0, RAW_BODY_MAX_LENGTH)}`;
  if (status < 200 || status >= 300) throw failure(classifyError(raw), raw);
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw failure(ModelErrorCode.unknown, raw);
  }
  if (endpoint.protocol === "google-generative-ai") {
    return parseGoogleModels(json, raw);
  }
  const parsed = listResponse.safeParse(json);
  if (!parsed.success) throw failure(ModelErrorCode.unknown, raw);
  const models: AdapterRemoteModel[] = [];
  const seen = new Set<string>();
  for (const item of parsed.data.data) {
    const entry = listItem.safeParse(item);
    if (!entry.success || seen.has(entry.data.id)) continue;
    seen.add(entry.data.id);
    const fromEndpoints = parseSupportedEndpointTypes(entry.data.supported_endpoint_types);
    const protocols = fromEndpoints.length > 0 ? fromEndpoints : protocolsFromOwnedBy(entry.data.owned_by);
    const model: AdapterRemoteModel = { modelId: entry.data.id };
    if (entry.data.display_name !== undefined) model.name = entry.data.display_name;
    if (protocols.length > 0) model.protocols = protocols;
    if (entry.data.owned_by !== undefined) model.ownedBy = entry.data.owned_by;
    models.push(model);
  }
  return models;
}

/**
 * Lightweight connection probe for Anthropic-compatible gateways that do not expose `GET /v1/models` (404/405).
 * Sends a minimal `POST /v1/messages` request: 2xx confirms reachability; 400 (e.g. invalid placeholder model id)
 * confirms the endpoint and auth layer accepted the request; 401/403/404/429/5xx surface the classified error.
 */
export async function probeAnthropicConnection(
  endpoint: AdapterEndpoint,
  signal: AbortSignal,
  fetch: typeof globalThis.fetch,
): Promise<void> {
  if (signal.aborted) throw signal.reason;
  const base = endpoint.baseUrl.replace(/\/+$/, "");
  const url = `${base.replace(/\/v1$/, "")}/v1/messages`;
  const headers = listHeaders(endpoint);
  headers.set("Content-Type", "application/json");
  let status: number;
  let body: string;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "claude-3-haiku-20240307",
        max_tokens: 1,
        messages: [{ role: "user", content: "ping" }],
      }),
      signal,
    });
    status = response.status;
    body = await response.text();
  } catch (thrown) {
    if (signal.aborted) throw signal.reason;
    const cause = thrown instanceof Error && thrown.cause instanceof Error ? `: ${thrown.cause.message}` : "";
    throw failure(ModelErrorCode.network, `${thrown instanceof Error ? thrown.message : String(thrown)}${cause}`);
  }
  if (status >= 200 && status < 300) return;
  const raw = `${status}: ${body.slice(0, RAW_BODY_MAX_LENGTH)}`;
  // Auth/path/quota/server errors must fail immediately.
  if (status === 401 || status === 403 || status === 404 || status === 405 || status === 429 || status >= 500) {
    throw failure(classifyError(raw), raw);
  }
  // 400/422 complaining about the probe placeholder model proves the `/v1/messages` endpoint and credentials work.
  if (status === 400 || status === 422) {
    const code = classifyError(raw);
    if (code === ModelErrorCode.unauthorized || code === ModelErrorCode.rateLimited) {
      throw failure(code, raw);
    }
    return;
  }
  throw failure(classifyError(raw), raw);
}
