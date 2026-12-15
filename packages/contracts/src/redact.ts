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
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, REDACTED],
  [/\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\b(?:xox[baprs]-[0-9A-Za-z-]{10,}|xapp-[0-9]+-[A-Z0-9]+-[0-9]+-[a-z0-9]{16,})\b/g, REDACTED],
  [/\b(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,})\b/g, REDACTED],
  [/\bgl(?:pat|dt|rt|oas|ft)-[A-Za-z0-9_-]{20,}\b/g, REDACTED],
  [/\bnpm_[A-Za-z0-9]{20,}\b/g, REDACTED],
  [/\bhf_[A-Za-z0-9]{20,}\b/g, REDACTED],
  [/\b\d{8,12}:AA[A-Za-z0-9_-]{30,}\b/g, REDACTED],
  [/\b[MN][A-Za-z\d]{23,25}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{25,}\b/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\bskm_[A-Za-z0-9_-]{24,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, REDACTED],
  [
    /\b((?:https?|wss?|socks5h?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver|s?ftp):\/\/)([^:@\s/"'<>]*:[^@\s/"'<>]+)(@)/gi,
    `$1${REDACTED}$3`,
  ],
  [/([?&](?:key|api_key|apikey|token|access_token)=)[^&#\s"']+/gi, `$1${REDACTED}`],
  [
    /\b([A-Za-z0-9_-]*(?:api[_-]?key|master[_-]?key|secret[_-]?(?:access[_-]?)?key|private[_-]?key|passphrase|token|secret|password)["']?\s*[:=]\s*["']?)[^\s"',;&]{8,}/gi,
    `$1${REDACTED}`,
  ],
];

function normalizeSecrets(secrets?: readonly string[]): string[] {
  const unique = [...new Set((secrets ?? []).filter((secret) => secret.length >= MIN_SECRET_LENGTH))];
  // Longest first, so a secret that contains another one is replaced as a whole.
  unique.sort((a, b) => b.length - a.length);
  return unique;
}

/**
 * Redacts known secret patterns and explicit secret values from plain text without truncating by default.
 * Pass a finite `options.maxLength` to enforce a surrogate-safe cap after redaction.
 */
export function redactText(text: string, options?: { maxLength?: number; secrets?: readonly string[] }): string {
  const secrets = normalizeSecrets(options?.secrets);
  const maxLength = options?.maxLength ?? Number.POSITIVE_INFINITY;
  return redactString(text, secrets, maxLength);
}

/**
 * Returns a redacted copy of `value`; never mutates the input. Secrets are recognised by field name,
 * by shape, and by the exact values in `options.secrets` (values shorter than 8 characters are ignored).
 */
export function redact(value: string, options?: { secrets?: readonly string[] }): string;
export function redact(value: unknown, options?: { secrets?: readonly string[] }): unknown;
export function redact(value: unknown, options?: { secrets?: readonly string[] }): unknown {
  const secrets = normalizeSecrets(options?.secrets);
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

function redactString(text: string, secrets: readonly string[], maxLength = MAX_STRING_LENGTH): string {
  let out = text;
  for (const secret of secrets) {
    out = out.replaceAll(secret, REDACTED);
  }
  for (const [pattern, replacement] of SHAPES) {
    out = out.replace(pattern, replacement);
  }
  // Cut last: cutting first would leave the readable start of a secret that straddles the limit.
  return truncate(out, maxLength);
}

function truncate(text: string, maxLength: number): string {
  if (!Number.isFinite(maxLength) || text.length <= maxLength) {
    return text;
  }
  const limit = Math.max(0, Math.floor(maxLength));
  if (limit === 0) return "";
  // Do not cut a surrogate pair in half: step back one code unit when the cut lands inside one.
  const last = text.charCodeAt(limit - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
  return `${text.slice(0, end)}…`;
}
