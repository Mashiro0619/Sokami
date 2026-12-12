// electron-builder's afterPack hook: capture the Windows payload and repair macOS node-pty permissions.

import { chmod, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Minimal subset of electron-builder's AfterPackContext read by this hook. */
export interface PackedApp {
  readonly appOutDir: string;
  readonly electronPlatformName: string;
}

/** The uninstaller must know the delivered names independently of anything the user later adds.
 * The final per-machine hashes are recorded after signing and installation. */
async function windowsInventory(root: string) {
  const files: string[] = [],
    directories: string[] = [];
  const visit = async (relative: string) => {
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        directories.push(path);
        await visit(path);
      } else if (entry.isFile()) files.push(path);
      else throw new Error(`Cannot include a link or special file in the Windows installer: ${path}`);
    }
  };
  await visit("");
  if (!files.includes("Sokami.exe") || !files.includes("resources/app.asar"))
    throw new Error("Incomplete Windows application payload");
  const inventory = "resources/sokami-install-files.json";
  // electron-builder adds these two files to the NSIS package after the shared application has been built.
  files.push(inventory, "Uninstall Sokami.exe", "resources/elevate.exe");
  const destination = join(root, inventory);
  await writeFile(destination, JSON.stringify({ files: [...new Set(files)].sort(), directories: directories.sort() }), {
    flag: "wx",
  });
  // makensis inherits the builder process environment, including a non-default output directory.
  process.env.SOKAMI_NSIS_INVENTORY = destination;
}

/**
 * Upstream `node-pty@1.1.0` publishes `prebuilds/darwin-{arm64,x64}/spawn-helper` with mode `0644`.
 * Setting `0755` here guarantees macOS packaged builds (including read-only `.dmg` mounts and `/Applications`)
 * can spawn PTY sessions without `posix_spawnp failed`.
 */
export default async function afterPack(context: PackedApp): Promise<void> {
  if (context.electronPlatformName === "win32") return windowsInventory(context.appOutDir);
  if (context.electronPlatformName !== "darwin") return;

  const entries = await readdir(context.appOutDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.endsWith(".app")) continue;
    const ptyRoot = join(
      context.appOutDir,
      entry.name,
      "Contents",
      "Resources",
      "app.asar.unpacked",
      "node_modules",
      "node-pty",
    );
    const candidates = [
      join(ptyRoot, "prebuilds", "darwin-arm64", "spawn-helper"),
      join(ptyRoot, "prebuilds", "darwin-x64", "spawn-helper"),
      join(ptyRoot, "build", "Release", "spawn-helper"),
    ];
    for (const helper of candidates) {
      try {
        const info = await stat(helper);
        if (info.isFile()) {
          await chmod(helper, 0o755);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
    }
  }
}
