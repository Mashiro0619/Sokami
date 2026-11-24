// electron-builder's afterExtract hook: the cleanup electron-builder skips when it is given an unpacked Electron.

import { rm } from "node:fs/promises";
import { join } from "node:path";

/** What the hook reads of electron-builder's pack context. */
export interface ExtractedApp {
  /** The directory the Electron distribution was copied to. */
  readonly appOutDir: string;
  /** Node's name of the platform being packaged. */
  readonly electronPlatformName: string;
}

/**
 * Removes Electron's default app (what it starts when it finds no `app.asar`) and its `version` file from the
 * copied distribution. electron-builder removes both after downloading Electron itself, and neither when
 * `electronDist` points at an installed one.
 */
export default async function afterExtract(context: ExtractedApp): Promise<void> {
  // The resources directory lies elsewhere on macOS; only the Windows layout is handled.
  if (context.electronPlatformName !== "win32") {
    throw new Error(`after-extract.ts handles win32 only, not ${context.electronPlatformName}`);
  }
  await rm(join(context.appOutDir, "resources", "default_app.asar"), { force: true });
  await rm(join(context.appOutDir, "version"), { force: true });
}
