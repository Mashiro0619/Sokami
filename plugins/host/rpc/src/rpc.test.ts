// Tests for the hub behind ctx.rpc, driven through fake connections, and for the plugin over a real transport pair.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { PROTOCOL_VERSION, SokamiError } from "@sokami/contracts";
import { type Connection, type ConnectionOptions, RPC_CODE, RpcError, type Transport } from "@sokami/rpc";
import { createConnection } from "@sokami/rpc/node";
import { memoryTransportPair } from "@sokami/rpc/testing";
import { z } from "zod";
import { type ConnectionId, type MethodEntry, type RpcCall, RpcHub, toParamIssues } from "./hub.ts";
import type { RpcLink } from "./index.ts";
import * as rpc from "./index.ts";

interface LogEntry {
  level: "info" | "warn" | "error";
  message: string;
  fields: object | undefined;
}

interface FakeClient {
  id: ConnectionId;
  sent: { method: string; params: unknown }[];
  /** Sends a request the way the connection would, with a cancellable signal. */
  request(method: string, params: unknown, signal?: AbortSignal): unknown;
  notify(method: string): void;
  /** Ends the connection from the peer's side. */
  end(): Promise<void>;
  closeCalls: number;
}

interface Harness {
  hub: RpcHub;
  log: LogEntry[];
  /** The id of the connection each outgoing notification was written to, in order. */
  order: ConnectionId[];
  start(plugins?: readonly string[]): void;
  closing: AbortController;
  connect(): FakeClient;
}

function harness(): Harness {
  const log: LogEntry[] = [];
  const order: ConnectionId[] = [];
  const record =
    (level: LogEntry["level"]) =>
    (message: string, fields?: object): void =>
      void log.push({ level, message, fields });
  const started = Promise.withResolvers<readonly string[]>();
  const closing = new AbortController();
  const hub = new RpcHub({
    appVersion: "0.1.0",
    started: started.promise,
    closing: closing.signal,
    logger: { info: record("info"), warn: record("warn"), error: record("error") },
  });
  return {
    hub,
    log,
    order,
    start: (plugins = ["platform", "rpc"]) => started.resolve(plugins),
    closing,
    connect() {
      let handlers: ConnectionOptions = {};
      const closed = Promise.withResolvers<void>();
      const client: FakeClient = {
        id: "" as ConnectionId,
        sent: [],
        request: (method, params, signal = new AbortController().signal) =>
          handlers.onRequest?.(method, params, signal),
        notify: (method) => handlers.onNotification?.(method, {}),
        end: async () => {
          closed.resolve();
          await closed.promise;
          await Promise.resolve();
        },
        closeCalls: 0,
      };
      const connection: Connection = {
        request: () => Promise.reject(new Error("the Host sends no requests")),
        notify: (method, params) => {
          order.push(client.id);
          client.sent.push({ method, params });
        },
        closed: closed.promise,
        close: () => {
          client.closeCalls += 1;
          closed.resolve();
        },
      };
      client.id = hub.attach((options) => {
        handlers = options;
        return connection;
      });
      return client;
    },
  };
}

const HELLO = { protocolVersion: PROTOCOL_VERSION, client: { name: "sokami-desktop", version: "0.1.0" } };

async function handshake(h: Harness): Promise<FakeClient> {
  const client = h.connect();
  await client.request("initialize", HELLO);
  return client;
}

function echo(handler: (params: { text: string }, call: RpcCall) => unknown): MethodEntry {
  const schema = z.strictObject({ text: z.string().min(1) });
  return (raw) => {
    const parsed = schema.safeParse(raw);
    if (!parsed.success) return { ok: false, issues: toParamIssues(parsed.error) };
    return { ok: true, run: (call) => handler(parsed.data, call) };
  };
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function rpcError(run: () => unknown): RpcError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof RpcError, String(error));
    return error;
  }
  return assert.fail("expected an RpcError");
}

async function rejection(promise: unknown): Promise<RpcError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof RpcError, String(error));
    return error;
  }
  return assert.fail("expected an RpcError");
}

test("initialize waits for the assembly result, then answers with version and plugins", async () => {
  const h = harness();
  const client = h.connect();
  let settled = false;
  const pending = Promise.resolve(client.request("initialize", HELLO)).then((result) => {
    settled = true;
    return result;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  h.start(["platform", "rpc", "logger"]);
  assert.deepEqual(await pending, {
    protocolVersion: PROTOCOL_VERSION,
    host: { version: "0.1.0" },
    plugins: ["platform", "rpc", "logger"],
  });
  const logged = h.log.find((item) => item.message === "client initialized");
  assert.deepEqual(logged?.fields, { connection: "con_1", clientName: "sokami-desktop", clientVersion: "0.1.0" });
});

test("initialize with another protocol version fails and leaves the connection uninitialized", async () => {
  const h = harness();
  h.start();
  h.hub.register(
    "test/echo",
    echo(({ text }) => text),
  );
  const client = h.connect();
  const error = await rejection(client.request("initialize", { ...HELLO, protocolVersion: PROTOCOL_VERSION + 1 }));
  assert.equal(error.code, RPC_CODE.application);
  assert.deepEqual(error.data, {
    code: "protocol.version_mismatch",
    details: { hostProtocolVersion: PROTOCOL_VERSION, clientProtocolVersion: PROTOCOL_VERSION + 1 },
  });
  assert.equal(rpcError(() => client.request("test/echo", { text: "a" })).data?.code, "protocol.not_initialized");
});

test("initialize params are validated before anything else", async () => {
  const h = harness();
  const client = h.connect();
  const error = await rejection(
    client.request("initialize", { protocolVersion: 0, client: { name: "", version: "1" } }),
  );
  assert.equal(error.code, RPC_CODE.invalidParams);
  assert.deepEqual(
    error.data?.issues?.map((issue) => issue.path),
    ["protocolVersion", "client.name"],
  );
});

test("a second initialize is rejected, also when both were waiting", async () => {
  const h = harness();
  const client = h.connect();
  const first = client.request("initialize", HELLO);
  const second = client.request("initialize", HELLO);
  h.start();
  await first;
  assert.equal((await rejection(second)).data?.code, "protocol.already_initialized");
  assert.equal(rpcError(() => client.request("initialize", HELLO)).data?.code, "protocol.already_initialized");
});

test("before the handshake other requests are refused and the handler does not run", () => {
  const h = harness();
  let ran = false;
  h.hub.register(
    "test/echo",
    echo(() => {
      ran = true;
    }),
  );
  const client = h.connect();
  assert.equal(rpcError(() => client.request("test/echo", { text: "a" })).data?.code, "protocol.not_initialized");
  assert.equal(ran, false);
});

test("an unregistered method is -32601 and leaves one warn", async () => {
  const h = harness();
  h.start();
  const client = await handshake(h);
  const error = rpcError(() => client.request("test/nope", {}));
  assert.equal(error.code, RPC_CODE.methodNotFound);
  assert.equal(error.message, "Method not found: test/nope");
  assert.deepEqual(
    h.log.filter((item) => item.level === "warn").map((item) => item.fields),
    [{ method: "test/nope" }],
  );
});

test("invalid params are -32602 with paths and reasons but no values", async () => {
  const h = harness();
  h.start();
  const schema = z.strictObject({ input: z.strictObject({ blocks: z.array(z.strictObject({ text: z.string() })) }) });
  h.hub.register("test/deep", (raw) => {
    const parsed = schema.safeParse(raw);
    return parsed.success ? { ok: true, run: () => null } : { ok: false, issues: toParamIssues(parsed.error) };
  });
  const client = await handshake(h);
  const error = rpcError(() =>
    client.request("test/deep", { input: { blocks: [{ text: 12345678 }] }, extra: "sk-secret" }),
  );
  assert.equal(error.code, RPC_CODE.invalidParams);
  assert.equal(error.message, "Invalid params");
  assert.deepEqual(
    error.data?.issues?.map((issue) => issue.path),
    ["input.blocks.0.text", ""],
  );
  const text = JSON.stringify(error.data);
  assert.ok(!text.includes("12345678") && !text.includes("sk-secret"), text);
});

test("a synchronous handler's result comes back without a promise; an async one is awaited", async () => {
  const h = harness();
  h.start();
  h.hub.register(
    "test/sync",
    echo(({ text }) => ({ text })),
  );
  h.hub.register(
    "test/async",
    echo(async ({ text }) => ({ text })),
  );
  const client = await handshake(h);
  assert.deepEqual(client.request("test/sync", { text: "a" }), { text: "a" });
  const pending = client.request("test/async", { text: "b" });
  assert.ok(pending instanceof Promise);
  assert.deepEqual(await pending, { text: "b" });
});

test("a SokamiError becomes -32000 with code and details, redacted, and is not logged", async () => {
  const h = harness();
  h.start();
  h.hub.register(
    "test/fail",
    echo(() => {
      throw new SokamiError("session.not_found", "no session for Bearer sk-abcdefghijklmnop1234", {
        details: { sessionId: "ses_1", apiKey: "sk-abcdefghijklmnop1234" },
      });
    }),
  );
  const client = await handshake(h);
  const error = rpcError(() => client.request("test/fail", { text: "a" }));
  assert.equal(error.code, RPC_CODE.application);
  assert.equal(error.data?.code, "session.not_found");
  assert.equal(error.data?.details?.sessionId, "ses_1");
  assert.ok(!JSON.stringify([error.message, error.data]).includes("sk-abcdefghijklmnop1234"));
  assert.deepEqual(
    h.log.filter((item) => item.level !== "info"),
    [],
  );
});

test("details that are not plain JSON never turn a business error into something else", async () => {
  const h = harness();
  h.start();
  h.hub.register(
    "test/nan",
    echo(() => {
      // Both type-check as JSON but are not: a number that is not finite, and a key left undefined by a plugin.
      const details = { elapsedMs: Number.NaN, limit: Number.POSITIVE_INFINITY, kept: "yes" };
      Object.assign(details, { missing: undefined });
      throw new SokamiError("models.request_failed", "request failed", { details });
    }),
  );
  h.hub.register(
    "test/passthrough",
    echo(() => {
      throw new RpcError(RPC_CODE.application, "nope", { code: "x.y", details: { ratio: Number.NaN } });
    }),
  );
  const client = await handshake(h);
  const error = rpcError(() => client.request("test/nan", { text: "a" }));
  assert.equal(error.code, RPC_CODE.application);
  assert.equal(error.data?.code, "models.request_failed");
  assert.deepEqual(error.data?.details, { elapsedMs: null, limit: null, kept: "yes" });
  const passed = rpcError(() => client.request("test/passthrough", { text: "a" }));
  assert.equal(passed.data?.code, "x.y");
  assert.deepEqual(passed.data?.details, { ratio: null });
});

test("details that cannot be serialized are dropped with a warn; the error keeps its code", async () => {
  const h = harness();
  h.start();
  h.hub.register(
    "test/unserializable",
    echo(() => {
      const details = {};
      Object.assign(details, {
        broken: {
          toJSON() {
            throw new Error("no");
          },
        },
      });
      throw new SokamiError("tools.failed", "tool failed", { details });
    }),
  );
  const client = await handshake(h);
  const error = rpcError(() => client.request("test/unserializable", { text: "a" }));
  assert.equal(error.code, RPC_CODE.application);
  assert.deepEqual(error.data, { code: "tools.failed" });
  assert.deepEqual(
    h.log.filter((item) => item.level !== "info"),
    [
      {
        level: "warn",
        message: "rpc error details dropped",
        fields: { method: "test/unserializable", code: "tools.failed" },
      },
    ],
  );
});

test("an RpcError thrown by a handler passes through", async () => {
  const h = harness();
  h.start();
  const issues = [{ path: "afterSeq", message: "greater than the session's seq" }];
  h.hub.register(
    "test/fail",
    echo(async () => {
      throw new RpcError(RPC_CODE.invalidParams, "Invalid params", { issues });
    }),
  );
  const client = await handshake(h);
  const error = await rejection(client.request("test/fail", { text: "a" }));
  assert.equal(error.code, RPC_CODE.invalidParams);
  assert.deepEqual(error.data, { issues });
});

test("an AbortError after cancellation becomes protocol.request_cancelled", async () => {
  const h = harness();
  h.start();
  h.hub.register(
    "test/wait",
    echo(
      (_params, call) =>
        new Promise((_resolve, reject) => {
          call.signal.addEventListener("abort", () => reject(call.signal.reason));
        }),
    ),
  );
  const client = await handshake(h);
  const cancel = new AbortController();
  const pending = client.request("test/wait", { text: "a" }, cancel.signal);
  cancel.abort();
  const error = await rejection(pending);
  assert.equal(error.data?.code, "protocol.request_cancelled");
  assert.deepEqual(
    h.log.filter((item) => item.level === "error"),
    [],
  );
});

test("any other exception is a fixed -32603 without its text, and is logged", async () => {
  const h = harness();
  h.start();
  const boom = new TypeError("cannot read C:\\Users\\someone\\secret.db");
  h.hub.register(
    "test/fail",
    echo(() => {
      throw boom;
    }),
  );
  // An AbortError without a cancelled request is an ordinary failure.
  h.hub.register(
    "test/abort",
    echo(async () => {
      throw new DOMException("aborted elsewhere", "AbortError");
    }),
  );
  const client = await handshake(h);
  const error = rpcError(() => client.request("test/fail", { text: "a" }));
  assert.equal(error.code, RPC_CODE.internalError);
  assert.equal(error.message, "Internal error");
  assert.equal(error.data, undefined);
  assert.equal((await rejection(client.request("test/abort", { text: "a" }))).code, RPC_CODE.internalError);
  const logged = h.log.filter((item) => item.level === "error");
  assert.deepEqual(
    logged.map((item) => item.message),
    ["rpc handler failed", "rpc handler failed"],
  );
  assert.deepEqual(logged[0]?.fields, { method: "test/fail", error: boom });
});

test("once closing is aborted every request gets protocol.shutting_down; running ones finish", async () => {
  const h = harness();
  h.start();
  const gate = Promise.withResolvers<string>();
  h.hub.register(
    "test/slow",
    echo(() => gate.promise),
  );
  const client = await handshake(h);
  const running = client.request("test/slow", { text: "a" });
  h.closing.abort();
  assert.equal(rpcError(() => client.request("test/slow", { text: "b" })).data?.code, "protocol.shutting_down");
  assert.equal(rpcError(() => h.connect().request("initialize", HELLO)).data?.code, "protocol.shutting_down");
  gate.resolve("done");
  assert.equal(await running, "done");
});

test("registering a taken name throws; the returned function removes the method", async () => {
  const h = harness();
  h.start();
  const off = h.hub.register(
    "test/echo",
    echo(({ text }) => text),
  );
  assert.throws(
    () =>
      h.hub.register(
        "test/echo",
        echo(() => null),
      ),
    /RPC method "test\/echo" is already registered/,
  );
  assert.throws(
    () =>
      h.hub.register(
        "initialize",
        echo(() => null),
      ),
    /already registered/,
  );
  const client = await handshake(h);
  assert.equal(client.request("test/echo", { text: "a" }), "a");
  off();
  assert.equal(rpcError(() => client.request("test/echo", { text: "a" })).code, RPC_CODE.methodNotFound);
});

test("notify reaches only connections that completed the handshake, in connection order", async () => {
  const h = harness();
  h.start();
  const first = await handshake(h);
  const silent = h.connect();
  const second = await handshake(h);
  h.hub.notify("test/changed", { n: 1 });
  assert.deepEqual(first.sent, [{ method: "test/changed", params: { n: 1 } }]);
  assert.deepEqual(second.sent, first.sent);
  assert.deepEqual(silent.sent, []);
  assert.deepEqual(h.order, [first.id, second.id]);
});

test("topics: subscribe, notifyTopic, unsubscribe, clearTopic", async () => {
  const h = harness();
  h.start();
  const a = await handshake(h);
  const b = await handshake(h);
  const silent = h.connect();
  assert.equal(h.hub.subscribe(a.id, "session:1"), true);
  assert.equal(h.hub.subscribe(a.id, "session:1"), false);
  assert.equal(h.hub.subscribe(b.id, "session:1"), true);
  assert.equal(h.hub.subscribe(silent.id, "session:1"), false);
  h.hub.notifyTopic("session:1", "test/item", 1);
  h.hub.notifyTopic("session:2", "test/item", 2);
  assert.equal(h.hub.unsubscribe(b.id, "session:1"), true);
  assert.equal(h.hub.unsubscribe(b.id, "session:1"), false);
  h.hub.notifyTopic("session:1", "test/item", 3);
  h.hub.clearTopic("session:1");
  h.hub.notifyTopic("session:1", "test/item", 4);
  assert.deepEqual(
    a.sent.map((item) => item.params),
    [1, 3],
  );
  assert.deepEqual(
    b.sent.map((item) => item.params),
    [1],
  );
  assert.deepEqual(silent.sent, []);
});

test("only tracked messages advance a cursor and a fresh subscription starts at zero", async () => {
  const h = harness();
  h.start();
  const a = await handshake(h);
  const b = await handshake(h);
  const topic = "session:1";
  const methods = new Set(["item/delta"]);
  h.hub.subscribe(a.id, topic);
  h.hub.subscribe(b.id, topic);
  assert.equal(h.hub.trackTopic(a.id, topic, methods), 0);
  h.hub.notifyTopic(topic, "item/delta", { a: 1 });
  h.hub.notifyTopic(topic, "session/stats", { b: 2 });
  assert.equal(h.hub.trackTopic(a.id, topic, methods), 1);
  assert.equal(h.hub.trackTopic(b.id, topic, methods), 0);
  h.hub.notifyTopic(topic, "item/delta", { a: 3 });
  assert.deepEqual(
    a.sent.map((m) => m.params),
    [{ a: 1, subscriptionCursor: 1 }, { b: 2 }, { a: 3, subscriptionCursor: 2 }],
  );
  assert.deepEqual(
    b.sent.map((m) => m.params),
    [{ a: 1 }, { b: 2 }, { a: 3, subscriptionCursor: 1 }],
  );
  h.hub.unsubscribe(a.id, topic);
  h.hub.subscribe(a.id, topic);
  assert.equal(h.hub.trackTopic(a.id, topic, methods), 0);
  h.hub.clearTopic(topic);
  h.hub.subscribe(b.id, topic);
  assert.equal(h.hub.trackTopic(b.id, topic, methods), 0);
});

test("when a connection ends its requests are aborted and its subscriptions dropped", async () => {
  const h = harness();
  h.start();
  let signal: AbortSignal | undefined;
  h.hub.register(
    "test/wait",
    echo((_params, call) => {
      signal = call.signal;
      return new Promise(() => {});
    }),
  );
  const client = await handshake(h);
  h.hub.subscribe(client.id, "session:1");
  void client.request("test/wait", { text: "a" });
  await client.end();
  assert.equal(signal?.aborted, true);
  assert.equal(h.hub.subscribe(client.id, "session:2"), false);
  h.hub.notifyTopic("session:1", "test/item", 1);
  h.hub.notify("test/changed", 1);
  assert.deepEqual(client.sent, []);
  assert.equal(h.log.at(-1)?.message, "client disconnected");
});

test("other notifications from the GUI are ignored with a warn that carries only the method", () => {
  const h = harness();
  const client = h.connect();
  client.notify("test/poke");
  assert.deepEqual(h.log, [
    { level: "warn", message: "unexpected notification", fields: { connection: client.id, method: "test/poke" } },
  ]);
});

test("closeAll closes every connection", async () => {
  const h = harness();
  const a = h.connect();
  const b = h.connect();
  await h.hub.closeAll();
  assert.deepEqual([a.closeCalls, b.closeCalls], [1, 1]);
});

declare module "@sokami/contracts" {
  interface Notifications {
    "rpc-test/changed": { n: number };
  }
}

test("the plugin: queued transports are served, registrations follow their owner, unload closes connections", async (t) => {
  const listeners = new Set<(transport: Transport) => void>();
  const [hostEnd, guiEnd] = memoryTransportPair();
  const link: RpcLink = {
    appVersion: "0.1.0",
    onClient(listener) {
      listeners.add(listener);
      listener(hostEnd);
      return () => void listeners.delete(listener);
    },
    started: Promise.resolve(["platform", "rpc"]),
    closing: new AbortController().signal,
  };
  const ctx = new Context();
  const fiber = ctx.plugin(rpc, link);
  await fiber;

  const received: unknown[] = [];
  const gui = createConnection(guiEnd, { onNotification: (_method, params) => void received.push(params) });
  // Open ports keep the process alive, so close both ends even when an assertion below fails.
  t.after(async () => {
    await fiber.dispose();
    gui.close();
  });
  const hello = await gui.request("initialize", HELLO);
  assert.deepEqual(hello, {
    protocolVersion: PROTOCOL_VERSION,
    host: { version: "0.1.0" },
    plugins: ["platform", "rpc"],
  });

  // A plugin that registers the one typed name it can reach: taken, so its apply fails.
  const duplicate = ctx.plugin({
    name: "duplicate",
    inject: ["rpc"],
    apply(inner: Context) {
      inner.rpc.method("initialize", {
        params: z.strictObject({
          protocolVersion: z.number(),
          client: z.strictObject({ name: z.string(), version: z.string() }),
        }),
        handler: () => ({ protocolVersion: 1, host: { version: "x" }, plugins: [] }),
      });
    },
  });
  await assert.rejects(Promise.resolve(duplicate), /RPC method "initialize" is already registered/);

  const user = ctx.plugin({
    name: "user",
    inject: ["rpc"],
    apply(inner: Context) {
      inner.rpc.notify("rpc-test/changed", { n: 1 });
    },
  });
  await user;
  await until(() => received.length > 0);
  assert.deepEqual(received, [{ n: 1 }]);

  await fiber.dispose();
  await gui.closed;
  assert.equal(listeners.size, 0);
});

test("remote connections are fail-closed by default and ext/* cannot set allowRemote", async () => {
  const h = harness();
  h.start();
  h.hub.register(
    "test/localOnly",
    echo(({ text }) => ({ text })),
  );
  h.hub.register(
    "test/remoteOk",
    echo(({ text }) => ({ text })),
    { allowRemote: true },
  );
  assert.throws(
    () =>
      h.hub.register(
        "ext/demo/secret",
        echo(({ text }) => ({ text })),
        { allowRemote: true },
      ),
    /External RPC method "ext\/demo\/secret" cannot set allowRemote: true/,
  );

  let remoteHandler: ((method: string, params: unknown, signal: AbortSignal) => unknown) | undefined;
  const closed = Promise.withResolvers<void>();
  h.hub.attach((options) => {
    remoteHandler = options.onRequest;
    return {
      request: () => Promise.reject(new Error("unused")),
      notify: () => {},
      close: () => closed.resolve(),
      closed: closed.promise,
    };
  }, "remote");
  assert.ok(remoteHandler !== undefined);
  const sig = new AbortController().signal;
  await remoteHandler("initialize", { protocolVersion: PROTOCOL_VERSION, client: { name: "r", version: "1" } }, sig);

  assert.deepEqual(remoteHandler("test/remoteOk", { text: "hi" }, sig), { text: "hi" });
  const denied = rpcError(() => remoteHandler?.("test/localOnly", { bad: 1 }, sig));
  assert.equal(denied.code, RPC_CODE.application);
  assert.equal(denied.data?.code, "protocol.forbidden");
  await h.hub.closeAll();
});

test("F-P1-05: remote connections enforce per-connection concurrency limit without starving local desktop clients", async () => {
  const closing = new AbortController();
  const gate = Promise.withResolvers<void>();
  const slowEntry: MethodEntry = (params) => {
    const parsed = z.strictObject({ id: z.number() }).safeParse(params);
    if (!parsed.success) return { ok: false, issues: toParamIssues(parsed.error) };
    return {
      ok: true,
      run: async () => {
        await gate.promise;
        return { id: parsed.data.id };
      },
    };
  };
  const hub = new RpcHub({
    appVersion: "0.1.0",
    started: Promise.resolve(["platform", "rpc"]),
    closing: closing.signal,
    maxRemoteInFlight: 2,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  hub.register("test/slow", slowEntry, { allowRemote: true });

  const attachPeer = (origin: "local" | "remote") => {
    let onRequest: ConnectionOptions["onRequest"];
    const closed = Promise.withResolvers<void>();
    hub.attach((opts) => {
      onRequest = opts.onRequest;
      return {
        request: () => Promise.reject(new Error("unused")),
        notify: () => {},
        close: () => closed.resolve(),
        closed: closed.promise,
      };
    }, origin);
    return (method: string, params: unknown) => onRequest?.(method, params, new AbortController().signal);
  };

  const remoteReq = attachPeer("remote");
  const localReq = attachPeer("local");
  await remoteReq("initialize", HELLO);
  await localReq("initialize", HELLO);

  const p1 = Promise.resolve(remoteReq("test/slow", { id: 1 }));
  const p2 = Promise.resolve(remoteReq("test/slow", { id: 2 }));
  const overloaded = rpcError(() => remoteReq("test/slow", { id: 3 }));
  assert.equal(overloaded.code, RPC_CODE.application);
  assert.equal(overloaded.data?.code, "protocol.overloaded");

  // Local desktop clients remain completely unaffected while the remote connection is saturated.
  const local1 = Promise.resolve(localReq("test/slow", { id: 10 }));
  const local2 = Promise.resolve(localReq("test/slow", { id: 11 }));
  const local3 = Promise.resolve(localReq("test/slow", { id: 12 }));

  gate.resolve();
  assert.deepEqual(await Promise.all([p1, p2, local1, local2, local3]), [
    { id: 1 },
    { id: 2 },
    { id: 10 },
    { id: 11 },
    { id: 12 },
  ]);
  await hub.closeAll();
});
