// Tests for the Host plugin `platform`, with a fake platform on the other end of an in-memory transport pair.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { SokamiError } from "@sokami/contracts";
import { type Connection, RPC_CODE, RpcError } from "@sokami/rpc";
import { createConnection } from "@sokami/rpc/node";
import { memoryTransportPair } from "@sokami/rpc/testing";
import * as platform from "./index.ts";
import { PLATFORM_REQUEST_TIMEOUT_MS, type PlatformLink } from "./index.ts";
import type { StartFailure } from "./protocol.ts";

const PATHS = {
  root: "F:\\root",
  data: "F:\\root\\data",
  credentials: "F:\\root\\credentials",
  logs: "F:\\root\\logs",
  plugins: "F:\\root\\plugins",
};

interface Harness {
  ctx: Context;
  service: platform.PlatformService;
  /** The platform's end of the connection. */
  peer: Connection;
  notifications: { method: string; params: unknown }[];
  failStart(failure: StartFailure): void;
  shutdownCalls: number;
  finishShutdown(error?: Error): void;
  close(): Promise<void>;
}

async function mount(onRequest: (method: string, params: unknown) => unknown = () => ({})): Promise<Harness> {
  const [hostEnd, platformEnd] = memoryTransportPair();
  const notifications: Harness["notifications"] = [];
  const peer = createConnection(platformEnd, {
    onRequest,
    onNotification: (method, params) => void notifications.push({ method, params }),
  });
  const startFailure = Promise.withResolvers<StartFailure>();
  const shutdown = Promise.withResolvers<void>();
  const harness: Harness = {
    ctx: new Context(),
    service: undefined as never,
    peer,
    notifications,
    failStart: startFailure.resolve,
    shutdownCalls: 0,
    finishShutdown: (error) => (error === undefined ? shutdown.resolve() : shutdown.reject(error)),
    close: async () => {
      await fiber.dispose();
      peer.close();
    },
  };
  const link: PlatformLink = {
    appVersion: "0.1.0",
    paths: PATHS,
    transport: hostEnd,
    startFailure: startFailure.promise,
    shutdown: () => {
      harness.shutdownCalls += 1;
      return shutdown.promise;
    },
  };
  const fiber = harness.ctx.plugin(platform, link);
  await fiber;
  harness.service = harness.ctx.get("platform") as platform.PlatformService;
  return harness;
}

async function failure(run: Promise<unknown>): Promise<SokamiError> {
  try {
    await run;
  } catch (error) {
    assert.ok(error instanceof SokamiError, String(error));
    return error;
  }
  return assert.fail("expected a SokamiError");
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("paths() returns the directories of the link", async () => {
  const h = await mount();
  assert.equal(h.service.paths(), PATHS);
  await h.close();
});

test("encrypt and decrypt round-trip through the platform", async () => {
  const calls: { method: string; params: unknown }[] = [];
  const h = await mount((method, params) => {
    calls.push({ method, params });
    return method === "platform/credential/encrypt" ? { ciphertext: "QUJD" } : { plaintext: "sk-1", reencrypt: true };
  });
  assert.equal(await h.service.encrypt("sk-1"), "QUJD");
  assert.deepEqual(await h.service.decrypt("QUJD"), { plaintext: "sk-1", reencrypt: true });
  assert.deepEqual(calls, [
    { method: "platform/credential/encrypt", params: { plaintext: "sk-1" } },
    { method: "platform/credential/decrypt", params: { ciphertext: "QUJD" } },
  ]);
  await h.close();
});

test("the platform's two error codes become SokamiErrors of the same code", async () => {
  const h = await mount((method) => {
    const code =
      method === "platform/credential/encrypt" ? "platform.encryption_unavailable" : "platform.decrypt_failed";
    throw new RpcError(RPC_CODE.application, `failed: ${code}`, { code });
  });
  assert.equal((await failure(h.service.encrypt("x"))).code, "platform.encryption_unavailable");
  const error = await failure(h.service.decrypt("eA=="));
  assert.equal(error.code, "platform.decrypt_failed");
  assert.equal(error.message, "failed: platform.decrypt_failed");
  await h.close();
});

test("rejected params and unknown platform errors surface as platform.unavailable", async () => {
  const h = await mount((method) => {
    if (method === "platform/credential/encrypt") throw new RpcError(RPC_CODE.invalidParams, "Invalid params");
    throw new Error("unexpected");
  });
  assert.equal((await failure(h.service.encrypt(""))).code, "platform.unavailable");
  assert.equal((await failure(h.service.decrypt("eA=="))).code, "platform.unavailable");
  await h.close();
});

test("no answer within the limit fails with platform.unavailable", async (t) => {
  const h = await mount(() => new Promise(() => {}));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = failure(h.service.encrypt("x"));
  t.mock.timers.tick(PLATFORM_REQUEST_TIMEOUT_MS - 1);
  await tick();
  t.mock.timers.tick(1);
  assert.equal((await pending).code, "platform.unavailable");
  t.mock.timers.reset();
  await h.close();
});

test("calls after the connection ended fail at once", async () => {
  const h = await mount();
  h.peer.close();
  await h.peer.closed;
  await tick();
  assert.equal((await failure(h.service.encrypt("x"))).code, "platform.unavailable");
  await h.close();
});

test("host/shutdown answers only after link.shutdown() settles, and repeated requests share one shutdown", async () => {
  const h = await mount();
  let answered = 0;
  const first = h.peer.request("host/shutdown", {}).then((result) => {
    answered += 1;
    return result;
  });
  const second = h.peer.request("host/shutdown", {}).then((result) => {
    answered += 1;
    return result;
  });
  await tick();
  await tick();
  assert.equal(h.shutdownCalls, 1);
  assert.equal(answered, 0);
  h.finishShutdown();
  assert.deepEqual(await first, {});
  assert.deepEqual(await second, {});
  await h.close();
});

test("host/shutdown reports a cleanup failure after servicing requests during shutdown", async () => {
  const h = await mount((method) => (method === "platform/credential/encrypt" ? { ciphertext: "QQ==" } : {}));
  const answer = h.peer.request("host/shutdown", {});
  await tick();
  assert.equal(await h.service.encrypt("x"), "QQ==");
  h.finishShutdown(new Error("dispose failed"));
  await assert.rejects(answer, (error) => error instanceof RpcError && error.data?.code === "host.shutdown_failed");
  await h.close();
});

test("other requests from the platform are rejected", async () => {
  const h = await mount();
  await assert.rejects(h.peer.request("host/nope", {}), (error) => error instanceof RpcError && error.code === -32601);
  await assert.rejects(
    h.peer.request("host/shutdown", { force: true }),
    (error) => error instanceof RpcError && error.code === -32602,
  );
  assert.equal(h.shutdownCalls, 0);
  await h.close();
});

test("a start failure is reported once as host/startFailed, with messages redacted", async () => {
  const h = await mount();
  h.failStart({
    kind: "assembly",
    message: "host assembly failed; failed: models",
    failed: [
      { id: "models", code: "models.bad", message: "request failed: Authorization: Bearer sk-abcdefghijklmnop1234" },
    ],
    waiting: [{ id: "sessions", missing: ["models"] }],
  });
  await tick();
  await tick();
  assert.equal(h.notifications.length, 1);
  const sent = h.notifications[0];
  assert.equal(sent?.method, "host/startFailed");
  const params = sent?.params as StartFailure;
  assert.equal(params.kind, "assembly");
  assert.deepEqual(params.waiting, [{ id: "sessions", missing: ["models"] }]);
  assert.equal(params.failed?.[0]?.code, "models.bad");
  assert.ok(!params.failed?.[0]?.message.includes("sk-abcdefghijklmnop1234"), params.failed?.[0]?.message);
  await h.close();
});

test("without a start failure nothing is sent", async () => {
  const h = await mount();
  await tick();
  assert.deepEqual(h.notifications, []);
  await h.close();
});
