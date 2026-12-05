// The credential files: one ciphertext file per credential, written through a temporary file, one operation at a time per file.

import { mkdir, open, readFile, rename, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { type CredentialId, isId, isSokamiError, SokamiError } from "@sokami/contracts";

/** The longest secret, in characters: the limit of the platform's encrypt request. */
export const MAX_SECRET_LENGTH = 65536;

/** The waits before the second, third and fourth attempt of a rename or delete another program is blocking. */
export const RETRY_DELAYS_MS: readonly number[] = [50, 100, 200];

/** `code` values of the `SokamiError` thrown by `ctx.credentials`, next to the `platform.*` ones it passes on. */
export const CredentialErrorCode = {
  notFound: "credential.not_found",
  readFailed: "credential.read_failed",
  writeFailed: "credential.write_failed",
  deleteFailed: "credential.delete_failed",
} as const;
export type CredentialErrorCode = (typeof CredentialErrorCode)[keyof typeof CredentialErrorCode];

/** The file operations the store uses; tests replace single ones to make them fail. */
export interface CredentialFiles {
  mkdir(path: string): Promise<void>;
  /** Creates or truncates the file, writes the text and flushes it to the disk. */
  write(path: string, text: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  read(path: string): Promise<string>;
  unlink(path: string): Promise<void>;
  rmdir?(path: string): Promise<void>;
}

/** The real file system. The permission bits do nothing on Windows. */
export const nodeFiles: CredentialFiles = {
  mkdir: async (path) => void (await mkdir(path, { recursive: true, mode: 0o700 })),
  write: async (path, text) => {
    const handle = await open(path, "w", 0o600);
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  rename,
  read: (path) => readFile(path, "utf8"),
  unlink,
  rmdir: async (path) => void (await rm(path, { recursive: true, force: true })),
};

export interface CredentialStoreOptions {
  /** The credentials directory; created on the first `set`. */
  directory: string;
  platform: {
    encrypt(plaintext: string): Promise<string>;
    decrypt(ciphertext: string): Promise<{ plaintext: string; reencrypt: boolean }>;
  };
  files: CredentialFiles;
  sleep(ms: number): Promise<void>;
  /** Records carry the credential id and an error code, never plaintext or ciphertext. */
  warn(message: string, fields: { credentialId: string; code: string }): void;
  debug(message: string, fields: { credentialId: string; attempts: number }): void;
}

/** The store behind `ctx.credentials`. `owner` is the name of the plugin the credential belongs to. */
export interface CredentialStore {
  set(owner: string, id: CredentialId, secret: string): Promise<void>;
  get(owner: string, id: CredentialId): Promise<string>;
  delete(owner: string, id: CredentialId): Promise<void>;
  /** Deletes the entire credential folder of an external plugin owner (`ext.<id>`). */
  purgeOwner(owner: string): Promise<void>;
}

const OWNER = /^(?:[a-z][a-z0-9-]*|ext\.[a-z][a-z0-9-]{2,31})$/;
const EXT_OWNER = /^ext\.[a-z][a-z0-9-]{2,31}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const BLOCKED: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);

function errno(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

/** Creates the store. Nothing touches the disk until the first call. */
export function createCredentialStore(options: CredentialStoreOptions): CredentialStore {
  const { directory, platform, files, sleep, warn, debug } = options;
  /** The last operation of each file that has one running or waiting. */
  const tails = new Map<string, Promise<void>>();

  // The owner and the id become path segments: this is the file system boundary.
  function locate(owner: string, id: CredentialId): { folder: string; path: string; temporary: string } {
    if (!OWNER.test(owner)) throw new Error(`credentials: "${owner}" is not a plugin name`);
    if (!isId("crd", id)) throw new Error("credentials: the id is not a credential id");
    const folder = join(directory, owner);
    return { folder, path: join(folder, id), temporary: join(folder, `${id}.tmp`) };
  }

  function enqueue<T>(path: string, task: () => Promise<T>): Promise<T> {
    const previous = tails.get(path) ?? Promise.resolve();
    const result = previous.then(task);
    const tail = result.then(
      () => {},
      () => {},
    );
    tails.set(path, tail);
    void tail.then(() => {
      if (tails.get(path) === tail) tails.delete(path);
    });
    return result;
  }

  /** Runs a rename or delete, again after each wait while another program holds the file. */
  async function retried(id: CredentialId, operation: () => Promise<void>): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await operation();
        if (attempt > 0)
          debug("credential file operation succeeded after retries", { credentialId: id, attempts: attempt + 1 });
        return;
      } catch (error) {
        const delay = RETRY_DELAYS_MS[attempt];
        if (delay === undefined || !BLOCKED.has(errno(error) ?? "")) throw error;
        await sleep(delay);
      }
    }
  }

  async function remove(id: CredentialId, path: string): Promise<void> {
    await retried(id, async () => {
      try {
        await files.unlink(path);
      } catch (error) {
        if (errno(error) !== "ENOENT") throw error;
      }
    });
  }

  function failed(code: CredentialErrorCode, message: string, id: CredentialId, cause?: unknown): SokamiError {
    return new SokamiError(code, message, { details: { credentialId: id }, cause });
  }

  async function writeCiphertext(id: CredentialId, at: ReturnType<typeof locate>, ciphertext: string): Promise<void> {
    try {
      await files.mkdir(at.folder);
      await files.write(at.temporary, ciphertext);
      await retried(id, () => files.rename(at.temporary, at.path));
    } catch (error) {
      // Best effort: a temporary file that stays is overwritten by the next set and never read.
      await files.unlink(at.temporary).catch(() => {});
      throw failed(CredentialErrorCode.writeFailed, "cannot write the credential", id, error);
    }
  }

  return {
    set(owner, id, secret) {
      const at = locate(owner, id);
      if (typeof secret !== "string" || secret.length < 1 || secret.length > MAX_SECRET_LENGTH) {
        throw new Error(`credentials: the secret must be 1 to ${MAX_SECRET_LENGTH} characters`);
      }
      return enqueue(at.path, async () => {
        const ciphertext = await platform.encrypt(secret);
        await writeCiphertext(id, at, ciphertext);
      });
    },

    get(owner, id) {
      const at = locate(owner, id);
      return enqueue(at.path, async () => {
        let ciphertext: string;
        try {
          ciphertext = await files.read(at.path);
        } catch (error) {
          if (errno(error) === "ENOENT")
            throw failed(CredentialErrorCode.notFound, "the credential does not exist", id);
          throw failed(CredentialErrorCode.readFailed, "cannot read the credential", id, error);
        }
        if (ciphertext === "" || !BASE64.test(ciphertext)) {
          throw failed(CredentialErrorCode.readFailed, "the credential file is not ciphertext", id);
        }
        const { plaintext, reencrypt } = await platform.decrypt(ciphertext);
        if (reencrypt) {
          // Part of this queue entry: the public set() would wait behind this very get().
          try {
            await writeCiphertext(id, at, await platform.encrypt(plaintext));
          } catch (error) {
            warn("credential re-encryption failed", {
              credentialId: id,
              code: isSokamiError(error) ? error.code : "unknown",
            });
          }
        }
        return plaintext;
      });
    },

    delete(owner, id) {
      const at = locate(owner, id);
      return enqueue(at.path, async () => {
        try {
          await remove(id, at.path);
          await remove(id, at.temporary);
        } catch (error) {
          throw failed(CredentialErrorCode.deleteFailed, "cannot delete the credential", id, error);
        }
      });
    },

    async purgeOwner(owner) {
      if (!EXT_OWNER.test(owner)) {
        throw new Error(`credentials: purgeOwner only permits external plugin owners ("ext.<id>"), got "${owner}"`);
      }
      const folder = join(directory, owner);
      const pending: Promise<void>[] = [];
      const prefix = `${folder}${folder.includes("\\") ? "\\" : "/"}`;
      for (const [key, tail] of tails) {
        if (key === folder || key.startsWith(prefix)) pending.push(tail);
      }
      if (pending.length > 0) await Promise.allSettled(pending);
      const rmdir =
        files.rmdir ?? (async (target: string) => void (await rm(target, { recursive: true, force: true })));
      await enqueue(folder, async () => {
        for (let attempt = 0; ; attempt += 1) {
          try {
            await rmdir(folder);
            return;
          } catch (error) {
            const delay = RETRY_DELAYS_MS[attempt];
            if (delay === undefined || !BLOCKED.has(errno(error) ?? "")) {
              throw new SokamiError(CredentialErrorCode.deleteFailed, `cannot purge credentials for "${owner}"`, {
                details: { owner },
                cause: error,
              });
            }
            await sleep(delay);
          }
        }
      });
    },
  };
}
