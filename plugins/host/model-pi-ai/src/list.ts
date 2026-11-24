// The remote model list: one plain `fetch` to the provider's list endpoint, without pi-ai.

import { SokamiError } from "@sokami/contracts";
import type { AdapterEndpoint, AdapterRemoteModel } from "@sokami/host-models";
import { ModelErrorCode, ModelErrorMessage } from "@sokami/host-models/protocol";
import { z } from "zod";
import { classifyError } from "./classify.ts";

/** The most characters of a response body kept in `rawMessage`. */
export const RAW_BODY_MAX_LENGTH = 2000;

/** The `anthropic-version` sent with the Anthropic list request. */
export const ANTHROPIC_VERSION = "2023-06-01";

// The response is the provider's JSON: checked once, here. Unknown fields are the provider's business.
const listResponse = z.object({ data: z.array(z.unknown()) });
const listItem = z.object({ id: z.string().min(1), display_name: z.string().min(1).optional() });

function failure(code: ModelErrorCode, rawMessage: string): SokamiError {
  return new SokamiError(code, ModelErrorMessage[code], { details: { rawMessage } });
}

/** The list address of an endpoint. Only here is the base URL tidied; model requests use it as it was saved. */
export function listUrl(endpoint: Pick<AdapterEndpoint, "protocol" | "baseUrl">): string {
  const base = endpoint.baseUrl.replace(/\/+$/, "");
  if (endpoint.protocol !== "anthropic-messages") return `${base}/models`;
  return `${base.replace(/\/v1$/, "")}/v1/models?limit=1000`;
}

/** The headers of the list request; the endpoint's own win over the defaults of the same name. */
export function listHeaders(endpoint: Pick<AdapterEndpoint, "protocol" | "apiKey" | "headers">): Headers {
  const headers = new Headers({ Accept: "application/json" });
  if (endpoint.protocol === "anthropic-messages") {
    headers.set("anthropic-version", ANTHROPIC_VERSION);
    if (endpoint.apiKey !== undefined) headers.set("x-api-key", endpoint.apiKey);
  } else if (endpoint.apiKey !== undefined) {
    headers.set("Authorization", `Bearer ${endpoint.apiKey}`);
  }
  for (const [name, value] of Object.entries(endpoint.headers)) headers.set(name, value);
  return headers;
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
  const parsed = listResponse.safeParse(json);
  if (!parsed.success) throw failure(ModelErrorCode.unknown, raw);
  const models: AdapterRemoteModel[] = [];
  const seen = new Set<string>();
  for (const item of parsed.data.data) {
    const entry = listItem.safeParse(item);
    if (!entry.success || seen.has(entry.data.id)) continue;
    seen.add(entry.data.id);
    models.push(
      entry.data.display_name === undefined
        ? { modelId: entry.data.id }
        : { modelId: entry.data.id, name: entry.data.display_name },
    );
  }
  return models;
}
