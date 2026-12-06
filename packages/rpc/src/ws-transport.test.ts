import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { createConnection, type WebSocketServerLike, wsClientTransport, wsServerTransport } from "./node.ts";
import { isRpcError, RPC_CODE, RpcError } from "./rpc-error.ts";

interface MinimalWss {
  address(): AddressInfo | string | null;
  on(event: "connection", listener: (ws: WebSocketServerLike) => void): void;
  once(event: "listening", listener: () => void): void;
  once(event: "error", listener: (err: Error) => void): void;
  close(cb?: () => void): void;
}

const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws") as {
  WebSocketServer: new (options: { host: string; port: number }) => MinimalWss;
};

async function startWss(
  onSocket: (ws: WebSocketServerLike) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const sockets = new Set<WebSocketServerLike>();
  wss.on("connection", (ws) => {
    sockets.add(ws);
    ws.on("close", () => sockets.delete(ws));
    onSocket(ws);
  });
  await new Promise<void>((resolve, reject) => {
    wss.once("listening", resolve);
    wss.once("error", reject);
  });
  const addr = wss.address();
  assert.ok(addr !== null && typeof addr !== "string");
  return {
    url: `ws://127.0.0.1:${addr.port}`,
    close: () => {
      for (const s of sockets) s.terminate();
      return new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

function openClientSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket failed to open")), { once: true });
  });
}

describe("WebSocket JSON-RPC transports", () => {
  it("supports bidirectional requests, notifications, and application errors", async () => {
    const notifications: unknown[] = [];
    const server = await startWss((socket) => {
      const conn = createConnection(wsServerTransport(socket, { heartbeatMs: 0 }), {
        onRequest(method, params) {
          if (method === "echo") return { echoed: params };
          if (method === "boom") {
            throw new RpcError(RPC_CODE.application, "denied", { code: "test.denied" });
          }
          if (method === "push") {
            conn.notify("event/ping", { value: 42 });
            return { ok: true };
          }
          throw new RpcError(RPC_CODE.methodNotFound, "not found");
        },
      });
    });

    try {
      const rawClient = await openClientSocket(server.url);
      const client = createConnection(wsClientTransport(rawClient), {
        onNotification(method, params) {
          notifications.push({ method, params });
        },
      });

      const echoed = await client.request("echo", { hello: "sokami" });
      assert.deepEqual(echoed, { echoed: { hello: "sokami" } });

      await assert.rejects(
        () => client.request("boom", {}),
        (error: unknown) => isRpcError(error) && error.data?.code === "test.denied",
      );

      await client.request("push", {});
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(notifications, [{ method: "event/ping", params: { value: 42 } }]);

      client.close();
      await client.closed;
    } finally {
      await server.close();
    }
  });

  it("closes connection with 1009 when incoming message exceeds maxMessageBytes", async () => {
    let serverClosed = false;
    const server = await startWss((socket) => {
      const conn = createConnection(wsServerTransport(socket, { maxMessageBytes: 64, heartbeatMs: 0 }), {
        onRequest: () => ({}),
      });
      void conn.closed.then(() => {
        serverClosed = true;
      });
    });

    try {
      const ws = await openClientSocket(server.url);
      const closeEvent = new Promise<CloseEvent>((resolve) => {
        ws.addEventListener("close", (event) => resolve(event), { once: true });
      });
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "echo", params: { pad: "x".repeat(200) } }));
      const evt = await closeEvent;
      assert.equal(evt.code, 1009);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(serverClosed, true);
    } finally {
      await server.close();
    }
  });

  it("closes connection with 1003 on binary frames or invalid JSON-RPC payloads", async () => {
    const server = await startWss((socket) => {
      createConnection(wsServerTransport(socket, { heartbeatMs: 0 }), {
        onRequest: () => ({}),
      });
    });

    try {
      const ws1 = await openClientSocket(server.url);
      const close1 = new Promise<CloseEvent>((resolve) => ws1.addEventListener("close", resolve, { once: true }));
      ws1.send(new Uint8Array([1, 2, 3, 4]));
      assert.equal((await close1).code, 1003);

      const ws2 = await openClientSocket(server.url);
      const close2 = new Promise<CloseEvent>((resolve) => ws2.addEventListener("close", resolve, { once: true }));
      ws2.send("not valid json");
      assert.equal((await close2).code, 1003);

      const ws3 = await openClientSocket(server.url);
      const close3 = new Promise<CloseEvent>((resolve) => ws3.addEventListener("close", resolve, { once: true }));
      ws3.send(JSON.stringify({ hello: "missing-jsonrpc" }));
      assert.equal((await close3).code, 1003);
    } finally {
      await server.close();
    }
  });

  it("rejects in-flight requests when peer terminates and terminates unresponsive sockets via heartbeat", async () => {
    const fake = new EventEmitter() as EventEmitter & {
      readyState: number;
      bufferedAmount: number;
      pings: number;
      terminated: boolean;
      send(data: string, cb?: (err?: Error) => void): void;
      ping(): void;
      close(code?: number, reason?: string): void;
      terminate(): void;
    };
    fake.readyState = 1;
    fake.bufferedAmount = 0;
    fake.pings = 0;
    fake.terminated = false;
    fake.send = (_data, cb) => cb?.();
    fake.ping = () => {
      fake.pings += 1;
    };
    fake.close = () => {
      fake.readyState = 3;
      fake.emit("close", 1000, Buffer.alloc(0));
    };
    fake.terminate = () => {
      fake.terminated = true;
      fake.readyState = 3;
      fake.emit("close", 1006, Buffer.alloc(0));
    };

    const conn = createConnection(wsServerTransport(fake as unknown as WebSocketServerLike, { heartbeatMs: 25 }));
    const pending = conn.request("slow", {});
    await assert.rejects(
      () => pending,
      (err: unknown) => isRpcError(err),
    );
    await conn.closed;
    assert.equal(fake.terminated, true);
    assert.ok(fake.pings >= 1);
  });

  it("terminates slow clients whose bufferedAmount exceeds maxBufferedBytes", async () => {
    const fake = new EventEmitter() as EventEmitter & {
      readyState: number;
      bufferedAmount: number;
      terminated: boolean;
      send(data: string, cb?: (err?: Error) => void): void;
      ping(): void;
      close(): void;
      terminate(): void;
    };
    fake.readyState = 1;
    fake.bufferedAmount = 1024;
    fake.terminated = false;
    fake.send = (_data, cb) => cb?.();
    fake.ping = () => {};
    fake.close = () => {
      fake.readyState = 3;
      fake.emit("close", 1000, Buffer.alloc(0));
    };
    fake.terminate = () => {
      fake.terminated = true;
      fake.readyState = 3;
      fake.emit("close", 1006, Buffer.alloc(0));
    };

    const transport = wsServerTransport(fake as unknown as WebSocketServerLike, {
      maxBufferedBytes: 512,
      heartbeatMs: 0,
    });
    await assert.rejects(() => transport.writer.write({ jsonrpc: "2.0" }));
    assert.equal(fake.terminated, true);
  });
});
