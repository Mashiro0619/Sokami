// CredentialsService: ctx.credentials. A credential belongs to the plugin that calls; the files are in the store.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { CredentialId } from "@sokami/contracts";
import type { CredentialStore } from "./store.ts";

/**
 * `ctx.credentials`. Every method works on the credentials of the calling plugin: another plugin's id gives
 * `credential.not_found`. Nothing is cached and no plaintext is logged.
 */
export class CredentialsService extends Service {
  private readonly store: CredentialStore;

  constructor(ctx: Context, store: CredentialStore) {
    super(ctx, "credentials");
    this.store = store;
  }

  /**
   * Encrypts `secret` and saves it under `id`, replacing what was there. Settles when the ciphertext is on
   * the disk. Rejects with `platform.*` when encryption failed and `credential.write_failed` when the file
   * could not be written; the previous credential is unchanged in both cases.
   */
  async set(id: CredentialId, secret: string): Promise<void> {
    // `this.ctx` is the caller's context: its fiber carries the caller's plugin name.
    await this.store.set(this.ctx.fiber.name, id, secret);
  }

  /**
   * Resolves to the plaintext. Rejects with `credential.not_found`, `credential.read_failed` or a
   * `platform.*` code; a credential that cannot be read is never an empty string.
   */
  async get(id: CredentialId): Promise<string> {
    return await this.store.get(this.ctx.fiber.name, id);
  }

  /** Deletes the credential; succeeds when there was none. Rejects with `credential.delete_failed`. */
  async delete(id: CredentialId): Promise<void> {
    await this.store.delete(this.ctx.fiber.name, id);
  }

  /** Internal helper for `plugin-manager`: removes all encrypted credentials owned by an uninstalled external plugin (`ext.<id>`). */
  async purgeOwner(owner: string): Promise<void> {
    await this.store.purgeOwner(owner);
  }
}
