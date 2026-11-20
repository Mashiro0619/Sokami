// Tests for the desktop plugin `connection`: client.ts and service.ts against a fake bridge and an in-memory Host.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { PROTOCOL_VERSION } from "@sokami/contracts";
import { businessCode, type Connection, RPC_CODE, RpcError, type Transport } from "@sokami/rpc";
import { createConnection } from "@sokami/rpc/node";
import { memoryTransportPair } from "@sokami/rpc/testing";
import { createClient, type HostClient } from "./client.ts";
// Type only: index.ts loads vscode-jsonrpc/browser, which does not run in Node. It also declares ctx.host.
import type { ConnectionState, HostStatus } from "./index.ts";
import { HostService } from "./service.ts";

declare module "@sokami/contracts" {
  interface Methods {
    "conn-test/echo": { params: { text: string }; result: { text: string } };
  }
  interface Notifications {
    "conn-test/changed": { n: number };
  }
}

interface LogEntry {
  level: "debug" | "info" | "warn" | "error";
  message: string;
  fields: object | undefined;
}

type Handler = (method: string, params: unknown, signal: AbortSignal) => unknown;

interface Harness {
  client: HostClient;
  log: LogEntry[];
  /** How often the client asked for a port. */
  connectCalls: number;
  restartCalls: number;
  /** Reports a Host status change, as the main process would. */
  report(status: HostStatus): void;
  statusListeners: number;
  transportListeners: number;
  /** The Host's end of every connection, in the order the ports were delivered. */
  hosts: Connection[];
  /** What each Host end received as requests. */
  received: { method: string; params: unknown }[];
  /** Replaces the Host's request handler. */
  handle(handler: Handler): void;
  /** Delivers a port by hand; returns what the client's listener answered. */
  deliver(): boolean;
  /** Snapshots of the connection state, one per change. */
  states: ConnectionState[];
  close(): Promise<void>;
}

/** Answers the handshake and echoes the params of everything else. */
const echo: Handler = (method, params) => (method === "initialize" ? HELLO_RESULT : params);

const HELLO_RESULT = { protocolVersion: PROTOCOL_VERSION, host: { version: "0.1.0" }, plugins: ["platform", "rpc"] };

function boot(initial: HostStatus | Promise<HostStatus>, options: { autoDeliver?: boolean } = {}): Harness {
  const log: LogEntry[] = [];
  const record =
    (level: LogEntry["level"]) =>
    (message: string, fields?: object): void =>
      void log.push({ level, message, fields });
  const statusListeners = new Set<(status: HostStatus) => void>();
  const transportListeners = new Set<(transport: Transport) => boolean>();
  let handler: Handler = (method) => {
    if (method === "initialize") return HELLO_RESULT;
    throw new RpcError(RPC_CODE.methodNotFound, `Method not found: ${method}`);
  };
  const harness: Harness = {
    client: undefined as never,
    log,
    connectCalls: 0,
    restartCalls: 0,
    report(status) {
      for (const listener of [...statusListeners]) listener(status);
    },
    get statusListeners() {
      return statusListeners.size;
    },
    get transportListeners() {
      return transportListeners.size;
    },
    hosts: [],
    received: [],
    handle(next) {
      handler = next;
    },
    deliver() {
      const [hostEnd, guiEnd] = memoryTransportPair();
      const host = createConnection(hostEnd, {
        onRequest: (method, params, signal) => {
          harness.received.push({ method, params });
          return handler(method, params, signal);
        },
      });
      let accepted = false;
      for (const listener of [...transportListeners]) accepted = listener(guiEnd) || accepted;
      if (accepted) {
        harness.hosts.push(host);
      } else {
        host.close();
        guiEnd.close();
      }
      return accepted;
    },
    states: [],
    async close() {
      await harness.client.dispose();
      for (const host of harness.hosts) host.close();
    },
  };
  harness.client = createClient({
    appVersion: "0.1.0",
    bridge: {
      connect() {
        harness.connectCalls += 1;
        if (options.autoDeliver !== false) queueMicrotask(() => harness.deliver());
      },
      status: () => Promise.resolve(initial),
      onStatus(listener) {
        statusListeners.add(listener);
        return () => void statusListeners.delete(listener);
      },
      restart() {
        harness.restartCalls += 1;
        return Promise.resolve();
      },
    },
    onTransport(listener) {
      transportListeners.add(listener);
      return () => void transportListeners.delete(listener);
    },
    createConnection,
    logger: { debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error") },
  });
  harness.client.connection.subscribe(() => harness.states.push(harness.client.connection.getSnapshot()));
  return harness;
}

async function connected(): Promise<Harness> {
  const h = boot({ state: "running" });
  await h.client.ready;
  return h;
}

function tick(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !done(); i += 1) await tick(5);
  assert.ok(done(), "condition was not reached in time");
}

async function rejection(promise: Promise<unknown>): Promise<RpcError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof RpcError, String(error));
    return error;
  }
  return assert.fail("expected an RpcError");
}

function errors(h: Harness): LogEntry[] {
  return h.log.filter((entry) => entry.level === "error");
}

test("startup: a running Host is connected once and the handshake carries version and client", async () => {
  const h = await connected();
  assert.equal(h.connectCalls, 1);
  assert.deepEqual(h.received, [
    {
      method: "initialize",
      params: { protocolVersion: PROTOCOL_VERSION, client: { name: "sokami-desktop", version: "0.1.0" } },
    },
  ]);
  assert.deepEqual(h.client.connection.getSnapshot(), { state: "connected" });
  assert.deepEqual(h.client.plugins, ["platform", "rpc"]);
  assert.ok(Object.isFrozen(h.client.plugins));
  assert.deepEqual(h.log.at(-1), {
    level: "info",
    message: "host connected",
    fields: { hostVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION, plugins: 2 },
  });
  await h.close();
});

test("startup: a starting Host is not connected until it is reported running", async () => {
  const h = boot({ state: "starting" });
  await tick(10);
  assert.equal(h.connectCalls, 0);
  h.report({ state: "running" });
  await h.client.ready;
  assert.equal(h.connectCalls, 1);
  await h.close();
});

test("startup: a report that arrives before status() settles wins over its result", async () => {
  const status = Promise.withResolvers<HostStatus>();
  const h = boot(status.promise);
  h.report({ state: "running" });
  assert.equal(h.connectCalls, 1);
  status.resolve({ state: "exited", code: 1 });
  await h.client.ready;
  assert.deepEqual(h.client.connection.getSnapshot(), { state: "connected" });
  await h.close();
});

test("startup fails with the Host's error when initialize is refused, and everything is released", async () => {
  const h = boot({ state: "running" });
  h.handle(() => {
    throw new RpcError(RPC_CODE.application, "Protocol version mismatch", {
      code: "protocol.version_mismatch",
      details: { hostProtocolVersion: 2, clientProtocolVersion: 1 },
    });
  });
  const error = await rejection(h.client.ready);
  assert.equal(error.code, RPC_CODE.application);
  assert.equal(error.message, "Protocol version mismatch");
  assert.deepEqual(error.data, {
    code: "protocol.version_mismatch",
    details: { hostProtocolVersion: 2, clientProtocolVersion: 1 },
  });
  assert.equal(h.statusListeners, 0);
  assert.equal(h.transportListeners, 0);
  await h.hosts[0]?.closed;
  h.report({ state: "running" });
  assert.equal(h.connectCalls, 1);
});

test("startup fails with protocol.connection_closed when the Host has exited or exits first", async () => {
  const already = boot({ state: "exited", code: 1 });
  assert.equal(businessCode(await rejection(already.client.ready)), "protocol.connection_closed");
  assert.equal(already.connectCalls, 0);
  assert.equal(already.statusListeners + already.transportListeners, 0);

  const during = boot({ state: "running" });
  during.handle(() => new Promise(() => {}));
  await until(() => during.received.length === 1);
  during.report({ state: "exited", code: 1 });
  assert.equal(businessCode(await rejection(during.client.ready)), "protocol.connection_closed");
  await during.hosts[0]?.closed;
  assert.equal(during.statusListeners + during.transportListeners, 0);
});

test("startup fails with protocol.connection_closed when the connection ends before the handshake", async () => {
  const h = boot({ state: "running" });
  h.handle(() => new Promise(() => {}));
  await until(() => h.received.length === 1);
  h.hosts[0]?.close();
  const error = await rejection(h.client.ready);
  assert.equal(error.code, RPC_CODE.application);
  assert.equal(businessCode(error), "protocol.connection_closed");
  assert.equal(h.statusListeners + h.transportListeners, 0);
});

test("startup fails with the bridge's own error when status() is rejected", async () => {
  const boom = new Error("ipc rejected");
  const h = boot(Promise.reject(boom));
  await assert.rejects(h.client.ready, (error) => error === boom);
  assert.equal(h.statusListeners + h.transportListeners, 0);
});

test("disconnect: pending requests fail, later ones are not sent, and the snapshot is already disconnected", async () => {
  const h = await connected();
  h.handle(() => new Promise(() => {}));
  let seenAtRejection: ConnectionState | undefined;
  const pending = h.client.request("conn-test/echo", { text: "a" }).catch((error: unknown) => {
    seenAtRejection = h.client.connection.getSnapshot();
    throw error;
  });
  await until(() => h.received.length === 2);
  const failure = { kind: "assembly" as const, message: "host assembly failed" };
  h.report({ state: "exited", code: 3, failure });
  assert.equal(businessCode(await rejection(pending)), "protocol.connection_closed");
  assert.deepEqual(seenAtRejection, { state: "disconnected", reason: { kind: "host_exited", code: 3, failure } });
  assert.equal(
    businessCode(await rejection(h.client.request("conn-test/echo", { text: "b" }))),
    "protocol.connection_closed",
  );
  await h.hosts[0]?.closed;
  assert.equal(h.received.length, 2);
  assert.deepEqual(h.log.at(-1), {
    level: "warn",
    message: "host exited",
    fields: { code: 3, failureKind: "assembly", failureMessage: "host assembly failed" },
  });
  await h.close();
});

test("a connection that ends while the Host keeps running is connection_closed; a later exit replaces the reason", async () => {
  const h = await connected();
  h.hosts[0]?.close();
  await until(() => h.states.length === 1);
  assert.deepEqual(h.states[0], { state: "disconnected", reason: { kind: "connection_closed" } });
  assert.deepEqual(
    errors(h).map((entry) => entry.message),
    ["host connection closed"],
  );
  // The Host status did not change, so nothing triggers a reconnect.
  assert.equal(h.connectCalls, 1);
  h.report({ state: "exited", code: null });
  assert.deepEqual(h.states[1], { state: "disconnected", reason: { kind: "host_exited", code: null } });
  // Two disconnected snapshots in a row are two objects and two notifications.
  h.report({ state: "exited", code: 1 });
  assert.equal(h.states.length, 3);
  await h.close();
});

test("reconnect: disconnected, reconnecting, connected; listeners and plugins carry over to the new connection", async () => {
  const h = await connected();
  h.handle(echo);
  const payloads: unknown[] = [];
  h.client.onNotification("conn-test/changed", (payload) => payloads.push(payload), "sessions");
  const loads: string[] = [];
  h.client.onConnected(async () => {
    loads.push(`plugins:${h.client.plugins.join(",")}:${h.client.connection.getSnapshot().state}`);
    const result = await h.client.request("conn-test/echo", { text: "again" });
    loads.push(JSON.stringify(result));
  }, "sessions");
  assert.deepEqual(loads, ["plugins:platform,rpc:connected"]);
  await until(() => loads.length === 2);

  h.report({ state: "exited", code: 0 });
  assert.deepEqual(h.client.plugins, ["platform", "rpc"]);
  await h.client.restart();
  assert.equal(h.restartCalls, 1);
  h.report({ state: "starting" });
  assert.equal(h.connectCalls, 1);
  // Already reconnecting while the new process is still coming up, before any port is asked for.
  assert.equal(h.client.connection.getSnapshot().state, "reconnecting");
  h.handle((method, params) =>
    method === "initialize" ? { ...HELLO_RESULT, plugins: ["platform", "rpc", "logger"] } : params,
  );
  h.report({ state: "running" });
  assert.equal(h.connectCalls, 2);
  await until(() => loads.length === 4);
  assert.deepEqual(
    h.states.map((state) => state.state),
    ["disconnected", "reconnecting", "connected"],
  );
  assert.deepEqual(loads.slice(2), ["plugins:platform,rpc,logger:connected", '{"text":"again"}']);
  assert.deepEqual(h.received.at(-1), { method: "conn-test/echo", params: { text: "again" } });

  h.hosts[1]?.notify("conn-test/changed", { n: 7 });
  await until(() => payloads.length === 1);
  assert.deepEqual(payloads, [{ n: 7 }]);
  await h.close();
});

test("reconnect: a refused handshake stops at handshake_failed until the Host is reported running again", async () => {
  const h = await connected();
  h.report({ state: "exited", code: 0 });
  h.handle(() => {
    throw new RpcError(RPC_CODE.application, "Host is shutting down", { code: "protocol.shutting_down" });
  });
  h.report({ state: "running" });
  await until(() => h.states.length === 3);
  assert.deepEqual(h.states[2], {
    state: "disconnected",
    reason: { kind: "handshake_failed", code: "protocol.shutting_down", message: "Host is shutting down" },
  });
  assert.deepEqual(errors(h).at(-1), {
    level: "error",
    message: "host handshake failed",
    fields: { code: "protocol.shutting_down", message: "Host is shutting down" },
  });
  await h.hosts[1]?.closed;
  await tick(10);
  assert.equal(h.connectCalls, 2);
  await h.close();
});

test("reconnect: an exit during the handshake is host_exited, and a port nobody waits for is refused", async () => {
  const h = boot({ state: "running" }, { autoDeliver: false });
  assert.equal(h.deliver(), false);
  await until(() => h.connectCalls === 1);
  assert.equal(h.deliver(), true);
  await h.client.ready;

  h.report({ state: "exited", code: 0 });
  h.handle(() => new Promise(() => {}));
  h.report({ state: "running" });
  assert.equal(h.deliver(), true);
  await until(() => h.received.length === 2);
  h.report({ state: "exited", code: 9 });
  await h.hosts[1]?.closed;
  await tick(10);
  assert.deepEqual(h.client.connection.getSnapshot(), {
    state: "disconnected",
    reason: { kind: "host_exited", code: 9 },
  });
  assert.deepEqual(errors(h), []);

  // The Host exited between connect() and the arrival of the port.
  h.report({ state: "running" });
  h.report({ state: "exited", code: 1 });
  assert.equal(h.deliver(), false);
  await h.close();
});

test("notifications: in arrival order, before the response they precede, isolated from a throwing listener", async () => {
  const h = await connected();
  const seen: string[] = [];
  const boom = new Error("listener boom");
  h.client.onNotification(
    "conn-test/changed",
    () => {
      throw boom;
    },
    "broken",
  );
  const off = h.client.onNotification("conn-test/changed", (payload) => seen.push(`a:${JSON.stringify(payload)}`), "a");
  h.client.onNotification("conn-test/changed", (payload) => seen.push(`b:${JSON.stringify(payload)}`), "b");
  h.handle((_method, params) => {
    const host = h.hosts[0];
    for (let n = 1; n <= 3; n += 1) host?.notify("conn-test/changed", { n });
    host?.notify("conn-test/unheard", {});
    return params;
  });
  await h.client.request("conn-test/echo", { text: "x" });
  // The listeners ran before the request settled.
  assert.deepEqual(seen, ['a:{"n":1}', 'b:{"n":1}', 'a:{"n":2}', 'b:{"n":2}', 'a:{"n":3}', 'b:{"n":3}']);
  assert.deepEqual(errors(h)[0], {
    level: "error",
    message: "notification listener failed",
    fields: { notification: "conn-test/changed", plugin: "broken", error: boom },
  });
  assert.equal(errors(h).length, 3);

  off();
  off();
  seen.length = 0;
  h.handle((_method, params) => {
    h.hosts[0]?.notify("conn-test/changed", { n: 4 });
    return params;
  });
  await h.client.request("conn-test/echo", { text: "y" });
  assert.deepEqual(seen, ['b:{"n":4}']);
  await h.close();
});

test("onConnected: called at once when connected; a connection_closed rejection is not logged, others are", async () => {
  const h = await connected();
  let calls = 0;
  h.client.onConnected(() => {
    calls += 1;
  }, "plain");
  assert.equal(calls, 1);
  const boom = new Error("load failed");
  h.client.onConnected(() => Promise.reject(boom), "models");
  h.client.onConnected(() => {
    throw boom;
  }, "projects");
  h.client.onConnected(
    () =>
      Promise.reject(new RpcError(RPC_CODE.application, "Connection closed", { code: "protocol.connection_closed" })),
    "sessions",
  );
  await tick(10);
  assert.deepEqual(
    errors(h).map((entry) => [entry.message, entry.fields]),
    [
      ["connected listener failed", { plugin: "projects", error: boom }],
      ["connected listener failed", { plugin: "models", error: boom }],
    ],
  );

  // Not connected: nothing is called until the next handshake.
  h.report({ state: "exited", code: 0 });
  let late = 0;
  const off = h.client.onConnected(() => {
    late += 1;
  }, "late");
  assert.equal(late, 0);
  off();
  h.report({ state: "running" });
  await until(() => calls === 2);
  assert.equal(late, 0);
  await h.close();
});

test("request: an already aborted signal fails locally; aborting while waiting reaches the Host", async () => {
  const h = await connected();
  const aborted = AbortSignal.abort();
  assert.equal(
    businessCode(await rejection(h.client.request("conn-test/echo", { text: "a" }, { signal: aborted }))),
    "protocol.request_cancelled",
  );
  assert.equal(h.received.length, 1);

  let cancelledAtHost = false;
  h.handle(
    (_method, params, signal) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          cancelledAtHost = true;
          resolve(params);
        });
      }),
  );
  const controller = new AbortController();
  const pending = h.client.request("conn-test/echo", { text: "b" }, { signal: controller.signal });
  await until(() => h.received.length === 2);
  controller.abort();
  // The method ignored the cancellation, so the request still settles with its result.
  assert.deepEqual(await pending, { text: "b" });
  assert.equal(cancelledAtHost, true);

  // Not connected beats an aborted signal.
  h.report({ state: "exited", code: 0 });
  assert.equal(
    businessCode(await rejection(h.client.request("conn-test/echo", { text: "c" }, { signal: aborted }))),
    "protocol.connection_closed",
  );
  await h.close();
});

test("dispose removes both listeners and waits for the connection to end", async () => {
  const h = await connected();
  await h.client.dispose();
  assert.equal(h.statusListeners + h.transportListeners, 0);
  await h.hosts[0]?.closed;
  await h.client.dispose();

  const starting = boot({ state: "starting" });
  await starting.client.dispose();
  assert.equal(businessCode(await rejection(starting.client.ready)), "protocol.connection_closed");
});

test("the service: typed calls reach the client, and registrations follow the calling plugin", async () => {
  const h = await connected();
  h.handle(echo);
  const ctx = new Context();
  const provider = ctx.plugin({
    name: "connection",
    apply(inner: Context) {
      new HostService(inner, h.client);
    },
  });
  await provider;

  const payloads: number[] = [];
  let connectedCalls = 0;
  let echoed: Promise<{ text: string }> | undefined;
  let plugins: readonly string[] = [];
  const user = ctx.plugin({
    name: "sessions",
    inject: ["host"],
    apply(inner: Context) {
      inner.host.onNotification("conn-test/changed", (payload) => {
        if (payload.n === 2) throw new Error("bad payload");
        payloads.push(payload.n);
      });
      inner.host.onConnected(() => {
        connectedCalls += 1;
      });
      echoed = inner.host.request("conn-test/echo", { text: "hi" });
      plugins = inner.host.plugins;
      assert.deepEqual(inner.host.connection.getSnapshot(), { state: "connected" });
    },
  });
  await user;
  assert.equal(connectedCalls, 1);
  assert.deepEqual(await echoed, { text: "hi" });
  assert.deepEqual(plugins, ["platform", "rpc"]);

  h.hosts[0]?.notify("conn-test/changed", { n: 1 });
  h.hosts[0]?.notify("conn-test/changed", { n: 2 });
  await until(() => errors(h).length === 1);
  assert.deepEqual(payloads, [1]);
  // The log names the plugin that registered the listener.
  assert.deepEqual(
    errors(h).map((entry) => (entry.fields as { plugin: string }).plugin),
    ["sessions"],
  );

  await user.dispose();
  h.hosts[0]?.notify("conn-test/changed", { n: 3 });
  h.report({ state: "exited", code: 0 });
  h.report({ state: "running" });
  await until(() => h.client.connection.getSnapshot().state === "connected");
  assert.deepEqual(payloads, [1]);
  assert.equal(connectedCalls, 1);

  ctx.get("host")?.restart();
  assert.equal(h.restartCalls, 1);
  await provider.dispose();
  await h.close();
});
