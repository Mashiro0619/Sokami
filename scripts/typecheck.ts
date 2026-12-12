// Type-checks the six TypeScript programs and reports the errors of all of them, not only of the first to fail.
// Usage: node scripts/typecheck.ts

import { spawnSync } from "node:child_process";
import { join } from "node:path";

// The Host, bundled extensions, desktop, desktop tests, web client and preload programs (docs/conventions.md).
const PROJECTS = [
  "tsconfig.host.json",
  "tsconfig.extensions.json",
  "tsconfig.desktop.json",
  "tsconfig.desktop-test.json",
  "tsconfig.web.json",
  "tsconfig.preload.json",
];

const root = join(import.meta.dirname, "..");
// The compiler's launcher is a script: run on this Node, it needs neither a shell nor a PATH lookup.
const tsc = join(root, "node_modules/typescript/bin/tsc");

const failed: string[] = [];
for (const project of PROJECTS) {
  const result = spawnSync(process.execPath, [tsc, "-p", project], { cwd: root, stdio: "inherit" });
  if (result.error !== undefined) {
    console.error(result.error.message);
    process.exit(1);
  }
  if (result.status !== 0) failed.push(project);
}
if (failed.length > 0) {
  console.error(`type errors in: ${failed.join(", ")}`);
  process.exit(1);
}
