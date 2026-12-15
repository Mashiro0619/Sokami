// Maps Host `ModelErrorCode` values to localized Web dictionary keys so raw error codes are never the only cue.

import type { WebMessageKey } from "../i18n.ts";

const MODEL_ERROR_KEY_MAP: Readonly<Record<string, WebMessageKey>> = {
  "model.unauthorized": "chat.modelError.unauthorized",
  "model.forbidden": "chat.modelError.forbidden",
  "model.missing_api_key": "chat.modelError.unauthorized",
  "model.rate_limited": "chat.modelError.rateLimited",
  "model.quota_exceeded": "chat.modelError.quotaExceeded",
  "model.context_overflow": "chat.modelError.contextOverflow",
  "model.network": "chat.modelError.network",
  "model.timeout": "chat.modelError.timeout",
  "model.server_error": "chat.modelError.serverError",
  "model.invalid_request": "chat.modelError.invalidRequest",
  "model.unsupported_protocol": "chat.modelError.unsupportedProtocol",
  "model.stream_corrupted": "chat.modelError.streamCorrupted",
  "model.not_found": "chat.modelError.notFound",
};

export function formatModelErrorKey(code: string): WebMessageKey {
  return MODEL_ERROR_KEY_MAP[code] ?? "chat.modelError.generic";
}
