// electron-builder's afterExtract hook: the cleanup electron-builder skips when it is given an unpacked Electron.

import { copyFile, readdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Default unpacked Electron dist path resolved relative to `apps/desktop/packaging/after-extract.ts`. */
export const DEFAULT_ELECTRON_DIST = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../node_modules/electron/dist",
);

/** What the hook reads of electron-builder's pack context. */
export interface ExtractedApp {
  /** The directory the Electron distribution was copied to. */
  readonly appOutDir: string;
  /** Node's name of the platform being packaged. */
  readonly electronPlatformName: string;
}

export interface AfterExtractOptions {
  /** Optional override for the Electron dist directory (used by tests). */
  readonly electronDistDir?: string;
}

async function copyRequiredLicense(src: string, dest: string): Promise<void> {
  try {
    await copyFile(src, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`after-extract.ts expected Electron license file at "${src}"`);
    }
    throw error;
  }
}

/**
 * Removes Electron's default app (what it starts when it finds no `app.asar`) and its `version` file from the
 * copied distribution. electron-builder removes both after downloading Electron itself, and neither when
 * `electronDist` points at an installed one. On macOS, also copies Electron/Chromium license files into the bundle's
 * `Contents/Resources` because `MacPackager` only copies `Electron.app` when using `electronDist`.
 */
export default async function afterExtract(context: ExtractedApp, options?: AfterExtractOptions): Promise<void> {
  const { appOutDir, electronPlatformName } = context;
  if (electronPlatformName === "win32" || electronPlatformName === "linux") {
    await rm(join(appOutDir, "resources", "default_app.asar"), { force: true });
    await rm(join(appOutDir, "version"), { force: true });
    return;
  }
  if (electronPlatformName === "darwin") {
    // On macOS, electron-builder unpacks Electron as `Electron.app` (or `<ProductName>.app`) inside `appOutDir`.
    const distDir = options?.electronDistDir ?? DEFAULT_ELECTRON_DIST;
    const entries = await readdir(appOutDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.endsWith(".app")) {
        const resDir = join(appOutDir, entry.name, "Contents", "Resources");
        await rm(join(resDir, "default_app.asar"), { force: true });
        await copyRequiredLicense(join(distDir, "LICENSES.chromium.html"), join(resDir, "LICENSES.chromium.html"));
        await copyRequiredLicense(join(distDir, "LICENSE"), join(resDir, "LICENSE.electron.txt"));
      }
    }
    await rm(join(appOutDir, "version"), { force: true });
    return;
  }
  throw new Error(`after-extract.ts handles win32, darwin, and linux only, not ${electronPlatformName}`);
}
