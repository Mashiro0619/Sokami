// Tests for the startup verdict: one case per row of the startup failure table, and the order when several apply.

import assert from "node:assert/strict";
import { test } from "node:test";
import { SokamiError } from "@sokami/contracts";
import { decideStartup, errorCode, type StartupInput, toReport } from "./startup.ts";
import { codeKey, strings, t } from "./strings.ts";

function input(overrides: Partial<StartupInput> = {}): StartupInput {
  return {
    appVersion: "0.1.0",
    hostStatus: { state: "running" },
    patchError: undefined,
    assembly: undefined,
    mounted: [],
    hasSlots: false,
    root: undefined,
    handshakeDone: false,
    timedOut: false,
    entryError: undefined,
    log: [],
    ...overrides,
  };
}

function lines(details: string): string[] {
  return details.split("\n");
}

/** An error answer from the Host as the page sees it. */
function remoteError(message: string, data: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { code: -32000, data });
}

test("nothing is shown while startup is still under way", () => {
  assert.equal(decideStartup(input({ hostStatus: undefined })), undefined);
  assert.equal(decideStartup(input({ hostStatus: { state: "starting" } })), undefined);
  assert.equal(decideStartup(input()), undefined);
});

test("patch error reported by the Host: no retry, the text names the place", () => {
  const failure = decideStartup(
    input({
      hostStatus: {
        state: "exited",
        code: 1,
        failure: {
          kind: "profile",
          message: "profile.patch.json: host.nope: no entry with this id in the profile",
          path: "host.nope",
        },
      },
    }),
  );
  assert.deepEqual(failure?.reason, { key: "failure.profile" });
  assert.deepEqual(failure?.actions, ["openLogs"]);
  assert.deepEqual(lines(failure?.details ?? ""), [
    "profile.patch.json: host.nope: no entry with this id in the profile",
    "Sokami 0.1.0",
  ]);
});

test("patch error met by the entry itself", () => {
  const failure = decideStartup(
    input({ patchError: "profile.patch.json: desktop.nope: no entry with this id in the profile" }),
  );
  assert.deepEqual(failure?.reason, { key: "failure.profile" });
  assert.deepEqual(failure?.actions, ["openLogs"]);
  assert.match(failure?.details ?? "", /^profile\.patch\.json: desktop\.nope/);
});

test("Host assembly failure with a known code uses that code's sentence", () => {
  const failure = decideStartup(
    input({
      hostStatus: {
        state: "exited",
        code: 1,
        failure: {
          kind: "assembly",
          message: "host assembly failed; failed: storage; waiting: sessions",
          failed: [
            { id: "storage", code: "storage.open_failed", message: "cannot open database" },
            { id: "models", message: "boom" },
          ],
          waiting: [{ id: "sessions", missing: ["storage", "events"] }],
        },
      },
    }),
  );
  assert.deepEqual(failure?.reason, { key: "failure.code.storage.open_failed" });
  assert.deepEqual(failure?.actions, ["retry", "openLogs"]);
  assert.deepEqual(lines(failure?.details ?? ""), [
    "host assembly failed; failed: storage; waiting: sessions",
    "failed: storage [storage.open_failed] cannot open database",
    "failed: models boom",
    "waiting: sessions (missing: storage, events)",
    "exit code: 1",
    "Sokami 0.1.0",
  ]);
});

test("Host assembly failure without a known code names the plugin; with only waiting plugins says so", () => {
  const failed = decideStartup(
    input({
      hostStatus: {
        state: "exited",
        code: 1,
        failure: { kind: "assembly", message: "m", failed: [{ id: "models", code: "x.y", message: "boom" }] },
      },
    }),
  );
  assert.deepEqual(failed?.reason, { key: "failure.hostPlugin", params: { id: "models", message: "boom" } });
  assert.equal(t("failure.hostPlugin", failed?.reason.params), "后台的 models 没有启动：boom");
  const waiting = decideStartup(
    input({
      hostStatus: {
        state: "exited",
        code: 1,
        failure: { kind: "assembly", message: "m", waiting: [{ id: "sessions", missing: ["storage"] }] },
      },
    }),
  );
  assert.deepEqual(waiting?.reason, { key: "failure.hostWaiting" });
});

test("Host exited without a report: the background process did not start", () => {
  const withCode = decideStartup(input({ hostStatus: { state: "exited", code: 1 } }));
  assert.deepEqual(withCode?.reason, { key: "failure.hostNotStarted" });
  assert.equal(withCode?.restartHost, false);
  assert.deepEqual(withCode?.actions, ["retry", "openLogs"]);
  assert.deepEqual(lines(withCode?.details ?? ""), ["host exited before handshake", "exit code: 1", "Sokami 0.1.0"]);
  const withoutCode = decideStartup(input({ hostStatus: { state: "exited", code: null } }));
  assert.equal(lines(withoutCode?.details ?? "")[1], "exit code: none");
});

test("version mismatch: both protocol versions are in the details", () => {
  const error = remoteError("Protocol version mismatch", {
    code: "protocol.version_mismatch",
    details: { hostProtocolVersion: 1, clientProtocolVersion: 2 },
  });
  const failure = decideStartup(
    input({ assembly: { ok: false, failed: [{ id: "connection", error }], waiting: [] }, mounted: ["native"] }),
  );
  assert.deepEqual(failure?.reason, { key: "failure.versionMismatch" });
  assert.deepEqual(failure?.actions, ["retry", "openLogs"]);
  assert.deepEqual(lines(failure?.details ?? ""), [
    "Protocol version mismatch",
    "host protocol version: 1",
    "client protocol version: 2",
    "Sokami 0.1.0",
  ]);
});

test("desktop assembly failure: the first failed plugin gives the reason, every plugin a line", () => {
  const error = new Error("render exploded");
  const failure = decideStartup(
    input({
      assembly: {
        ok: false,
        failed: [{ id: "shell", error }],
        waiting: [{ id: "conversation", missing: ["slots"] }],
      },
    }),
  );
  assert.deepEqual(failure?.reason, {
    key: "failure.desktopPlugin",
    params: { id: "shell", message: "render exploded" },
  });
  assert.deepEqual(failure?.actions, ["retry", "openLogs"]);
  assert.match(failure?.details ?? "", /^failed: shell Error: render exploded\n\s+at /);
  assert.equal(lines(failure?.details ?? "").at(-2), "waiting: conversation (missing: slots)");
});

test("desktop assembly failure with a known code, and with only waiting plugins", () => {
  const known = decideStartup(
    input({
      assembly: {
        ok: false,
        failed: [{ id: "logger", error: new SokamiError("logger.open_failed", "cannot open") }],
        waiting: [],
      },
    }),
  );
  assert.deepEqual(known?.reason, { key: "failure.code.logger.open_failed" });
  const waiting = decideStartup(
    input({ assembly: { ok: false, failed: [], waiting: [{ id: "shell", missing: ["slots"] }] } }),
  );
  assert.deepEqual(waiting?.reason, { key: "failure.desktopWaiting" });
});

test("time limit before the handshake: the background process does not respond", () => {
  const failure = decideStartup(input({ timedOut: true, hostStatus: { state: "starting" } }));
  assert.deepEqual(failure?.reason, { key: "failure.hostNoResponse" });
  assert.deepEqual(failure?.actions, ["retry", "openLogs"]);
  // The Host is what hangs: reloading the page alone would wait for the same process again.
  assert.equal(failure?.restartHost, true);
  assert.deepEqual(lines(failure?.details ?? ""), [
    "no assembly result after 30000 ms",
    "handshake: pending",
    "host status: starting",
    "Sokami 0.1.0",
  ]);
});

test("time limit after the handshake: the interface did not finish starting", () => {
  const failure = decideStartup(input({ timedOut: true, handshakeDone: true }));
  assert.deepEqual(failure?.reason, { key: "failure.desktopNoResult" });
  assert.equal(failure?.restartHost, false);
  assert.deepEqual(lines(failure?.details ?? "").slice(1, 3), ["handshake: done", "host status: running"]);
});

test("assembly succeeded without a slots service: nothing to show, no retry", () => {
  const failure = decideStartup(
    input({ assembly: { ok: true }, mounted: ["native", "connection"], handshakeDone: true }),
  );
  assert.deepEqual(failure?.reason, { key: "failure.rootEmpty" });
  assert.deepEqual(failure?.actions, ["openLogs"]);
  assert.deepEqual(lines(failure?.details ?? ""), [
    "slots plugin is not loaded",
    "mounted: native, connection",
    "Sokami 0.1.0",
  ]);
});

test("assembly succeeded with a slots service: no failure", () => {
  assert.equal(decideStartup(input({ assembly: { ok: true }, hasSlots: true, handshakeDone: true })), undefined);
  // An exit of the Host after a successful assembly belongs to the interface, not to startup.
  assert.equal(
    decideStartup(input({ assembly: { ok: true }, hasSlots: true, hostStatus: { state: "exited", code: 1 } })),
    undefined,
  );
});

test("the entry's own exception", () => {
  const failure = decideStartup(input({ entryError: new TypeError("x is not a function") }));
  assert.deepEqual(failure?.reason, { key: "failure.entryError" });
  assert.deepEqual(failure?.actions, ["retry", "openLogs"]);
  assert.match(failure?.details ?? "", /^TypeError: x is not a function/);
});

test("the Host's state comes before everything else", () => {
  const closed = remoteError("Connection closed", { code: "protocol.connection_closed" });
  const failure = decideStartup(
    input({
      hostStatus: { state: "exited", code: 1 },
      patchError: "profile.patch.json: desktop.x: nope",
      assembly: { ok: false, failed: [{ id: "connection", error: closed }], waiting: [] },
      timedOut: true,
      entryError: new Error("late"),
    }),
  );
  assert.deepEqual(failure?.reason, { key: "failure.hostNotStarted" });
});

test("then the entry's patch error, the assembly result, the time limit, the entry's exception", () => {
  const assembly = { ok: false as const, failed: [{ id: "shell", error: new Error("boom") }], waiting: [] };
  const all = input({ patchError: "profile.patch.json: x", assembly, timedOut: true, entryError: new Error("late") });
  assert.equal(decideStartup(all)?.reason.key, "failure.profile");
  assert.equal(decideStartup({ ...all, patchError: undefined })?.reason.key, "failure.desktopPlugin");
  assert.equal(
    decideStartup({ ...all, patchError: undefined, assembly: undefined })?.reason.key,
    "failure.hostNoResponse",
  );
  assert.equal(
    decideStartup({ ...all, patchError: undefined, assembly: undefined, timedOut: false })?.reason.key,
    "failure.entryError",
  );
});

test("the page's buffered log is appended, the last fifty lines of it", () => {
  const log = Array.from({ length: 60 }, (_, index) => ({
    level: index % 2 === 0 ? ("warn" as const) : ("error" as const),
    name: "connection",
    msg: `record ${index}`,
  }));
  const failure = decideStartup(input({ hostStatus: { state: "exited", code: 1 }, log }));
  const all = lines(failure?.details ?? "");
  assert.equal(all[2], "--- renderer log ---");
  assert.equal(all[3], "warn connection: record 10");
  assert.equal(all.at(-2), "error connection: record 59");
  assert.equal(all.at(-1), "Sokami 0.1.0");
  assert.equal(all.length, 2 + 1 + 50 + 1);
});

test("the details are redacted", () => {
  const secret = "sk-abcdefghijklmnopqrstuvwxyz012345";
  const failure = decideStartup(input({ entryError: new Error(`request with ${secret} failed`) }));
  assert.equal(failure?.details.includes(secret), false);
});

test("a report keeps the end of the details and the start of the reason", () => {
  const report = toReport("r".repeat(600), `${"a".repeat(70_000)}END`);
  assert.equal(report.reason.length, 500);
  assert.equal(report.details.length, 65_536);
  assert.equal(report.details.endsWith("END"), true);
});

test("error codes are read from a SokamiError and from an error answer", () => {
  assert.equal(errorCode(new SokamiError("storage.open_failed", "m")), "storage.open_failed");
  assert.equal(errorCode(remoteError("m", { code: "protocol.version_mismatch" })), "protocol.version_mismatch");
  assert.equal(errorCode(remoteError("m", {})), undefined);
  assert.equal(errorCode(new Error("m")), undefined);
  assert.equal(errorCode("text"), undefined);
});

test("the dictionary has a sentence for each of the four startup codes and fills parameters", () => {
  for (const code of [
    "storage.newer_schema",
    "storage.open_failed",
    "storage.migration_failed",
    "logger.open_failed",
  ]) {
    assert.notEqual(codeKey(code), undefined);
  }
  assert.equal(codeKey("models.unknown"), undefined);
  assert.equal(codeKey(undefined), undefined);
  assert.equal(t("failure.desktopPlugin", { id: "shell", message: "boom" }), "界面的 shell 没有启动：boom");
  assert.equal(strings["failure.title"], "Sokami 无法启动");
});

test("an empty root is the no-interface failure, with the entries nobody declared a slot for", () => {
  const failure = decideStartup(
    input({
      assembly: { ok: true },
      hasSlots: true,
      handshakeDone: true,
      mounted: ["native", "connection", "i18n", "slots"],
      root: {
        state: "empty",
        undeclared: [
          { slot: "settings.page", entry: "appearance", plugin: "theme" },
          { slot: "workbench.main", entry: null, plugin: "conversation" },
        ],
      },
    }),
  );
  assert.deepEqual(failure?.reason, { key: "failure.rootEmpty" });
  assert.deepEqual(failure?.actions, ["openLogs"]);
  assert.deepEqual(failure?.details.split("\n"), [
    "root slot has no entry",
    "undeclared: settings.page appearance (plugin: theme)",
    "undeclared: workbench.main (plugin: conversation)",
    "mounted: native, connection, i18n, slots",
    "Sokami 0.1.0",
  ]);
});

test("a pending or mounted root is not a failure, a failed one is, even after the Host exited", () => {
  const base = { assembly: { ok: true } as const, hasSlots: true, handshakeDone: true };
  assert.equal(decideStartup(input({ ...base, root: { state: "pending", undeclared: [] } })), undefined);
  assert.equal(decideStartup(input({ ...base, root: { state: "mounted", undeclared: [] } })), undefined);
  const error = new Error("render broke");
  const failure = decideStartup(
    input({
      ...base,
      hostStatus: { state: "exited", code: 1 },
      root: { state: "failed", error, undeclared: [] },
    }),
  );
  assert.deepEqual(failure?.reason, { key: "failure.rootFailed" });
  assert.deepEqual(failure?.actions, ["retry", "openLogs"]);
  assert.equal(failure?.restartHost, false);
  assert.ok(failure?.details.startsWith("Error: render broke"));
  // The root is only looked at once assembly succeeded.
  assert.equal(decideStartup(input({ root: { state: "failed", error, undeclared: [] } })), undefined);
});

test("a root that is still pending at the time limit is the interface-did-not-start failure", () => {
  const failure = decideStartup(
    input({
      assembly: { ok: true },
      hasSlots: true,
      handshakeDone: true,
      timedOut: true,
      hostStatus: { state: "running" },
      root: { state: "pending", undeclared: [] },
    }),
  );
  assert.deepEqual(failure?.reason, { key: "failure.desktopNoResult" });
  assert.equal(failure?.restartHost, false);
  assert.deepEqual(failure?.details.split("\n").slice(0, 3), [
    "root slot still pending after 30000 ms",
    "handshake: done",
    "host status: running",
  ]);
  // Mounted in time: the limit no longer matters.
  assert.equal(
    decideStartup(
      input({
        assembly: { ok: true },
        hasSlots: true,
        handshakeDone: true,
        timedOut: true,
        root: { state: "mounted", undeclared: [] },
      }),
    ),
    undefined,
  );
});
