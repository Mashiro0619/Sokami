// electron-builder's afterPack hook: repairs macOS `node-pty` spawn-helper executable permissions inside unpacked ASAR.

import { chmod, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

/** Minimal subset of electron-builder's AfterPackContext read by this hook. */
export interface PackedApp {
  readonly appOutDir: string;
  readonly electronPlatformName: string;
}

/**
 * Upstream `node-pty@1.1.0` publishes `prebuilds/darwin-{arm64,x64}/spawn-helper` with mode `0644`.
 * Setting `0755` here guarantees macOS packaged builds (including read-only `.dmg` mounts and `/Applications`)
 * can spawn PTY sessions without `posix_spawnp failed`.
 */
export default async function afterPack(context: PackedApp): Promise<void> {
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
