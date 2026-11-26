// Tests for the connection wrapper: ordering, error conversion, cancellation and connection end.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextLoop, setTimeout as sleep } from "node:timers/promises";
import { SokamiError } from "@sokami/contracts";
import type { Connection, ConnectionOptions } from "./index.ts";
import { createConnection, type PortLike, portTransport } from "./node.ts";
import { CONNECTION_CLOSED, isRpcError, REQUEST_CANCELLED, RPC_CODE, RpcError } from "./rpc-error.ts";
import { memoryTransportPair } from "./testing.ts";

function pair(serverOptions: ConnectionOptions, clientOptions: ConnectionOptions = {}): [Connection, Connection] {
  const [clientTransport, serverTransport] = memoryTransportPair();
  return [createConnection(clientTransport, clientOptions), createConnection(serverTransport, serverOptions)];
}

async function rejection(promise: Promise<unknown>): Promise<RpcError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof RpcError, `expected RpcError, got ${String(error)}`);
    return error;
  }
  throw new Error("expected the request to be rejected");
}

test("a request resolves with the handler's result and passes params through", async () => {
  const [client, server] = pair({ onRequest: (method, params) => ({ method, params }) });
  assert.deepEqual(await client.request("echo/run", { a: 1 }), { method: "echo/run", params: { a: 1 } });
  client.close();
  server.close();
});

test("notifications sent inside a handler arrive before its response, for sync and async handlers", async () => {
  const seen: string[] = [];
  const [client, server] = pair(
    {
      onRequest: (method) => {
        if (method === "sync") {
          server.notify("n/sync", {});
          return {};
        }
        return (async () => {
          server.notify("n/async", {});
          return {};
        })();
      },
    },
    { onNotification: (method) => void seen.push(method) },
  );
  await client.request("sync", {}).then(() => seen.push("response:sync"));
  await client.request("async", {}).then(() => seen.push("response:async"));
  assert.deepEqual(seen, ["n/sync", "response:sync", "n/async", "response:async"]);
  client.close();
  server.close();
});

test("a sync handler's response is written before notifications sent from the next event-loop turn", async () => {
  const seen: string[] = [];
  const [client, server] = pair(
    {
      onRequest: () => {
        setImmediate(() => server.notify("n/late", {}));
        return {};
      },
    },
    { onNotification: (method) => void seen.push(method) },
  );
  await client.request("sync", {}).then(() => seen.push("response"));
  await sleep(20);
  assert.deepEqual(seen, ["response", "n/late"]);
  client.close();
  server.close();
});

test("a thrown RpcError reaches the peer with its code, message and data", async () => {
  const issues = [{ path: "input.text", message: "Required" }];
  const [client, server] = pair({
    onRequest: () => {
      throw new RpcError(RPC_CODE.invalidParams, "Invalid params", { issues });
    },
  });
  const error = await rejection(client.request("x", {}));
  assert.equal(error.code, -32602);
  assert.equal(error.message, "Invalid params");
  assert.deepEqual(error.data, { issues });
  client.close();
  server.close();
});

test("a SokamiError becomes -32000 with its code and details, thrown or rejected", async () => {
  const [client, server] = pair({
    onRequest: (method) => {
      const error = new SokamiError("session.not_found", "Session not found", { details: { sessionId: "ses_x" } });
      if (method === "sync") {
        throw error;
      }
      return Promise.reject(error);
    },
  });
  for (const method of ["sync", "async"]) {
    const error = await rejection(client.request(method, {}));
    assert.equal(error.code, -32000);
    assert.equal(error.message, "Session not found");
    assert.deepEqual(error.data, { code: "session.not_found", details: { sessionId: "ses_x" } });
  }
  client.close();
  server.close();
});

test("any other exception becomes a fixed -32603 without the exception text", async () => {
  const [client, server] = pair({
    onRequest: (method) => {
      if (method === "sync") {
        throw new Error("secret detail sk-abcdefghijklmnopqrstuvwxyz");
      }
      return Promise.reject(new Error("async secret detail"));
    },
  });
  for (const method of ["sync", "async"]) {
    const error = await rejection(client.request(method, {}));
    assert.equal(error.code, -32603);
    assert.equal(error.message, "Internal error");
    assert.equal(error.data, undefined);
  }
  client.close();
  server.close();
});

test("a connection without onRequest answers every request with -32601", async () => {
  const [client, server] = pair({});
  const error = await rejection(client.request("no/such", {}));
  assert.equal(error.code, -32601);
  client.close();
  server.close();
});

test("aborting the signal aborts the handler's signal; the request settles with the peer's answer", async () => {
  const [client, server] = pair({
    onRequest: (_method, _params, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(new SokamiError(REQUEST_CANCELLED, "Request cancelled"));
        });
      }),
  });
  const controller = new AbortController();
  const pending = rejection(client.request("slow", {}, { signal: controller.signal }));
  await sleep(20);
  controller.abort();
  const error = await pending;
  assert.equal(error.code, -32000);
  assert.equal(error.data?.code, REQUEST_CANCELLED);
  client.close();
  server.close();
});

test("a handler that ignores cancellation still returns its result", async () => {
  const [client, server] = pair({
    onRequest: async () => {
      await sleep(40);
      return { done: true };
    },
  });
  const controller = new AbortController();
  const pending = client.request("slow", {}, { signal: controller.signal });
  await sleep(10);
  controller.abort();
  assert.deepEqual(await pending, { done: true });
  client.close();
  server.close();
});

test("a request with an already aborted signal is rejected locally and never sent", async () => {
  let received = 0;
  const [client, server] = pair({
    onRequest: () => {
      received++;
      return {};
    },
  });
  const error = await rejection(client.request("x", {}, { signal: AbortSignal.abort() }));
  assert.equal(error.code, -32000);
  assert.equal(error.data?.code, REQUEST_CANCELLED);
  await client.request("y", {});
  assert.equal(received, 1);
  client.close();
  server.close();
});

test("requests start in arrival order and run concurrently", async () => {
  const started: string[] = [];
  const finished: string[] = [];
  const [client, server] = pair({
    onRequest: async (_method, params) => {
      const { name, ms } = params as { name: string; ms: number };
      started.push(name);
      await sleep(ms);
      finished.push(name);
      return {};
    },
  });
  await Promise.all([
    client.request("work", { name: "a", ms: 60 }),
    client.request("work", { name: "b", ms: 5 }),
    client.request("work", { name: "c", ms: 30 }),
  ]);
  assert.deepEqual(started, ["a", "b", "c"]);
  assert.deepEqual(finished, ["b", "c", "a"]);
  client.close();
  server.close();
});

test("when the peer closes, pending and later requests are rejected with protocol.connection_closed", async () => {
  const [client, server] = pair({ onRequest: () => new Promise(() => {}) });
  const pending = rejection(client.request("never", {}));
  await sleep(20);
  server.close();
  const error = await pending;
  assert.equal(error.code, -32000);
  assert.equal(error.data?.code, CONNECTION_CLOSED);
  await client.closed;
  const later = await rejection(client.request("never", {}));
  assert.equal(later.data?.code, CONNECTION_CLOSED);
});

test("close() rejects pending requests, fulfils closed once and makes notify a no-op", async () => {
  const [client, server] = pair({ onRequest: () => new Promise(() => {}) });
  const pending = rejection(client.request("never", {}));
  await nextLoop();
  client.close();
  assert.equal((await pending).data?.code, CONNECTION_CLOSED);
  await client.closed;
  client.close();
  assert.doesNotThrow(() => client.notify("n/after", {}));
  await server.closed;
  assert.doesNotThrow(() => server.notify("n/after", {}));
});

test("notifications arrive in the order they were sent", async () => {
  const seen: unknown[] = [];
  const [client, server] = pair({}, { onNotification: (_method, params) => void seen.push(params) });
  for (let i = 0; i < 20; i++) {
    server.notify("n/tick", { i });
  }
  await sleep(30);
  assert.deepEqual(
    seen,
    Array.from({ length: 20 }, (_unused, i) => ({ i })),
  );
  client.close();
  server.close();
});

test("isRpcError recognizes RpcError instances and cross-realm branded objects", () => {
  assert.equal(isRpcError(new RpcError(RPC_CODE.invalidParams, "bad")), true);
  assert.equal(isRpcError(new Error("plain")), false);
  const foreign = Object.assign(new Error("from another realm"), {
    [Symbol.for("sokami.rpcError")]: true,
    code: RPC_CODE.application,
    data: { code: "session.not_found" },
  });
  assert.equal(isRpcError(foreign), true);
});

test("portTransport catches synchronous postMessage errors without crashing the caller", async () => {
  const errors: Error[] = [];
  const fakePort: PortLike = {
    on() {},
    off() {},
    start() {},
    close() {},
    postMessage() {
      throw new Error("port detached");
    },
  };
  const transport = portTransport(fakePort);
  transport.writer.onError(([err]) => {
    errors.push(err);
  });
  await assert.rejects(transport.writer.write({ jsonrpc: "2.0" }), /port detached/);
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.message, "port detached");
  transport.close();
});
