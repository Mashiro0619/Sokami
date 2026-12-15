import assert from "node:assert/strict";
import { test } from "node:test";
import { ConnectionHeartbeat } from "./heartbeat.ts";

test("F-P1-09: ConnectionHeartbeat triggers watchdog on hung ping and stops further probes", async () => {
  let deadReason: string | null = null;
  let pingCount = 0;
  let aborted = false;

  const hb = new ConnectionHeartbeat({
    intervalMs: 25,
    timeoutMs: 30,
    ping: (signal) =>
      new Promise<void>((_resolve, reject) => {
        pingCount += 1;
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new Error("aborted"));
          },
          { once: true },
        );
      }),
    onDead: (reason) => {
      deadReason = reason;
    },
  });

  hb.start();
  hb.probeNow();
  // Coalesces duplicate probeNow while in flight.
  hb.probeNow();
  assert.equal(pingCount, 1);

  await new Promise((r) => setTimeout(r, 70));
  assert.equal(aborted, true, "hung ping signal must be aborted on watchdog timeout");
  assert.equal(deadReason, "Connection heartbeat timed out");
  assert.equal(pingCount, 1, "no further pings should fire after watchdog trips");
});

test("F-P1-09: ConnectionHeartbeat stays alive on successful ping and skips periodic ping when active", async () => {
  let nowMs = 1_000;
  let pingCount = 0;
  let deadCount = 0;

  const hb = new ConnectionHeartbeat({
    intervalMs: 20,
    timeoutMs: 50,
    now: () => nowMs,
    ping: async () => {
      pingCount += 1;
    },
    onDead: () => {
      deadCount += 1;
    },
  });

  hb.start();
  // Simulate recent inbound activity: interval fires at 20ms, but clock delta < 10ms skips periodic ping.
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(pingCount, 0, "periodic ping skipped while inbound traffic is fresh");

  // Wake-up probe always executes immediately regardless of lastActivityAt.
  hb.probeNow();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pingCount, 1, "explicit wake-up probeNow must run immediately");

  // Advance virtual clock beyond interval -> periodic ping runs.
  nowMs += 30;
  await new Promise((r) => setTimeout(r, 35));
  assert.ok(pingCount >= 2, "periodic ping fires once connection goes idle");
  assert.equal(deadCount, 0);
  hb.stop();
});
