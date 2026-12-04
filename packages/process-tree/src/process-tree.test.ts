import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";
import { attachProcessTreeGuard, scrubbedChildEnv } from "./index.ts";

describe("process-tree", () => {
  it("scrubbedChildEnv removes SOKAMI_*, ELECTRON_RUN_AS_NODE, suffixed secrets, and sensitive keys while preserving PATH/PATHEXT and explicit extras", () => {
    const result = scrubbedChildEnv(
      { MY_API_KEY: "explicit-ok", CUSTOM_VAR: "1" },
      {
        PATH: "/usr/bin",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        SOKAMI_HOME: "C:\\secret",
        ELECTRON_RUN_AS_NODE: "1",
        OPENAI_API_KEY: "sk-leaked",
        GITHUB_TOKEN: "ghp_leaked",
        DB_PASSWORD: "pw",
        AWS_CLIENT_SECRET: "sec",
        AWS_SECRET_ACCESS_KEY: "aws-secret",
        AWS_ACCESS_KEY_ID: "AKIA12345",
        STRIPE_SECRET_KEY_LIVE: "sk_live_123",
        NPM_AUTH_TOKEN_V2: "npm_123",
        GITHUB_PAT: "ghp_pat",
        DATABASE_URL: "postgres://user:pass@host/db",
        SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
        SAFE_ENV: "keep",
      },
    );
    assert.equal(result.PATH, "/usr/bin");
    assert.equal(result.PATHEXT, ".COM;.EXE;.BAT;.CMD");
    assert.equal(result.SAFE_ENV, "keep");
    for (const leaked of [
      "SOKAMI_HOME",
      "ELECTRON_RUN_AS_NODE",
      "OPENAI_API_KEY",
      "GITHUB_TOKEN",
      "DB_PASSWORD",
      "AWS_CLIENT_SECRET",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_ACCESS_KEY_ID",
      "STRIPE_SECRET_KEY_LIVE",
      "NPM_AUTH_TOKEN_V2",
      "GITHUB_PAT",
      "DATABASE_URL",
      "SSH_AUTH_SOCK",
    ]) {
      assert.equal(result[leaked], undefined, `expected ${leaked} to be scrubbed`);
    }
    assert.equal(result.MY_API_KEY, "explicit-ok");
    assert.equal(result.CUSTOM_VAR, "1");
  });

  it("scrubbedChildEnv deduplicates keys case-insensitively on Windows so Path/path overrides replace PATH", () => {
    const fromUpper = scrubbedChildEnv({ Path: "D:\\Custom\\bin" }, { PATH: "C:\\Windows", TEMP: "C:\\Temp" }, true);
    assert.equal(fromUpper.Path, "D:\\Custom\\bin");
    assert.equal("PATH" in fromUpper, false);
    const fromMixed = scrubbedChildEnv({ path: "F:\\Tools" }, { Path: "C:\\Windows" }, true);
    assert.equal(fromMixed.path, "F:\\Tools");
    assert.equal("Path" in fromMixed, false);
  });

  it("attachProcessTreeGuard terminates a spawned child process tree cleanly", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    assert.ok(typeof child.pid === "number" && child.pid > 0);
    const guard = attachProcessTreeGuard(child.pid);
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
    });
    guard.terminate();
    await Promise.race([
      exited,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("child did not exit")), 3000)),
    ]);
  });
});
