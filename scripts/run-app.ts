// Starts the desktop app for development: picks the data directory, fixes the environment, runs the app's script.
// Usage: node scripts/run-app.ts <dev|start> [--data <name>]

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";

/** What the command line asked for. */
export interface RunArgs {
  mode: "dev" | "start";
  /** The name given with `--data`, when there was one. */
  data: string | undefined;
}

const USAGE = "usage: node scripts/run-app.ts <dev|start> [--data <name>]";
const DATA_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Parses the arguments after the script name. Throws an `Error` whose message can be shown as is. */
export function parseArgs(argv: readonly string[]): RunArgs {
  const [mode, ...rest] = argv;
  if (mode !== "dev" && mode !== "start") throw new Error(USAGE);
  let data: string | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    let value: string | undefined;
    if (argument === "--data") {
      index += 1;
      value = rest[index];
    } else if (argument?.startsWith("--data=")) {
      value = argument.slice("--data=".length);
    } else {
      throw new Error(`unknown argument: ${argument}\n${USAGE}`);
    }
    if (value === undefined || value === "") throw new Error(`--data needs a name\n${USAGE}`);
    // A name, not a path: the directory always lies directly under the development data root.
    if (!DATA_NAME.test(value)) {
      throw new Error(`--data takes a name of letters, digits, ".", "_" and "-", not a path: ${value}`);
    }
    if (data !== undefined) throw new Error(`--data given twice\n${USAGE}`);
    data = value;
  }
  return { mode, data };
}

/**
 * Decides the application data root. `--data <name>` and the default both lie under `SOKAMI_DEV_DATA_ROOT`; a
 * `SOKAMI_DATA_DIR` that is already set is used as it is when no name was given. Never falls back to the
 * location of an installed app.
 */
export function resolveDataDir(
  data: string | undefined,
  env: { SOKAMI_DATA_DIR?: string | undefined; SOKAMI_DEV_DATA_ROOT?: string | undefined },
): string {
  const preset = env.SOKAMI_DATA_DIR;
  if (data === undefined && preset !== undefined && preset !== "") {
    if (!isAbsolute(preset)) throw new Error(`SOKAMI_DATA_DIR must be an absolute path: ${preset}`);
    return preset;
  }
  const root = env.SOKAMI_DEV_DATA_ROOT;
  if (root === undefined || root === "") {
    throw new Error(
      "SOKAMI_DEV_DATA_ROOT is not set. Run scripts/env.ps1 or scripts/env.sh first (docs/development.md).",
    );
  }
  if (!isAbsolute(root)) throw new Error(`SOKAMI_DEV_DATA_ROOT must be an absolute path: ${root}`);
  return join(root, data ?? "default");
}

function main(): void {
  let args: RunArgs;
  let dataDir: string;
  try {
    args = parseArgs(process.argv.slice(2));
    dataDir = resolveDataDir(args.data, process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  console.log(`data: ${dataDir}`);
  console.log(`logs: ${join(dataDir, "logs")}`);

  const root = join(import.meta.dirname, "..");
  // The electron package fetches its executable the first time it is required, not at install. electron-vite
  // never requires it: it reads the package's path.txt and fails with "Electron uninstall" on a fresh checkout.
  try {
    createRequire(join(root, "apps/desktop/package.json"))("electron");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  // VS Code terminals set ELECTRON_RUN_AS_NODE; with it Electron starts as plain Node and opens no window.
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env;
  // One fixed command line, so the shell that resolves pnpm on Windows never sees anything the caller typed.
  const child = spawn(`pnpm --filter @sokami/app-desktop run ${args.mode}`, {
    cwd: root,
    env: { ...env, SOKAMI_DATA_DIR: dataDir },
    stdio: "inherit",
    shell: true,
  });
  child.on("error", (error) => {
    console.error(error.message);
    process.exit(1);
  });
  child.on("exit", (code) => process.exit(code ?? 1));
}

if (import.meta.main) main();
