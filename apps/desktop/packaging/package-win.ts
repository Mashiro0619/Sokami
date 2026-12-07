// Builds `@sokami/app-desktop` and invokes `electron-builder` without pnpm's `npm_execpath`
// so `pnpm --filter @sokami/app-desktop package:win` never hangs in electron-builder's pnpm collector.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(desktopDir, "..", "..");

function assertElectronDistReady(): void {
  const electronExe = join(repoRoot, "node_modules", "electron", "dist", "electron.exe");
  if (!existsSync(electronExe)) {
    throw new Error(
      `Missing Electron binary at "${electronExe}". Run "node node_modules/electron/install.js" first before packaging.`,
    );
  }
}

/** Fails fast before `electron-builder` wipes `release/win-unpacked` if packaged files are currently running or locked. */
function assertReleaseNotInUse(): void {
  const releaseDir = join(desktopDir, "release");
  const candidates = [
    join(releaseDir, "win-unpacked", "Sokami.exe"),
    join(releaseDir, "win-unpacked", "resources", "app.asar"),
    join(
      releaseDir,
      "win-unpacked",
      "resources",
      "app.asar.unpacked",
      "node_modules",
      "@vscode",
      "ripgrep-win32-x64",
      "bin",
      "rg.exe",
    ),
    join(
      releaseDir,
      "win-unpacked",
      "resources",
      "app.asar.unpacked",
      "node_modules",
      "node-pty",
      "prebuilds",
      "win32-x64",
      "conpty",
      "OpenConsole.exe",
    ),
    join(
      releaseDir,
      "win-unpacked",
      "resources",
      "app.asar.unpacked",
      "node_modules",
      "node-pty",
      "prebuilds",
      "win32-x64",
      "winpty-agent.exe",
    ),
  ];
  if (existsSync(releaseDir)) {
    for (const name of readdirSync(releaseDir)) {
      const lower = name.toLowerCase();
      if (lower.endsWith(".exe") || lower.endsWith(".zip")) {
        candidates.push(join(releaseDir, name));
      }
    }
  }
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      if (!statSync(filePath).isFile()) continue;
    } catch {
      continue;
    }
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

/** Writes `release/latest.yml` matching the exact hyphenated NSIS setup executable produced by electron-builder. */
function writeLatestYml(): void {
  const pkg = JSON.parse(readFileSync(join(desktopDir, "package.json"), "utf8")) as {
    version?: string;
    build?: { productName?: string };
  };
  const version = pkg.version?.trim();
  const productName = pkg.build?.productName?.trim() || "Sokami";
  if (version === undefined || version === "") {
    throw new Error("apps/desktop/package.json is missing a valid version.");
  }
  const setupName = `${productName}-Setup-${version}.exe`;
  const setupPath = join(desktopDir, "release", setupName);
  if (!existsSync(setupPath)) {
    throw new Error(`Expected NSIS installer at "${setupPath}" to generate latest.yml.`);
  }
  const bytes = readFileSync(setupPath);
  const sha512 = createHash("sha512").update(bytes).digest("base64");
  const releaseDate = new Date().toISOString();
  const yaml = [
    `version: ${version}`,
    "files:",
    `  - url: ${setupName}`,
    `    sha512: ${sha512}`,
    `    size: ${bytes.byteLength}`,
    `path: ${setupName}`,
    `sha512: ${sha512}`,
    `releaseDate: '${releaseDate}'`,
    "",
  ].join("\n");
  const outPath = join(desktopDir, "release", "latest.yml");
  writeFileSync(outPath, yaml, "utf8");
  console.log(`Generated latest.yml for ${setupName} (${bytes.byteLength} bytes) -> ${outPath}`);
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

assertElectronDistReady();
assertReleaseNotInUse();

await runStep("vite", ["build"], cleanEnv, join(repoRoot, "apps", "web"));
await runStep("electron-vite", ["build"], cleanEnv);

// Generate and strictly validate third-party open-source license manifest into out/renderer/licenses.json before packaging asar.
await new Promise<void>((resolvePromise, reject) => {
  const gen = spawn(
    process.execPath,
    [
      join(repoRoot, "scripts", "generate-licenses.ts"),
      join(desktopDir, "out", "renderer", "licenses.json"),
      "--strict",
    ],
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
writeLatestYml();
