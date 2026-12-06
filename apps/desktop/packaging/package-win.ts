// Builds `@sokami/app-desktop` and invokes `electron-builder` without pnpm's `npm_execpath`
// so `pnpm --filter @sokami/app-desktop package:win` never hangs in electron-builder's pnpm collector.

import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(desktopDir, "..", "..");

/** Fails fast before `electron-builder` wipes `release/win-unpacked` if a packaged executable is currently running. */
function assertReleaseNotInUse(): void {
  const releaseDir = join(desktopDir, "release");
  const candidates = [join(releaseDir, "win-unpacked", "Sokami.exe")];
  if (existsSync(releaseDir)) {
    for (const name of readdirSync(releaseDir)) {
      if (name.endsWith(".exe") || name.endsWith(".zip")) {
        candidates.push(join(releaseDir, name));
      }
    }
  }
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    let fd: number | undefined;
    try {
      fd = openSync(filePath, "r+");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
        throw new Error(
          `Cannot package Windows artifacts because "${filePath}" is currently running or locked (${code}). Close Sokami first so electron-builder does not partially wipe release/win-unpacked.`,
        );
      }
      throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

function runStep(
  binName: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string = desktopDir,
): Promise<void> {
  const rel =
    binName === "electron-vite"
      ? "electron-vite/bin/electron-vite.js"
      : binName === "vite"
        ? "vite/bin/vite.js"
        : "electron-builder/cli.js";
  const entry = [
    join(cwd, "node_modules", rel),
    join(desktopDir, "node_modules", rel),
    join(repoRoot, "node_modules", rel),
  ].find((p) => existsSync(p));
  if (entry === undefined) throw new Error(`Missing ${binName} entry (${rel})`);

  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd,
      env,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${binName} exited with code ${code ?? "null"}`));
    });
  });
}

const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;
delete cleanEnv.npm_execpath;
delete cleanEnv.npm_config_user_agent;

assertReleaseNotInUse();

await runStep("vite", ["build"], cleanEnv, join(repoRoot, "apps", "web"));
await runStep("electron-vite", ["build"], cleanEnv);

// Generate third-party open-source license manifest into out/renderer/licenses.json before packaging asar.
await new Promise<void>((resolvePromise, reject) => {
  const gen = spawn(
    process.execPath,
    [join(repoRoot, "scripts", "generate-licenses.ts"), join(desktopDir, "out", "renderer", "licenses.json")],
    { cwd: repoRoot, env: cleanEnv, stdio: "inherit" },
  );
  gen.once("error", reject);
  gen.once("exit", (code) => {
    if (code === 0) resolvePromise();
    else reject(new Error(`generate-licenses.ts exited with code ${code ?? "null"}`));
  });
});

assertReleaseNotInUse();
await runStep("electron-builder", ["--win", "nsis", "portable", "zip", "--x64", "--publish", "never"], cleanEnv);
