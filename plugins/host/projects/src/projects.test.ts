// Tests for the Host plugin `projects`: the real `storage` on a database in a temporary directory, real folders, a fake ctx.rpc.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { type TestContext, test } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { newId, type ProjectId, readLogArgs, SokamiError } from "@sokami/contracts";
import * as storage from "@sokami/host-storage";
import * as projects from "./index.ts";
import type { FolderFs } from "./paths.ts";
import { type Project, ProjectErrorCode } from "./protocol.ts";
import { createRegistry, type ProjectRegistry } from "./registry.ts";
import { projectAddSchema } from "./rpc.ts";

interface Method {
  params: { safeParse(raw: unknown): { success: boolean; data?: unknown } };
  handler(params: unknown, call: { connection: string; signal: AbortSignal }): unknown;
}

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

class FakeRpc extends Service {
  readonly methods = new Map<string, Method>();
  readonly trace: unknown[];
  constructor(ctx: Context, trace: unknown[]) {
    super(ctx, "rpc");
    this.trace = trace;
  }
  method(name: string, definition: Method): () => void {
    const methods = this.methods;
    return this.ctx.effect(() => {
      methods.set(name, definition);
      return () => void methods.delete(name);
    });
  }
  notify(name: string, payload: unknown): void {
    this.trace.push({ notify: name, payload });
  }
}

interface LogLine {
  level: string;
  msg: string;
  fields: Record<string, unknown> | undefined;
}

interface Harness {
  /** A context that injects `projects` and `storage`. */
  ctx: Context;
  /** Notifications and whatever the test's listeners push, in order. */
  trace: unknown[];
  /** `warn` and `error` records of the `projects` logger. */
  log: LogLine[];
  /** A directory for the test's folders; its real path, so that comparisons do not depend on short names. */
  folders: string;
  /** Calls a method the way the Host `rpc` does: validate, then run the handler. */
  call(method: string, params: unknown): unknown;
  /** A second registry on the same table with its own file system calls. Its notifications go to `trace`. */
  registry(fs: FolderFs, timeoutMs: number): ProjectRegistry;
  sql(text: string, ...params: (string | number)[]): Record<string, unknown>[];
  /** Creates a folder under `folders` and returns its path. */
  folder(name: string): string;
}

const INVALID = Symbol("invalid params");
const realFs: FolderFs = { stat, realpath };

async function mount(t: TestContext, config: { folderCheckTimeoutMs?: number } = {}): Promise<Harness> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "sokami-host-projects-")));
  const folders = join(root, "folders");
  mkdirSync(folders);
  const ctx = new Context();
  const trace: unknown[] = [];
  const log: LogLine[] = [];
  ctx.logger.exporter({
    levels: { default: 2 },
    export: (message: { name: string; type: string; args: unknown[] }) => {
      if (message.name !== "projects") return;
      log.push({ level: message.type, ...readLogArgs(message.args) });
    },
  });
  let rpc: FakeRpc | undefined;
  let user: Context | undefined;
  await ctx.plugin({
    name: "fakes",
    apply(inner: Context) {
      new FakePlatform(inner, join(root, "data"));
      rpc = new FakeRpc(inner, trace);
    },
  });
  await ctx.plugin(storage);
  await ctx.plugin(projects, projects.Config.parse(config));
  await ctx.plugin({
    name: "user",
    inject: ["projects", "storage"],
    apply(inner: Context) {
      user = inner;
    },
  });
  assert.ok(user !== undefined && rpc !== undefined);
  const inner = user;
  const methods = rpc.methods;
  // One hook: the database is closed before its directory is removed.
  t.after(async () => {
    await ctx.fiber.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    ctx: inner,
    trace,
    log,
    folders,
    call(method, params) {
      const definition = methods.get(method);
      assert.ok(definition !== undefined, `${method} is not registered`);
      const parsed = definition.params.safeParse(params);
      if (!parsed.success) return INVALID;
      return definition.handler(parsed.data, { connection: "con_1", signal: new AbortController().signal });
    },
    registry(fs, timeoutMs) {
      return createRegistry({
        storage: inner.storage,
        fs,
        folderCheckTimeoutMs: timeoutMs,
        platform: process.platform,
        now: Date.now,
        notifyUpdated: (project) => trace.push({ notify: "project/updated", payload: { project } }),
        notifyRemoved: (projectId) => trace.push({ notify: "project/removed", payload: { projectId } }),
        emitRemoved: () => {},
        warn: (msg, fields) => log.push({ level: "warn", msg, fields }),
      });
    },
    sql(text, ...params) {
      return inner.storage.prepare(text).all(...params);
    },
    folder(name) {
      const target = join(folders, name);
      mkdirSync(target, { recursive: true });
      return target;
    },
  };
}

async function codeOf(promise: Promise<unknown>): Promise<{ code: string; details: unknown }> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof SokamiError, `expected a SokamiError, got ${String(error)}`);
    return { code: error.code, details: error.details };
  }
  assert.fail("expected a rejection");
}

function syncCodeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof SokamiError, `expected a SokamiError, got ${String(error)}`);
    return error.code;
  }
  assert.fail("expected a throw");
}

const updates = (trace: unknown[]): unknown[] => trace.filter((entry) => typeof entry === "object");
const windows = process.platform === "win32";

test("add: the name is the folder's name, the path is resolved, and one notification is sent", async (t) => {
  const h = await mount(t);
  const target = h.folder("我的 工程 one");
  const { project, created } = await h.ctx.projects.add({ path: target });
  assert.equal(created, true);
  assert.equal(project.name, "我的 工程 one");
  assert.equal(project.path, target);
  assert.equal(project.folderStatus, "available");
  assert.match(project.id, /^prj_/);
  assert.equal(project.createdAt, project.updatedAt);
  assert.deepEqual(h.trace, [{ notify: "project/updated", payload: { project } }]);
  assert.deepEqual(h.ctx.projects.list(), [project]);
  assert.deepEqual(h.ctx.projects.get(project.id), project);
  assert.equal(h.ctx.projects.get(newId("prj")), undefined);
});

test("the same folder written differently is the same project", async (t) => {
  const h = await mount(t);
  const target = h.folder("Same Folder 同一个");
  const first = await h.ctx.projects.add({ path: target });
  h.trace.length = 0;
  const variants = [`${target}${sep}`, join(target, "sub", ".."), `${target}${sep}.${sep}`];
  if (windows) {
    variants.push(target.replaceAll("\\", "/"), target.toUpperCase(), target.toLowerCase());
    const drive = target.charAt(0);
    variants.push((drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase()) + target.slice(1));
  }
  for (const variant of variants) {
    const again = await h.ctx.projects.add({ path: variant });
    assert.equal(again.created, false, variant);
    assert.deepEqual(again.project, first.project, variant);
  }
  // Reached through a link: still the same folder.
  const link = join(h.folders, "link");
  symlinkSync(target, link, "junction");
  const linked = await h.ctx.projects.add({ path: link });
  assert.equal(linked.created, false);
  assert.equal(linked.project.id, first.project.id);
  assert.deepEqual(h.trace, []);
  assert.equal(h.sql("SELECT count(*) AS n FROM projects_project")[0]?.n, 1);
  // The stored path keeps what the user chose; only the key is the real path.
  const row = h.sql("SELECT path, path_key FROM projects_project")[0];
  assert.equal(row?.path, target);
  assert.equal(row?.path_key, windows ? target.toLowerCase() : target);
});

test("paths that are not usable: each has its own code and nothing is written", async (t) => {
  const h = await mount(t);
  const file = join(h.folders, "a file.txt");
  writeFileSync(file, "x");
  const add = (path: string) => codeOf(h.ctx.projects.add({ path }));
  assert.equal((await add("relative/folder")).code, ProjectErrorCode.pathInvalid);
  assert.equal((await add("")).code, ProjectErrorCode.pathInvalid);
  assert.equal((await add(`${h.folders}\0x`)).code, ProjectErrorCode.pathInvalid);
  if (windows) {
    assert.equal((await add("/drive-less-root")).code, ProjectErrorCode.pathInvalid);
  }
  const missing = await add(join(h.folders, "nowhere"));
  assert.equal(missing.code, ProjectErrorCode.pathNotFound);
  assert.deepEqual(missing.details, { path: join(h.folders, "nowhere") });
  assert.equal((await add(join(file, "below"))).code, ProjectErrorCode.pathNotFound);
  assert.equal((await add(file)).code, ProjectErrorCode.pathNotDirectory);
  // Another system error is "inaccessible" and carries the code.
  const denied = h.registry(
    { stat: () => Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" })), realpath },
    1000,
  );
  const inaccessible = await codeOf(denied.add({ path: h.folders }));
  assert.equal(inaccessible.code, ProjectErrorCode.pathInaccessible);
  assert.deepEqual(inaccessible.details, { path: h.folders, errno: "EACCES" });
  assert.equal(h.sql("SELECT count(*) AS n FROM projects_project")[0]?.n, 0);
  assert.deepEqual(h.trace, []);
});

test("a drive root is named by its path", { skip: !windows }, async (t) => {
  const h = await mount(t);
  const root = h.folders.slice(0, 3);
  const { project } = await h.ctx.projects.add({ path: root });
  assert.equal(project.name, root);
  assert.equal(project.path, root);
});

test("rename: trimmed, notified once, and nothing happens for the same name", async (t) => {
  const h = await mount(t);
  const { project } = await h.ctx.projects.add({ path: h.folder("one") });
  h.trace.length = 0;
  const renamed = h.ctx.projects.rename(project.id, "  新名字  ");
  assert.equal(renamed.name, "新名字");
  assert.ok(renamed.updatedAt >= project.updatedAt);
  assert.equal(renamed.path, project.path);
  assert.deepEqual(h.trace, [{ notify: "project/updated", payload: { project: renamed } }]);
  h.trace.length = 0;
  const before = h.sql("SELECT updated_at FROM projects_project")[0]?.updated_at;
  assert.deepEqual(h.ctx.projects.rename(project.id, "新名字 "), renamed);
  assert.deepEqual(h.trace, []);
  assert.equal(h.sql("SELECT updated_at FROM projects_project")[0]?.updated_at, before);
  assert.equal(
    syncCodeOf(() => h.ctx.projects.rename(newId("prj"), "x")),
    ProjectErrorCode.notFound,
  );
});

test("relocate: another folder, the name stays; a folder of another project is refused", async (t) => {
  const h = await mount(t);
  const a = await h.ctx.projects.add({ path: h.folder("a") });
  const b = await h.ctx.projects.add({ path: h.folder("b") });
  const relocatedEvents: Array<[string, string, string]> = [];
  h.ctx.on("projects/relocated", (id, prev, next) => {
    relocatedEvents.push([id, prev, next]);
  });
  h.trace.length = 0;
  const moved = await h.ctx.projects.relocate(a.project.id, h.folder("a moved"));
  assert.equal(moved.path, join(h.folders, "a moved"));
  assert.equal(moved.name, "a");
  assert.equal(moved.folderStatus, "available");
  assert.deepEqual(relocatedEvents, [[a.project.id, a.project.path, moved.path]]);
  assert.deepEqual(h.trace, [{ notify: "project/updated", payload: { project: moved } }]);
  h.trace.length = 0;
  const inUse = await codeOf(h.ctx.projects.relocate(a.project.id, `${b.project.path}${sep}`));
  assert.equal(inUse.code, ProjectErrorCode.pathInUse);
  assert.deepEqual(inUse.details, { projectId: b.project.id });
  // Its own folder is not "in use" and emits no duplicate relocation event.
  assert.equal((await h.ctx.projects.relocate(a.project.id, moved.path)).path, moved.path);
  assert.equal(relocatedEvents.length, 1);
  // The old folder is free again.
  assert.equal((await h.ctx.projects.add({ path: a.project.path })).created, true);
  assert.equal(
    (await codeOf(h.ctx.projects.relocate(a.project.id, join(h.folders, "nowhere")))).code,
    ProjectErrorCode.pathNotFound,
  );
  assert.equal((await codeOf(h.ctx.projects.relocate(newId("prj"), b.project.path))).code, ProjectErrorCode.notFound);
});

test("remove: off the list, kept for get(), and the event comes before the notification", async (t) => {
  const h = await mount(t);
  const target = h.folder("to remove");
  const { project } = await h.ctx.projects.add({ path: target });
  h.ctx.projects.rename(project.id, "renamed");
  h.trace.length = 0;
  h.ctx.on("projects/removed", (projectId: ProjectId) => {
    h.trace.push(`event ${projectId}`);
  });
  h.ctx.projects.remove(project.id);
  assert.deepEqual(h.trace, [`event ${project.id}`, { notify: "project/removed", payload: { projectId: project.id } }]);
  assert.deepEqual(h.ctx.projects.list(), []);
  const removed = h.ctx.projects.get(project.id);
  assert.ok(removed !== undefined && "removedAt" in removed);
  assert.equal(removed.name, "renamed");
  assert.equal(removed.path, target);
  assert.equal("folderStatus" in removed, false);
  // The folder is untouched.
  assert.equal((await stat(target)).isDirectory(), true);
  assert.equal(
    syncCodeOf(() => h.ctx.projects.rename(project.id, "x")),
    ProjectErrorCode.notFound,
  );
  assert.equal(
    syncCodeOf(() => h.ctx.projects.remove(project.id)),
    ProjectErrorCode.notFound,
  );
  assert.equal((await codeOf(h.ctx.projects.relocate(project.id, target))).code, ProjectErrorCode.notFound);
  // Added again: a new project, named after the folder.
  const again = await h.ctx.projects.add({ path: target });
  assert.equal(again.created, true);
  assert.notEqual(again.project.id, project.id);
  assert.equal(again.project.name, "to remove");
  assert.equal(h.sql("SELECT count(*) AS n FROM projects_project")[0]?.n, 2);
});

test("a failing listener of projects/removed is logged and changes nothing", async (t) => {
  const h = await mount(t);
  const { project } = await h.ctx.projects.add({ path: h.folder("one") });
  h.trace.length = 0;
  h.ctx.on("projects/removed", () => {
    throw new Error("listener broke");
  });
  h.ctx.projects.remove(project.id);
  assert.deepEqual(h.trace, [{ notify: "project/removed", payload: { projectId: project.id } }]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(h.log.length, 1);
  assert.equal(h.log[0]?.level, "error");
  assert.equal(h.log[0]?.msg, "event listeners failed");
});

test("two concurrent adds of one folder give one project", async (t) => {
  const h = await mount(t);
  const target = h.folder("raced");
  const [first, second] = await Promise.all([
    h.ctx.projects.add({ path: target }),
    h.ctx.projects.add({ path: `${target}${sep}` }),
  ]);
  // Which of the two gets there first is up to the file system.
  assert.deepEqual([first.created, second.created].sort(), [false, true]);
  assert.equal(first.project.id, second.project.id);
  assert.equal(updates(h.trace).length, 1);
  assert.equal(h.sql("SELECT count(*) AS n FROM projects_project")[0]?.n, 1);
});

test("removed while relocate waits for the file system: project.not_found, nothing written", async (t) => {
  const h = await mount(t);
  const { project } = await h.ctx.projects.add({ path: h.folder("one") });
  const target = h.folder("two");
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow = h.registry(
    {
      stat: async (path) => {
        await gate;
        return stat(path);
      },
      realpath,
    },
    5000,
  );
  const pending = codeOf(slow.relocate(project.id, target));
  h.ctx.projects.remove(project.id);
  release?.();
  assert.equal((await pending).code, ProjectErrorCode.notFound);
  assert.equal(h.sql("SELECT path FROM projects_project")[0]?.path, project.path);
});

test("timeouts: add and relocate fail with ETIMEDOUT and write nothing", async (t) => {
  const h = await mount(t);
  const { project } = await h.ctx.projects.add({ path: h.folder("one") });
  const target = h.folder("slow");
  h.trace.length = 0;
  const never = new Promise<never>(() => {});
  for (const fs of [
    { stat: () => never, realpath },
    { stat, realpath: () => never },
  ]) {
    const stuck = h.registry(fs, 40);
    const started = performance.now();
    const added = await codeOf(stuck.add({ path: target }));
    assert.ok(performance.now() - started < 1000);
    assert.equal(added.code, ProjectErrorCode.pathInaccessible);
    assert.deepEqual(added.details, { path: target, errno: "ETIMEDOUT" });
    const relocated = await codeOf(stuck.relocate(project.id, target));
    assert.deepEqual(relocated.details, { path: target, errno: "ETIMEDOUT" });
  }
  assert.deepEqual(h.trace, []);
  assert.equal(h.sql("SELECT count(*) AS n FROM projects_project")[0]?.n, 1);
  assert.equal(h.sql("SELECT path FROM projects_project")[0]?.path, project.path);
});

test("refresh: only changed projects are notified; concurrent calls share one round", async (t) => {
  const h = await mount(t);
  const a = await h.ctx.projects.add({ path: h.folder("a") });
  const b = await h.ctx.projects.add({ path: h.folder("b") });
  h.trace.length = 0;
  assert.deepEqual(
    (await h.ctx.projects.refresh()).map((project) => project.folderStatus),
    ["available", "available"],
  );
  assert.deepEqual(h.trace, []);
  // Moved away: missing. A missing folder is not worth a log record.
  renameSync(a.project.path, join(h.folders, "a elsewhere"));
  const [one, two] = await Promise.all([h.ctx.projects.refresh(), h.ctx.projects.refresh()]);
  assert.equal(one, two);
  const missing: Project = { ...a.project, folderStatus: "missing" };
  assert.deepEqual(one, [missing, b.project]);
  assert.deepEqual(h.trace, [{ notify: "project/updated", payload: { project: missing } }]);
  assert.deepEqual(h.log, []);
  assert.deepEqual(h.ctx.projects.list(), [missing, b.project]);
  h.trace.length = 0;
  await h.ctx.projects.refresh();
  assert.deepEqual(h.trace, []);
  // A missing project can still be renamed, relocated and found again.
  assert.equal(h.ctx.projects.rename(a.project.id, "A").folderStatus, "missing");
  const back = await h.ctx.projects.relocate(a.project.id, join(h.folders, "a elsewhere"));
  assert.equal(back.folderStatus, "available");
  // A file where the folder was is "missing" too.
  rmSync(b.project.path, { recursive: true });
  writeFileSync(b.project.path, "x");
  h.trace.length = 0;
  const after = await h.ctx.projects.refresh();
  assert.deepEqual(
    after.map((project) => project.folderStatus),
    ["available", "missing"],
  );
  assert.equal(updates(h.trace).length, 1);
});

test("refresh: a check that times out is missing and logged; the others are not held up", async (t) => {
  const h = await mount(t);
  const a = await h.ctx.projects.add({ path: h.folder("a") });
  const b = await h.ctx.projects.add({ path: h.folder("b") });
  const c = await h.ctx.projects.add({ path: h.folder("c") });
  h.trace.length = 0;
  const never = new Promise<never>(() => {});
  const partial = h.registry(
    {
      stat: (path) => {
        if (path === a.project.path) return never;
        if (path === c.project.path) return Promise.reject(Object.assign(new Error("denied"), { code: "EPERM" }));
        return stat(path);
      },
      realpath,
    },
    60,
  );
  const started = performance.now();
  const result = await partial.refresh();
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 50 && elapsed < 1000, `one time limit, took ${elapsed}`);
  assert.deepEqual(
    result.map((project) => project.folderStatus),
    ["missing", "available", "missing"],
  );
  assert.equal(updates(h.trace).length, 2);
  assert.deepEqual(h.log, [
    { level: "warn", msg: "project folder check failed", fields: { projectId: a.project.id, errno: "ETIMEDOUT" } },
    { level: "warn", msg: "project folder check failed", fields: { projectId: c.project.id, errno: "EPERM" } },
  ]);
  assert.equal(b.project.folderStatus, "available");
});

test("refresh: a project removed while its folder is checked is neither updated nor notified", async (t) => {
  const h = await mount(t);
  const { project } = await h.ctx.projects.add({ path: h.folder("one") });
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow = h.registry(
    {
      stat: async () => {
        await gate;
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      },
      realpath,
    },
    5000,
  );
  const pending = slow.refresh();
  h.ctx.projects.remove(project.id);
  h.trace.length = 0;
  release?.();
  assert.deepEqual(await pending, []);
  assert.deepEqual(h.trace, []);
});

test("project/*: the handlers, and params that do not match the schemas", async (t) => {
  const h = await mount(t);
  const target = h.folder("rpc");
  const added = (await h.call("project/add", { path: target })) as { project: Project; created: boolean };
  assert.equal(added.created, true);
  const id = added.project.id;
  const listed = (await h.call("project/list", {})) as { projects: Project[] };
  assert.deepEqual(listed.projects, [added.project]);
  const renamed = h.call("project/rename", { projectId: id, name: " n " }) as { project: Project };
  assert.equal(renamed.project.name, "n");
  const relocated = (await h.call("project/relocate", { projectId: id, path: h.folder("rpc 2") })) as {
    project: Project;
  };
  assert.equal(relocated.project.path, join(h.folders, "rpc 2"));
  // The list checks the folders first, and its notification comes before the response.
  rmSync(relocated.project.path, { recursive: true });
  h.trace.length = 0;
  const after = (await h.call("project/list", {})) as { projects: Project[] };
  assert.equal(after.projects[0]?.folderStatus, "missing");
  assert.deepEqual(h.trace, [{ notify: "project/updated", payload: { project: after.projects[0] } }]);
  // A name that is exactly 100 characters after trimming passes; so does the longest path.
  assert.notEqual(h.call("project/rename", { projectId: id, name: `  ${"x".repeat(100)} ` }), INVALID);
  assert.equal(projectAddSchema.safeParse({ path: "x".repeat(32767) }).success, true);
  assert.deepEqual(h.call("project/remove", { projectId: id }), {});
  assert.deepEqual(((await h.call("project/list", {})) as { projects: Project[] }).projects, []);

  const long = "x".repeat(101);
  const invalid: [string, unknown][] = [
    ["project/list", { extra: 1 }],
    ["project/list", undefined],
    ["project/add", {}],
    ["project/add", { path: 1 }],
    ["project/add", { path: "" }],
    ["project/add", { path: "x".repeat(32768) }],
    ["project/add", { path: target, extra: true }],
    ["project/rename", { projectId: id }],
    ["project/rename", { projectId: id, name: "   " }],
    ["project/rename", { projectId: id, name: long }],
    ["project/rename", { projectId: "ses_01arz3ndektsv4rrffq69g5fav", name: "x" }],
    ["project/rename", { projectId: id, name: "x", extra: 1 }],
    ["project/relocate", { projectId: id }],
    ["project/relocate", { projectId: "nope", path: target }],
    ["project/relocate", { projectId: id, path: "" }],
    ["project/remove", {}],
    ["project/remove", { projectId: 1 }],
    ["project/remove", { projectId: id, extra: 1 }],
  ];
  for (const [method, params] of invalid) {
    assert.equal(h.call(method, params), INVALID, `${method} ${JSON.stringify(params)}`);
  }
});

test("the migration creates the table and the partial unique index", async (t) => {
  const h = await mount(t);
  assert.deepEqual(
    h
      .sql("SELECT name, type, \"notnull\" AS required, pk FROM pragma_table_info('projects_project')")
      .map((column) => ({ ...column })),
    [
      // In a STRICT table a primary key is NOT NULL.
      { name: "id", type: "TEXT", required: 1, pk: 1 },
      { name: "name", type: "TEXT", required: 1, pk: 0 },
      { name: "path", type: "TEXT", required: 1, pk: 0 },
      { name: "path_key", type: "TEXT", required: 1, pk: 0 },
      { name: "created_at", type: "INTEGER", required: 1, pk: 0 },
      { name: "updated_at", type: "INTEGER", required: 1, pk: 0 },
      { name: "removed_at", type: "INTEGER", required: 0, pk: 0 },
    ],
  );
  const index = h.sql("SELECT sql FROM sqlite_schema WHERE name = 'projects_project_path_key_idx'")[0]?.sql;
  assert.match(String(index), /UNIQUE INDEX .* ON projects_project \(path_key\) WHERE removed_at IS NULL/);
  assert.equal(h.sql("SELECT version FROM storage_migration WHERE plugin = 'projects'")[0]?.version, 1);
  assert.equal(h.sql("SELECT strict FROM pragma_table_list('projects_project')")[0]?.strict, 1);
});

test("projects survive a restart of the plugin; statuses start over as available", async (t) => {
  const h = await mount(t);
  const { project } = await h.ctx.projects.add({ path: h.folder("kept") });
  rmSync(project.path, { recursive: true });
  await h.ctx.projects.refresh();
  assert.equal(h.ctx.projects.list()[0]?.folderStatus, "missing");
  // A second registry on the same table is what a restarted plugin sees.
  const fresh = h.registry(realFs, 1000);
  assert.deepEqual(fresh.list(), [project]);
  h.trace.length = 0;
  assert.equal((await fresh.refresh())[0]?.folderStatus, "missing");
  assert.equal(updates(h.trace).length, 1);
});

test("re-adding an existing project whose cached folderStatus was missing restores available and notifies", async (t) => {
  const h = await mount(t);
  const target = h.folder("flaky");
  const { project } = await h.ctx.projects.add({ path: target });
  rmSync(target, { recursive: true });
  await h.ctx.projects.refresh();
  assert.equal(h.ctx.projects.list()[0]?.folderStatus, "missing");

  mkdirSync(target, { recursive: true });
  h.trace.length = 0;
  const readded = await h.ctx.projects.add({ path: target });
  assert.equal(readded.created, false);
  assert.equal(readded.project.id, project.id);
  assert.equal(readded.project.folderStatus, "available");
  assert.deepEqual(h.trace, [{ notify: "project/updated", payload: { project: readded.project } }]);
});

test("stop prevents in-flight add and relocate from mutating SQLite or notifying", async (t) => {
  const h = await mount(t);
  const existing = await h.ctx.projects.add({ path: h.folder("orig") });
  const targetA = h.folder("late-add");
  const targetB = h.folder("late-relocate");
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow = h.registry(
    {
      stat: async (path) => {
        await gate;
        return stat(path);
      },
      realpath,
    },
    5000,
  );
  h.trace.length = 0;
  const pendingAdd = slow.add({ path: targetA });
  const pendingRelocate = slow.relocate(existing.project.id, targetB);
  slow.stop();
  release?.();
  await Promise.all([assert.rejects(pendingAdd, /stopped/), assert.rejects(pendingRelocate, /stopped/)]);
  assert.deepEqual(h.trace, []);
  assert.equal(h.sql("SELECT count(*) AS n FROM projects_project")[0]?.n, 1);
  assert.equal(h.sql("SELECT path FROM projects_project")[0]?.path, existing.project.path);
});
