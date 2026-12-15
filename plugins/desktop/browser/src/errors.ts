// Classifies RPC and local Host errors from `@sokami/host-browser` so unavailable/blocked/disconnect states are handled accurately.

import { isSokamiError } from "@sokami/contracts";
import type { BrowserErrorCode } from "@sokami/host-browser/protocol";
import { businessCode, isDisconnectedError } from "@sokami/rpc";

const BROWSER_ERR_UNAVAILABLE: BrowserErrorCode = "browser.unavailable";
const BROWSER_ERR_BLOCKED: BrowserErrorCode = "browser.blocked";

export function browserErrorCode(error: unknown): string | undefined {
  const rpcCode = businessCode(error);
  if (rpcCode !== undefined) return rpcCode;
  if (isSokamiError(error)) return error.code;
  return undefined;
}

export function isBrowserUnavailableError(error: unknown): boolean {
  return browserErrorCode(error) === BROWSER_ERR_UNAVAILABLE;
}

export function isBrowserBlockedError(error: unknown): boolean {
  return browserErrorCode(error) === BROWSER_ERR_BLOCKED;
}

export function isBrowserDisconnectedError(error: unknown): boolean {
  return isDisconnectedError(error);
}
