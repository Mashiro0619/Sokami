// Pure filesystem checks. Installation and detection never start an ACP adapter or negotiate a session.
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveSafeSubprocessLaunch } from "@sokami/process-tree";
import { canonicalPathKey, isWithinPath } from "@sokami/text-io";
import { z } from "zod";
import type { BuiltinAcpProfile } from "./profiles.ts";

const manifest = z.object({
  name: z.string(),
  bin: z.union([z.string(), z.record(z.string(), z.string())]),
});

function assertFile(path: string, executable: boolean) {
  const info = statSync(path);
  if (!info.isFile() || info.size === 0) throw new Error("Adapter entry must be a nonempty file.");
  accessSync(path, constants.R_OK | (executable ? constants.X_OK : 0));
}

export function availableCommand(command: string | null): string | null {
  if (!command) return null;
  try {
    assertFile(command, true);
    return command;
  } catch {
    return null;
  }
}

export function managedAdapterBin(root: string, profile: BuiltinAcpProfile): string | null {
  const modules = join(root, profile.profile, "node_modules");
  const packageDir = join(modules, profile.adapterPackage);
  const shim = join(modules, ".bin", profile.adapterBin);
  try {
    const pkg = manifest.parse(JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")));
    if (pkg.name !== profile.adapterPackage) return null;
    const entry = typeof pkg.bin === "string" ? pkg.bin : pkg.bin[profile.adapterBin];
    if (!entry) return null;
    const target = resolve(packageDir, entry);
    if (!isWithinPath(target, packageDir, { strict: true, canonicalize: true })) return null;
    assertFile(target, false);
    if (process.platform !== "win32") return availableCommand(shim);

    // npm and pnpm create a command shim. A stale shim with a missing target would fall
    // back to cmd.exe, so verify the unpacked command matches the package's declared bin.
    const batch = availableCommand(`${shim}.cmd`);
    if (batch) {
      const launch = resolveSafeSubprocessLaunch(batch, []);
      if (!("error" in launch) && !launch.windowsVerbatimArguments && availableCommand(launch.command)) {
        const resolved = launch.args[0] ?? launch.command;
        if (canonicalPathKey(resolved) === canonicalPathKey(target)) return batch;
      }
    }
    return availableCommand(`${shim}.exe`);
  } catch {
    return null;
  }
}
