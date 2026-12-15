// Tests for the Host supervisor and the platform end, with a fake child process and in-memory ports.

import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { ClientMessage, StartMessage } from "@sokami/app-host/messages";
import type { StartFailure } from "@sokami/host-platform/protocol";
import { type Connection, RPC_CODE, RpcError } from "@sokami/rpc";
import { createConnection, type PortLike, portTransport } from "@sokami/rpc/node";
import { memoryPortPair } from "@sokami/rpc/testing";
import type { HostStatus } from "../shared/ipc.ts";
import { createHostSupervisor, HOST_SHUTDOWN_TIMEOUT_MS, type HostChild, type HostSupervisor } from "./host-process.ts";
import { type CredentialCrypto, MAX_CIPHERTEXT_LENGTH, MAX_PLAINTEXT_LENGTH } from "./platform.ts";

const START = {
  appVersion: "0.1.0",
  paths: {
    root: "F:\\root",
    data: "F:\\root\\data",
    credentials: "F:\\root\\credentials",
    logs: "F:\\root\\logs",
    plugins: "F:\\root\\plugins",
  },
  patch: {},
  consoleLog: false,
};

interface LogRecord {
  level: "info" | "warn" | "error";
  name: string;
  msg: string;
  fields: Record<string, unknown> | undefined;
}

/** A child process that does nothing by itself: the test fires its events. */
class FakeChild implements HostChild<PortLike> {
  pid: number | undefined = 4242;
  killed = 0;
  readonly messages: { message: StartMessage | ClientMessage; ports: PortLike[] }[] = [];
  private spawnListener: (() => void) | undefined;
  private exitListener: ((code: number) => void) | undefined;
  private stderrListener: ((chunk: Uint8Array) => void) | undefined;
  /** When set, `kill()` makes the process exit with this code. */
  exitOnKill: number | undefined = 1;
  /** The Host's end of the platform connection, opened by the test. */
  host: Connection | undefined;

  readonly stderr = {
    on: (_event: "data", listener: (chunk: Uint8Array) => void): void => {
      this.stderrListener = listener;
    },
  };

  postMessage(message: StartMessage | ClientMessage, transfer: PortLike[]): void {
    this.messages.push({ message, ports: transfer });
  }

  kill(): boolean {
    this.killed += 1;
    if (this.exitOnKill !== undefined) this.exit(this.exitOnKill);
    return true;
  }

  on(event: "spawn", listener: () => void): void;
  on(event: "exit", listener: (code: number) => void): void;
  on(event: "spawn" | "exit", listener: (() => void) | ((code: number) => void)): void {
    if (event === "spawn") this.spawnListener = listener as () => void;
    else this.exitListener = listener;
  }

  spawn(): void {
    this.spawnListener?.();
  }

  exit(code: number): void {
    const listener = this.exitListener;
    this.exitListener = undefined;
    this.host?.close();
    listener?.(code);
  }

  writeStderr(text: string): void {
    this.stderrListener?.(Buffer.from(text, "utf8"));
  }

  /** Opens the Host's end on the port that came with `start`. */
  openHost(onShutdown: () => unknown = () => ({})): Connection {
    const port = this.messages[0]?.ports[0];
    assert.ok(port, "start carried no port");
    this.host = createConnection(portTransport(port), {
      onRequest: (method) => {
        assert.equal(method, "host/shutdown");
        return onShutdown();
      },
    });
    return this.host;
  }
}

/** A reversible stand-in for `safeStorage`: the "ciphertext" is the reversed text behind a marker. */
function fakeCrypto(
  state: { available?: boolean; reencrypt?: boolean; throwOnEncrypt?: boolean } = {},
): CredentialCrypto {
  return {
    isAsyncEncryptionAvailable: async () => state.available ?? true,
    encryptStringAsync: async (plaintext) => {
      if (state.throwOnEncrypt === true) throw new Error("encrypt broke");
      return Buffer.from(`v10${[...plaintext].reverse().join("")}`, "utf8");
    },
    decryptStringAsync: async (encrypted) => {
      const text = encrypted.toString("utf8");
      if (!text.startsWith("v10")) throw new Error("not ciphertext");
      return { result: [...text.slice(3)].reverse().join(""), shouldReEncrypt: state.reencrypt ?? false };
    },
  };
}

interface Harness {
  supervisor: HostSupervisor<PortLike>;
  children: FakeChild[];
  statuses: HostStatus[];
  records: LogRecord[];
  /** Makes the next fork throw. */
  failFork: { error: Error | undefined };
}

function setup(t: TestContext, options: { patchFailure?: StartFailure; crypto?: CredentialCrypto } = {}): Harness {
  const children: FakeChild[] = [];
  const statuses: HostStatus[] = [];
  const records: LogRecord[] = [];
  const failFork: Harness["failFork"] = { error: undefined };
  const record =
    (level: LogRecord["level"]) =>
    (name: string, msg: string, fields?: Record<string, unknown>): void =>
      void records.push({ level, name, msg, fields });
  const supervisor = createHostSupervisor<PortLike>({
    fork() {
      if (failFork.error !== undefined) throw failFork.error;
      const child = new FakeChild();
      children.push(child);
      return child;
    },
    createChannel() {
      const [port1, port2] = memoryPortPair();
      return { port1, port2 };
    },
    start: START,
    crypto: fakeCrypto(),
    ...options,
    log: { info: record("info"), warn: record("warn"), error: record("error"), close() {} },
    onStatus: (status) => void statuses.push(status),
  });
  // Open ports keep the process alive: end every child and close every port a test left behind.
  t.after(() => {
    for (const child of children) {
      child.exit(0);
      for (const { ports } of child.messages) for (const port of ports) port.close();
    }
  });
  return { supervisor, children, statuses, records, failFork };
}

function child(harness: Harness, index = 0): FakeChild {
  const found = harness.children[index];
  assert.ok(found, `no child ${index}`);
  return found;
}

function messages(harness: Harness): string[] {
  return harness.records.map((record) => `${record.level} ${record.msg}`);
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !condition(); i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(condition(), "condition was not reached");
}

test("start forks, sends the start message with a port, and reports starting then running", (t) => {
  const harness = setup(t);
  harness.supervisor.start();
  assert.deepEqual(harness.supervisor.status(), { state: "starting" });
  const sent = child(harness).messages;
  assert.deepEqual(sent[0]?.message, { type: "start", ...START });
  assert.equal(sent[0]?.ports.length, 1);
  child(harness).spawn();
  assert.deepEqual(harness.statuses, [{ state: "starting" }, { state: "running" }]);
  assert.deepEqual(messages(harness), ["info host starting", "info host running"]);
  assert.deepEqual(harness.records[1]?.fields, { pid: 4242 });
});

test("connect hands one port to the Host and the other to the caller, only while running", (t) => {
  const harness = setup(t);
  const delivered: PortLike[] = [];
  harness.supervisor.start();
  harness.supervisor.connect((port) => void delivered.push(port));
  assert.equal(delivered.length, 0);
  child(harness).spawn();
  harness.supervisor.connect((port) => void delivered.push(port));
  assert.equal(delivered.length, 1);
  assert.deepEqual(child(harness).messages[1]?.message, { type: "client" });
  assert.equal(child(harness).messages[1]?.ports.length, 1);
  for (const port of delivered) port.close();
});

test("an unexpected exit is an error and is reported with its code; nothing restarts by itself", (t) => {
  const harness = setup(t);
  harness.supervisor.start();
  child(harness).spawn();
  child(harness).exit(1);
  assert.deepEqual(harness.supervisor.status(), { state: "exited", code: 1 });
  assert.deepEqual(harness.records.at(-1), {
    level: "error",
    name: "host",
    msg: "host exited",
    fields: { code: 1, expected: false },
  });
  assert.equal(harness.children.length, 1);
});

test("stderr is logged as a warning and truncated", (t) => {
  const harness = setup(t);
  harness.supervisor.start();
  child(harness).writeStderr("boom");
  child(harness).writeStderr("x".repeat(9000));
  const stderr = harness.records.filter((record) => record.msg === "host stderr");
  assert.equal(stderr[0]?.level, "warn");
  assert.deepEqual(stderr[0]?.fields, { text: "boom" });
  assert.equal(String(stderr[1]?.fields?.text).length, 8192);
});

test("quit asks the Host to shut down, then ends the process and reports an expected exit", async (t) => {
  const harness = setup(t);
  harness.supervisor.start();
  child(harness).spawn();
  let asked = 0;
  child(harness).openHost(() => {
    asked += 1;
    return {};
  });
  child(harness).exitOnKill = 0;
  await harness.supervisor.quit();
  assert.equal(asked, 1);
  assert.equal(child(harness).killed, 1);
  assert.deepEqual(harness.statuses.at(-1), { state: "exited", code: 0 });
  assert.deepEqual(harness.records.at(-1), {
    level: "info",
    name: "host",
    msg: "host exited",
    fields: { code: 0, expected: true },
  });
});

test("the process is not ended before the Host answered", async (t) => {
  const harness = setup(t);
  harness.supervisor.start();
  child(harness).spawn();
  const answer = Promise.withResolvers<object>();
  let asked = false;
  child(harness).openHost(() => {
    asked = true;
    return answer.promise;
  });
  const quit = harness.supervisor.quit();
  await until(() => asked);
  assert.equal(child(harness).killed, 0);
  assert.deepEqual(harness.supervisor.status(), { state: "running" });
  answer.resolve({});
  await quit;
  assert.equal(child(harness).killed, 1);
});

test("a Host that does not answer is ended after the timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const harness = setup(t);
  harness.supervisor.start();
  child(harness).spawn();
  let asked = false;
  child(harness).openHost(() => {
    asked = true;
    return new Promise(() => {});
  });
  const quit = harness.supervisor.quit();
  await until(() => asked);
  t.mock.timers.tick(HOST_SHUTDOWN_TIMEOUT_MS - 1);
  assert.equal(child(harness).killed, 0);
  t.mock.timers.tick(1);
  await quit;
  assert.equal(child(harness).killed, 1);
  assert.deepEqual(
    harness.records.find((record) => record.msg === "host shutdown timed out"),
    { level: "warn", name: "host", msg: "host shutdown timed out", fields: { timeoutMs: 10000 } },
  );
});

test("a failed shutdown acknowledgement is logged and does not block exit", async (t) => {
  const h = setup(t);
  h.supervisor.start();
  child(h).spawn();
  child(h).openHost(() => {
    throw new RpcError(RPC_CODE.application, "cleanup failed", { code: "host.shutdown_failed" });
  });
  await h.supervisor.quit();
  assert.equal(child(h).killed, 1);
  assert.ok(h.records.some((item) => item.level === "error" && item.msg === "host shutdown failed"));
});

test("a Host that exits while it is being asked ends the wait", async (t) => {
  const harness = setup(t);
  harness.supervisor.start();
  child(harness).spawn();
  let asked = false;
  child(harness).openHost(() => {
    asked = true;
    return new Promise(() => {});
  });
  const quit = harness.supervisor.quit();
  await until(() => asked);
  child(harness).exit(0);
  await quit;
  assert.deepEqual(harness.statuses.at(-1), { state: "exited", code: 0 });
  assert.ok(
    harness.records.some(
      (r) => r.level === "warn" && r.msg === "host connection closed before shutdown acknowledgement",
    ),
  );
});

test("after quit, restart and connect do nothing", async (t) => {
  const harness = setup(t);
  harness.supervisor.start();
  child(harness).spawn();
  child(harness).openHost();
  await harness.supervisor.quit();
  await harness.supervisor.restart();
  harness.supervisor.connect(() => assert.fail("no port after quit"));
  assert.equal(harness.children.length, 1);
});

test("host/startFailed is kept as the failure and the Host is ended on the same path", async (t) => {
  const harness = setup(t);
  harness.supervisor.start();
  child(harness).spawn();
  const failure: StartFailure = {
    kind: "assembly",
    message: "host assembly failed; failed: storage",
    failed: [{ id: "storage", code: "storage.open_failed", message: "cannot open" }],
  };
  let asked = 0;
  const host = child(harness).openHost(() => {
    asked += 1;
    return {};
  });
  child(harness).exitOnKill = 1;
  host.notify("host/startFailed", failure);
  await until(() => harness.supervisor.status().state === "exited");
  assert.equal(asked, 1);
  assert.deepEqual(harness.supervisor.status(), { state: "exited", code: 1, failure });
  assert.deepEqual(
    harness.records.find((record) => record.msg === "host start failed"),
    { level: "error", name: "host", msg: "host start failed", fields: { ...failure } },
  );
  assert.deepEqual(harness.records.at(-1)?.fields, { code: 1, expected: true });
});

test("a start failure report of the wrong shape still ends the Host, without a failure", async (t) => {
  const harness = setup(t);
  harness.supervisor.start();
  child(harness).spawn();
  const host = child(harness).openHost();
  host.notify("host/startFailed", { kind: "nonsense", message: 5, secret: "x" });
  await until(() => harness.supervisor.status().state === "exited");
  assert.deepEqual(harness.supervisor.status(), { state: "exited", code: 1 });
  const invalid = harness.records.find((record) => record.msg === "host start failure report invalid");
  assert.equal(invalid?.level, "error");
});

test("restart starts a new Host only once the previous one has exited", async (t) => {
  const harness = setup(t);
  harness.supervisor.start();
  await harness.supervisor.restart();
  child(harness).spawn();
  await harness.supervisor.restart();
  assert.equal(harness.children.length, 1);
  child(harness).exit(3);
  await harness.supervisor.restart();
  assert.equal(harness.children.length, 2);
  assert.deepEqual(harness.supervisor.status(), { state: "starting" });
  assert.deepEqual(child(harness, 1).messages[0]?.message, { type: "start", ...START });
  child(harness, 1).spawn();
  assert.deepEqual(harness.statuses, [
    { state: "starting" },
    { state: "running" },
    { state: "exited", code: 3 },
    { state: "starting" },
    { state: "running" },
  ]);
});

test("forceRestart ends a Host that does not answer, then starts a new one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const harness = setup(t);
  harness.supervisor.start();
  child(harness).spawn();
  let asked = false;
  child(harness).openHost(() => {
    asked = true;
    return new Promise(() => {});
  });
  const first = harness.supervisor.forceRestart();
  const second = harness.supervisor.forceRestart();
  await until(() => asked);
  assert.equal(harness.children.length, 1);
  t.mock.timers.tick(HOST_SHUTDOWN_TIMEOUT_MS);
  await Promise.all([first, second]);
  assert.equal(child(harness).killed, 1);
  assert.equal(harness.children.length, 2);
  assert.deepEqual(harness.statuses, [
    { state: "starting" },
    { state: "running" },
    { state: "exited", code: 1 },
    { state: "starting" },
  ]);
  assert.deepEqual(
    harness.records.find((record) => record.msg === "host restart forced"),
    { level: "warn", name: "host", msg: "host restart forced", fields: { state: "running" } },
  );
});

test("forceRestart of an exited Host just starts it; after quit or with an unreadable patch it does nothing", async (t) => {
  const harness = setup(t);
  harness.supervisor.start();
  child(harness).exit(1);
  await harness.supervisor.forceRestart();
  assert.equal(harness.children.length, 2);
  child(harness, 1).spawn();
  child(harness, 1).openHost();
  await harness.supervisor.quit();
  await harness.supervisor.forceRestart();
  assert.equal(harness.children.length, 2);

  const patchFailure: StartFailure = { kind: "profile", message: "profile.patch.json: (file): x", path: "(file)" };
  const blocked = setup(t, { patchFailure });
  blocked.supervisor.start();
  await blocked.supervisor.forceRestart();
  assert.equal(blocked.children.length, 0);
});

test("a failed fork at start leaves the Host exited without a code", (t) => {
  const harness = setup(t);
  harness.failFork.error = new Error("host.js not found");
  harness.supervisor.start();
  assert.deepEqual(harness.supervisor.status(), { state: "exited", code: null });
  assert.deepEqual(messages(harness), ["error host fork failed"]);
});

test("restart rejects with the fork error and stays exited", async (t) => {
  const harness = setup(t);
  harness.failFork.error = new Error("host.js not found");
  harness.supervisor.start();
  await assert.rejects(harness.supervisor.restart(), /host\.js not found/);
  assert.deepEqual(harness.supervisor.status(), { state: "exited", code: null });
  harness.failFork.error = undefined;
  await harness.supervisor.restart();
  assert.deepEqual(harness.supervisor.status(), { state: "starting" });
});

test("with an unreadable patch the Host is never started, not even by restart", async (t) => {
  const patchFailure: StartFailure = {
    kind: "profile",
    message: "profile.patch.json: (file): not valid JSON",
    path: "(file)",
  };
  const harness = setup(t, { patchFailure });
  harness.supervisor.start();
  await harness.supervisor.restart();
  assert.equal(harness.children.length, 0);
  assert.deepEqual(harness.supervisor.status(), { state: "exited", code: null, failure: patchFailure });
  await harness.supervisor.quit();
});

/** Starts a Host whose platform connection the test drives from the Host's end. */
function platformHost(t: TestContext, crypto?: CredentialCrypto): { host: Connection; records: LogRecord[] } {
  const h = setup(t, crypto === undefined ? {} : { crypto });
  h.supervisor.start();
  const child = h.children[0];
  assert.ok(child !== undefined);
  return { host: child.openHost(), records: h.records };
}

async function rpcFailure(promise: Promise<unknown>): Promise<RpcError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof RpcError, `expected an RpcError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected the request to fail");
}

const SECRET = "sk-plain-0123456789";

test("the platform encrypts and decrypts a credential, and keeps neither in the log", async (t) => {
  const { host, records } = platformHost(t);
  const encrypted = (await host.request("platform/credential/encrypt", { plaintext: SECRET })) as {
    ciphertext: string;
  };
  assert.match(encrypted.ciphertext, /^[A-Za-z0-9+/]+=*$/);
  assert.ok(!encrypted.ciphertext.includes(SECRET));
  assert.deepEqual(await host.request("platform/credential/decrypt", encrypted), {
    plaintext: SECRET,
    reencrypt: false,
  });
  assert.deepEqual(
    records.filter((record) => record.level !== "info"),
    [],
  );
  assert.ok(!JSON.stringify(records).includes(SECRET));
});

test("the platform passes on that the key has changed", async (t) => {
  const { host } = platformHost(t, fakeCrypto({ reencrypt: true }));
  const encrypted = await host.request("platform/credential/encrypt", { plaintext: SECRET });
  assert.deepEqual(await host.request("platform/credential/decrypt", encrypted), {
    plaintext: SECRET,
    reencrypt: true,
  });
});

test("unavailable encryption and a failing encryption are platform.encryption_unavailable", async (t) => {
  const off = platformHost(t, fakeCrypto({ available: false }));
  const requests: [string, unknown][] = [
    ["platform/credential/encrypt", { plaintext: SECRET }],
    ["platform/credential/decrypt", { ciphertext: "djEwYWJj" }],
  ];
  for (const [method, params] of requests) {
    const error = await rpcFailure(off.host.request(method, params));
    assert.equal(error.code, RPC_CODE.application);
    assert.equal(error.data?.code, "platform.encryption_unavailable");
  }
  const broken = platformHost(t, fakeCrypto({ throwOnEncrypt: true }));
  const error = await rpcFailure(broken.host.request("platform/credential/encrypt", { plaintext: SECRET }));
  assert.equal(error.data?.code, "platform.encryption_unavailable");
  assert.ok(!error.message.includes("encrypt broke"));
  const warnings = [...off.records, ...broken.records].filter((record) => record.level === "warn");
  assert.deepEqual(
    warnings.map((record) => [record.msg, record.fields]),
    [
      ["platform request failed", { method: "platform/credential/encrypt", code: "platform.encryption_unavailable" }],
      ["platform request failed", { method: "platform/credential/decrypt", code: "platform.encryption_unavailable" }],
      ["platform request failed", { method: "platform/credential/encrypt", code: "platform.encryption_unavailable" }],
    ],
  );
  assert.ok(!JSON.stringify(warnings).includes(SECRET));
});

test("ciphertext that cannot be decrypted is platform.decrypt_failed", async (t) => {
  const { host, records } = platformHost(t);
  const ciphertext = Buffer.from("garbage bytes", "utf8").toString("base64");
  const error = await rpcFailure(host.request("platform/credential/decrypt", { ciphertext }));
  assert.equal(error.code, RPC_CODE.application);
  assert.equal(error.data?.code, "platform.decrypt_failed");
  const warning = records.find((record) => record.level === "warn");
  assert.deepEqual(warning?.fields, { method: "platform/credential/decrypt", code: "platform.decrypt_failed" });
  assert.ok(!JSON.stringify(records).includes(ciphertext));
});

test("the platform rejects malformed credential requests and unknown methods", async (t) => {
  const { host } = platformHost(t);
  const invalid: [string, unknown][] = [
    ["platform/credential/encrypt", {}],
    ["platform/credential/encrypt", { plaintext: "" }],
    ["platform/credential/encrypt", { plaintext: 1 }],
    ["platform/credential/encrypt", { plaintext: "x".repeat(MAX_PLAINTEXT_LENGTH + 1) }],
    ["platform/credential/encrypt", { plaintext: "x", extra: 1 }],
    ["platform/credential/decrypt", { ciphertext: "" }],
    ["platform/credential/decrypt", { ciphertext: "not base64!" }],
    ["platform/credential/decrypt", { ciphertext: "A".repeat(MAX_CIPHERTEXT_LENGTH + 4) }],
  ];
  for (const [method, params] of invalid) {
    const error = await rpcFailure(host.request(method, params));
    assert.equal(error.code, RPC_CODE.invalidParams, `${method} ${JSON.stringify(params).slice(0, 40)}`);
  }
  const longest = await host.request("platform/credential/encrypt", { plaintext: "x".repeat(MAX_PLAINTEXT_LENGTH) });
  assert.ok(typeof (longest as { ciphertext: unknown }).ciphertext === "string");
  const unknown = await rpcFailure(host.request("platform/credential/list", {}));
  assert.equal(unknown.code, RPC_CODE.methodNotFound);
});

test("stop() bounds waiting for exit after child.kill() and calls forceKillPid for stuck Host processes", async (t) => {
  const forcedPids: number[] = [];
  const children: FakeChild[] = [];
  const statuses: HostStatus[] = [];
  const supervisor = createHostSupervisor<PortLike>({
    fork() {
      const child = new FakeChild();
      child.exitOnKill = undefined; // Simulate stuck child ignoring kill().
      children.push(child);
      return child;
    },
    createChannel() {
      const [port1, port2] = memoryPortPair();
      return { port1, port2 };
    },
    start: START,
    crypto: fakeCrypto(),
    killTimeoutMs: 40,
    forceKillPid: (pid) => {
      forcedPids.push(pid);
    },
    log: { info() {}, warn() {}, error() {}, close() {} },
    onStatus: (status) => void statuses.push(status),
  });
  t.after(() => {
    for (const c of children) {
      c.exit(0);
      for (const { ports } of c.messages) for (const p of ports) p.close();
    }
  });

  supervisor.start();
  const child = children[0];
  assert.ok(child);
  child.spawn();
  child.openHost(() => ({}));

  await supervisor.quit();
  assert.equal(child.killed, 1);
  assert.deepEqual(forcedPids, [4242]);
  assert.deepEqual(supervisor.status(), { state: "exited", code: null });
});

test("F-P1-78: stop() awaits async forceKillPid & PID disappearance and rejects if PID stays alive so forceRestart cannot spawn a duplicate Host", async (t) => {
  const children: FakeChild[] = [];
  let pidAlive = true;
  let forceKillCompleted = false;
  const supervisor = createHostSupervisor<PortLike>({
    fork() {
      const child = new FakeChild();
      child.exitOnKill = undefined;
      children.push(child);
      return child;
    },
    createChannel() {
      const [port1, port2] = memoryPortPair();
      return { port1, port2 };
    },
    start: START,
    crypto: fakeCrypto(),
    killTimeoutMs: 30,
    forceKillWaitMs: 120,
    isPidAlive: () => pidAlive,
    forceKillPid: async () => {
      await new Promise((r) => setTimeout(r, 40));
      forceKillCompleted = true;
    },
    log: { info() {}, warn() {}, error() {}, close() {} },
    onStatus: () => {},
  });
  t.after(() => {
    for (const c of children) {
      c.exit(0);
      for (const { ports } of c.messages) for (const p of ports) p.close();
    }
  });

  supervisor.start();
  const child = children[0];
  assert.ok(child);
  child.spawn();
  child.openHost(() => ({}));

  // 1. While PID stays alive after `forceKillPid`, `forceRestart()` MUST reject without launching a 2nd Host!
  await assert.rejects(() => supervisor.forceRestart(), /did not exit after forced termination/);
  assert.equal(forceKillCompleted, true);
  assert.equal(children.length, 1, "must never launch a second Host while first PID is still alive");
  assert.equal(supervisor.status().state, "running");

  // 2. Once PID disappears after `forceKillPid`, `stop()` succeeds and transitions cleanly to `exited`.
  pidAlive = false;
  await supervisor.stop();
  assert.deepEqual(supervisor.status(), { state: "exited", code: null });
});
