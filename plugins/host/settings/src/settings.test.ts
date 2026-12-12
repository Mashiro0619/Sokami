// Tests for the Host plugin `settings`: the real `storage` on a database in a temporary directory, fake ctx.platform and ctx.rpc.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { readLogArgs, SokamiError } from "@sokami/contracts";
import * as storage from "@sokami/host-storage";
import { z } from "zod";
import * as settings from "./index.ts";
import { SettingsErrorCode } from "./protocol.ts";
import { MAX_VALUE_LENGTH } from "./store.ts";

declare module "@sokami/contracts" {
  interface SettingValues {
    "test.count": number;
    "test.mode": "light" | "dark";
    "test.list": string[];
    "other.flag": boolean;
  }
}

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
  /** Everything that was notified or listened to, in order. */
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
  notifyOrigin(_origin: "local" | "remote", name: string, payload: unknown): void {
    this.trace.push({ notify: name, payload });
  }
}

interface LogLine {
  level: string;
  name: string;
  msg: string;
  fields: Record<string, unknown> | undefined;
}

interface Harness {
  ctx: Context;
  /** Notifications and whatever the test's listeners push, in order. */
  trace: unknown[];
  /** `warn` and `error` records of the `settings` logger. */
  log: LogLine[];
  /** Calls a method the way the Host `rpc` does: validate, then run the handler. */
  call(method: string, params: unknown): unknown;
  /** Runs `body` as the `apply` of a plugin named `name` that injects `settings`. */
  plugin(name: string, body: (ctx: Context) => void): Promise<{ failure: unknown; dispose(): Promise<void> }>;
  /** Runs SQL on the database through a plugin that injects `storage`. */
  sql(text: string, ...params: (string | number)[]): Record<string, unknown>[];
  /** Unloads `settings` and loads it again on the same database. */
  restart(): Promise<void>;
}

const INVALID = Symbol("invalid params");

async function mount(t: TestContext): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "sokami-host-settings-"));
  const ctx = new Context();
  const trace: unknown[] = [];
  const log: LogLine[] = [];
  ctx.logger.exporter({
    levels: { default: 2 },
    export: (message: { name: string; type: string; args: unknown[] }) => {
      if (message.name !== "settings") return;
      log.push({ level: message.type, name: message.name, ...readLogArgs(message.args) });
    },
  });
  let rpc: FakeRpc | undefined;
  let db: Context | undefined;
  await ctx.plugin({
    name: "fakes",
    apply(inner: Context) {
      new FakePlatform(inner, join(root, "data"));
      rpc = new FakeRpc(inner, trace);
    },
  });
  const storageFiber = ctx.plugin(storage);
  await storageFiber;
  await ctx.plugin({
    name: "db",
    inject: ["storage"],
    apply(inner: Context) {
      db = inner;
    },
  });
  let settingsFiber = ctx.plugin(settings);
  await settingsFiber;
  // One hook: the database is closed before its directory is removed.
  t.after(async () => {
    await ctx.fiber.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    ctx,
    trace,
    log,
    call(method, params) {
      const definition = rpc?.methods.get(method);
      assert.ok(definition !== undefined, `${method} is not registered`);
      const parsed = definition.params.safeParse(params);
      if (!parsed.success) return INVALID;
      return definition.handler(parsed.data, { connection: "con_1", signal: new AbortController().signal });
    },
    async plugin(name, body) {
      const result: { failure: unknown; dispose(): Promise<void> } = {
        failure: undefined,
        dispose: async () => {
          await fiber.dispose();
        },
      };
      const fiber = ctx.plugin({
        name,
        inject: ["settings"],
        apply(inner: Context) {
          try {
            body(inner);
          } catch (error) {
            result.failure = error;
          }
        },
      });
      await fiber;
      return result;
    },
    sql(text, ...params) {
      assert.ok(db !== undefined);
      const statement = db.storage.prepare(text);
      if (/^\s*select/i.test(text)) return statement.all(...params).map((row) => ({ ...row }));
      statement.run(...params);
      return [];
    },
    async restart() {
      await settingsFiber.dispose();
      settingsFiber = ctx.plugin(settings);
      await settingsFiber;
    },
  };
}

const count = { schema: z.number().int().min(0), default: 3 };
const mode = { schema: z.enum(["light", "dark"]), default: "light" as const };

function values(h: Harness): Record<string, unknown> {
  const result = h.call("settings/get", {}) as { values: Record<string, unknown> };
  return result.values;
}

function sokamiError(fn: () => unknown, code: string): SokamiError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof SokamiError, `expected a SokamiError, got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail("expected the call to throw");
}

test("the plugin starts, creates its table and registers both methods", async (t) => {
  const h = await mount(t);
  assert.deepEqual(h.sql("SELECT plugin, version FROM storage_migration ORDER BY plugin"), [
    { plugin: "settings", version: 1 },
    { plugin: "storage", version: 1 },
  ]);
  assert.deepEqual(values(h), {});
  assert.equal(h.call("settings/get", { extra: 1 }), INVALID);
  assert.deepEqual(h.log, []);
});

test("a key that was never saved has its default, in get and in settings/get", async (t) => {
  const h = await mount(t);
  const seen: unknown[] = [];
  const owner = await h.plugin("test", (ctx) => {
    ctx.settings.declare("test.count", count);
    ctx.settings.declare("test.mode", mode);
    seen.push(ctx.settings.get("test.count"), ctx.settings.get("test.mode"));
  });
  assert.equal(owner.failure, undefined);
  assert.deepEqual(seen, [3, "light"]);
  assert.deepEqual(values(h), { "test.count": 3, "test.mode": "light" });
  assert.deepEqual(h.sql("SELECT key FROM settings_entry"), []);
});

test("set saves a row, calls the listeners, then notifies", async (t) => {
  const h = await mount(t);
  let service: Context["settings"] | undefined;
  await h.plugin("test", (ctx) => {
    service = ctx.settings;
    ctx.settings.declare("test.count", count);
    ctx.settings.watch("test.count", (value) => void h.trace.push({ first: value }));
    ctx.settings.watch("test.count", (value) => void h.trace.push({ second: value }));
  });
  assert.ok(service !== undefined);
  assert.deepEqual(h.trace, []);
  service.set("test.count", 8);
  assert.equal(service.get("test.count"), 8);
  assert.deepEqual(h.trace, [
    { first: 8 },
    { second: 8 },
    { notify: "settings/changed", payload: { values: { "test.count": 8 } } },
  ]);
  const rows = h.sql("SELECT key, value_json, updated_at FROM settings_entry");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.key, "test.count");
  assert.equal(rows[0]?.value_json, "8");
  assert.ok(Number(rows[0]?.updated_at) > 0);
});

test("setting the current value does nothing", async (t) => {
  const h = await mount(t);
  let service: Context["settings"] | undefined;
  await h.plugin("test", (ctx) => {
    service = ctx.settings;
    ctx.settings.declare("test.count", count);
    ctx.settings.declare("test.list", { schema: z.array(z.string()), default: [] });
    ctx.settings.watch("test.count", (value) => void h.trace.push(value));
    ctx.settings.watch("test.list", (value) => void h.trace.push(value));
  });
  assert.ok(service !== undefined);
  // Equal to the default, which was never saved: still nothing.
  service.set("test.count", 3);
  service.set("test.list", []);
  assert.deepEqual(h.trace, []);
  assert.deepEqual(h.sql("SELECT key FROM settings_entry"), []);
  service.set("test.list", ["a"]);
  h.sql("UPDATE settings_entry SET updated_at = 5");
  h.trace.length = 0;
  service.set("test.list", ["a"]);
  assert.deepEqual(h.call("settings/set", { key: "test.list", value: ["a"] }), {});
  assert.deepEqual(h.trace, []);
  assert.deepEqual(h.sql("SELECT updated_at FROM settings_entry"), [{ updated_at: 5 }]);
});

test("a listener that throws is logged and stops nothing", async (t) => {
  const h = await mount(t);
  let service: Context["settings"] | undefined;
  await h.plugin("test", (ctx) => {
    service = ctx.settings;
    ctx.settings.declare("test.count", count);
    ctx.settings.watch("test.count", () => {
      throw new Error("listener broke");
    });
    ctx.settings.watch("test.count", (value) => void h.trace.push({ second: value }));
  });
  assert.ok(service !== undefined);
  service.set("test.count", 4);
  assert.deepEqual(h.trace, [{ second: 4 }, { notify: "settings/changed", payload: { values: { "test.count": 4 } } }]);
  assert.equal(h.log.length, 1);
  assert.equal(h.log[0]?.level, "error");
  assert.equal(h.log[0]?.msg, "setting listener failed");
  assert.equal(h.log[0]?.fields?.key, "test.count");
  assert.ok(h.log[0]?.fields?.error instanceof Error);
});

test("a listener that was removed is not called", async (t) => {
  const h = await mount(t);
  let service: Context["settings"] | undefined;
  let off: (() => void) | undefined;
  await h.plugin("test", (ctx) => {
    service = ctx.settings;
    ctx.settings.declare("test.count", count);
    off = ctx.settings.watch("test.count", (value) => void h.trace.push({ removed: value }));
  });
  const watcher = await h.plugin("watcher", (ctx) => {
    ctx.settings.watch("test.count", (value) => void h.trace.push({ watcher: value }));
  });
  assert.equal(watcher.failure, undefined);
  assert.ok(service !== undefined && off !== undefined);
  off();
  service.set("test.count", 5);
  // The registration of another plugin goes when that plugin unloads.
  await watcher.dispose();
  service.set("test.count", 6);
  assert.deepEqual(h.trace, [
    { watcher: 5 },
    { notify: "settings/changed", payload: { values: { "test.count": 5 } } },
    { notify: "settings/changed", payload: { values: { "test.count": 6 } } },
  ]);
});

test("declare fails for a key of another plugin, a malformed key, a second declaration and a bad default", async (t) => {
  const h = await mount(t);
  const foreign = await h.plugin("test", (ctx) => {
    ctx.settings.declare("other.flag", { schema: z.boolean(), default: false });
  });
  assert.ok(foreign.failure instanceof Error);
  assert.equal(foreign.failure.message, 'setting "other.flag" must be declared by plugin "other"');

  for (const key of ["test.Count", "test.a.b", "test", "view.test.count", `test.${"a".repeat(130)}`]) {
    const malformed = await h.plugin("test", (ctx) => {
      ctx.settings.declare(key as "test.count", count);
    });
    assert.ok(malformed.failure instanceof Error, key);
    assert.match(malformed.failure.message, /must be declared by plugin "/, key);
  }

  const twice = await h.plugin("test", (ctx) => {
    ctx.settings.declare("test.count", count);
    ctx.settings.declare("test.count", count);
  });
  assert.ok(twice.failure instanceof Error);
  assert.equal(twice.failure.message, 'setting "test.count" is already declared');
  await twice.dispose();

  const badDefault = await h.plugin("test", (ctx) => {
    ctx.settings.declare("test.count", { schema: count.schema, default: -1 });
  });
  assert.ok(badDefault.failure instanceof Error);
  assert.equal(badDefault.failure.message, 'default of setting "test.count" does not match its schema');
  assert.deepEqual(values(h), {});
});

test("an undeclared key throws in get, set and watch", async (t) => {
  const h = await mount(t);
  const errors: unknown[] = [];
  await h.plugin("test", (ctx) => {
    for (const use of [
      () => ctx.settings.get("test.count"),
      () => ctx.settings.set("test.count", 1),
      () => ctx.settings.watch("test.count", () => {}),
    ]) {
      try {
        use();
      } catch (error) {
        errors.push(error instanceof Error ? error.message : error);
      }
    }
  });
  assert.deepEqual(errors, Array(3).fill('setting "test.count" is not declared'));
});

test("a declaration goes away with its plugin, the saved value stays", async (t) => {
  const h = await mount(t);
  const owner = await h.plugin("test", (ctx) => {
    ctx.settings.declare("test.count", count);
    ctx.settings.set("test.count", 9);
  });
  assert.deepEqual(values(h), { "test.count": 9 });
  await owner.dispose();
  assert.deepEqual(values(h), {});
  const error = sokamiError(
    () => h.call("settings/set", { key: "test.count", value: 1 }),
    SettingsErrorCode.unknownKey,
  );
  assert.deepEqual(error.details, { key: "test.count" });
  // Declared again, the saved value is back.
  const seen: unknown[] = [];
  await h.plugin("test", (ctx) => {
    ctx.settings.declare("test.count", count);
    seen.push(ctx.settings.get("test.count"));
  });
  assert.deepEqual(seen, [9]);
});

test("values survive a restart of the plugin", async (t) => {
  const h = await mount(t);
  const owner = await h.plugin("test", (ctx) => {
    ctx.settings.declare("test.mode", mode);
    ctx.settings.set("test.mode", "dark");
  });
  h.call("settings/set", { key: "view.test.width", value: 240 });
  await owner.dispose();
  await h.restart();
  const seen: unknown[] = [];
  await h.plugin("test", (ctx) => {
    ctx.settings.declare("test.mode", mode);
    seen.push(ctx.settings.get("test.mode"));
  });
  assert.deepEqual(seen, ["dark"]);
  assert.deepEqual(values(h), { "test.mode": "dark", "view.test.width": 240 });
});

test("a saved value that does not match the schema gives the default and stays in the table", async (t) => {
  const h = await mount(t);
  h.sql("INSERT INTO settings_entry (key, value_json, updated_at) VALUES ('test.count', '\"secret text\"', 1)");
  await h.restart();
  const seen: unknown[] = [];
  let service: Context["settings"] | undefined;
  await h.plugin("test", (ctx) => {
    service = ctx.settings;
    ctx.settings.declare("test.count", count);
    seen.push(ctx.settings.get("test.count"));
  });
  assert.deepEqual(seen, [3]);
  assert.deepEqual(values(h), { "test.count": 3 });
  assert.deepEqual(h.sql("SELECT value_json FROM settings_entry"), [{ value_json: '"secret text"' }]);
  assert.equal(h.log.length, 1);
  assert.equal(h.log[0]?.level, "warn");
  assert.equal(h.log[0]?.fields?.key, "test.count");
  assert.ok(!JSON.stringify(h.log[0]).includes("secret text"), "the value must not be logged");
  // The next write replaces the row.
  assert.ok(service !== undefined);
  service.set("test.count", 3);
  assert.deepEqual(h.sql("SELECT value_json FROM settings_entry"), [{ value_json: '"secret text"' }]);
  service.set("test.count", 4);
  assert.deepEqual(h.sql("SELECT value_json FROM settings_entry"), [{ value_json: "4" }]);
});

test("a saved value that is not JSON is ignored and stays in the table", async (t) => {
  const h = await mount(t);
  h.sql("INSERT INTO settings_entry (key, value_json, updated_at) VALUES ('test.count', '{broken', 1)");
  h.sql("INSERT INTO settings_entry (key, value_json, updated_at) VALUES ('view.test.width', 'nope', 1)");
  await h.restart();
  const seen: unknown[] = [];
  await h.plugin("test", (ctx) => {
    ctx.settings.declare("test.count", count);
    seen.push(ctx.settings.get("test.count"));
  });
  assert.deepEqual(seen, [3]);
  assert.deepEqual(values(h), { "test.count": 3 });
  assert.equal(h.sql("SELECT key FROM settings_entry").length, 2);
  assert.deepEqual(h.log.map((line) => [line.level, line.fields?.key]).sort(), [
    ["warn", "test.count"],
    ["warn", "view.test.width"],
  ]);
});

test("settings/set saves a view key as it is and notifies only on change", async (t) => {
  const h = await mount(t);
  assert.deepEqual(h.call("settings/set", { key: "view.test.layout", value: { width: 240, open: true } }), {});
  assert.deepEqual(h.call("settings/set", { key: "view.test.layout", value: { width: 240, open: true } }), {});
  assert.deepEqual(h.trace, [
    { notify: "settings/changed", payload: { values: { "view.test.layout": { width: 240, open: true } } } },
  ]);
  assert.deepEqual(values(h), { "view.test.layout": { width: 240, open: true } });
  assert.deepEqual(h.sql("SELECT key, value_json FROM settings_entry"), [
    { key: "view.test.layout", value_json: '{"width":240,"open":true}' },
  ]);
  h.call("settings/set", { key: "view.test.layout", value: null });
  assert.deepEqual(values(h), { "view.test.layout": null });
  assert.equal(h.trace.length, 2);
});

test("settings/set checks a Host key against its schema", async (t) => {
  const h = await mount(t);
  await h.plugin("test", (ctx) => {
    ctx.settings.declare("test.count", count);
    ctx.settings.watch("test.count", (value) => void h.trace.push({ listener: value }));
  });
  const unknown = sokamiError(
    () => h.call("settings/set", { key: "other.flag", value: true }),
    SettingsErrorCode.unknownKey,
  );
  assert.deepEqual(unknown.details, { key: "other.flag" });

  const invalid = sokamiError(
    () => h.call("settings/set", { key: "test.count", value: "secret text" }),
    SettingsErrorCode.invalidValue,
  );
  assert.equal(invalid.details?.key, "test.count");
  const issues = invalid.details?.issues;
  assert.ok(Array.isArray(issues) && issues.length === 1);
  assert.deepEqual(Object.keys(issues[0] as object).sort(), ["message", "path"]);
  assert.ok(!JSON.stringify(invalid.details).includes("secret text"), "the value must not be in the details");
  assert.ok(!invalid.message.includes("secret text"));
  assert.deepEqual(h.trace, []);
  assert.deepEqual(h.sql("SELECT key FROM settings_entry"), []);

  assert.deepEqual(h.call("settings/set", { key: "test.count", value: 7 }), {});
  assert.deepEqual(h.trace, [
    { listener: 7 },
    { notify: "settings/changed", payload: { values: { "test.count": 7 } } },
  ]);
  assert.deepEqual(values(h), { "test.count": 7 });
});

test("settings/set rejects malformed keys and oversized values as invalid params", async (t) => {
  const h = await mount(t);
  const keys = [
    "count",
    "Test.count",
    "test.Count",
    "test.a.b",
    "view.test",
    "view.test.a.b",
    "test.",
    `test.${"a".repeat(130)}`,
  ];
  for (const key of keys) assert.equal(h.call("settings/set", { key, value: 1 }), INVALID, key);
  assert.equal(h.call("settings/set", { key: "view.test.big", value: "x".repeat(MAX_VALUE_LENGTH) }), INVALID);
  assert.equal(h.call("settings/set", { key: "view.test.big", value: Number.NaN }), INVALID);
  assert.equal(h.call("settings/set", { key: "view.test.big" }), INVALID);
  assert.equal(h.call("settings/set", { key: "view.test.big", value: 1, extra: 1 }), INVALID);
  assert.deepEqual(h.call("settings/set", { key: "view.test.big", value: "x".repeat(MAX_VALUE_LENGTH - 2) }), {});
  assert.deepEqual(h.sql("SELECT key FROM settings_entry"), [{ key: "view.test.big" }]);
});

test("settings/get leaves out a Host key nobody declares", async (t) => {
  const h = await mount(t);
  h.sql("INSERT INTO settings_entry (key, value_json, updated_at) VALUES ('gone.flag', 'true', 1)");
  h.sql("INSERT INTO settings_entry (key, value_json, updated_at) VALUES ('view.test.width', '240', 1)");
  await h.restart();
  await h.plugin("test", (ctx) => {
    ctx.settings.declare("test.count", count);
  });
  assert.deepEqual(values(h), { "test.count": 3, "view.test.width": 240 });
  assert.deepEqual(h.log, []);
});

test("a write that fails leaves the value, calls no listener and sends nothing", async (t) => {
  const h = await mount(t);
  let service: Context["settings"] | undefined;
  await h.plugin("test", (ctx) => {
    service = ctx.settings;
    ctx.settings.declare("test.count", count);
    ctx.settings.watch("test.count", (value) => void h.trace.push(value));
  });
  assert.ok(service !== undefined);
  h.sql("CREATE TRIGGER test_block BEFORE INSERT ON settings_entry BEGIN SELECT RAISE(ABORT, 'blocked'); END");
  const own = service;
  assert.throws(() => own.set("test.count", 5), /blocked/);
  assert.throws(() => h.call("settings/set", { key: "view.test.width", value: 1 }), /blocked/);
  assert.equal(service.get("test.count"), 3);
  assert.deepEqual(h.trace, []);
  assert.deepEqual(values(h), { "test.count": 3 });
});

test("reentrant settings.set inside a watch listener emits notifications in write order", async (t) => {
  const h = await mount(t);
  let service: Context["settings"] | undefined;
  await h.plugin("test", (ctx) => {
    service = ctx.settings;
    ctx.settings.declare("test.count", count);
    ctx.settings.watch("test.count", (value) => {
      h.trace.push({ listener: value });
      if (value === 5) ctx.settings.set("test.count", 9);
    });
  });
  assert.ok(service !== undefined);
  service.set("test.count", 5);
  assert.equal(service.get("test.count"), 9);
  assert.deepEqual(h.trace, [
    { listener: 5 },
    { listener: 9 },
    { notify: "settings/changed", payload: { values: { "test.count": 5 } } },
    { notify: "settings/changed", payload: { values: { "test.count": 9 } } },
  ]);
});

test("external plugin settings (ext.<id>.* and view.ext.<id>.*) work via declare, RPC, and deleteByPrefix", async (t) => {
  const h = await mount(t);
  let svc: Context["settings"] | undefined;
  await h.plugin("ext.demo", (ctx) => {
    svc = ctx.settings;
    ctx.settings.declare("ext.demo.count" as "test.count", count);
  });
  await h.plugin("test", (ctx) => {
    ctx.settings.declare("test.count", count);
    ctx.settings.set("test.count", 11);
  });
  assert.deepEqual(h.call("settings/set", { key: "ext.demo.count", value: 42 }), {});
  assert.deepEqual(h.call("settings/set", { key: "view.ext.demo.width", value: 320 }), {});
  assert.equal(values(h)["ext.demo.count"], 42);
  assert.equal(values(h)["view.ext.demo.width"], 320);

  assert.ok(svc !== undefined);
  assert.throws(() => svc?.deleteByPrefix("test."), /only permits/);
  assert.equal(svc.deleteByPrefix("ext.demo."), 1);
  assert.equal(svc.deleteByPrefix("view.ext.demo."), 1);
  assert.deepEqual(values(h), { "test.count": 11 });
});

test("a group update rolls back on a later SQLite error and publishes a coherent snapshot", async (t) => {
  const h = await mount(t);
  let service: Context["settings"] | undefined;
  await h.plugin("test", (ctx) => {
    service = ctx.settings;
    ctx.settings.declare("test.count", { ...count, serviceOnly: true });
    ctx.settings.declare("test.mode", mode);
    ctx.settings.watch("test.count", () => h.trace.push(ctx.settings.get("test.mode")));
  });
  assert.ok(service);
  sokamiError(() => h.call("settings/set", { key: "test.count", value: 5 }), SettingsErrorCode.invalidValue);
  const update = { "test.count": 5, "test.mode": "dark" } as const;
  h.sql(
    "CREATE TRIGGER fail_second BEFORE INSERT ON settings_entry WHEN NEW.key='test.mode' BEGIN SELECT RAISE(ABORT, 'second failed'); END",
  );
  const settings = service;
  assert.throws(() => settings.setMany(update), /second failed/);
  assert.deepEqual(h.sql("SELECT key FROM settings_entry"), []);
  assert.equal(settings.get("test.count"), 3);
  assert.deepEqual(h.trace, []);
  h.sql("DROP TRIGGER fail_second");
  settings.setMany(update);
  settings.setMany(update);
  assert.deepEqual(h.trace, ["dark", { notify: "settings/changed", payload: { values: update } }]);
  assert.deepEqual(values(h), update);
});
