import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createStore } from "@sokami/store";
import { CommandsErrorCode, createCore } from "./core.ts";
import { decideDispatch } from "./dispatch.ts";
import { keyFromEvent, parseKey } from "./keys.ts";

describe("desktop-commands custom keybindings", () => {
  it("applies overrides to candidates, state(), list(), detects conflicts, and rejects reserved keys", () => {
    const locale = createStore("zh-CN");
    const errors: string[] = [];
    const core = createCore({
      t: (key) => `t:${key}`,
      locale,
      logError: (msg) => errors.push(msg),
    });

    core.register("palette", {
      id: "palette.open",
      title: "palette.command.open",
      keys: ["Ctrl+K"],
      run: () => {},
    });
    core.register("search", {
      id: "search.open",
      title: "search.command.open",
      keys: ["Ctrl+Shift+F"],
      run: () => {},
    });
    // Command that destructures a required argument object must NOT log errors when `list()` probes it.
    core.register("sessions", {
      id: "sessions.open",
      title: "sessions.command.open",
      enabled: (args) => Boolean((args as { sessionId: string }).sessionId),
      run: () => {},
    });

    const listed = core.list();
    const openDesc = listed.find((c) => c.id === "sessions.open");
    assert.equal(openDesc?.enabled, false);
    assert.equal(openDesc?.allowCustomKeybinding, false);
    assert.equal(errors.length, 0);

    const paletteState = core.state("palette.open", undefined);
    let stateChanges = 0;
    const unsub = paletteState.subscribe(() => {
      stateChanges += 1;
    });

    assert.deepEqual(paletteState.getSnapshot().keys, ["Ctrl+K"]);
    assert.equal(core.candidates("Ctrl+K")[0]?.id, "palette.open");

    // Override palette.open to Ctrl+P
    core.setOverrides({ "palette.open": ["Ctrl+P"] });
    assert.equal(stateChanges, 1);
    assert.deepEqual(paletteState.getSnapshot().keys, ["Ctrl+P"]);
    assert.equal(core.candidates("Ctrl+K").length, 0);
    assert.equal(core.candidates("Ctrl+P")[0]?.id, "palette.open");

    // Conflict detection
    const conflicts = core.conflictsFor("Ctrl+P", "search.open");
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0]?.id, "palette.open");
    assert.equal(core.conflictsFor("Ctrl+P", "palette.open").length, 0);

    // Reserved key validation fails with CommandsErrorCode.reservedKey
    assert.throws(
      () => core.validateKeys("palette.open", ["Ctrl+C"]),
      (err: unknown) =>
        typeof err === "object" && err !== null && "code" in err && err.code === CommandsErrorCode.reservedKey,
    );

    // Explicit requiresArgs keeps required-arg commands (whose enabled ignores args) out of Palette & Shortcuts.
    core.register("projects", {
      id: "projects.remove",
      title: "projects.command.remove",
      enabled: () => true,
      requiresArgs: true,
      allowCustomKeybinding: false,
      run: () => {},
    });
    const removeDesc = core.list().find((c) => c.id === "projects.remove");
    assert.equal(removeDesc?.requiresArgs, true);
    assert.equal(removeDesc?.enabled, false);
    assert.equal(removeDesc?.allowCustomKeybinding, false);
    assert.equal(core.canCustomize("projects.remove"), false);
    assert.equal(core.canCustomize("palette.open"), true);

    unsub();
  });

  it("supports Numpad key bindings and allowInModal dispatch filtering", () => {
    assert.deepEqual(parseKey("Ctrl+Numpad1"), { ctrl: true, alt: false, shift: false, name: "Numpad1" });
    assert.equal(
      keyFromEvent({
        key: "1",
        code: "Numpad1",
        ctrlKey: true,
        altKey: false,
        shiftKey: false,
        metaKey: false,
        getModifierState: () => false,
      }),
      "Ctrl+Numpad1",
    );
    assert.equal(
      keyFromEvent({
        key: "+",
        code: "NumpadAdd",
        ctrlKey: true,
        altKey: false,
        shiftKey: false,
        metaKey: false,
        getModifierState: () => false,
      }),
      "Ctrl+NumpadAdd",
    );

    const modalBlocked = decideDispatch({
      defaultPrevented: false,
      composing: false,
      modalOpen: true,
      key: "Ctrl+L",
      editable: false,
      repeat: false,
      candidates: () => [{ id: "composer.focus", enabled: true }],
    });
    assert.deepEqual(modalBlocked, { action: "pass" });

    const modalAllowed = decideDispatch({
      defaultPrevented: false,
      composing: false,
      modalOpen: true,
      key: "Ctrl+K",
      editable: true,
      repeat: false,
      candidates: () => [
        { id: "normal.cmd", enabled: true },
        { id: "palette.open", enabled: true, allowInModal: true },
      ],
    });
    assert.deepEqual(modalAllowed, {
      action: "run",
      key: "Ctrl+K",
      command: "palette.open",
      enabled: ["palette.open"],
    });
  });
});
