import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { test } from "node:test";
import { createPluginCompiler } from "./plugin-compiler.ts";

const input = {
  id: "demo",
  directory: resolve("demo"),
  hostEntry: resolve("demo/host.ts"),
  desktopEntry: null,
  styles: [],
};
const reply = { ok: true, output: { host: { code: "export {};", hash: "0123456789abcdef", warnings: [] } } };

class Child extends EventEmitter {
  killed = false;
  kill() {
    this.killed = true;
    return true;
  }
}

test("compiler waits for exit, serializes launches and confines native thread limits to the child", async () => {
  const original = process.env.RAYON_NUM_THREADS;
  const children: Child[] = [];
  const compile = createPluginCompiler((env) => {
    assert.equal(env.RAYON_NUM_THREADS, "1");
    assert.equal(env.ROLLDOWN_WORKER_THREADS, "1");
    assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
    const child = new Child();
    children.push(child);
    return {
      child,
      send(message) {
        if (message !== "received") child.emit("message", reply);
      },
    };
  });
  const first = compile(input);
  const second = compile(input);
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(children.length, 1);
  children[0]?.emit("exit", 1);
  assert.equal((await first).ok, false);
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(children.length, 2);
  children[1]?.emit("exit", 0);
  assert.deepEqual(await second, reply);
  assert.equal(process.env.RAYON_NUM_THREADS, original);
});

test("compiler rejects incomplete replies, missing replies, launch errors and cancelled or timed out builds", async () => {
  for (const mode of ["incomplete", "early-exit", "error", "abort", "timeout", "send"]) {
    const child = new Child();
    const controller = new AbortController();
    const compile = createPluginCompiler(
      () => ({
        child,
        send() {
          if (mode === "abort") controller.abort();
          if (mode === "error") child.emit("error", new Error("spawn failed"));
          if (mode === "incomplete") child.emit("message", { ok: true, output: {} });
          if (mode === "early-exit") child.emit("exit", 0);
          if (mode === "send") throw new Error("channel closed");
        },
      }),
      mode === "timeout" ? 25 : 1000,
    );
    const result = await compile(input, controller.signal);
    assert.equal(result.ok, false, mode);
    assert.equal(child.killed, mode !== "early-exit", mode);
  }
});

test("invalid and cancelled queued requests never start a process", async () => {
  let started = 0;
  const compile = createPluginCompiler(() => {
    started++;
    throw new Error("unexpected");
  });
  assert.equal((await compile({ ...input, directory: "relative" })).ok, false);
  assert.equal((await compile(input, AbortSignal.abort())).ok, false);
  assert.equal(started, 0);
});
