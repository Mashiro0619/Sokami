// Tests for the desktop plugin `native`, with a fake bridge that records calls and lets the test settle promises.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import type { NativeBridge, NativeService, SystemTheme } from "./index.ts";
import * as native from "./index.ts";

interface FakeBridge {
  bridge: NativeBridge;
  calls: { name: string; args: unknown[] }[];
  /** Every promise the bridge returned, by method name, in call order. */
  returned: Map<string, Promise<unknown>[]>;
  isMaximized: PromiseWithResolvers<boolean>;
  system: PromiseWithResolvers<SystemTheme>;
  maximizedListeners: Set<(value: boolean) => void>;
  themeListeners: Set<(value: SystemTheme) => void>;
  /** Makes the next call of `method` reject with `error`. */
  failNext(method: string, error: Error): void;
}

function fakeBridge(): FakeBridge {
  const calls: FakeBridge["calls"] = [];
  const returned: FakeBridge["returned"] = new Map();
  const failures = new Map<string, Error>();
  const isMaximized = Promise.withResolvers<boolean>();
  const system = Promise.withResolvers<SystemTheme>();
  const maximizedListeners = new Set<(value: boolean) => void>();
  const themeListeners = new Set<(value: SystemTheme) => void>();

  function call<T>(method: string, args: unknown[], value: T | Promise<T>): Promise<T> {
    calls.push({ name: method, args });
    const failure = failures.get(method);
    failures.delete(method);
    const promise = failure === undefined ? Promise.resolve(value) : Promise.reject(failure);
    returned.set(method, [...(returned.get(method) ?? []), promise]);
    return promise;
  }

  const bridge: NativeBridge = {
    window: {
      minimize: () => call("window.minimize", [], undefined),
      toggleMaximize: () => call("window.toggleMaximize", [], undefined),
      close: () => call("window.close", [], undefined),
      isMaximized: () => call("window.isMaximized", [], isMaximized.promise),
      onMaximizedChange(listener) {
        maximizedListeners.add(listener);
        return () => void maximizedListeners.delete(listener);
      },
      setTitleBarOverlay: (colors) => call("window.setTitleBarOverlay", [colors], undefined),
    },
    theme: {
      system: () => call("theme.system", [], system.promise),
      onSystemChange(listener) {
        themeListeners.add(listener);
        return () => void themeListeners.delete(listener);
      },
      remember: (resolved) => call("theme.remember", [resolved], undefined),
    },
    dialog: { pickFolder: (options) => call("dialog.pickFolder", [options], "D:\\work") },
    shell: {
      openExternal: (url) => call("shell.openExternal", [url], undefined),
      showItemInFolder: (path) => call("shell.showItemInFolder", [path], undefined),
      openFolder: (which) => call("shell.openFolder", [which], undefined),
    },
    storage: {
      inspectTarget: (target) =>
        call("storage.inspectTarget", [target], {
          ok: true,
          target,
          state: "empty",
          recommendedMode: "migrate",
        }),
      changeHome: (options) => call("storage.changeHome", [options], true),
    },
    paths: () =>
      call("paths", [], {
        root: "F:\\root",
        data: "F:\\root\\data",
        logs: "F:\\root\\logs",
        source: "default",
      }),
  };
  return {
    bridge,
    calls,
    returned,
    isMaximized,
    system,
    maximizedListeners,
    themeListeners,
    failNext: (method, error) => void failures.set(method, error),
  };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function mount(fake = fakeBridge()) {
  const ctx = new Context();
  const fiber = ctx.plugin(native, { appVersion: "0.1.0", bridge: fake.bridge });
  fake.isMaximized.resolve(false);
  fake.system.resolve("light");
  await fiber;
  const service = ctx.get("native") as NativeService;
  return { ctx, fiber, fake, service };
}

/** Mounts a plugin that uses ctx.native and hands back what it did with it. */
async function user<T>(ctx: Context, pluginName: string, body: (service: NativeService, inner: Context) => T) {
  let result: T | undefined;
  const fiber = ctx.plugin({
    name: pluginName,
    inject: ["native"],
    apply(inner: Context) {
      result = body(inner.native, inner);
    },
  });
  await fiber;
  return { fiber, result: result as T };
}

test("the service appears only after both queries settle, with their results as the initial snapshots", async () => {
  const fake = fakeBridge();
  const ctx = new Context();
  const fiber = ctx.plugin(native, { appVersion: "0.1.0", bridge: fake.bridge });
  await tick();
  assert.equal(ctx.get("native"), undefined);
  assert.deepEqual(
    fake.calls.map((call) => call.name),
    ["window.isMaximized", "theme.system"],
  );
  fake.isMaximized.resolve(true);
  await tick();
  assert.equal(ctx.get("native"), undefined);
  fake.system.resolve("dark");
  await fiber;
  const service = ctx.get("native") as NativeService;
  assert.equal(service.maximized.getSnapshot(), true);
  assert.equal(service.systemTheme.getSnapshot(), "dark");
  assert.equal(service.appVersion, "0.1.0");
  await fiber.dispose();
});

test("a change that arrives before the queries settle wins over their results", async () => {
  const fake = fakeBridge();
  const ctx = new Context();
  const fiber = ctx.plugin(native, { appVersion: "0.1.0", bridge: fake.bridge });
  await tick();
  for (const listener of fake.maximizedListeners) listener(true);
  for (const listener of fake.themeListeners) listener("dark");
  for (const listener of fake.themeListeners) listener("light");
  fake.isMaximized.resolve(false);
  fake.system.resolve("dark");
  await fiber;
  const service = ctx.get("native") as NativeService;
  assert.equal(service.maximized.getSnapshot(), true);
  assert.equal(service.systemTheme.getSnapshot(), "light");
  await fiber.dispose();
});

test("a rejected query fails apply with that error and removes the bridge listeners", async () => {
  for (const method of ["window.isMaximized", "theme.system"]) {
    const fake = fakeBridge();
    const boom = new Error(`${method} rejected`);
    fake.failNext(method, boom);
    const ctx = new Context();
    const fiber = ctx.plugin(native, { appVersion: "0.1.0", bridge: fake.bridge });
    fake.isMaximized.resolve(false);
    fake.system.resolve("light");
    await assert.rejects(Promise.resolve(fiber), (error) => error === boom);
    assert.equal(ctx.get("native"), undefined);
    await fiber.dispose();
    assert.equal(fake.maximizedListeners.size + fake.themeListeners.size, 0);
  }
});

test("every forwarded method calls the bridge once with the same arguments and returns its promise", async () => {
  const { ctx, fiber, fake } = await mount();
  fake.calls.length = 0;
  fake.returned.clear();
  const colors = { color: "#f3f3f3", symbolColor: "#1a1a1a" };
  const options = { title: "选择文件夹" };
  const { result } = await user(
    ctx,
    "caller",
    (service) =>
      [
        ["window.minimize", service.window.minimize(), []],
        ["window.toggleMaximize", service.window.toggleMaximize(), []],
        ["window.close", service.window.close(), []],
        ["window.isMaximized", service.window.isMaximized(), []],
        ["window.setTitleBarOverlay", service.window.setTitleBarOverlay(colors), [colors]],
        ["theme.system", service.theme.system(), []],
        ["theme.remember", service.theme.remember("dark"), ["dark"]],
        ["dialog.pickFolder", service.dialog.pickFolder(options), [options]],
        ["shell.openExternal", service.shell.openExternal("https://example.com/"), ["https://example.com/"]],
        ["shell.showItemInFolder", service.shell.showItemInFolder("D:\\a.txt"), ["D:\\a.txt"]],
        ["shell.openFolder", service.shell.openFolder("logs"), ["logs"]],
        ["storage.inspectTarget", service.storage.inspectTarget("D:\\new"), ["D:\\new"]],
        [
          "storage.changeHome",
          service.storage.changeHome({ target: "D:\\new", mode: "migrate" }),
          [{ target: "D:\\new", mode: "migrate" }],
        ],
        ["paths", service.paths(), []],
      ] as const,
  );
  assert.deepEqual(
    fake.calls,
    result.map(([method, , args]) => ({ name: method, args: [...args] })),
  );
  for (const [method, promise] of result) {
    assert.equal(promise, fake.returned.get(method)?.[0], method);
  }
  assert.equal(await result[7][1], "D:\\work");
  assert.deepEqual(await result[13][1], {
    root: "F:\\root",
    data: "F:\\root\\data",
    logs: "F:\\root\\logs",
    source: "default",
  });
  await fiber.dispose();
});

test("a rejection from the bridge reaches the caller unchanged", async () => {
  const { ctx, fiber, fake } = await mount();
  const boom = new Error("ipc rejected");
  fake.failNext("shell.openExternal", boom);
  const { result } = await user(ctx, "caller", (service) => service.shell.openExternal("file:///c:/x"));
  await assert.rejects(result, (error) => error === boom);
  await fiber.dispose();
});

test("a reported change updates the source and notifies subscribers; an equal value does nothing", async () => {
  const { fiber, fake, service } = await mount();
  let notified = 0;
  service.maximized.subscribe(() => {
    notified += 1;
  });
  const { result: seen } = await user(fiber.ctx, "watcher", (inner) => {
    const values: boolean[] = [];
    inner.window.onMaximizedChange((value) => values.push(value));
    return values;
  });
  for (const listener of fake.maximizedListeners) listener(false);
  assert.equal(notified, 0);
  assert.deepEqual(seen, []);
  for (const listener of fake.maximizedListeners) listener(true);
  assert.equal(service.maximized.getSnapshot(), true);
  assert.equal(notified, 1);
  assert.deepEqual(seen, [true]);
  await fiber.dispose();
});

test("listeners run in registration order with the source already updated, and not on registration", async () => {
  const { ctx, fiber, fake, service } = await mount();
  const log: string[] = [];
  await user(ctx, "first", (inner) => {
    inner.theme.onSystemChange((value) => log.push(`first:${value}:${service.systemTheme.getSnapshot()}`));
  });
  await user(ctx, "second", (inner) => {
    inner.theme.onSystemChange((value) => log.push(`second:${value}:${service.systemTheme.getSnapshot()}`));
  });
  assert.deepEqual(log, []);
  assert.equal(fake.themeListeners.size, 1);
  for (const listener of fake.themeListeners) listener("dark");
  assert.deepEqual(log, ["first:dark:dark", "second:dark:dark"]);
  await fiber.dispose();
});

test("a registration ends when its function is called or its plugin unloads", async () => {
  const { ctx, fiber, fake } = await mount();
  const log: string[] = [];
  const early = await user(ctx, "early", (inner) => inner.window.onMaximizedChange(() => log.push("early")));
  const stays = await user(ctx, "stays", (inner) => inner.window.onMaximizedChange(() => log.push("stays")));
  const leaves = await user(ctx, "leaves", (inner) => inner.window.onMaximizedChange(() => log.push("leaves")));
  const emit = (value: boolean): void => {
    for (const listener of fake.maximizedListeners) listener(value);
  };
  emit(true);
  early.result();
  early.result();
  await leaves.fiber.dispose();
  emit(false);
  assert.deepEqual(log, ["early", "stays", "leaves", "stays"]);
  await stays.fiber.dispose();
  await fiber.dispose();
});

test("a throwing listener does not stop the others and is logged with its plugin's name", async () => {
  const { ctx, fiber, fake } = await mount();
  const boom = new Error("listener boom");
  const log: string[] = [];
  await user(ctx, "theme", (inner) => {
    inner.theme.onSystemChange(() => {
      throw boom;
    });
  });
  await user(ctx, "shell", (inner) => {
    inner.theme.onSystemChange((value) => log.push(value));
  });
  const before = ctx.logger.buffer.length;
  for (const listener of fake.themeListeners) listener("dark");
  assert.deepEqual(log, ["dark"]);
  const records = ctx.logger.buffer.slice(before);
  assert.equal(records.length, 1);
  assert.equal(records[0]?.name, "native");
  assert.deepEqual(records[0]?.args, [
    "native listener failed",
    { event: "systemTheme", plugin: "theme", error: boom },
  ]);
  await fiber.dispose();
});

test("unloading the plugin removes both bridge listeners", async () => {
  const { fiber, fake } = await mount();
  assert.equal(fake.maximizedListeners.size, 1);
  assert.equal(fake.themeListeners.size, 1);
  await fiber.dispose();
  assert.equal(fake.maximizedListeners.size, 0);
  assert.equal(fake.themeListeners.size, 0);
});

test("dialog.pickFiles and files.getPathForFile forward when present and fall back safely when omitted", async () => {
  const fakeWithout = fakeBridge();
  const m1 = await mount(fakeWithout);
  const dummyFile = new File(["hello"], "note.txt", { type: "text/plain" });
  assert.deepEqual(await m1.service.dialog.pickFiles({ title: "Pick", multiple: true }), []);
  assert.equal(m1.service.files.getPathForFile(dummyFile), "");
  assert.deepEqual(await m1.service.fonts.list(), []);
  assert.deepEqual(await m1.service.ide.detect(), []);
  await assert.rejects(m1.service.ide.open({ ideId: "vscode", path: "D:\\work" }));
  await m1.fiber.dispose();

  const fakeWith = fakeBridge();
  fakeWith.bridge.dialog.pickFiles = async (opts) => {
    fakeWith.calls.push({ name: "dialog.pickFiles", args: [opts] });
    return ["D:\\a.png", "D:\\b.txt"];
  };
  fakeWith.bridge.files = {
    getPathForFile: (file) => {
      fakeWith.calls.push({ name: "files.getPathForFile", args: [file.name] });
      return `D:\\dropped\\${file.name}`;
    },
  };
  fakeWith.bridge.fonts = {
    list: async () => {
      fakeWith.calls.push({ name: "fonts.list", args: [] });
      return [{ name: "Noto Sans SC", monospace: false, cjk: true }];
    },
  };
  fakeWith.bridge.ide = {
    detect: async (opts) => {
      fakeWith.calls.push({ name: "ide.detect", args: [opts] });
      return [{ id: "vscode", name: "VS Code", kind: "vscode", executable: "D:\\Code.exe" }];
    },
    open: async (req) => {
      fakeWith.calls.push({ name: "ide.open", args: [req] });
    },
  };
  const m2 = await mount(fakeWith);
  const picked = await m2.service.dialog.pickFiles({ title: "选择附件", multiple: true });
  assert.deepEqual(picked, ["D:\\a.png", "D:\\b.txt"]);
  assert.equal(m2.service.files.getPathForFile(dummyFile), "D:\\dropped\\note.txt");
  assert.deepEqual(await m2.service.fonts.list(), [{ name: "Noto Sans SC", monospace: false, cjk: true }]);
  assert.deepEqual(await m2.service.ide.detect({ refresh: true }), [
    { id: "vscode", name: "VS Code", kind: "vscode", executable: "D:\\Code.exe" },
  ]);
  await m2.service.ide.open({ ideId: "vscode", path: "D:\\work" });
  await m2.fiber.dispose();
});
