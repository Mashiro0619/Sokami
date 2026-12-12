import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { completePendingLocalState, resolveDataPaths, runtimeDirForHome } from "./data-root.ts";
import { finishHomeMigration, inspectTargetHome, migrateHomeDirectory, switchHomeDirectory } from "./home-migration.ts";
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
  const { base, options } = setup(t);
  const external = join(base, "external");
  mkdirSync(external);
  const data = join(options.sourceHome, "data");
  mkdirSync(join(data, "assets"));
  symlinkSync(join(data, "assets"), join(data, "internal"), "junction");
  symlinkSync(external, join(data, "external"), "junction");
  await migrateHomeDirectory(options);
  assert.equal(
    realpathSync.native(join(options.targetHome, "data", "internal")),
    join(options.targetHome, "data", "assets"),
  );
  assert.equal(realpathSync.native(join(options.targetHome, "data", "external")), external);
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
