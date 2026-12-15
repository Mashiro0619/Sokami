import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { type Context, Service } from "@deepseek-ai/cordis";
import { entry } from "@sokami/profile-desktop";
import { CONNECTION_CLOSED, RPC_CODE, RpcError } from "@sokami/rpc";
import { z } from "zod";
import { consumeMasterKeyEnv, requestHeadlessShutdown, startHeadlessHost } from "./headless.ts";
import { createHeadlessCredentialCrypto } from "./headless-crypto.ts";
import { acquireHomeLock, HOME_LOCK_FILENAME, HomeLockBusyError } from "./home-lock.ts";

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const base = process.env.TMP ?? process.env.TEMP ?? tmpdir();
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, prefix));
  tempRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("headless credential crypto (AES-256-GCM fail-closed)", () => {
  it("fails closed when neither SOKAMI_MASTER_KEY nor --key-file is set", async () => {
    const dir = makeTempDir("sokami-hc-none-");
    const crypto = createHeadlessCredentialCrypto({ credentialsDir: dir });
    assert.equal(crypto.available, false);
    assert.equal(crypto.source, "none");
    assert.equal(await crypto.isAsyncEncryptionAvailable(), false);
    await assert.rejects(() => crypto.encryptStringAsync("secret"));
    await assert.rejects(() => crypto.decryptStringAsync(Buffer.from("anything")));
  });

  it("encrypts and decrypts with raw 64-hex key and rejects wrong keys or tampering", async () => {
    const dir = makeTempDir("sokami-hc-hex-");
    const key1 = randomBytes(32).toString("hex");
    const key2 = randomBytes(32).toString("hex");
    const c1 = createHeadlessCredentialCrypto({ credentialsDir: dir, masterKeyEnv: key1 });
    const c2 = createHeadlessCredentialCrypto({ credentialsDir: dir, masterKeyEnv: key2 });

    const blob = Buffer.from(await c1.encryptStringAsync("sk-live-super-secret-value"));
    assert.equal(blob.subarray(0, 4).toString("ascii"), "SKM1");
    assert.equal(blob.includes(Buffer.from("super-secret")), false);

    const ok = await c1.decryptStringAsync(blob);
    assert.deepEqual(ok, { result: "sk-live-super-secret-value", shouldReEncrypt: false });

    await assert.rejects(() => c2.decryptStringAsync(blob));

    const tampered = Buffer.from(blob);
    const lastIdx = tampered.byteLength - 1;
    tampered[lastIdx] = (tampered[lastIdx] ?? 0) ^ 0x01;
    await assert.rejects(() => c1.decryptStringAsync(tampered));

    c1.dispose();
    assert.equal(await c1.isAsyncEncryptionAvailable(), false);
    await assert.rejects(() => c1.decryptStringAsync(blob));
    c2.dispose();
  });

  it("derives key from strong passphrase with persistent salt and rejects weak passphrases", async () => {
    const dir = makeTempDir("sokami-hc-pass-");
    assert.throws(() => createHeadlessCredentialCrypto({ credentialsDir: dir, masterKeyEnv: "short" }));

    const c1 = createHeadlessCredentialCrypto({ credentialsDir: dir, masterKeyEnv: "correct-horse-battery-staple" });
    const blob = Buffer.from(await c1.encryptStringAsync("api-key-123456"));
    c1.dispose();

    assert.equal(existsSync(join(dir, "headless-master.salt")), true);
    assert.equal(existsSync(join(dir, ".master.salt")), false);
    const c2 = createHeadlessCredentialCrypto({ credentialsDir: dir, masterKeyEnv: "correct-horse-battery-staple" });
    assert.equal((await c2.decryptStringAsync(blob)).result, "api-key-123456");
    c2.dispose();

    const wrong = createHeadlessCredentialCrypto({ credentialsDir: dir, masterKeyEnv: "wrong-horse-battery-staple" });
    await assert.rejects(() => wrong.decryptStringAsync(blob));
    wrong.dispose();

    // F-P1-79: When `homeDir` is supplied, new salt is placed at `<homeDir>/headless-master.salt` (outside `credentials/`),
    // while existing legacy `<credentialsDir>/.master.salt` remains backward-compatibly readable!
    const home = makeTempDir("sokami-hc-home-");
    const credsDir = join(home, "credentials");
    const cHome = createHeadlessCredentialCrypto({
      homeDir: home,
      credentialsDir: credsDir,
      masterKeyEnv: "correct-horse-battery-staple",
    });
    assert.equal(existsSync(join(home, "headless-master.salt")), true);
    assert.equal(existsSync(join(credsDir, ".master.salt")), false);
    cHome.dispose();

    const legacyHome = makeTempDir("sokami-hc-legacy-");
    const legacyCreds = join(legacyHome, "credentials");
    mkdirSync(legacyCreds, { recursive: true });
    writeFileSync(join(legacyCreds, ".master.salt"), randomBytes(32));
    const cLegacy1 = createHeadlessCredentialCrypto({
      homeDir: legacyHome,
      credentialsDir: legacyCreds,
      masterKeyEnv: "legacy-passphrase-value-123",
    });
    const legacyBlob = Buffer.from(await cLegacy1.encryptStringAsync("legacy-secret"));
    cLegacy1.dispose();
    assert.equal(existsSync(join(legacyHome, "headless-master.salt")), false);
    const cLegacy2 = createHeadlessCredentialCrypto({
      homeDir: legacyHome,
      credentialsDir: legacyCreds,
      masterKeyEnv: "legacy-passphrase-value-123",
    });
    assert.equal((await cLegacy2.decryptStringAsync(legacyBlob)).result, "legacy-secret");
    cLegacy2.dispose();
  });

  it("initializes key file only when --init-key-file is requested", async () => {
    const dir = makeTempDir("sokami-hc-file-");
    const keyFile = join(dir, "keys", "master.key");
    assert.throws(() => createHeadlessCredentialCrypto({ credentialsDir: dir, keyFile }));

    const c1 = createHeadlessCredentialCrypto({ credentialsDir: dir, keyFile, initKeyFile: true });
    assert.equal(c1.source, "key-file");
    const blob = Buffer.from(await c1.encryptStringAsync("token-xyz"));
    c1.dispose();

    const c2 = createHeadlessCredentialCrypto({ credentialsDir: dir, keyFile });
    assert.equal((await c2.decryptStringAsync(blob)).result, "token-xyz");
    c2.dispose();

    // Corrupt salt length fails closed.
    const corruptDir = makeTempDir("sokami-hc-salt-");
    writeFileSync(join(corruptDir, ".master.salt"), Buffer.from([1, 2, 3]));
    assert.throws(() =>
      createHeadlessCredentialCrypto({ credentialsDir: corruptDir, masterKeyEnv: "long-valid-passphrase-123" }),
    );
  });

  it("rejects malformed hex:/base64: prefixes instead of falling back to scrypt, and strips SOKAMI_MASTER_KEY from env", () => {
    const dir = makeTempDir("sokami-hc-prefix-");
    assert.throws(() =>
      createHeadlessCredentialCrypto({ credentialsDir: dir, masterKeyEnv: "hex:not-64-hex-chars-long" }),
    );
    assert.throws(() =>
      createHeadlessCredentialCrypto({ credentialsDir: dir, masterKeyEnv: "HEX:not-64-hex-chars-long" }),
    );
    assert.throws(() => createHeadlessCredentialCrypto({ credentialsDir: dir, masterKeyEnv: "base64:c2hvcnQta2V5" }));
    assert.throws(() => createHeadlessCredentialCrypto({ credentialsDir: dir, masterKeyEnv: "BASE64:c2hvcnQta2V5" }));

    const env: NodeJS.ProcessEnv = { sokami_master_key: "secret-value-1234", OTHER: "keep" };
    const captured = consumeMasterKeyEnv(env);
    assert.equal(captured, "secret-value-1234");
    assert.equal(env.sokami_master_key, undefined);
    assert.equal(env.OTHER, "keep");
  });
});

describe("startHeadlessHost", () => {
  it("boots a minimal headless Host, fails closed without key, and shuts down cleanly", async () => {
    const home = makeTempDir("sokami-headless-home-");
    const handle = await startHeadlessHost({
      homeDir: home,
      consoleLog: false,
      entries: [],
    });
    assert.equal(handle.encryptionAvailable, false);
    assert.deepEqual(handle.plugins, ["platform", "rpc"]);
    const shutdown = handle.shutdown();
    assert.equal(handle.shutdown(), shutdown);
    assert.deepEqual(await shutdown, { status: "completed" });
    await assert.rejects(() => handle.connectClient(), /shutting down/);
  });

  it("reports assembly before waiting for external RPCs and fails if the manager itself rejects", async () => {
    const homeDir = makeTempDir("sokami-headless-external-");
    const assembled = Promise.withResolvers<void>();
    let mounted = false;
    let disposed = false;
    let fail = false;
    class TestManager extends Service {
      constructor(ctx: Context) {
        super(ctx, "pluginManager");
      }
      async bootExternalPlugins() {
        await assembled.promise;
        if (fail) throw new Error("fixture boot failure");
        await new Promise<void>((resolve) => setImmediate(resolve));
        mounted = true;
        this.ctx.platform.notifyBootStable();
      }
      async disposeExternalPlugins() {
        disposed = true;
      }
    }
    const options = {
      homeDir,
      consoleLog: false,
      entries: [
        entry({
          id: "manager",
          plugin: {
            name: "manager",
            inject: ["platform"],
            apply(ctx: Context) {
              new TestManager(ctx);
            },
          },
        }),
      ],
      onAssembled: () => assembled.resolve(),
    };
    const host = await startHeadlessHost(options);
    try {
      assert.equal(mounted, true);
    } finally {
      assert.deepEqual(await host.shutdown(), { status: "completed" });
    }
    fail = true;
    disposed = false;
    await assert.rejects(() => startHeadlessHost(options), /headless.boot_unavailable: fixture boot failure/);
    assert.equal(disposed, true);
  });
  it("keeps the startup timeout active after bootStable while remote binding is pending", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let binding = false;
    const remote = entry({
      id: "remote",
      plugin: {
        name: "remote",
        inject: ["rpc"],
        apply(ctx: Context) {
          ctx.rpc.method("remote/updateConfig", {
            params: z.strictObject({}),
            handler: () => {
              binding = true;
              t.mock.timers.tick(120_000);
              return new Promise<never>(() => {});
            },
          });
        },
      },
    });
    await assert.rejects(
      () =>
        startHeadlessHost({
          homeDir: makeTempDir("sokami-headless-remote-timeout-"),
          consoleLog: false,
          entries: [remote],
        }),
      /headless.boot_unavailable: Host startup timed out/,
    );
    assert.equal(binding, true);
  });
  it("distinguishes a negative reply, timeout and premature connection closure", async () => {
    assert.deepEqual(
      await requestHeadlessShutdown(async () => {
        throw new Error("storage failed");
      }),
      { status: "failed", message: "storage failed" },
    );
    assert.deepEqual(
      await requestHeadlessShutdown(async () => {
        throw new RpcError(RPC_CODE.application, "gone", { code: CONNECTION_CLOSED });
      }),
      { status: "connection_closed" },
    );
    assert.deepEqual(await requestHeadlessShutdown(() => new Promise(() => {}), 5), { status: "timeout" });
  });
  it("requires a listener for explicit remote startup and releases the database after a bind error", async () => {
    const homeDir = makeTempDir("sokami-headless-listening-");
    let assembled = false;
    const server = createServer();
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const options = {
      homeDir,
      disablePlugins: true,
      consoleLog: false,
      enableRemote: true,
      remoteHost: "127.0.0.1",
      remotePort: address.port,
    };
    try {
      await assert.rejects(
        () =>
          startHeadlessHost({
            ...options,
            onAssembled: () => {
              assembled = true;
            },
          }),
        /headless.remote_unavailable/,
      );
      assert.ok(assembled);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const host = await startHeadlessHost(options);
    try {
      const status = await host.getRemoteStatus();
      assert.equal(status?.listening, true);
      assert.equal(status?.port, address.port);
    } finally {
      assert.deepEqual(await host.shutdown(), { status: "completed" });
    }
    await assert.rejects(() => startHeadlessHost({ ...options, entries: [] }), /remote plugin not mounted/);
  });

  it("F-P1-79: enforces shared exclusive <homeDir>/.sokami.lock between Desktop/Headless and reclaims stale dead-PID locks", async () => {
    const homeDir = makeTempDir("sokami-home-lock-");
    // 1. Desktop holding lock blocks startHeadlessHost on the same homeDir with HomeLockBusyError.
    const desktopLock = acquireHomeLock(homeDir, "desktop");
    assert.equal(existsSync(join(homeDir, HOME_LOCK_FILENAME)), true);
    await assert.rejects(
      () => startHeadlessHost({ homeDir, disablePlugins: true, consoleLog: false, entries: [] }),
      (err: unknown) => err instanceof HomeLockBusyError && err.code === "home.locked",
    );
    desktopLock.release();
    assert.equal(existsSync(join(homeDir, HOME_LOCK_FILENAME)), false);

    // 2. Stale lock from a dead PID is reclaimed automatically.
    writeFileSync(
      join(homeDir, HOME_LOCK_FILENAME),
      JSON.stringify({ pid: 999999, mode: "headless", token: "dead-token", startedAt: 1 }),
    );
    const reclaimed = acquireHomeLock(homeDir, "desktop", { isPidAlive: () => false });
    reclaimed.release();

    // 3. Running startHeadlessHost holds lock until shutdown() releases it.
    const host = await startHeadlessHost({ homeDir, disablePlugins: true, consoleLog: false, entries: [] });
    try {
      assert.throws(() => acquireHomeLock(homeDir, "desktop"), HomeLockBusyError);
    } finally {
      assert.deepEqual(await host.shutdown(), { status: "completed" });
    }
    const afterShutdown = acquireHomeLock(homeDir, "desktop");
    afterShutdown.release();
  });
});
