// For tests only: the real adapter with all three protocols on one pi-ai faux entry. Product code does not import this.

import { createFauxCore } from "@earendil-works/pi-ai/providers/faux";
import { type AdapterOptions, createAdapter, type PiAiAdapter } from "./adapter.ts";
import type { AdapterLogger } from "./request.ts";

// What a test scripts the replies with: other plugins' tests do not depend on pi-ai themselves.
export { fauxAssistantMessage, fauxText, fauxThinking } from "@earendil-works/pi-ai";

/** The handle of pi-ai's faux entry: script the replies with `setResponses()`, count the calls in `state`. */
export type FauxCore = ReturnType<typeof createFauxCore>;

/**
 * Creates the real adapter over a faux entry that needs no network. Register `adapter` with
 * `ctx.models.registerAdapter()` and script the replies through `faux`.
 */
export function createFauxAdapter(
  logger: AdapterLogger,
  overrides: Pick<AdapterOptions, "findCatalogEntry"> = {},
): { adapter: PiAiAdapter; faux: FauxCore } {
  const faux = createFauxCore({});
  const api = { streamSimple: faux.streamSimple };
  const adapter = createAdapter({
    logger,
    // The faux entry never fetches; a call here would be a request that got out.
    fetch: () => Promise.reject(new Error("the faux adapter does not use the network")),
    apis: {
      "openai-completions": api,
      "openai-responses": api,
      "anthropic-messages": api,
      "google-generative-ai": api,
    },
    ...overrides,
  });
  return { adapter, faux };
}
