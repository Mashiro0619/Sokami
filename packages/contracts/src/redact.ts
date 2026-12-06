// Best-effort redaction of secrets before a value reaches a log or an error sent to the GUI.

import { isSokamiError } from "./sokami-error.ts";

/** Replacement text for a redacted value. */
export const REDACTED = "[REDACTED]";

const TRUNCATED = "[Truncated]";
const MAX_DEPTH = 8;
const MAX_STRING_LENGTH = 16_384;
const MIN_SECRET_LENGTH = 8;

// Field names are compared lowercased with "-" and "_" removed.
const SECRET_FIELD =
  /^(authorization|proxyauthorization|cookie|setcookie|secwebsocketprotocol|passphrase|pairingcode|masterkey|.*(apikey|accesskey|secretkey|privatekey|masterkey|passphrase|token|secret|password|passwd))$/;

const SHAPES: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, REDACTED],
  [/\b(Bearer)[ \t]+[A-Za-z0-9._~+/-]{16,}=*/gi, `$1 ${REDACTED}`],
  [/\bbearer\.[A-Za-z0-9._~+/-]{16,}=*/gi, `bearer.${REDACTED}`],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\bskm_[A-Za-z0-9_-]{24,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, REDACTED],
  [/\b((?:https?|wss?|socks5h?):\/\/)([^:@\s/"'<>]+:[^@\s/"'<>]+)(@)/gi, `$1${REDACTED}$3`],
  [/([?&](?:key|api_key|apikey|token|access_token)=)[^&#\s"']+/gi, `$1${REDACTED}`],
  [
    /\b((?:api[_-]?key|master[_-]?key|passphrase|token|secret|password)["']?\s*[:=]\s*["']?)[^\s"',;&]{8,}/gi,
    `$1${REDACTED}`,
  ],
];

/**
 * Returns a redacted copy of `value`; never mutates the input. Secrets are recognised by field name,
 * by shape, and by the exact values in `options.secrets` (values shorter than 8 characters are ignored).
 */
export function redact(value: string, options?: { secrets?: readonly string[] }): string;
export function redact(value: unknown, options?: { secrets?: readonly string[] }): unknown;
export function redact(value: unknown, options?: { secrets?: readonly string[] }): unknown {
  const secrets = [...new Set((options?.secrets ?? []).filter((secret) => secret.length >= MIN_SECRET_LENGTH))];
  // Longest first, so a secret that contains another one is replaced as a whole.
  secrets.sort((a, b) => b.length - a.length);
  return walk(value, secrets, 0);
}

function walk(value: unknown, secrets: readonly string[], depth: number): unknown {
  if (typeof value === "string") {
    return redactString(value, secrets);
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= MAX_DEPTH) {
    return TRUNCATED;
  }
  if (value instanceof Error) {
    return redactError(value, secrets, depth);
  }
  if (value instanceof Uint8Array) {
    return `[Binary ${value.byteLength} bytes]`;
  }
  if (Array.isArray(value)) {
    return value.map((item) => walk(item, secrets, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const isSecretField = SECRET_FIELD.test(key.toLowerCase().replace(/[-_]/g, ""));
    out[key] = isSecretField && item !== null && item !== undefined ? REDACTED : walk(item, secrets, depth + 1);
  }
  return out;
}

function redactError(error: Error, secrets: readonly string[], depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = { name: error.name, message: redactString(error.message, secrets) };
  if (error.stack !== undefined) {
    out.stack = redactString(error.stack, secrets);
  }
  if (isSokamiError(error)) {
    out.code = error.code;
    if (error.details !== undefined) {
      out.details = walk(error.details, secrets, depth + 1);
    }
  }
  if (error.cause !== undefined) {
    out.cause = walk(error.cause, secrets, depth + 1);
  }
  return out;
}

function redactString(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    out = out.replaceAll(secret, REDACTED);
  }
  for (const [pattern, replacement] of SHAPES) {
    out = out.replace(pattern, replacement);
  }
  // Cut last: cutting first would leave the readable start of a secret that straddles the limit.
  return truncate(out);
}

function truncate(text: string): string {
  if (text.length <= MAX_STRING_LENGTH) {
    return text;
  }
  // Do not cut a surrogate pair in half: step back one code unit when the cut lands inside one.
  const last = text.charCodeAt(MAX_STRING_LENGTH - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? MAX_STRING_LENGTH - 1 : MAX_STRING_LENGTH;
  return `${text.slice(0, end)}…`;
}
