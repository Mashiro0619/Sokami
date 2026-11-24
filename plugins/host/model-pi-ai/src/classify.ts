// Classification of provider error text. pi-ai hands errors over as one string, so the text is all there is.

import { type ModelError, ModelErrorCode, ModelErrorMessage } from "@sokami/host-models/protocol";

/** The classifications this module can give: everything but the two that Host `models` gives itself. */
export type ClassifiedCode = Exclude<
  ModelErrorCode,
  | "model.unavailable"
  | "model.credential_unavailable"
  | "model.context_overflow"
  | "model.refused"
  | "model.empty_response"
>;

// The shapes pi-ai gives a failed HTTP request (`utils/error-body.js`): `<status>: <body>` for
// `openai-completions`, the SDK's own `<status> <message>` when the body is already in the message, and
// `<provider> API error (<status>): <body>` for `openai-responses`.
const LEADING_STATUS = /^\s*([1-5]\d\d)\b/;
const PREFIXED_STATUS = /^.{0,200}? API error \(([1-5]\d\d)\):/;
const QUOTA = [
  /\binsufficient[\s_-]+(?:quota|balance|credits?)\b/i,
  /\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)\b/i,
  /\bexceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota\b/i,
  /\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b/i,
  /\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b/i,
  /\bbilling[\s_-]+(?:hard[\s_-]+)?limit\b/i,
];
const RATE_LIMIT = /rate.?limit|too many requests/i;
const TIMEOUT = /\btime(?:d)?[\s-]*out\b|timeout|\bETIMEDOUT\b/i;
const NETWORK = [
  // A stream cut before the provider's terminal event; each pi-ai implementation has its own wording.
  /stream ended (?:before|without)\b/i,
  /\b(?:network|connection|socket|fetch failed)\b|\bE(?:CONN[A-Z]+|NOTFOUND|AI_AGAIN|HOSTUNREACH|NETUNREACH|PIPE)\b/i,
  /\bother side closed\b|\bHTTP2 request did not get a response\b/i,
  // undici reports a socket dropped mid-stream as a bare `terminated`; Node's stream layer says `Premature close`.
  /\bterminated\b|premature close/i,
  /\bgetaddrinfo\b|\bcertificate\b|\bself[- ]signed\b/i,
];

/** The HTTP status an error text states at its start, in one of the shapes pi-ai writes. */
export function leadingStatus(text: string): number | undefined {
  const match = LEADING_STATUS.exec(text) ?? PREFIXED_STATUS.exec(text);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

function byStatus(status: number): ClassifiedCode | undefined {
  if (status === 401 || status === 403) return ModelErrorCode.unauthorized;
  if (status === 404) return ModelErrorCode.notFound;
  if (status === 402) return ModelErrorCode.quotaExceeded;
  if (status === 429) return ModelErrorCode.rateLimited;
  if (status === 400 || status === 413 || status === 422) return ModelErrorCode.invalidRequest;
  if (status >= 500) return ModelErrorCode.serverError;
  return undefined;
}

/**
 * Classifies an error text: by its leading status first, by wording otherwise. Quota comes before rate limit,
 * because an exhausted quota is often answered with 429.
 */
export function classifyError(text: string): ClassifiedCode {
  const status = leadingStatus(text);
  const quota = QUOTA.some((pattern) => pattern.test(text));
  if (status !== undefined) {
    if (status === 429 && quota) return ModelErrorCode.quotaExceeded;
    const code = byStatus(status);
    if (code !== undefined) return code;
  }
  if (quota) return ModelErrorCode.quotaExceeded;
  if (RATE_LIMIT.test(text)) return ModelErrorCode.rateLimited;
  if (TIMEOUT.test(text)) return ModelErrorCode.timeout;
  if (NETWORK.some((pattern) => pattern.test(text))) return ModelErrorCode.network;
  return ModelErrorCode.unknown;
}

/** A `ModelError` of a classification, with its fixed sentence. */
export function modelError(code: ModelErrorCode, rawMessage?: string): ModelError {
  return rawMessage === undefined
    ? { code, message: ModelErrorMessage[code] }
    : { code, message: ModelErrorMessage[code], rawMessage };
}
