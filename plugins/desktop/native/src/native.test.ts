// Tests for the desktop plugin `native`, with a fake bridge that records calls and lets the test settle promises.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import type { NativeBridge, NativeNotificationClickEvent, NativeService, SystemTheme } from "./index.ts";
import * as native from "./index.ts";

interface FakeBridge {
  bridge: NativeBridge;
  calls: { name: string; args: unknown[] }[];
  /** Every promise the bridge returned, by method name, in call order. */
  returned: Map<string, Promise<unknown>[]>;
  system: PromiseWithResolvers<SystemTheme>;
  themeListeners: Set<(value: SystemTheme) => void>;
  notificationListeners: Set<(value: NativeNotificationClickEvent) => void>;
  /** Makes the next call of `method` reject with `error`. */
  failNext(method: string, error: Error): void;
}

function fakeBridge(): FakeBridge {
  const calls: FakeBridge["calls"] = [];
  const returned: FakeBridge["returned"] = new Map();
  const failures = new Map<string, Error>();
  const system = Promise.withResolvers<SystemTheme>();
  const themeListeners = new Set<(value: SystemTheme) => void>();
  const notificationListeners = new Set<(value: NativeNotificationClickEvent) => void>();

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
      updateDirtyDocuments: (dirty) => call("window.updateDirtyDocuments", [dirty], undefined),
      onDocumentClose: () => () => {},
      replyDocumentClose: (reply) => call("window.replyDocumentClose", [reply], undefined),
      prepareDocumentRemoval: (scope) => call("window.prepareDocumentRemoval", [scope], false),
      isFocused: () => call("window.isFocused", [], true),
      onFocusChange: () => () => {},
      flashFrame: (flash) => call("window.flashFrame", [flash], undefined),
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
    fonts: {
      list: () => call("fonts.list", [], [{ name: "Noto Sans SC", monospace: false, cjk: true }]),
    },
    ide: {
      detect: (options) =>
        call("ide.detect", [options], [{ id: "vscode", name: "VS Code", kind: "vscode", executable: "D:\\Code.exe" }]),
      open: (request) => call("ide.open", [request], undefined),
    },
    dialog: {
      pickFolder: (options) => call("dialog.pickFolder", [options], "D:\\work"),
      pickFiles: (options) => call("dialog.pickFiles", [options], ["D:\\a.png", "D:\\b.txt"]),
      saveTextFile: (options) => call("dialog.saveTextFile", [options], "D:\\out.md"),
    },
    notifications: {
      claim: (key, visible, flash) => call("notifications.claim", [key, visible, flash], true),
      show: (payload) => call("notifications.show", [payload], true),
      onClicked(listener) {
        notificationListeners.add(listener);
        return () => void notificationListeners.delete(listener);
      },
    },
    files: {
      getPathForFile: (file) => {
        calls.push({ name: "files.getPathForFile", args: [file.name] });
        return `D:\\dropped\\${file.name}`;
      },
    },
    shell: {
      openExternal: (url) => call("shell.openExternal", [url], undefined),
      showItemInFolder: (path) => call("shell.showItemInFolder", [path], undefined),
      openFolder: (which) => call("shell.openFolder", [which], undefined),
    },
    app: {
      relaunch: (options) => call("app.relaunch", [options], undefined),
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
        plugins: "F:\\root\\plugins",
        source: "default",
      }),
  };
  return {
    bridge,
    calls,
    returned,
    system,
    themeListeners,
    notificationListeners,
    failNext: (method, error) => void failures.set(method, error),
  };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function mount(fake = fakeBridge()) {
  const ctx = new Context();
  const fiber = ctx.plugin(native, { appVersion: "0.1.0", bridge: fake.bridge });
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

test("the service appears only after the initial theme query settles, with its result as snapshot", async () => {
  const fake = fakeBridge();
  const ctx = new Context();
  const fiber = ctx.plugin(native, { appVersion: "0.1.0", bridge: fake.bridge });
  await tick();
  assert.equal(ctx.get("native"), undefined);
  assert.deepEqual(
    fake.calls.map((call) => call.name),
    ["theme.system"],
  );
  fake.system.resolve("dark");
  await fiber;
  const service = ctx.get("native") as NativeService;
  assert.equal(service.systemTheme.getSnapshot(), "dark");
  assert.equal(service.appVersion, "0.1.0");
  await fiber.dispose();
});

test("a theme change that arrives before the initial query settles wins over its result", async () => {
  const fake = fakeBridge();
  const ctx = new Context();
  const fiber = ctx.plugin(native, { appVersion: "0.1.0", bridge: fake.bridge });
  await tick();
  for (const listener of fake.themeListeners) listener("dark");
  for (const listener of fake.themeListeners) listener("light");
  fake.system.resolve("dark");
  await fiber;
  const service = ctx.get("native") as NativeService;
  assert.equal(service.systemTheme.getSnapshot(), "light");
  await fiber.dispose();
});

test("a rejected initial query fails apply with that error and removes the bridge listeners", async () => {
  const fake = fakeBridge();
  const boom = new Error("theme.system rejected");
  fake.failNext("theme.system", boom);
  const ctx = new Context();
  const fiber = ctx.plugin(native, { appVersion: "0.1.0", bridge: fake.bridge });
  await assert.rejects(Promise.resolve(fiber), (error) => error === boom);
  assert.equal(ctx.get("native"), undefined);
  await fiber.dispose();
  assert.equal(fake.themeListeners.size + fake.notificationListeners.size, 0);
});

test("every forwarded method calls the bridge once with the same arguments and returns its promise", async () => {
  const { ctx, fiber, fake } = await mount();
  fake.calls.length = 0;
  fake.returned.clear();
  const colors = { color: "#f3f3f3", symbolColor: "#1a1a1a" };
  const options = { title: "选择文件夹" };
  const pickFilesOpts = { title: "选择附件", multiple: true };
  const saveOpts = { title: "导出", content: "hi" };
  const dummyFile = new File(["hello"], "note.txt", { type: "text/plain" });
  const { result } = await user(
    ctx,
    "caller",
    (service) =>
      [
        ["window.updateDirtyDocuments", service.window.updateDirtyDocuments(true), [true]],
        [
          "window.prepareDocumentRemoval",
          service.window.prepareDocumentRemoval({ sessionId: "a" }),
          [{ sessionId: "a" }],
        ],
        [
          "window.replyDocumentClose",
          service.window.replyDocumentClose({ id: "id", ok: true, paths: [] }),
          [{ id: "id", ok: true, paths: [] }],
        ],
        ["window.isFocused", service.window.isFocused(), []],
        ["notifications.claim", service.notifications.claim("turn:1", true, false), ["turn:1", true, false]],
        ["window.flashFrame", service.window.flashFrame(true), [true]],
        ["window.setTitleBarOverlay", service.window.setTitleBarOverlay(colors), [colors]],
        ["theme.system", service.theme.system(), []],
        ["theme.remember", service.theme.remember("dark"), ["dark"]],
        ["fonts.list", service.fonts.list(), []],
        ["ide.detect", service.ide.detect({ refresh: true }), [{ refresh: true }]],
        ["ide.open", service.ide.open({ ideId: "vscode", path: "D:\\work" }), [{ ideId: "vscode", path: "D:\\work" }]],
        ["dialog.pickFolder", service.dialog.pickFolder(options), [options]],
        ["dialog.pickFiles", service.dialog.pickFiles(pickFilesOpts), [pickFilesOpts]],
        ["dialog.saveTextFile", service.dialog.saveTextFile(saveOpts), [saveOpts]],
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
  assert.equal(await result.find(([method]) => method === "dialog.pickFolder")?.[1], "D:\\work");
  assert.deepEqual(await result.find(([method]) => method === "dialog.pickFiles")?.[1], ["D:\\a.png", "D:\\b.txt"]);
  assert.equal((await user(ctx, "drop", (s) => s.files.getPathForFile(dummyFile))).result, "D:\\dropped\\note.txt");
  assert.deepEqual(await result.find(([method]) => method === "paths")?.[1], {
    root: "F:\\root",
    data: "F:\\root\\data",
    logs: "F:\\root\\logs",
    plugins: "F:\\root\\plugins",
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

test("a reported theme change updates systemTheme and ignores equal values", async () => {
  const { fiber, fake, service } = await mount();
  let notified = 0;
  service.systemTheme.subscribe(() => {
    notified += 1;
  });
  for (const listener of fake.themeListeners) listener("light");
  assert.equal(notified, 0);
  for (const listener of fake.themeListeners) listener("dark");
  assert.equal(service.systemTheme.getSnapshot(), "dark");
  assert.equal(notified, 1);
  await fiber.dispose();
});

test("notification click listeners are scoped to the registering plugin and isolate errors", async () => {
  const { ctx, fiber, fake } = await mount();
  const boom = new Error("listener boom");
  const log: string[] = [];
  const early = await user(ctx, "early", (inner) => inner.notifications.onClicked((e) => log.push(`early:${e.tag}`)));
  await user(ctx, "faulty", (inner) =>
    inner.notifications.onClicked(() => {
      throw boom;
    }),
  );
  const leaves = await user(ctx, "leaves", (inner) =>
    inner.notifications.onClicked((e) => log.push(`leaves:${e.tag}`)),
  );
  const stays = await user(ctx, "stays", (inner) => inner.notifications.onClicked((e) => log.push(`stays:${e.tag}`)));
  const before = ctx.logger.buffer.length;
  for (const listener of fake.notificationListeners) listener({ tag: "a" });
  early.result();
  early.result();
  await leaves.fiber.dispose();
  for (const listener of fake.notificationListeners) listener({ tag: "b" });
  assert.deepEqual(log, ["early:a", "leaves:a", "stays:a", "stays:b"]);
  const records = ctx.logger.buffer.slice(before);
  assert.equal(records.length, 2);
  assert.equal(records[0]?.name, "native");
  assert.deepEqual(records[0]?.args, [
    "native listener failed",
    { event: "notificationClick", plugin: "faulty", error: boom },
  ]);
  await stays.fiber.dispose();
  await fiber.dispose();
});

test("unloading the plugin removes both bridge listeners", async () => {
  const { fiber, fake } = await mount();
  assert.equal(fake.themeListeners.size, 1);
  assert.equal(fake.notificationListeners.size, 1);
  await fiber.dispose();
  assert.equal(fake.themeListeners.size, 0);
  assert.equal(fake.notificationListeners.size, 0);
});

test("window activation events route to the subscribing window and allow explicit release", async () => {
  const fake = fakeBridge();
  const listeners = new Set<(active: boolean) => void>();
  fake.bridge.window.onFocusChange = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const { service, fiber } = await mount(fake);
  try {
    const updates: boolean[] = [];
    const off = service.window.onFocusChange((active) => updates.push(active));
    for (const listener of listeners) {
      listener(false);
      listener(true);
    }
    off();
    assert.deepEqual(updates, [false, true]);
    assert.equal(listeners.size, 0);
  } finally {
    await fiber.dispose();
  }
});
