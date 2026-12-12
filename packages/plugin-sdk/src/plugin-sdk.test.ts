import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { defineDesktopPlugin, defineHostPlugin } from "./index.ts";

test("defineHostPlugin and defineDesktopPlugin preserve definitions verbatim at runtime", () => {
  const hostDef = defineHostPlugin({
    name: "sample-host",
    inject: ["rpc", "storage"],
    apply() {},
  });
  assert.equal(hostDef.name, "sample-host");
  assert.deepEqual(hostDef.inject, ["rpc", "storage"]);

  const desktopDef = defineDesktopPlugin({
    name: "sample-desktop",
    inject: ["host", "slots"],
    apply() {},
  });
  assert.equal(desktopDef.name, "sample-desktop");
});

test("types-export ambient declarations cover core @sokami/plugin-sdk module specifiers", () => {
  const typesExportSrc = readFileSync(
    resolve(import.meta.dirname, "../../../plugins/host/plugin-manager/src/types-export.ts"),
    "utf8",
  );
  assert.ok(typesExportSrc.includes('declare module "@sokami/plugin-sdk"'));
  assert.ok(typesExportSrc.includes('declare module "@sokami/plugin-sdk/host"'));
  assert.ok(typesExportSrc.includes('declare module "@sokami/plugin-sdk/desktop"'));
  assert.ok(typesExportSrc.includes("defineHostPlugin"));
  assert.ok(typesExportSrc.includes("defineDesktopPlugin"));
});
