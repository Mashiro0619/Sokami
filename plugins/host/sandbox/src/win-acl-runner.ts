// Standalone argv-prefix runner for Sokami's Windows zero-UAC ACL + WRITE_RESTRICTED token sandbox.
// Spawned by `SandboxService` via `process.execPath` so any child_process caller inherits stdout/stderr directly
// while the wrapped command executes under a Low-integrity restricted token inside a kill-on-close Job Object.
//
// Contract:
//   [node|Sokami, win-acl-runner, --mode <workspace-write|read-only>, --workspace <dir>, --temp <dir>,
//    --lock-dir <dir>, [--skip-dacls], --, <executable>, <args...>]

import { existsSync, statSync } from "node:fs";
import { ignoreRunnerCtrlC, runWindowsRestrictedChild } from "./windows-acl.ts";

const RUNNER_TAG = "sokami-win-acl-runner";
const RUNNER_FAIL_EXIT = 127;

interface ParsedArgs {
  readonly mode: "read-only" | "workspace-write";
  readonly workspace: string;
  readonly temp: string;
  readonly lockDir: string;
  readonly skipDacls: boolean;
  readonly integrity: "auto" | "low" | "medium";
  readonly command: string;
  readonly args: string[];
}

function parseRunnerArgs(raw: string[]): ParsedArgs {
  let mode: string | undefined;
  let workspace: string | undefined;
  let temp: string | undefined;
  let lockDir: string | undefined;
  let skipDacls = false;
  let integrity: "auto" | "low" | "medium" = "auto";
  let idx = 0;

  for (; idx < raw.length; idx += 1) {
    const tok = raw[idx];
    if (tok === "--") {
      idx += 1;
      break;
    }
    if (tok === "--skip-dacls") {
      skipDacls = true;
      continue;
    }
    const val = raw[idx + 1];
    if (val === undefined) throw new Error(`missing value after ${tok ?? ""}`);
    idx += 1;
    switch (tok) {
      case "--mode":
        mode = val;
        break;
      case "--workspace":
        workspace = val;
        break;
      case "--temp":
        temp = val;
        break;
      case "--lock-dir":
        lockDir = val;
        break;
      case "--integrity":
        if (val !== "auto" && val !== "low" && val !== "medium") {
          throw new Error(`invalid --integrity: ${val}`);
        }
        integrity = val;
        break;
      default:
        throw new Error(`unknown option: ${tok}`);
    }
  }

  if (mode !== "read-only" && mode !== "workspace-write") {
    throw new Error(`invalid --mode: ${String(mode)}`);
  }
  if (workspace === undefined || !existsSync(workspace) || !statSync(workspace).isDirectory()) {
    throw new Error(`--workspace must be an existing directory: ${String(workspace)}`);
  }
  if (temp === undefined || !existsSync(temp) || !statSync(temp).isDirectory()) {
    throw new Error(`--temp must be an existing directory: ${String(temp)}`);
  }
  if (lockDir === undefined || lockDir.trim() === "") {
    throw new Error("missing --lock-dir");
  }
  const rest = raw.slice(idx);
  const command = rest[0];
  if (command === undefined || command === "") {
    throw new Error("missing executable after --");
  }
  return {
    mode,
    workspace,
    temp,
    lockDir,
    skipDacls,
    integrity,
    command,
    args: rest.slice(1),
  };
}

async function main(): Promise<number> {
  const parsed = parseRunnerArgs(process.argv.slice(2));
  await ignoreRunnerCtrlC();
  return await runWindowsRestrictedChild({
    mode: parsed.mode,
    workspaceRoot: parsed.workspace,
    tempDir: parsed.temp,
    lockDir: parsed.lockDir,
    command: parsed.command,
    args: parsed.args,
    cwd: process.cwd(),
    manageDacls: !parsed.skipDacls,
    integrity: parsed.integrity,
  });
}

main().then(
  (exitCode) => {
    process.exitCode = exitCode;
  },
  (error: unknown) => {
    process.stderr.write(`${RUNNER_TAG}: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = RUNNER_FAIL_EXIT;
  },
);
