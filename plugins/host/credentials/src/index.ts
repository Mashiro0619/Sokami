// Host plugin `credentials`: stores secrets as files the platform encrypted. Provides ctx.credentials.

import { setTimeout as sleep } from "node:timers/promises";
import type { Context } from "@deepseek-ai/cordis";
// Type only: it brings in the declaration of ctx.platform.
import type {} from "@sokami/host-platform";
import { CredentialsService } from "./service.ts";
import { createCredentialStore, nodeFiles } from "./store.ts";

export type { CredentialsService } from "./service.ts";
export { CredentialErrorCode } from "./store.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    credentials: CredentialsService;
  }
}

export const name = "credentials";
export const inject = ["platform"];

/** Provides the service. Nothing touches the disk until the first call. */
export function apply(ctx: Context): void {
  const logger = ctx.logger;
  const platform = ctx.platform;
  const store = createCredentialStore({
    directory: platform.paths().credentials,
    platform: {
      encrypt: (plaintext) => platform.encrypt(plaintext),
      decrypt: (ciphertext) => platform.decrypt(ciphertext),
    },
    files: nodeFiles,
    sleep: async (ms) => void (await sleep(ms)),
    warn: (message, fields) => logger.warn(message, fields),
    debug: (message, fields) => logger.debug(message, fields),
  });
  new CredentialsService(ctx, store);
}
