// Tests for the Host plugin `credentials`: real files in a temporary directory, a fake platform with reversible encryption.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { type CredentialId, newId, SokamiError } from "@sokami/contracts";
import * as credentials from "./index.ts";
import {
  CredentialErrorCode,
  type CredentialFiles,
  type CredentialStore,
  createCredentialStore,
  MAX_SECRET_LENGTH,
  nodeFiles,
  RETRY_DELAYS_MS,
} from "./store.ts";

const SECRET = "sk-plain-0123456789";

/** Reversible stand-in for the platform: base64 of a marker, a generation number and the reversed text. */
class FakeCrypto {
  generation = 1;
  encryptFailure: SokamiError | undefined;
  decryptFailure: SokamiError | undefined;
  /** Makes decrypt report that the key has changed for ciphertext of an older generation. */
  rotate(): void {
    this.generation += 1;
  }
  /** Lets a test hold an encryption back until it calls the returned function. */
  gate: Promise<void> | undefined;
  readonly calls: string[] = [];

  async encrypt(plaintext: string): Promise<string> {
    this.calls.push("encrypt");
    await this.gate;
    if (this.encryptFailure !== undefined) throw this.encryptFailure;
    return Buffer.from(`v${this.generation}:${[...plaintext].reverse().join("")}`, "utf8").toString("base64");
  }

  async decrypt(ciphertext: string): Promise<{ plaintext: string; reencrypt: boolean }> {
    this.calls.push("decrypt");
    if (this.decryptFailure !== undefined) throw this.decryptFailure;
    const text = Buffer.from(ciphertext, "base64").toString("utf8");
    const match = /^v(\d+):(.*)$/s.exec(text);
    if (match === null) throw new SokamiError("platform.decrypt_failed", "The credential cannot be decrypted");
    return {
      plaintext: [...(match[2] ?? "")].reverse().join(""),
      reencrypt: Number(match[1]) !== this.generation,
    };
  }
}

interface Harness {
  directory: string;
  crypto: FakeCrypto;
  store: CredentialStore;
  /** Replaced per test to make single file operations fail. */
  files: CredentialFiles;
  sleeps: number[];
  log: { level: "warn" | "debug"; message: string; fields: object }[];
  /** The path of a credential file of the owner `test`. */
  file(id: CredentialId, suffix?: string): string;
}

function setup(t: TestContext): Harness {
  const root = mkdtempSync(join(tmpdir(), "sokami-host-credentials-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "credentials");
  const crypto = new FakeCrypto();
  const files: CredentialFiles = { ...nodeFiles };
  const sleeps: number[] = [];
  const log: Harness["log"] = [];
  const store = createCredentialStore({
    directory,
    platform: crypto,
    // Looked up on every call, so that a test can replace an operation after the store was created.
    files: {
      mkdir: (path) => files.mkdir(path),
      write: (path, text) => files.write(path, text),
      rename: (from, to) => files.rename(from, to),
      read: (path) => files.read(path),
      unlink: (path) => files.unlink(path),
    },
    sleep: async (ms) => void sleeps.push(ms),
    warn: (message, fields) => void log.push({ level: "warn", message, fields }),
    debug: (message, fields) => void log.push({ level: "debug", message, fields }),
  });
  return {
    directory,
    crypto,
    store,
    files,
    sleeps,
    log,
    file: (id, suffix = "") => join(directory, "test", `${id}${suffix}`),
  };
}

function fsError(code: string): Error {
  return Object.assign(new Error(`${code}: simulated`), { code });
}

async function failure(promise: Promise<unknown>, code: string): Promise<SokamiError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof SokamiError, `expected a SokamiError, got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail("expected the call to reject");
}

/** Everything of an error that could be logged or sent, as text. */
function exposed(error: SokamiError): string {
  return JSON.stringify([error.message, error.code, error.details, String(error.cause), error.stack]);
}

test("set then get gives the secret back, and the file holds only ciphertext", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  await h.store.set("test", id, SECRET);
  assert.equal(await h.store.get("test", id), SECRET);
  assert.deepEqual(readdirSync(h.directory), ["test"]);
  assert.deepEqual(readdirSync(join(h.directory, "test")), [id]);
  const content = readFileSync(h.file(id), "utf8");
  assert.match(content, /^[A-Za-z0-9+/]+=*$/);
  assert.ok(!content.includes(SECRET));
  // Nothing is cached: every get reads the file and asks the platform.
  await h.store.get("test", id);
  assert.deepEqual(h.crypto.calls, ["encrypt", "decrypt", "decrypt"]);
  assert.deepEqual(h.log, []);
});

test("a second set replaces the credential", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  await h.store.set("test", id, "first");
  await h.store.set("test", id, "second");
  assert.equal(await h.store.get("test", id), "second");
  assert.deepEqual(readdirSync(join(h.directory, "test")), [id]);
});

test("a credential belongs to its owner", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  await h.store.set("test", id, SECRET);
  await failure(h.store.get("other", id), CredentialErrorCode.notFound);
  await h.store.delete("other", id);
  assert.equal(await h.store.get("test", id), SECRET);
});

test("get fails when the file is missing, unreadable or not ciphertext", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  // The directory does not exist yet.
  const missing = await failure(h.store.get("test", id), CredentialErrorCode.notFound);
  assert.deepEqual(missing.details, { credentialId: id });

  mkdirSync(join(h.directory, "test"), { recursive: true });
  for (const content of ["", "not base64!", "QUJD\n", "QUJ"]) {
    writeFileSync(h.file(id), content);
    await failure(h.store.get("test", id), CredentialErrorCode.readFailed);
  }
  assert.deepEqual(h.crypto.calls, [], "content that is not ciphertext is not sent to the platform");

  h.files.read = async () => {
    throw fsError("EIO");
  };
  const unreadable = await failure(h.store.get("test", id), CredentialErrorCode.readFailed);
  assert.equal(errnoOf(unreadable.cause), "EIO");
});

function errnoOf(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

test("platform failures pass through unchanged", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  h.crypto.encryptFailure = new SokamiError("platform.encryption_unavailable", "Encryption is not available");
  assert.equal(
    await failure(h.store.set("test", id, SECRET), "platform.encryption_unavailable"),
    h.crypto.encryptFailure,
  );
  assert.ok(!existsSync(h.directory), "a failed encryption leaves nothing on the disk");

  h.crypto.encryptFailure = undefined;
  await h.store.set("test", id, SECRET);
  h.crypto.decryptFailure = new SokamiError("platform.decrypt_failed", "The credential cannot be decrypted");
  assert.equal(await failure(h.store.get("test", id), "platform.decrypt_failed"), h.crypto.decryptFailure);
  h.crypto.decryptFailure = new SokamiError("platform.unavailable", "platform is unavailable");
  await failure(h.store.get("test", id), "platform.unavailable");

  // A failed encryption leaves the previous credential as it was.
  h.crypto.decryptFailure = undefined;
  h.crypto.encryptFailure = new SokamiError("platform.unavailable", "platform is unavailable");
  await failure(h.store.set("test", id, "replacement"), "platform.unavailable");
  assert.equal(await h.store.get("test", id), SECRET);
});

test("delete removes the file and its temporary file, and succeeds when there is nothing", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  await h.store.delete("test", id);
  await h.store.set("test", id, SECRET);
  writeFileSync(h.file(id, ".tmp"), "left by a crash");
  await h.store.delete("test", id);
  assert.deepEqual(readdirSync(join(h.directory, "test")), []);
  await failure(h.store.get("test", id), CredentialErrorCode.notFound);
  await h.store.delete("test", id);
});

test("a temporary file left by a crash is not read and is overwritten", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  mkdirSync(join(h.directory, "test"), { recursive: true });
  writeFileSync(h.file(id, ".tmp"), "left by a crash");
  await failure(h.store.get("test", id), CredentialErrorCode.notFound);
  await h.store.set("test", id, SECRET);
  assert.deepEqual(readdirSync(join(h.directory, "test")), [id]);
  assert.equal(await h.store.get("test", id), SECRET);
});

test("a rename blocked by another program is retried", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  let attempts = 0;
  h.files.rename = async (from, to) => {
    attempts += 1;
    if (attempts <= 3) throw fsError(["EPERM", "EBUSY", "EACCES"][attempts - 1] ?? "EPERM");
    await nodeFiles.rename(from, to);
  };
  await h.store.set("test", id, SECRET);
  assert.equal(attempts, 4);
  assert.deepEqual(h.sleeps, RETRY_DELAYS_MS);
  assert.equal(await h.store.get("test", id), SECRET);
  assert.deepEqual(h.log, [
    {
      level: "debug",
      message: "credential file operation succeeded after retries",
      fields: { credentialId: id, attempts: 4 },
    },
  ]);
});

test("a rename that stays blocked fails, removes the temporary file and keeps the old credential", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  await h.store.set("test", id, SECRET);
  let attempts = 0;
  h.files.rename = async () => {
    attempts += 1;
    throw fsError("EPERM");
  };
  const error = await failure(h.store.set("test", id, "replacement-secret"), CredentialErrorCode.writeFailed);
  assert.equal(attempts, 4);
  assert.deepEqual(h.sleeps, RETRY_DELAYS_MS);
  assert.deepEqual(error.details, { credentialId: id });
  assert.equal(errnoOf(error.cause), "EPERM");
  assert.deepEqual(readdirSync(join(h.directory, "test")), [id]);
  assert.equal(await h.store.get("test", id), SECRET);
  assert.ok(!exposed(error).includes("replacement-secret"));
});

test("an error that is not a blocked file is not retried", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  let attempts = 0;
  h.files.rename = async () => {
    attempts += 1;
    throw fsError("ENOSPC");
  };
  await failure(h.store.set("test", id, SECRET), CredentialErrorCode.writeFailed);
  assert.equal(attempts, 1);
  assert.deepEqual(h.sleeps, []);
  assert.deepEqual(readdirSync(join(h.directory, "test")), []);

  h.files.write = async () => {
    throw fsError("ENOSPC");
  };
  await failure(h.store.set("test", id, SECRET), CredentialErrorCode.writeFailed);
  h.files.mkdir = async () => {
    throw fsError("EACCES");
  };
  await failure(h.store.set("test", id, SECRET), CredentialErrorCode.writeFailed);
});

test("a delete blocked by another program is retried, and fails when it stays blocked", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  await h.store.set("test", id, SECRET);
  let attempts = 0;
  h.files.unlink = async (path) => {
    attempts += 1;
    if (attempts <= 2) throw fsError("EBUSY");
    await nodeFiles.unlink(path);
  };
  await h.store.delete("test", id);
  assert.deepEqual(h.sleeps, [50, 100]);
  assert.ok(!existsSync(h.file(id)));

  await h.store.set("test", id, SECRET);
  h.sleeps.length = 0;
  h.files.unlink = async () => {
    throw fsError("EPERM");
  };
  const error = await failure(h.store.delete("test", id), CredentialErrorCode.deleteFailed);
  assert.deepEqual(h.sleeps, RETRY_DELAYS_MS);
  assert.deepEqual(error.details, { credentialId: id });
  h.files.unlink = nodeFiles.unlink;
  assert.equal(await h.store.get("test", id), SECRET, "the credential is still there");
});

test("operations on one credential run in the order they were called", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  const other = newId("crd");
  const gate = Promise.withResolvers<void>();
  h.crypto.gate = gate.promise;
  const results: unknown[] = [];
  const all = [
    h.store.set("test", id, "one").then(() => results.push("set one")),
    h.store.get("test", id).then((value) => results.push(value)),
    h.store.set("test", id, "two").then(() => results.push("set two")),
    h.store.get("test", id).then((value) => results.push(value)),
    h.store.delete("test", id).then(() => results.push("deleted")),
    h.store.get("test", id).then(
      () => results.push("unexpected"),
      (error: unknown) => results.push(error instanceof SokamiError ? error.code : error),
    ),
  ];
  // Another credential does not wait for this one's queue.
  const free = h.store
    .get("test", other)
    .catch((error: unknown) => (error instanceof SokamiError ? error.code : error));
  assert.equal(await free, CredentialErrorCode.notFound);
  assert.deepEqual(results, []);
  h.crypto.gate = undefined;
  gate.resolve();
  await Promise.all(all);
  assert.deepEqual(results, ["set one", "one", "set two", "two", "deleted", CredentialErrorCode.notFound]);
});

test("a failed operation does not block the ones behind it", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  const first = h.store.get("test", id);
  const second = h.store.set("test", id, SECRET);
  const third = h.store.get("test", id);
  await failure(first, CredentialErrorCode.notFound);
  await second;
  assert.equal(await third, SECRET);
});

test("a changed key makes get re-encrypt the file", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  await h.store.set("test", id, SECRET);
  const before = readFileSync(h.file(id), "utf8");
  h.crypto.rotate();
  h.crypto.calls.length = 0;
  assert.equal(await h.store.get("test", id), SECRET);
  assert.deepEqual(h.crypto.calls, ["decrypt", "encrypt"]);
  const after = readFileSync(h.file(id), "utf8");
  assert.notEqual(after, before);
  assert.deepEqual(readdirSync(join(h.directory, "test")), [id]);
  // The new ciphertext is current: the next get does not re-encrypt.
  h.crypto.calls.length = 0;
  assert.equal(await h.store.get("test", id), SECRET);
  assert.deepEqual(h.crypto.calls, ["decrypt"]);
  assert.deepEqual(h.log, []);
});

test("a failed re-encryption is logged and get still returns the secret", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  await h.store.set("test", id, SECRET);
  const before = readFileSync(h.file(id), "utf8");
  h.crypto.rotate();
  h.files.rename = async () => {
    throw fsError("ENOSPC");
  };
  assert.equal(await h.store.get("test", id), SECRET);
  h.files.rename = nodeFiles.rename;
  h.crypto.encryptFailure = new SokamiError("platform.unavailable", "platform is unavailable");
  assert.equal(await h.store.get("test", id), SECRET);
  assert.equal(readFileSync(h.file(id), "utf8"), before);
  assert.deepEqual(h.log, [
    {
      level: "warn",
      message: "credential re-encryption failed",
      fields: { credentialId: id, code: "credential.write_failed" },
    },
    {
      level: "warn",
      message: "credential re-encryption failed",
      fields: { credentialId: id, code: "platform.unavailable" },
    },
  ]);
  // The next get tries again.
  h.crypto.encryptFailure = undefined;
  await h.store.get("test", id);
  assert.notEqual(readFileSync(h.file(id), "utf8"), before);
});

test("ids and owners that are not valid never reach the file system", (t) => {
  const h = setup(t);
  const ids = [
    "../crd_01jd3k8z5vq4w7r9t2y6n8b0ca",
    "crd_..",
    "ses_01jd3k8z5vq4w7r9t2y6n8b0ca",
    "crd_01JD3K8Z5VQ4W7R9T2Y6N8B0CA",
    "",
    "crd_x/y",
  ];
  for (const id of ids) {
    const bad = id as CredentialId;
    assert.throws(() => h.store.set("test", bad, SECRET), /not a credential id/, id);
    assert.throws(() => h.store.get("test", bad), /not a credential id/, id);
    assert.throws(() => h.store.delete("test", bad), /not a credential id/, id);
  }
  for (const owner of ["", "..", "a/b", "A", "a.b"]) {
    assert.throws(() => h.store.set(owner, newId("crd"), SECRET), /is not a plugin name/, owner);
  }
  assert.ok(!existsSync(h.directory));
  assert.deepEqual(h.crypto.calls, []);
});

test("an empty or oversized secret is refused before the platform is asked", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  assert.throws(() => h.store.set("test", id, ""), /must be 1 to 65536 characters/);
  assert.throws(() => h.store.set("test", id, "x".repeat(MAX_SECRET_LENGTH + 1)), /must be 1 to 65536 characters/);
  assert.deepEqual(h.crypto.calls, []);
  await h.store.set("test", id, "x".repeat(MAX_SECRET_LENGTH));
});

test("no error carries the plaintext or the ciphertext", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  await h.store.set("test", id, SECRET);
  const ciphertext = readFileSync(h.file(id), "utf8");
  const errors: SokamiError[] = [];
  h.files.rename = async () => {
    throw fsError("ENOSPC");
  };
  errors.push(await failure(h.store.set("test", id, SECRET), CredentialErrorCode.writeFailed));
  h.files.unlink = async () => {
    throw fsError("EIO");
  };
  errors.push(await failure(h.store.delete("test", id), CredentialErrorCode.deleteFailed));
  h.files.read = async () => {
    throw fsError("EIO");
  };
  errors.push(await failure(h.store.get("test", id), CredentialErrorCode.readFailed));
  h.files.read = async () => "not base64!";
  errors.push(await failure(h.store.get("test", id), CredentialErrorCode.readFailed));
  for (const error of errors) {
    const text = exposed(error);
    assert.ok(!text.includes(SECRET) && !text.includes(ciphertext), error.code);
  }
});

class FakePlatform extends Service {
  readonly crypto = new FakeCrypto();
  private readonly root: string;
  constructor(ctx: Context, root: string) {
    super(ctx, "platform");
    this.root = root;
  }
  paths(): { data: string; credentials: string; logs: string } {
    return {
      data: join(this.root, "data"),
      credentials: join(this.root, "credentials"),
      logs: join(this.root, "logs"),
    };
  }
  encrypt(plaintext: string): Promise<string> {
    return this.crypto.encrypt(plaintext);
  }
  decrypt(ciphertext: string): Promise<{ plaintext: string; reencrypt: boolean }> {
    return this.crypto.decrypt(ciphertext);
  }
}

test("through the plugin, each calling plugin has its own credentials", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "sokami-host-credentials-"));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  await ctx.plugin({
    name: "fakes",
    apply(inner: Context) {
      new FakePlatform(inner, root);
    },
  });
  await ctx.plugin(credentials);
  const services: Record<string, Context["credentials"]> = {};
  for (const name of ["models", "other"]) {
    await ctx.plugin({
      name,
      inject: ["credentials"],
      apply(inner: Context) {
        services[name] = inner.credentials;
      },
    });
  }
  const models = services.models;
  const other = services.other;
  assert.ok(models !== undefined && other !== undefined);
  assert.ok(!existsSync(join(root, "credentials")), "nothing is created before the first set");
  const id = newId("crd");
  await models.set(id, SECRET);
  assert.equal(await models.get(id), SECRET);
  assert.deepEqual(readdirSync(join(root, "credentials")), ["models"]);
  assert.deepEqual(readdirSync(join(root, "credentials", "models")), [id]);
  await failure(other.get(id), CredentialErrorCode.notFound);
  await other.delete(id);
  assert.equal(await models.get(id), SECRET);
  await models.delete(id);
  await failure(models.get(id), CredentialErrorCode.notFound);
});

test("external plugin credentials use ext.<id> and purgeOwner removes the entire folder", async (t) => {
  const h = setup(t);
  const id = newId("crd");
  await h.store.set("ext.my-ext", id, SECRET);
  assert.equal(await h.store.get("ext.my-ext", id), SECRET);
  await assert.rejects(() => h.store.purgeOwner("models"), /external plugin owner/);
  await h.store.purgeOwner("ext.my-ext");
  assert.equal(existsSync(join(h.directory, "ext.my-ext")), false);
  await failure(h.store.get("ext.my-ext", id), CredentialErrorCode.notFound);
});
