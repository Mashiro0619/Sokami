// Tests for the Host plugin `storage`: real database files in a temporary directory, a fake ctx.platform.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { SokamiError } from "@sokami/contracts";
import { BUSY_TIMEOUT_MS, STORAGE_SCHEMA_VERSION } from "./database.ts";
import { apply, inject, type Migration, name, StorageErrorCode, type StorageService } from "./index.ts";
import { StorageService as StorageServiceImpl } from "./service.ts";

class FakePlatform extends Service {
  private readonly data: string;
  constructor(ctx: Context, data: string) {
    super(ctx, "platform");
    this.data = data;
  }
  paths(): { data: string; credentials: string; logs: string } {
    return { data: this.data, credentials: join(this.data, "..", "credentials"), logs: join(this.data, "..", "logs") };
  }
}

interface Harness {
  data: string;
  /** `ctx.storage` as a dependent plugin sees it. Throws when the plugin did not start. */
  storage(): StorageService;
  /** What `apply` threw, if it did. */
  failure: unknown;
  unload(): Promise<void>;
}

function scratch(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "sokami-host-storage-"));
  // Registered first, so it runs after nothing else: tests that mount register their own combined hook.
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** Starts the plugin on `data`. Unloading is the caller's job when it also removes the directory. */
async function start(data: string): Promise<Harness> {
  const ctx = new Context();
  await ctx.plugin({
    name: "fakes",
    apply(inner: Context) {
      new FakePlatform(inner, data);
    },
  });
  let service: StorageService | undefined;
  const harness: Harness = {
    data,
    storage() {
      assert.ok(service !== undefined, "storage did not start");
      return service;
    },
    failure: undefined,
    unload: async () => {
      await user.dispose();
      await fiber.dispose();
    },
  };
  const fiber = ctx.plugin({
    name,
    inject,
    apply(inner: Context) {
      try {
        apply(inner);
      } catch (error) {
        harness.failure = error;
      }
    },
  });
  await fiber;
  const user = ctx.plugin({
    name: "user",
    inject: ["storage"],
    apply(inner: Context) {
      service = inner.storage;
    },
  });
  await user;
  return harness;
}

/** Starts the plugin in a fresh directory; closes the database before the directory is removed. */
async function mount(t: TestContext): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "sokami-host-storage-"));
  const harness = await start(join(root, "data"));
  // One hook: on Windows a directory with an open file in it cannot be removed.
  t.after(async () => {
    await harness.unload();
    rmSync(root, { recursive: true, force: true });
  });
  return harness;
}

function sokamiError(error: unknown, code: string): SokamiError {
  assert.ok(error instanceof SokamiError, `expected a SokamiError, got ${String(error)}`);
  assert.equal(error.code, code);
  return error;
}

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  assert.fail("expected the call to throw");
}

function tables(storage: StorageService): string[] {
  return storage
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => String(row.name));
}

function version(storage: StorageService, plugin: string): unknown {
  return storage.prepare("SELECT version, applied_at FROM storage_migration WHERE plugin = ?").get(plugin);
}

const V1: Migration = {
  version: 1,
  sql: "CREATE TABLE test_item (id TEXT NOT NULL PRIMARY KEY, n INTEGER NOT NULL) STRICT;",
};
const V2: Migration = {
  version: 2,
  sql: "ALTER TABLE test_item ADD COLUMN note TEXT; CREATE TABLE test_tag (id TEXT NOT NULL PRIMARY KEY) STRICT;",
};

test("opening creates the data directory, sets the pragmas and records its own version", async (t) => {
  const h = await mount(t);
  assert.equal(h.failure, undefined);
  assert.ok(existsSync(join(h.data, "sokami.db")));
  const storage = h.storage();
  assert.equal(storage.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  assert.equal(storage.prepare("PRAGMA synchronous").get()?.synchronous, 1);
  assert.equal(storage.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
  assert.equal(storage.prepare("PRAGMA busy_timeout").get()?.timeout, BUSY_TIMEOUT_MS);
  assert.deepEqual(tables(storage), ["storage_meta", "storage_migration"]);
  const row = version(storage, "storage") as { version: number; applied_at: number };
  assert.equal(row.version, STORAGE_SCHEMA_VERSION);
  assert.ok(row.applied_at > 0);
});

test("after unloading only sokami.db is left, and statements are finalized", async (t) => {
  const h = await mount(t);
  const storage = h.storage();
  storage.migrate("test", [V1]);
  const insert = storage.prepare("INSERT INTO test_item (id, n) VALUES (?, ?)");
  insert.run("a", 1);
  assert.ok(existsSync(join(h.data, "sokami.db-wal")));
  await h.unload();
  assert.deepEqual(readdirSync(h.data), ["sokami.db"]);
  assert.match(String(thrown(() => insert.run("b", 2))), /finalized/);
});

test("data survives a restart, and the second start changes no version", async (t) => {
  const root = scratch(t);
  const first = await start(join(root, "data"));
  first.storage().migrate("test", [V1]);
  first.storage().prepare("INSERT INTO test_item (id, n) VALUES ('a', 7)").run();
  const before = version(first.storage(), "storage");
  const beforeTest = version(first.storage(), "test");
  await first.unload();

  const second = await start(join(root, "data"));
  try {
    assert.equal(second.failure, undefined);
    const storage = second.storage();
    storage.migrate("test", [V1]);
    assert.deepEqual(
      storage
        .prepare("SELECT id, n FROM test_item")
        .all()
        .map((row) => ({ ...row })),
      [{ id: "a", n: 7 }],
    );
    assert.deepEqual(version(storage, "storage"), before);
    assert.deepEqual(version(storage, "test"), beforeTest);
  } finally {
    await second.unload();
  }
});

test("a data path that cannot be created fails with storage.open_failed", async (t) => {
  const root = scratch(t);
  writeFileSync(join(root, "file"), "");
  const h = await start(join(root, "file", "data"));
  const error = sokamiError(h.failure, StorageErrorCode.openFailed);
  assert.deepEqual(error.details, { path: join(root, "file", "data", "sokami.db") });
  assert.ok(error.cause instanceof Error);
  await h.unload();
});

test("a folder in the place of sokami.db fails with storage.open_failed", async (t) => {
  const root = scratch(t);
  mkdirSync(join(root, "data", "sokami.db"), { recursive: true });
  const h = await start(join(root, "data"));
  const error = sokamiError(h.failure, StorageErrorCode.openFailed);
  assert.deepEqual(error.details, { path: join(root, "data", "sokami.db") });
  await h.unload();
});

test("a file that is not a database fails with storage.open_failed and is left as it was", async (t) => {
  const root = scratch(t);
  mkdirSync(join(root, "data"));
  writeFileSync(join(root, "data", "sokami.db"), "this is not a database, it is a text file. ".repeat(40));
  const h = await start(join(root, "data"));
  sokamiError(h.failure, StorageErrorCode.openFailed);
  await h.unload();
  assert.ok(existsSync(join(root, "data", "sokami.db")));
});

test("a database written by a newer storage fails with storage.newer_schema and is not changed", async (t) => {
  const root = scratch(t);
  const first = await start(join(root, "data"));
  first.storage().prepare("UPDATE storage_migration SET version = 9, applied_at = 5 WHERE plugin = 'storage'").run();
  await first.unload();

  const second = await start(join(root, "data"));
  const error = sokamiError(second.failure, StorageErrorCode.newerSchema);
  assert.deepEqual(error.details, { plugin: "storage", databaseVersion: 9, codeVersion: STORAGE_SCHEMA_VERSION });
  await second.unload();

  const db = new DatabaseSync(join(root, "data", "sokami.db"));
  try {
    const rows = db.prepare("SELECT plugin, version, applied_at FROM storage_migration").all();
    assert.deepEqual(
      rows.map((row) => ({ ...row })),
      [{ plugin: "storage", version: 9, applied_at: 5 }],
    );
  } finally {
    db.close();
  }
});

test("migrate runs every version on an empty database", async (t) => {
  const storage = (await mount(t)).storage();
  storage.migrate("test", [V1, V2]);
  assert.deepEqual(tables(storage), ["storage_meta", "storage_migration", "test_item", "test_tag"]);
  assert.equal((version(storage, "test") as { version: number }).version, 2);
  storage.prepare("INSERT INTO test_item (id, n, note) VALUES ('a', 1, 'x')").run();
});

test("migrate runs only the missing versions", async (t) => {
  const storage = (await mount(t)).storage();
  storage.migrate("test", [V1]);
  storage.prepare("INSERT INTO test_item (id, n) VALUES ('a', 1)").run();
  // V1 would fail if it ran again: the table exists.
  storage.migrate("test", [V1, V2]);
  assert.equal((version(storage, "test") as { version: number }).version, 2);
  assert.equal(storage.prepare("SELECT count(*) AS c FROM test_item").get()?.c, 1);
});

test("migrate writes nothing when the version is current", async (t) => {
  const storage = (await mount(t)).storage();
  storage.migrate("test", [V1]);
  storage.prepare("UPDATE storage_migration SET applied_at = 5 WHERE plugin = 'test'").run();
  storage.migrate("test", [V1]);
  assert.deepEqual({ ...(version(storage, "test") as object) }, { version: 1, applied_at: 5 });
});

test("migrate with an empty list records nothing", async (t) => {
  const storage = (await mount(t)).storage();
  storage.migrate("test", []);
  assert.equal(version(storage, "test"), undefined);
});

test("migrate rejects a list that is not 1..n in order", async (t) => {
  const storage = (await mount(t)).storage();
  for (const list of [[V2], [V1, V1], [V2, V1], [V1, { version: 3, sql: "SELECT 1" }]]) {
    const error = thrown(() => storage.migrate("test", list));
    assert.ok(error instanceof Error && !(error instanceof SokamiError));
    assert.equal(error.message, 'storage.migrate("test"): versions must be 1..n in order');
  }
  assert.deepEqual(tables(storage), ["storage_meta", "storage_migration"]);
});

test("migrate refuses a database that is ahead of the code and runs no SQL", async (t) => {
  const storage = (await mount(t)).storage();
  storage.migrate("test", [V1, V2]);
  const error = sokamiError(
    thrown(() => storage.migrate("test", [{ version: 1, sql: "CREATE TABLE test_other (id TEXT) STRICT;" }])),
    StorageErrorCode.newerSchema,
  );
  assert.deepEqual(error.details, { plugin: "test", databaseVersion: 2, codeVersion: 1 });
  assert.deepEqual(tables(storage), ["storage_meta", "storage_migration", "test_item", "test_tag"]);
  assert.equal((version(storage, "test") as { version: number }).version, 2);
  // The connection is usable afterwards.
  storage.transaction(() => storage.prepare("INSERT INTO test_item (id, n) VALUES ('a', 1)").run());
});

test("a failing migration rolls the whole batch back, tables included", async (t) => {
  const storage = (await mount(t)).storage();
  storage.migrate("test", [V1]);
  const broken: Migration = {
    version: 3,
    sql: "CREATE TABLE test_more (id TEXT) STRICT; CREATE TABLE test_item (id TEXT) STRICT;",
  };
  const error = sokamiError(
    thrown(() => storage.migrate("test", [V1, V2, broken])),
    StorageErrorCode.migrationFailed,
  );
  assert.equal(error.details?.plugin, "test");
  assert.equal(error.details?.version, 3);
  assert.equal(typeof error.details?.backupPath, "string");
  assert.ok(error.cause instanceof Error);
  assert.match(error.cause.message, /already exists/);
  assert.deepEqual(tables(storage), ["storage_meta", "storage_migration", "test_item"]);
  assert.equal((version(storage, "test") as { version: number }).version, 1);
  storage.migrate("test", [V1, V2]);
  assert.equal((version(storage, "test") as { version: number }).version, 2);
});

test("a migration that commits on its own is reported", async (t) => {
  const storage = (await mount(t)).storage();
  const error = sokamiError(
    thrown(() => storage.migrate("test", [{ version: 1, sql: "CREATE TABLE test_item (id TEXT) STRICT; COMMIT;" }])),
    StorageErrorCode.migrationFailed,
  );
  assert.match(error.message, /must not contain transaction control statements/);
  assert.deepEqual(error.details, { plugin: "test", version: 1 });
  assert.equal(version(storage, "test"), undefined);
  // The connection is usable afterwards.
  assert.equal(
    storage.transaction(() => 1),
    1,
  );
});

function items(storage: StorageService): string[] {
  return storage
    .prepare("SELECT id FROM test_item ORDER BY id")
    .all()
    .map((row) => String(row.id));
}

async function withItems(t: TestContext): Promise<{ storage: StorageService; add(id: string): void }> {
  const storage = (await mount(t)).storage();
  storage.migrate("test", [V1]);
  const insert = storage.prepare("INSERT INTO test_item (id, n) VALUES (?, 0)");
  return { storage, add: (id) => void insert.run(id) };
}

test("transaction commits and returns the callback's value", async (t) => {
  const { storage, add } = await withItems(t);
  const result = storage.transaction(() => {
    add("a");
    add("b");
    return 42;
  });
  assert.equal(result, 42);
  assert.deepEqual(items(storage), ["a", "b"]);
});

test("transaction rolls back and rethrows the same error", async (t) => {
  const { storage, add } = await withItems(t);
  const boom = new Error("boom");
  const error = thrown(() =>
    storage.transaction(() => {
      add("a");
      throw boom;
    }),
  );
  assert.equal(error, boom);
  assert.deepEqual(items(storage), []);
  storage.transaction(() => add("b"));
  assert.deepEqual(items(storage), ["b"]);
});

test("a nested transaction joins the outermost one", async (t) => {
  const { storage, add } = await withItems(t);
  storage.transaction(() => {
    add("a");
    const inner = storage.transaction(() => {
      add("b");
      return "inner";
    });
    assert.equal(inner, "inner");
    add("c");
  });
  assert.deepEqual(items(storage), ["a", "b", "c"]);

  const boom = new Error("boom");
  const error = thrown(() =>
    storage.transaction(() => {
      add("d");
      storage.transaction(() => {
        add("e");
        throw boom;
      });
    }),
  );
  assert.equal(error, boom);
  assert.deepEqual(items(storage), ["a", "b", "c"]);
});

test("an inner failure caught by the outer callback still rolls everything back", async (t) => {
  const { storage, add } = await withItems(t);
  const boom = new Error("boom");
  const error = thrown(() =>
    storage.transaction(() => {
      add("a");
      try {
        storage.transaction(() => {
          add("b");
          throw boom;
        });
      } catch {
        // Swallowed on purpose.
      }
      add("c");
    }),
  );
  assert.ok(error instanceof Error);
  assert.equal(error.message, "storage.transaction: an inner failure was caught inside the transaction");
  assert.equal(error.cause, boom);
  assert.deepEqual(items(storage), []);
  // The record of the failure does not leak into the next transaction.
  storage.transaction(() => add("d"));
  assert.deepEqual(items(storage), ["d"]);
});

test("a callback that returns a promise or a thenable is rolled back", async (t) => {
  const { storage, add } = await withItems(t);
  // biome-ignore lint/suspicious/noThenProperty: a thenable that is not a Promise is the case under test.
  const thenable = () => ({ then: () => undefined });
  const returned = [() => Promise.resolve(1), thenable];
  for (const value of returned) {
    const error = thrown(() =>
      storage.transaction(() => {
        add("a");
        return value();
      }),
    );
    assert.ok(error instanceof Error);
    assert.equal(error.message, "storage.transaction callback must be synchronous");
    assert.deepEqual(items(storage), []);
  }
  const nested = thrown(() =>
    storage.transaction(() => {
      add("a");
      storage.transaction(() => Promise.resolve(1));
    }),
  );
  assert.ok(nested instanceof Error);
  assert.equal(nested.message, "storage.transaction callback must be synchronous");
  assert.deepEqual(items(storage), []);
});

test("a failing COMMIT rolls back and throws the SQLite error", async (t) => {
  const storage = (await mount(t)).storage();
  storage.migrate("test", [
    {
      version: 1,
      sql:
        "CREATE TABLE test_parent (id TEXT NOT NULL PRIMARY KEY) STRICT;" +
        "CREATE TABLE test_child (id TEXT NOT NULL PRIMARY KEY," +
        " parent TEXT NOT NULL REFERENCES test_parent (id) DEFERRABLE INITIALLY DEFERRED) STRICT;",
    },
  ]);
  // A deferred foreign key is checked at COMMIT, so the statement succeeds and the commit fails.
  const error = thrown(() =>
    storage.transaction(() => storage.prepare("INSERT INTO test_child (id, parent) VALUES ('c', 'missing')").run()),
  );
  assert.ok(error instanceof Error);
  assert.match(error.message, /FOREIGN KEY constraint failed/);
  assert.equal(storage.prepare("SELECT count(*) AS c FROM test_child").get()?.c, 0);
  assert.equal(
    storage.transaction(() => 1),
    1,
  );
});

test("a STRICT table refuses a value of the wrong type", async (t) => {
  const { storage } = await withItems(t);
  const error = thrown(() => storage.prepare("INSERT INTO test_item (id, n) VALUES ('a', 'text')").run());
  assert.match(String(error), /cannot store TEXT value in INTEGER column/);
});

test("a write waits for the lock of another program and then fails", async (t) => {
  const h = await mount(t);
  const { storage } = { storage: h.storage() };
  storage.migrate("test", [V1]);
  const other = new DatabaseSync(join(h.data, "sokami.db"));
  try {
    other.exec("BEGIN IMMEDIATE");
    const began = Date.now();
    const error = thrown(() => storage.transaction(() => 1));
    assert.match(String(error), /database is locked/);
    assert.ok(Date.now() - began >= BUSY_TIMEOUT_MS - 100, "it did not wait for the lock");
    other.exec("ROLLBACK");
    assert.equal(
      storage.transaction(() => 1),
      1,
    );
  } finally {
    other.close();
  }
});

test("purgeExternalPlugin drops ext_<safeId>__* objects case-insensitively without colliding sibling prefixes", async (t) => {
  const storage = (await mount(t)).storage();
  storage.migrate("sessions", [V1]);
  storage.migrate("ext.my-ext", [
    {
      version: 1,
      sql:
        "CREATE TABLE ext_my_ext__parent (id TEXT PRIMARY KEY, cid TEXT REFERENCES ext_my_ext__child(id)) STRICT;" +
        "CREATE TABLE ext_my_ext__child (id TEXT PRIMARY KEY, pid TEXT REFERENCES ext_my_ext__parent(id)) STRICT;" +
        "CREATE TABLE EXT_MY_EXT__UPPER (id TEXT PRIMARY KEY) STRICT;" +
        "CREATE VIEW ext_my_ext__view AS SELECT id FROM ext_my_ext__parent;" +
        "CREATE TRIGGER ext_my_ext__trg AFTER INSERT ON ext_my_ext__parent BEGIN SELECT 1; END;",
    },
  ]);
  storage.migrate("ext.my-ext-pro", [
    {
      version: 1,
      sql: "CREATE TABLE ext_my_ext_pro__keep (id TEXT PRIMARY KEY) STRICT;",
    },
  ]);
  assert.throws(() => storage.purgeExternalPlugin("BAD_ID"), /invalid external plugin id/);
  assert.throws(() => storage.purgeExternalPlugin("bad--id"), /invalid external plugin id/);
  const result = storage.purgeExternalPlugin("my-ext");
  assert.equal(result.droppedObjects, 5);
  assert.equal(result.removedMigration, true);
  assert.deepEqual(tables(storage), ["ext_my_ext_pro__keep", "storage_meta", "storage_migration", "test_item"]);
  assert.equal(version(storage, "ext.my-ext"), undefined);
  assert.notEqual(version(storage, "ext.my-ext-pro"), undefined);
  assert.notEqual(version(storage, "sessions"), undefined);
});

test("F-P1-11: StorageService.transaction poisons connection if COMMIT and ROLLBACK both fail, preventing zombie isTransaction", () => {
  let txOpen = false;
  const fakeDb = {
    get isTransaction() {
      return txOpen;
    },
    exec(sql: string) {
      if (sql === "BEGIN IMMEDIATE") {
        txOpen = true;
        return;
      }
      if (sql === "COMMIT") {
        throw new Error("SQLITE_FULL: database or disk is full");
      }
      if (sql === "ROLLBACK") {
        throw new Error("SQLITE_IOERR: rollback I/O failure");
      }
    },
    prepare() {
      throw new Error("unused");
    },
  } as unknown as DatabaseSync;

  const ctx = new Context();
  const storage = new StorageServiceImpl(ctx, fakeDb, () => 1);
  assert.equal(storage.isPoisoned, false);

  assert.throws(
    () =>
      storage.transaction(() => {
        return "written";
      }),
    (err) => err instanceof AggregateError && err.message.includes("poisoned"),
  );
  assert.equal(storage.isPoisoned, true);
  assert.throws(() => storage.transaction(() => 1), /database connection is poisoned/);
});

test("F-P1-56: external plugin migrations enforce strict ext_<id>__ SQLite namespace and reject PRAGMA/ATTACH", async (t) => {
  const storage = (await mount(t)).storage();
  assert.throws(
    () => storage.migrate("ext.demo", [{ version: 1, sql: "CREATE TABLE sessions_hijack (id TEXT PRIMARY KEY)" }]),
    /out-of-namespace/,
  );
  assert.throws(
    () =>
      storage.migrate("ext.demo", [
        { version: 1, sql: "PRAGMA foreign_keys = OFF; CREATE TABLE ext_demo__ok (id TEXT PRIMARY KEY)" },
      ]),
    /ATTACH\/DETACH\/PRAGMA/,
  );
  storage.migrate("ext.demo", [{ version: 1, sql: "CREATE TABLE ext_demo__items (id TEXT PRIMARY KEY)" }]);
  const purged = storage.purgeExternalPlugin("demo");
  assert.equal(purged.droppedObjects, 1);
  assert.equal(purged.removedMigration, true);
});
