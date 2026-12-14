// Runs test files on the Node that Electron embeds, for tests whose behaviour may differ from the development Node.
// Usage: node scripts/test-electron.ts <file or glob>...

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("usage: node scripts/test-electron.ts <file or glob>...");
  process.exit(1);
}

const root = join(import.meta.dirname, "..");
// The `electron` package belongs to apps/desktop; required from there, it resolves to the path of the executable.
const electron: unknown = createRequire(join(root, "apps/desktop/package.json"))("electron");
if (typeof electron !== "string") {
  console.error("the electron package did not resolve to an executable path");
  process.exit(1);
}

// Only this child gets ELECTRON_RUN_AS_NODE: with it the Electron executable behaves as its embedded Node.
const child = spawn(electron, ["--test", ...files], {
  cwd: root,
  // Keep the signed development Node available as a fixture even when electron.exe is unsigned.
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", SOKAMI_TEST_NODE_EXE: process.execPath },
  stdio: "inherit",
});
child.on("error", (error) => {
  console.error(error.message);
  process.exit(1);
});
child.on("exit", (code) => process.exit(code ?? 1));
