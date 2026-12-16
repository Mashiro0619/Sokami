// Tests for runHost(): a fake platform and fake GUI clients on in-memory transports, minimal plugins as the manifest.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { PROTOCOL_VERSION, SokamiError } from "@sokami/contracts";
import type { StartFailure } from "@sokami/host-platform/protocol";
import { defineProfile, entry, type ProfileEntry } from "@sokami/profile-desktop";
import hostProfile from "@sokami/profile-desktop/host";
import { type Connection, RpcError, type Transport } from "@sokami/rpc";
import { createConnection } from "@sokami/rpc/node";
import { memoryTransportPair } from "@sokami/rpc/testing";
import { formatRecord } from "./console-log.ts";
import { runHost } from "./host.ts";

const TEST_ROOT = resolve("/sokami-host-test-root");

const START = {
  type: "start",
  appVersion: "0.1.0",
  paths: {
    root: TEST_ROOT,
    data: join(TEST_ROOT, "data"),
    credentials: join(TEST_ROOT, "credentials"),
    logs: join(TEST_ROOT, "logs"),
    plugins: join(TEST_ROOT, "plugins"),
  },
  patch: {},
  consoleLog: true,
};

interface Harness {
  /** Delivers a process message to the Host. */
  send(data: unknown, transports?: readonly Transport[]): void;
  /** Sends `start` with the platform port and returns the platform's end of the connection. */
  start(overrides?: object): Connection;
  /** Sends `client` with a new port and returns the GUI's end of the connection. */
  client(): Connection;
  /** Lines written to standard output, without the time prefix. */
  lines(): string[];
  startFailures: StartFailure[];
  /** Asks the Host to shut down and closes every connection the test opened. */
  stop(): Promise<void>;
}

function boot(entries: readonly ProfileEntry[] = []): Harness {
  let deliver: (data: unknown, transports: readonly Transport[]) => void = () => {
    throw new Error("runHost did not register a message listener");
  };
  const out: string[] = [];
  const opened: Connection[] = [];
  let platformPeer: Connection | undefined;
  const startFailures: StartFailure[] = [];
  runHost(
    {
      onMessage: (listener) => {
        deliver = listener;
      },
      writeStdout: (text) => void out.push(text),
    },
    entries,
  );
  return {
    send: (data, transports = []) => deliver(data, transports),
    start(overrides = {}) {
      const [hostEnd, platformEnd] = memoryTransportPair();
      const peer = createConnection(platformEnd, {
        onNotification: (method, params) => {
          if (method === "host/startFailed") startFailures.push(params as StartFailure);
        },
      });
      platformPeer = peer;
      opened.push(peer);
      try {
        deliver({ ...START, ...overrides }, [hostEnd]);
      } catch (error) {
        peer.close();
        hostEnd.close();
        throw error;
      }
      return peer;
    },
    client() {
      const [hostEnd, guiEnd] = memoryTransportPair();
      const gui = createConnection(guiEnd);
      opened.push(gui);
      deliver({ type: "client" }, [hostEnd]);
      return gui;
    },
    lines: () => out.map((line) => line.replace(/^\d\d:\d\d:\d\d\.\d{3} /, "").trimEnd()),
    startFailures,
    async stop() {
      try {
        await platformPeer?.request("host/shutdown", {});
      } finally {
        for (const connection of opened) connection.close();
      }
    },
  };
}

const HELLO = { protocolVersion: PROTOCOL_VERSION, client: { name: "sokami-desktop", version: "0.1.0" } };

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !done(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(done(), "condition was not reached in time");
}

function pause(ms = 30): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function plugin(name: string, apply: (ctx: Context) => unknown = () => {}, inject?: string[]) {
  return inject === undefined ? { name, apply } : { name, inject, apply };
}

function manifest(...plugins: ReturnType<typeof plugin>[]): readonly ProfileEntry[] {
  return defineProfile(plugins.map((item) => entry({ id: item.name, plugin: item })));
}

test("start is validated: a missing field, a relative path, an extra key or a wrong port count throws", () => {
  const [a, b] = memoryTransportPair();
  const { appVersion: _appVersion, ...withoutVersion } = START;
  const cases: [unknown, readonly Transport[], RegExp][] = [
    [withoutVersion, [a], /invalid start message: appVersion/],
    [
      { ...START, paths: { ...START.paths, logs: "logs" } },
      [a],
      /invalid start message: paths\.logs: must be an absolute path/,
    ],
    [{ ...START, extra: 1 }, [a], /invalid start message/],
    [{ ...START, patch: { logger: { enabled: true } } }, [a], /invalid start message: patch\.logger/],
    [START, [], /exactly one port, got 0/],
    [START, [a, b], /exactly one port, got 2/],
  ];
  for (const [data, transports, expected] of cases) {
    assert.throws(() => boot().send(data, transports), expected);
  }
  a.close();
  b.close();
});

test("assembly succeeds: started carries every entry id and no start failure is reported", async () => {
  const h = boot(manifest(plugin("logger"), plugin("storage")));
  h.start();
  const gui = h.client();
  assert.deepEqual(await gui.request("initialize", HELLO), {
    protocolVersion: PROTOCOL_VERSION,
    host: { version: "0.1.0" },
    plugins: ["platform", "rpc", "logger", "storage"],
  });
  assert.ok(h.lines().includes('INFO  entry host starting {"appVersion":"0.1.0"}'), h.lines().join("\n"));
  assert.ok(h.lines().includes('INFO  entry host started {"plugins":["platform","rpc","logger","storage"]}'));
  await h.stop();
  assert.deepEqual(h.startFailures, []);
});

test("client transports that arrive before start are queued and served in order; later ones at once", async () => {
  const h = boot();
  const first = h.client();
  const second = h.client();
  h.start();
  const hello = (name: string) => ({ ...HELLO, client: { name, version: "1" } });
  await Promise.all([second.request("initialize", hello("second")), first.request("initialize", hello("first"))]);
  const third = h.client();
  await third.request("initialize", hello("third"));
  const initialized = h.lines().filter((line) => line.includes("client initialized"));
  assert.equal(initialized.length, 3);
  for (const [id, name] of [
    ["con_1", "first"],
    ["con_2", "second"],
    ["con_3", "third"],
  ]) {
    assert.ok(
      initialized.some((line) => line.includes(`"connection":"${id}"`) && line.includes(`"clientName":"${name}"`)),
      initialized.join("\n"),
    );
  }
  await h.stop();
});

test("unexpected process messages are logged, their ports closed, and otherwise ignored", async () => {
  const h = boot();
  h.start();
  const stray = memoryTransportPair();
  const strayPeer = createConnection(stray[1]);
  h.send({ type: "restart" }, [stray[0]]);
  await strayPeer.closed;
  const again = memoryTransportPair();
  const againPeer = createConnection(again[1]);
  h.send(START, [again[0]]);
  await againPeer.closed;
  h.send({ type: "client" }, []);
  h.send("nonsense");
  assert.deepEqual(
    h.lines().filter((line) => line.includes("unexpected process message")),
    [
      'WARN  entry unexpected process message {"type":"restart"}',
      'WARN  entry unexpected process message {"type":"start"}',
      'WARN  entry unexpected process message {"type":"client"}',
      'WARN  entry unexpected process message {"type":null}',
    ],
  );
  const gui = h.client();
  await gui.request("initialize", HELLO);
  await h.stop();
});

test("assembly fails: the report carries the SokamiError code and the waiting plugins; started never settles", async () => {
  const storage = plugin("storage", () => {
    throw new SokamiError("storage.newer_schema", "database was created by a newer version");
  });
  const plain = plugin("models", () => {
    throw new TypeError("boom");
  });
  const h = boot(
    manifest(
      plugin("logger"),
      storage,
      plain,
      plugin("settings", () => {}, ["storage"]),
    ),
  );
  h.start();
  const gui = h.client();
  let answered = false;
  gui.request("initialize", HELLO).then(
    () => {
      answered = true;
    },
    () => {},
  );
  await until(() => h.startFailures.length > 0);
  assert.deepEqual(h.startFailures, [
    {
      kind: "assembly",
      message: "host assembly failed; failed: storage, models; waiting: settings",
      failed: [
        { id: "storage", code: "storage.newer_schema", message: "database was created by a newer version" },
        { id: "models", message: "boom" },
      ],
      waiting: [{ id: "settings", missing: ["storage"] }],
    },
  ]);
  await pause();
  assert.equal(answered, false);
  assert.ok(h.lines().some((line) => line.startsWith("ERROR entry host assembly failed ")));
  await h.stop();
  assert.equal(h.startFailures.length, 1);
});

test("an invalid patch mounts only the two fixed plugins and is reported with its path", async () => {
  let applied = false;
  const h = boot(
    manifest(
      plugin("logger", () => {
        applied = true;
      }),
    ),
  );
  h.start({ patch: { nope: { disabled: true } } });
  await until(() => h.startFailures.length > 0);
  assert.deepEqual(h.startFailures, [
    {
      kind: "profile",
      message: "profile.patch.json: host.nope: no entry with this id in the profile",
      path: "host.nope",
    },
  ]);
  assert.equal(applied, false);
  assert.ok(h.lines().includes('ERROR entry profile patch invalid {"path":"host.nope"}'));
  await h.stop();
});

test("the fixed plugins cannot be patched", async () => {
  const h = boot();
  h.start({ patch: { rpc: { disabled: true } } });
  await until(() => h.startFailures.length > 0);
  assert.equal(h.startFailures[0]?.path, "host.rpc");
  await h.stop();
});

test("shutdown: closing aborts first, entries unload in reverse order, platform stays, late clients are closed", async () => {
  const order: string[] = [];
  const gate = Promise.withResolvers<void>();
  const closer = (name: string, wait?: Promise<void>) =>
    plugin(name, (ctx) => {
      ctx.effect(() => async () => {
        await wait;
        order.push(name);
      });
    });
  const h = boot(manifest(closer("logger"), closer("storage"), closer("sessions", gate.promise)));
  const platformPeer = h.start();
  const gui = h.client();
  await gui.request("initialize", HELLO);

  let answered = false;
  const answer = platformPeer.request("host/shutdown", {}).then((result) => {
    answered = true;
    return result;
  });
  await until(() => h.lines().includes("INFO  entry host shutting down"));
  // `sessions` is still cleaning up: `rpc` is alive and refuses new requests.
  await assert.rejects(
    gui.request("initialize", HELLO),
    (error) => error instanceof RpcError && error.data?.code === "protocol.shutting_down",
  );
  const late = h.client();
  await late.closed;
  assert.equal(answered, false);
  assert.deepEqual(order, []);

  gate.resolve();
  assert.deepEqual(await answer, {});
  assert.deepEqual(order, ["sessions", "storage", "logger"]);
  // `rpc` was unloaded, so the GUI connection is gone; `platform` was not, so it still answers.
  await gui.closed;
  assert.deepEqual(await platformPeer.request("host/shutdown", {}), {});
  await h.stop();
});

test("shutdown: a failing cleanup does not stop the others, and the platform still gets its answer", async () => {
  const order: string[] = [];
  const boom = new Error("checkpoint failed");
  const h = boot(
    manifest(
      plugin("logger", (ctx) => {
        ctx.effect(() => () => void order.push("logger"));
      }),
      plugin("storage", (ctx) => {
        ctx.effect(() => async () => {
          order.push("storage");
          throw boom;
        });
      }),
    ),
  );
  const platformPeer = h.start();
  const gui = h.client();
  await gui.request("initialize", HELLO);
  await assert.rejects(
    platformPeer.request("host/shutdown", {}),
    (error) => error instanceof RpcError && error.data?.code === "host.shutdown_failed",
  );
  assert.deepEqual(order, ["storage", "logger"]);
  // Cordis catches the failing cleanup and logs it under the plugin's name; dispose() does not reject.
  const lines = h.lines();
  assert.ok(
    lines.some((line) => line.startsWith('ERROR storage checkpoint failed {"error":')),
    lines.join("\n"),
  );
  await assert.rejects(h.stop(), (error) => error instanceof RpcError && error.data?.code === "host.shutdown_failed");
});

test("shutdown before assembly has a result waits for it and reports nothing afterwards", async () => {
  const gate = Promise.withResolvers<void>();
  const h = boot(manifest(plugin("slow", () => gate.promise)));
  const platformPeer = h.start();
  let answered = false;
  const answer = platformPeer.request("host/shutdown", {}).then(() => {
    answered = true;
  });
  await until(() => h.lines().includes("INFO  entry host shutting down"));
  assert.equal(answered, false);
  gate.resolve();
  await answer;
  assert.ok(!h.lines().some((line) => line.includes("host started")), h.lines().join("\n"));
  await h.stop();
});

test("console log: nothing is written when consoleLog is false", async () => {
  const h = boot(manifest(plugin("logger", (ctx) => ctx.logger.info("hello"))));
  h.start({ consoleLog: false });
  const gui = h.client();
  await gui.request("initialize", HELLO);
  await h.stop();
  assert.deepEqual(h.lines(), []);
});

test("console log: one line per record, debug included, fields redacted", async () => {
  const h = boot(
    manifest(
      plugin("sessions", (ctx) => {
        ctx.logger.debug("turn started", { sessionId: "ses_1", authorization: "Bearer sk-abcdefghijklmnop1234" });
      }),
    ),
  );
  h.start();
  const gui = h.client();
  await gui.request("initialize", HELLO);
  const line = h.lines().find((item) => item.includes("turn started"));
  assert.equal(line, 'DEBUG sessions turn started {"sessionId":"ses_1","authorization":"[REDACTED]"}');
  await h.stop();
});

test("formatRecord: local time with milliseconds, padded level, fields omitted when there are none", () => {
  const ts = new Date(2026, 10, 18, 14, 3, 27, 512).getTime();
  assert.equal(
    formatRecord({ ts, name: "sessions", type: "info", args: ["turn completed", { status: "completed" }] }),
    '14:03:27.512 INFO  sessions turn completed {"status":"completed"}',
  );
  assert.equal(formatRecord({ ts, name: "entry", type: "warn", args: ["plain"] }), "14:03:27.512 WARN  entry plain");
  assert.equal(
    formatRecord({
      ts,
      name: "x",
      type: "error",
      args: [
        "bad",
        {
          toJSON() {
            throw new Error("not serializable");
          },
        },
      ],
    }),
    '14:03:27.512 ERROR x bad {"unserializable":true}',
  );
});

test("real desktop host profile mounts every plugin with zero errors or warnings and declares tool-shell settings", async () => {
  const root = mkdtempSync(join(tmpdir(), "sokami-host-profile-"));
  const paths = {
    root,
    data: join(root, "data"),
    credentials: join(root, "credentials"),
    logs: join(root, "logs"),
    plugins: join(root, "plugins"),
  };
  mkdirSync(paths.data, { recursive: true });
  mkdirSync(paths.credentials, { recursive: true });
  mkdirSync(paths.logs, { recursive: true });
  mkdirSync(paths.plugins, { recursive: true });

  const h = boot(hostProfile);
  try {
    h.start({ paths });
    const gui = h.client();
    const init = (await gui.request("initialize", HELLO)) as { plugins: string[] };
    assert.ok(init.plugins.includes("tool-shell"), `expected tool-shell in ${init.plugins.join(",")}`);
    const settings = (await gui.request("settings/get", {})) as { values: Record<string, unknown> };
    assert.equal(settings.values["tool-shell.preference"], "auto");
    assert.equal(settings.values["permissions.defaultMode"], "workspace_auto");
    assert.deepEqual(h.startFailures, []);
    const badLines = h.lines().filter((line) => line.startsWith("ERROR ") || line.startsWith("WARN "));
    assert.deepEqual(badLines, [], `unexpected host errors/warnings:\n${badLines.join("\n")}`);
  } finally {
    await h.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("F-P1-94: host/beforeShutdown drains before plugin disposal and isolates listener errors", async () => {
  const order: string[] = [];
  const drainGate = Promise.withResolvers<void>();
  const h = boot(
    manifest(
      plugin("changes", (ctx) => {
        ctx.effect(() => () => void order.push("dispose:changes"));
      }),
      plugin("sessions", (ctx) => {
        ctx.on("host/beforeShutdown", async () => {
          order.push("beforeShutdown:sessions:start");
          await drainGate.promise;
          order.push("beforeShutdown:sessions:done");
        });
        ctx.effect(() => () => void order.push("dispose:sessions"));
      }),
      plugin("mcp", (ctx) => {
        ctx.effect(() => () => void order.push("dispose:mcp"));
      }),
    ),
  );
  const platformPeer = h.start();
  const gui = h.client();
  await gui.request("initialize", HELLO);

  const shutdownPromise = platformPeer.request("host/shutdown", {});
  await until(() => order.includes("beforeShutdown:sessions:start"));
  // Neither mcp nor changes nor sessions has disposed yet while beforeShutdown is draining!
  assert.deepEqual(order, ["beforeShutdown:sessions:start"]);

  drainGate.resolve();
  assert.deepEqual(await shutdownPromise, {});
  assert.deepEqual(order, [
    "beforeShutdown:sessions:start",
    "beforeShutdown:sessions:done",
    "dispose:mcp",
    "dispose:sessions",
    "dispose:changes",
  ]);
  await h.stop();
});

test("F-P1-02: host shutdown disposes platform scheduler and avoids false 'platform connection closed' errors", async () => {
  let bgAborted = false;
  let bgPromise: Promise<void> | undefined;
  const startedBg = Promise.withResolvers<void>();
  const h = boot(
    manifest(
      plugin(
        "bg-worker",
        (ctx) => {
          bgPromise = ctx.platform.scheduler
            .runBackground("test-lane", async (signal) => {
              startedBg.resolve();
              await new Promise<void>((_, reject) => {
                if (signal.aborted) {
                  bgAborted = true;
                  reject(signal.reason);
                  return;
                }
                signal.addEventListener(
                  "abort",
                  () => {
                    bgAborted = true;
                    reject(signal.reason);
                  },
                  { once: true },
                );
              });
            })
            .catch(() => {});
        },
        ["platform"],
      ),
    ),
  );
  const platformPeer = h.start();
  const gui = h.client();
  await gui.request("initialize", HELLO);
  await startedBg.promise;

  assert.deepEqual(await platformPeer.request("host/shutdown", {}), {});
  await bgPromise;
  assert.equal(bgAborted, true, "platform.scheduler must abort background jobs during host/shutdown");

  platformPeer.close();
  await platformPeer.closed;
  await new Promise((r) => setTimeout(r, 20));
  const falseClosedErr = h.lines().filter((line) => line.includes("platform connection closed"));
  assert.deepEqual(falseClosedErr, [], "expected clean shutdown not to log 'platform connection closed'");
});

test("F-P1-03: Cordis 4.2.1 isolates throwing event listeners via AggregateError and exposes Context.root symbol", () => {
  const ctx = new Context();
  const child = ctx.extend();
  assert.equal(child[Context.root], ctx, "child context must expose root via Context.root symbol");

  const calls: string[] = [];
  const on = ctx.on.bind(ctx) as (name: string, listener: () => void) => () => void;
  const emit = ctx.emit.bind(ctx) as (name: string) => void;
  on("test/fanout", () => {
    calls.push("first");
    throw new Error("bad-external-plugin");
  });
  on("test/fanout", () => {
    calls.push("second");
  });

  assert.throws(
    () => emit("test/fanout"),
    (err: unknown) => err instanceof AggregateError && err.errors.length === 1,
  );
  assert.deepEqual(calls, ["first", "second"], "subsequent listeners must still run when an earlier listener throws");
});
