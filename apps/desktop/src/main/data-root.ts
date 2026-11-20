// The application data root and the directories under it.

import { isAbsolute, join } from "node:path";

/** Thrown when `SOKAMI_DATA_DIR` is set to something that is not an absolute path. */
export class DataDirNotAbsoluteError extends Error {
  override readonly name = "DataDirNotAbsoluteError";
  readonly value: string;

  constructor(value: string) {
    super(`SOKAMI_DATA_DIR must be an absolute path: ${value}`);
    this.value = value;
  }
}

/** The root and every path the main process uses or hands on. */
export interface DataPaths {
  readonly root: string;
  /** Owned by the Host plugin `storage`. */
  readonly data: string;
  /** Owned by the Host plugin `credentials`. */
  readonly credentials: string;
  readonly logs: string;
  /** Electron's own data: `userData` and `sessionData`. */
  readonly electron: string;
  readonly profilePatch: string;
  readonly windowState: string;
}

/**
 * Decides the data root: `SOKAMI_DATA_DIR` when set, otherwise `<appData>/Sokami`. The folder name is fixed, so
 * renaming the package or product never moves a user's data.
 */
export function resolveDataPaths(env: { SOKAMI_DATA_DIR?: string | undefined }, appData: string): DataPaths {
  const override = env.SOKAMI_DATA_DIR;
  if (override !== undefined && override !== "" && !isAbsolute(override)) {
    throw new DataDirNotAbsoluteError(override);
  }
  const root = override !== undefined && override !== "" ? override : join(appData, "Sokami");
  return {
    root,
    data: join(root, "data"),
    credentials: join(root, "credentials"),
    logs: join(root, "logs"),
    electron: join(root, "electron"),
    profilePatch: join(root, "profile.patch.json"),
    windowState: join(root, "window-state.json"),
  };
}
