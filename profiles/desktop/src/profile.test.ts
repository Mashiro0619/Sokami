// Tests for the profile mechanics: the patch file, laying it over a manifest, and the assembly verdict.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { SokamiError } from "@sokami/contracts";
import { z } from "zod";
import {
  assemble,
  defineProfile,
  entry,
  PROFILE_INVALID,
  parseProfilePatch,
  type ResolvedEntry,
  resolveProfile,
} from "./profile.ts";

const sessionsConfig = z.strictObject({
  autoTitle: z.boolean().default(true),
  autoTitleMaxLength: z.number().int().min(1).default(30),
});
const sessions = {
  name: "sessions",
  Config: sessionsConfig,
  apply(_ctx: Context, _config: z.output<typeof sessionsConfig>): void {},
};
const logger = { name: "logger", apply(_ctx: Context): void {} };
const manifest = defineProfile([
  entry({ id: "logger", plugin: logger }),
  entry({ id: "sessions", plugin: sessions, config: { autoTitleMaxLength: 40 } }),
]);

function profileError(run: () => unknown): SokamiError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof SokamiError, String(error));
    assert.equal(error.code, PROFILE_INVALID);
    return error;
  }
  return assert.fail("expected profile.invalid");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("entry() rejects config that does not match the plugin's Config at compile time", () => {
  // @ts-expect-error wrong type for a config field
  entry({ id: "a", plugin: sessions, config: { autoTitle: "no" } });
  // @ts-expect-error unknown config field
  entry({ id: "b", plugin: sessions, config: { nope: 1 } });
  // @ts-expect-error a plugin without Config takes no config
  entry({ id: "c", plugin: logger, config: { level: "debug" } });
});

test("defineProfile throws on a duplicate id or an id that is not the plugin's name, and freezes the manifest", () => {
  assert.throws(
    () => defineProfile([entry({ id: "logger", plugin: logger }), entry({ id: "logger", plugin: logger })]),
    /duplicate entry id "logger"/,
  );
  assert.throws(
    () => defineProfile([entry({ id: "log", plugin: logger })]),
    /entry id "log" is not its plugin's name "logger"/,
  );
  assert.throws(
    () => defineProfile([entry({ id: "anonymous", plugin: { apply(): void {} } })]),
    /entry id "anonymous" is not its plugin's name undefined/,
  );
  assert.ok(Object.isFrozen(manifest));
});

test("parseProfilePatch accepts a well-formed patch", () => {
  const patch = parseProfilePatch(
    '{"host":{"sessions":{"config":{"autoTitle":false}}},"desktop":{"theme":{"disabled":true}}}',
  );
  assert.deepEqual(patch, {
    host: { sessions: { config: { autoTitle: false } } },
    desktop: { theme: { disabled: true } },
  });
  assert.deepEqual(parseProfilePatch("{}"), {});
});

test("parseProfilePatch: invalid JSON is reported at (file)", () => {
  const error = profileError(() => parseProfilePatch("{nope"));
  assert.match(error.message, /^profile\.patch\.json: \(file\): not valid JSON: /);
  assert.deepEqual(error.details, { path: "(file)" });
});

test("parseProfilePatch: an extra top-level key is reported at (root)", () => {
  const error = profileError(() => parseProfilePatch('{"android":{}}'));
  assert.equal(error.message, 'profile.patch.json: (root): Unrecognized key: "android"');
  assert.deepEqual(error.details, { path: "(root)" });
});

test("parseProfilePatch: an extra key under an entry is reported at <section>.<id>", () => {
  const error = profileError(() => parseProfilePatch('{"host":{"sessions":{"enabled":false}}}'));
  assert.equal(error.message, 'profile.patch.json: host.sessions: Unrecognized key: "enabled"');
  assert.deepEqual(error.details, { path: "host.sessions" });
});

test("resolveProfile without a patch returns every entry with the manifest config", () => {
  assert.deepEqual(
    resolveProfile(manifest, undefined, "host").map((item) => [item.id, item.config]),
    [
      ["logger", undefined],
      ["sessions", { autoTitleMaxLength: 40 }],
    ],
  );
  assert.equal(resolveProfile(manifest, {}, "host")[1]?.plugin, sessions);
});

test("resolveProfile shallow-merges patch config over the manifest config", () => {
  const resolved = resolveProfile(manifest, { sessions: { config: { autoTitle: false } } }, "host");
  assert.deepEqual(resolved[1]?.config, { autoTitleMaxLength: 40, autoTitle: false });
});

test("resolveProfile: disabled in the patch wins over the manifest, in both directions", () => {
  assert.deepEqual(
    resolveProfile(manifest, { sessions: { disabled: true } }, "host").map((item) => item.id),
    ["logger"],
  );
  const off = defineProfile([entry({ id: "logger", plugin: logger, disabled: true })]);
  assert.deepEqual(resolveProfile(off, undefined, "desktop"), []);
  assert.deepEqual(
    resolveProfile(off, { logger: { disabled: false } }, "desktop").map((item) => item.id),
    ["logger"],
  );
});

test("resolveProfile: an id that is not in the manifest", () => {
  const error = profileError(() => resolveProfile(manifest, { nope: {} }, "host"));
  assert.equal(error.message, "profile.patch.json: host.nope: no entry with this id in the profile");
  assert.deepEqual(error.details, { path: "host.nope" });
});

test("resolveProfile: config for a plugin without Config", () => {
  const error = profileError(() => resolveProfile(manifest, { logger: { config: { level: "debug" } } }, "desktop"));
  assert.equal(error.message, "profile.patch.json: desktop.logger.config: this plugin takes no config");
});

test("resolveProfile: config that fails the plugin's Config names the field", () => {
  const error = profileError(() =>
    resolveProfile(manifest, { sessions: { config: { autoTitleMaxLength: 0 } } }, "host"),
  );
  assert.equal(
    error.message,
    "profile.patch.json: host.sessions.config.autoTitleMaxLength: Too small: expected number to be >=1",
  );
  assert.deepEqual(error.details, { path: "host.sessions.config.autoTitleMaxLength" });
  const unknown = profileError(() => resolveProfile(manifest, { sessions: { config: { nope: 1 } } }, "host"));
  assert.equal(unknown.message, 'profile.patch.json: host.sessions.config: Unrecognized key: "nope"');
});

declare module "@deepseek-ai/cordis" {
  interface Context {
    alpha: AlphaService;
    beta: BetaService;
  }
}

class AlphaService extends Service {
  constructor(ctx: Context) {
    super(ctx, "alpha");
  }
}

class BetaService extends Service {
  constructor(ctx: Context) {
    super(ctx, "beta");
  }
}

function resolved(id: string, plugin: ResolvedEntry["plugin"], config?: unknown): ResolvedEntry {
  return { id, plugin, config };
}

test("assemble: all entries start, whatever their order, and a plugin without Config receives the mounted object", async () => {
  const link = { marker: Symbol("link") };
  let received: unknown;
  const provider = {
    name: "provider",
    async apply(ctx: Context, config: unknown): Promise<void> {
      received = config;
      await sleep(20);
      new AlphaService(ctx);
    },
  };
  const user = { name: "user", inject: ["alpha"], apply(): void {} };
  const ctx = new Context();
  const { result, mounted } = await assemble(ctx, [resolved("user", user), resolved("provider", provider, link)]);
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(
    mounted.map((item) => item.id),
    ["user", "provider"],
  );
  assert.equal(received, link);
});

test("assemble: one entry fails and its dependents are reported as waiting", async () => {
  const boom = new SokamiError("storage.open_failed", "cannot open database");
  const bad = {
    name: "bad",
    apply(): void {
      throw boom;
    },
  };
  const user = { name: "user", inject: ["alpha"], apply(): void {} };
  const orphan = { name: "orphan", inject: ["alpha", "beta"], apply(): void {} };
  const fine = {
    name: "fine",
    apply(ctx: Context): void {
      new BetaService(ctx);
    },
  };
  const ctx = new Context();
  const { result, mounted } = await assemble(ctx, [
    resolved("bad", bad),
    resolved("user", user),
    resolved("orphan", orphan),
    resolved("fine", fine),
  ]);
  assert.deepEqual(result, {
    ok: false,
    failed: [{ id: "bad", error: boom }],
    waiting: [
      { id: "user", missing: ["alpha"] },
      { id: "orphan", missing: ["alpha"] },
    ],
  });
  // Unloading entries that never started completes at once, and can be repeated.
  for (const item of [...mounted].reverse()) await item.dispose();
  await mounted[0]?.dispose();
});

test("assemble: a config that fails the plugin's Config is a failed entry", async () => {
  const ctx = new Context();
  const { result } = await assemble(ctx, [resolved("sessions", sessions, { autoTitleMaxLength: 0 })]);
  assert.equal(result.ok, false);
  assert.ok(!result.ok && result.failed[0]?.id === "sessions");
  assert.match(String(!result.ok && result.failed[0]?.error), /autoTitleMaxLength/);
});

test("assemble: a three-level chain of slow providers settles as success", async () => {
  const first = {
    name: "first",
    async apply(ctx: Context): Promise<void> {
      await sleep(15);
      new AlphaService(ctx);
    },
  };
  const second = {
    name: "second",
    inject: ["alpha"],
    async apply(ctx: Context): Promise<void> {
      await sleep(15);
      new BetaService(ctx);
    },
  };
  const leaf = { name: "leaf", inject: ["beta"], apply(): void {} };
  const ctx = new Context();
  const { result } = await assemble(ctx, [
    resolved("leaf", leaf),
    resolved("second", second),
    resolved("first", first),
  ]);
  assert.deepEqual(result, { ok: true });
});

test("assemble: a second call judges only its own entries", async () => {
  const ctx = new Context();
  const good = { name: "good", apply(): void {} };
  const bad = {
    name: "late-bad",
    apply(): void {
      throw new Error("external plugin failed");
    },
  };
  const first = await assemble(ctx, [resolved("good", good)]);
  const second = await assemble(ctx, [resolved("late-bad", bad)]);
  assert.deepEqual(first.result, { ok: true });
  assert.equal(second.result.ok, false);
});

test("assemble: dispose() runs the entry's cleanup and waits for it", async () => {
  const log: string[] = [];
  const plugin = {
    name: "closer",
    apply(ctx: Context): void {
      ctx.effect(() => async () => {
        await sleep(10);
        log.push("closed");
      });
    },
  };
  const ctx = new Context();
  const { mounted } = await assemble(ctx, [resolved("closer", plugin)]);
  await mounted[0]?.dispose();
  assert.deepEqual(log, ["closed"]);
});

test("assemble: unloading a provider stops its users first; mounting it again starts them again", async () => {
  const log: string[] = [];
  const provider = {
    name: "provider",
    apply(ctx: Context): void {
      new AlphaService(ctx);
      ctx.effect(() => () => void log.push("provider closed"));
    },
  };
  const user = {
    name: "user",
    inject: ["alpha"],
    apply(ctx: Context): void {
      log.push("user started");
      ctx.effect(() => () => void log.push("user closed"));
    },
  };
  const ctx = new Context();
  const { result, mounted } = await assemble(ctx, [resolved("user", user), resolved("provider", provider)]);
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(log, ["user started"]);

  // The user's cleanup comes before the provider's own: it can still use the service while it winds down.
  await mounted[1]?.dispose();
  assert.deepEqual(log, ["user started", "user closed", "provider closed"]);
  assert.equal(ctx.get("alpha"), undefined);

  const again = await assemble(ctx, [resolved("provider", provider)]);
  assert.deepEqual(again.result, { ok: true });
  assert.deepEqual(log, ["user started", "user closed", "provider closed", "user started"]);
  assert.ok(ctx.get("alpha") instanceof AlphaService);
});
