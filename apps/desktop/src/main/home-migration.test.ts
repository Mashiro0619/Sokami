import assert from "node:assert/strict";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { completePendingLocalState, resolveDataPaths, runtimeDirForHome } from "./data-root.ts";
import {
  finishHomeMigration,
  HomeTransferWarning,
  inspectTargetHome,
  migrateHomeDirectory,
  overlapsInstallation,
  switchHomeDirectory,
} from "./home-migration.ts";
import { registerHome, removableHome } from "./home-ownership.ts";

function setup(t: TestContext, legacy = false) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "sokami-transfer-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const sourceHome = join(base, "old");
  const targetHome = join(base, "new");
  const localAppData = join(base, "local");
  const runtimeRoot = join(localAppData, "Sokami", "runtime");
  const sourceElectron = runtimeDirForHome(runtimeRoot, sourceHome);
  const targetElectron = runtimeDirForHome(runtimeRoot, targetHome);
  const bootstrapPath = join(localAppData, "Sokami", "bootstrap.json");
  const options = { sourceHome, targetHome, sourceElectron, targetElectron, bootstrapPath, removeOld: true };
  mkdirSync(sourceHome);
  if (!legacy) registerHome(sourceHome, sourceElectron);
  mkdirSync(join(sourceHome, "data"));
  const db = new DatabaseSync(join(sourceHome, "data", "sokami.db"));
  db.exec("CREATE TABLE storage_migration(plugin TEXT PRIMARY KEY,version INTEGER,applied_at INTEGER)");
  db.exec("CREATE TABLE storage_meta(key TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL) STRICT");
  db.exec("CREATE TABLE work(id INTEGER PRIMARY KEY, content TEXT); INSERT INTO work VALUES(1,'kept')");
  db.close();
  mkdirSync(join(sourceHome, "credentials", "models"), { recursive: true });
  writeFileSync(join(sourceHome, "credentials", "models", "crd_1"), Buffer.from("encrypted").toString("base64"));
  if (legacy) registerHome(sourceHome, sourceElectron);
  writeFileSync(join(sourceElectron, "Local State"), '{"os_crypt":{"encrypted_key":"test"}}');
  const boot = () => {
    const next = resolveDataPaths({ homeDir: base, env: {}, appData: base, localAppData });
    completePendingLocalState(next.paths, next.pendingLocalStateFrom);
    return next.paths;
  };
  return { base, options, boot };
}

test("install roots, descendants and aliases cannot become homes, but existing unsafe homes can move out", async (t) => {
  const { base, options } = setup(t);
  const installation = join(base, "Sokami");
  mkdirSync(installation);
  writeFileSync(join(installation, "Sokami.exe"), "app");
  const link = join(base, "alias");
  symlinkSync(installation, link, process.platform === "win32" ? "junction" : "dir");
  for (const candidate of [installation, join(installation, "profile"), join(link, "future", "data")]) {
    assert.deepEqual(inspectTargetHome(options.sourceHome, candidate, process.platform, installation), {
      ok: false,
      reason: "installation_overlap",
    });
    await assert.rejects(
      migrateHomeDirectory({ ...options, targetHome: candidate, installation }),
      /installation_overlap/,
    );
    assert.throws(
      () => switchHomeDirectory({ ...options, targetHome: candidate, installation }),
      /installation_overlap/,
    );
  }
  assert.equal(overlapsInstallation(join(base, "Sokami-data"), installation), false);
  assert.equal(overlapsInstallation(base, installation), true);
  const inside = join(installation, "profile");
  assert.equal(inspectTargetHome(inside, options.targetHome, process.platform, installation).ok, true);
  // An old, unsafe home inside the installation must be allowed to migrate out.
  await assert.rejects(migrateHomeDirectory({ ...options, installation: options.sourceHome }), /ownership/);
  await migrateHomeDirectory({ ...options, installation: options.sourceHome, removeOld: false });
  assert.ok(existsSync(join(options.targetHome, "data", "sokami.db")));
});

test("cleanup only follows successful startup and actual credential verification", async (t) => {
  const { options, boot } = setup(t);
  await migrateHomeDirectory(options);
  assert.ok(existsSync(options.sourceHome));
  const paths = boot();
  await assert.rejects(
    finishHomeMigration(paths, async () => {
      throw new Error("unavailable");
    }),
    /unavailable/,
  );
  assert.ok(existsSync(options.sourceHome));
  let checked = 0;
  await finishHomeMigration(paths, async (data) => {
    assert.equal(data.toString(), "encrypted");
    checked++;
  });
  assert.equal(checked, 1);
  assert.equal(existsSync(options.sourceHome), false);
  assert.ok(existsSync(join(options.targetHome, "data", "sokami.db")));
  await finishHomeMigration(paths, async () => assert.fail("already completed"));
});

test("unknown files, legacy registration and source changes all prevent automatic removal", async (t) => {
  const { options } = setup(t, true);
  assert.equal(removableHome(options.sourceHome, options.sourceElectron), undefined);
  await assert.rejects(migrateHomeDirectory(options), /ownership/);
  const fresh = setup(t);
  await migrateHomeDirectory(fresh.options);
  const original = join(fresh.options.sourceHome, "data", "sokami.db");
  const bytes = readFileSync(original);
  writeFileSync(original, Buffer.alloc(bytes.byteLength, 1));
  await assert.rejects(
    finishHomeMigration(fresh.boot(), async () => {}),
    /source_changed/,
  );
  assert.ok(existsSync(original));
  const sentinel = join(fresh.options.sourceHome, "mine.txt");
  writeFileSync(sentinel, "mine");
  assert.equal(removableHome(fresh.options.sourceHome, fresh.options.sourceElectron), undefined);
  assert.equal(readFileSync(sentinel, "utf8"), "mine");
});

test("source cleanup requires the transferred database even when a new empty database can boot", async (t) => {
  for (const scenario of [
    "missing",
    "recreated",
    "corrupt",
    "cleared",
    "changed-proof",
    "replaced-source",
    "replaced-source-db",
    "old-transfer",
  ]) {
    const { base, options, boot } = setup(t);
    await migrateHomeDirectory(options);
    const paths = boot();
    const source = join(options.sourceHome, "data", "sokami.db");
    const target = join(options.targetHome, "data", "sokami.db");
    const original = readFileSync(source);
    const progress = join(options.targetElectron, "home-transfer.json");
    if (scenario === "missing") rmSync(target);
    if (scenario === "recreated") {
      renameSync(target, join(base, "detached.db"));
      const db = new DatabaseSync(target);
      db.exec("CREATE TABLE storage_migration(plugin TEXT PRIMARY KEY,version INTEGER,applied_at INTEGER)");
      db.exec("CREATE TABLE storage_meta(key TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL) STRICT");
      db.exec("CREATE TABLE work(id INTEGER PRIMARY KEY, content TEXT)");
      db.close();
    }
    if (scenario === "corrupt") writeFileSync(target, "broken");
    if (scenario === "cleared" || scenario === "changed-proof") {
      // Same path and file identity, valid SQLite schema, but unrelated contents.
      const db = new DatabaseSync(target);
      db.exec("DELETE FROM work");
      db.exec(scenario === "cleared" ? "DELETE FROM storage_meta" : "UPDATE storage_meta SET value='other'");
      db.close();
    }
    if (scenario === "replaced-source") {
      const aside = join(base, "source-original");
      renameSync(options.sourceHome, aside);
      cpSync(aside, options.sourceHome, { recursive: true });
    }
    if (scenario === "replaced-source-db") {
      const aside = join(base, "source-original.db");
      renameSync(source, aside);
      copyFileSync(aside, source);
    }
    if (scenario === "old-transfer") {
      const record = JSON.parse(readFileSync(progress, "utf8"));
      delete record.proof;
      writeFileSync(progress, JSON.stringify(record));
    }
    await assert.rejects(
      finishHomeMigration(paths, async () => {}),
      /verify_failed/,
      scenario,
    );
    assert.deepEqual(readFileSync(source), original, scenario);
    assert.ok(existsSync(join(options.sourceHome, "credentials", "models", "crd_1")), scenario);
    const record = JSON.parse(readFileSync(progress, "utf8"));
    assert.equal(record.phase, scenario === "old-transfer" ? "retained" : "awaiting_boot", scenario);
    if (scenario === "old-transfer") {
      assert.equal(record.removeOld, false);
      await finishHomeMigration(paths, async () => assert.fail("must not reconsider a legacy cleanup"));
      assert.deepEqual(readFileSync(source), original);
    }
  }
});

test("legitimate writes in the migrated WAL retain the proof and the original content", async (t) => {
  const { options, boot } = setup(t);
  await migrateHomeDirectory(options);
  const paths = boot();
  const target = join(options.targetHome, "data", "sokami.db");
  const db = new DatabaseSync(target);
  try {
    db.exec("PRAGMA journal_mode=WAL; INSERT INTO work VALUES(2,'new')");
    await finishHomeMigration(paths, async () => {});
    assert.equal(existsSync(options.sourceHome), false);
    assert.deepEqual(
      db
        .prepare("SELECT content FROM work ORDER BY id")
        .all()
        .map((row) => row.content),
      ["kept", "new"],
    );
  } finally {
    db.close();
  }
});

test("regular folders containing unrelated data get a child directory, even with a lookalike database", (t) => {
  const { options } = setup(t);
  mkdirSync(join(options.targetHome, "data"), { recursive: true });
  const foreign = join(options.targetHome, "data", "sokami.db");
  writeFileSync(foreign, "not a Sokami SQLite database");
  const candidate = inspectTargetHome(options.sourceHome, options.targetHome);
  assert.equal(candidate.ok, true);
  assert.ok(candidate.ok && candidate.dedicatedSubdirectory);
  assert.throws(() => switchHomeDirectory(options), /target_not_empty/);
  switchHomeDirectory({ ...options, targetHome: candidate.target });
  assert.equal(JSON.parse(readFileSync(options.bootstrapPath, "utf8")).home, join(options.targetHome, "Sokami"));
  assert.equal(readFileSync(foreign, "utf8"), "not a Sokami SQLite database");
});

test("internal links move to the new home while external targets stay unchanged", async (t) => {
  const { base, options, boot } = setup(t);
  const external = join(base, "external");
  mkdirSync(external);
  const data = join(options.sourceHome, "data");
  mkdirSync(join(data, "assets"));
  symlinkSync(join(data, "assets"), join(data, "internal"), "junction");
  symlinkSync(external, join(data, "external"), "junction");
  writeFileSync(join(external, "outside.txt"), "outside");
  writeFileSync(join(data, "assets", "internal.txt"), "inside");
  await migrateHomeDirectory(options);
  await finishHomeMigration(boot(), async () => {});
  assert.equal(existsSync(options.sourceHome), false);
  assert.equal(readFileSync(join(options.targetHome, "data", "internal", "internal.txt"), "utf8"), "inside");
  assert.equal(readFileSync(join(options.targetHome, "data", "external", "outside.txt"), "utf8"), "outside");
  assert.equal(
    realpathSync.native(join(options.targetHome, "data", "internal")),
    join(options.targetHome, "data", "assets"),
  );
  assert.equal(realpathSync.native(join(options.targetHome, "data", "external")), external);
});

test("a retargeted junction cannot authorize deleting the only usable source after migration", async (t) => {
  for (const internal of [true, false]) {
    const { base, options, boot } = setup(t);
    const original = internal ? join(options.sourceHome, "data", "assets") : join(base, "outside");
    const other = join(base, "different");
    mkdirSync(original);
    mkdirSync(other);
    const sourceLink = join(options.sourceHome, "data", "alias");
    const targetLink = join(options.targetHome, "data", "alias");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(original, sourceLink, linkType);
    await migrateHomeDirectory(options);
    const paths = boot();
    unlinkSync(targetLink);
    symlinkSync(other, targetLink, linkType);
    await assert.rejects(
      finishHomeMigration(paths, async () => {}),
      /verify_failed/,
    );
    assert.equal(realpathSync.native(sourceLink), original);
    assert.equal(realpathSync.native(targetLink), other);
    assert.ok(existsSync(join(options.sourceHome, "data", "sokami.db")));
    assert.ok(existsSync(join(options.sourceHome, "credentials", "models", "crd_1")));
  }
});

test("restarting in a partially cleaned target retains the remaining source and reports both locations once", async (t) => {
  const { options, boot } = setup(t);
  await migrateHomeDirectory(options);
  const paths = boot();
  const progress = join(options.targetElectron, "home-transfer.json");
  const record = JSON.parse(readFileSync(progress, "utf8"));
  writeFileSync(progress, JSON.stringify({ ...record, phase: "cleaning" }));
  await assert.rejects(
    finishHomeMigration(paths, async () => {}),
    (error: unknown) =>
      error instanceof HomeTransferWarning &&
      error.detail.includes(options.sourceHome) &&
      error.detail.includes(options.targetHome),
  );
  assert.equal(JSON.parse(readFileSync(progress, "utf8")).phase, "retained");
  await finishHomeMigration(boot(), async () => assert.fail("no cleanup retry"));
  assert.ok(existsSync(join(options.sourceHome, "data", "sokami.db")));
});

test("invalid profile data cannot commit the bootstrap pointer", async (t) => {
  const { options } = setup(t);
  writeFileSync(join(options.sourceHome, "profile.patch.json"), "{");
  await assert.rejects(migrateHomeDirectory(options), /verify_failed/);
  assert.ok(existsSync(options.sourceHome));
  assert.equal(existsSync(options.bootstrapPath), false);
});

test("missing copied resources prevent cleanup even if the new Host started", async (t) => {
  const { options, boot } = setup(t);
  await migrateHomeDirectory(options);
  rmSync(join(options.targetHome, "credentials", "models", "crd_1"));
  await assert.rejects(
    finishHomeMigration(boot(), async () => {}),
    /verify_failed/,
  );
  assert.ok(existsSync(join(options.sourceHome, "credentials", "models", "crd_1")));
});

test("a pending key handoff never reads another directory", async (t) => {
  const { base, options, boot } = setup(t);
  await migrateHomeDirectory(options);
  const paths = boot();
  writeFileSync(join(base, "Local State"), "other");
  assert.throws(() => completePendingLocalState(paths, base), /Invalid migration runtime source/);
  assert.notEqual(readFileSync(join(paths.electron, "Local State"), "utf8"), "other");
});

test("failed bootstrap publication withdraws only the new copy and permits a retry at the same target", async (t) => {
  const { options, boot } = setup(t);
  mkdirSync(options.bootstrapPath, { recursive: true });
  mkdirSync(options.targetHome);
  await assert.rejects(migrateHomeDirectory(options));
  assert.equal(existsSync(join(options.targetHome, "data", "sokami.db")), false);
  assert.equal(existsSync(join(options.targetElectron, "Local State")), false);
  assert.equal(existsSync(join(options.sourceHome, "data", "sokami.db")), true);
  rmdirSync(options.bootstrapPath);
  await migrateHomeDirectory(options);
  assert.equal(boot().root, options.targetHome);
});

test("F-P1-79: home migration tolerates .sokami.lock, headless-master.salt, legacy credentials/.master.salt, and Headless SKM1 credentials", async (t) => {
  const { options, boot } = setup(t);
  writeFileSync(join(options.sourceHome, ".sokami.lock"), JSON.stringify({ pid: process.pid, mode: "desktop" }));
  writeFileSync(join(options.sourceHome, "headless-master.salt"), Buffer.alloc(32, 0xaa));
  writeFileSync(join(options.sourceHome, "credentials", ".master.salt"), Buffer.alloc(32, 0xbb));
  // Valid base64 payload beginning with `SKM1` magic header (AES-256-GCM headless credential).
  const skm1Payload = Buffer.concat([Buffer.from("SKM1", "ascii"), Buffer.alloc(40, 0xcc)]).toString("base64");
  writeFileSync(join(options.sourceHome, "credentials", "models", "crd_headless"), skm1Payload, "utf8");

  await migrateHomeDirectory(options);
  // Transient lock file must NOT be copied into target home; salt & credentials are migrated cleanly.
  assert.equal(existsSync(join(options.targetHome, ".sokami.lock")), false);
  assert.equal(existsSync(join(options.targetHome, "headless-master.salt")), true);

  let decryptedCount = 0;
  await finishHomeMigration(boot(), async (bytes) => {
    assert.notEqual(bytes.subarray(0, 4).toString("ascii"), "SKM1", "DPAPI decrypt must skip Headless SKM1 files");
    decryptedCount += 1;
  });
  // Only the DPAPI credential (`crd_1`) was verified by Electron decrypt; SKM1 & legacy `.master.salt` were skipped gracefully!
  assert.equal(decryptedCount, 1);
});
