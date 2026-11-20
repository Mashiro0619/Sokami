// Reads profile.patch.json once at application start and turns an unreadable or invalid file into a start failure.

import { readFileSync } from "node:fs";
import { SokamiError } from "@sokami/contracts";
import type { StartFailure } from "@sokami/host-platform/protocol";
import { PROFILE_INVALID, type ProfilePatch, parseProfilePatch } from "@sokami/profile-desktop";

/** The outcome of reading the patch: its two sections, or the failure the page shows instead of starting. */
export type PatchRead = { ok: true; patch: ProfilePatch } | { ok: false; failure: StartFailure };

/** Reads and checks the patch. A missing file is an empty patch; every other problem is a `profile` failure. */
export function readProfilePatch(path: string): PatchRead {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { ok: true, patch: {} };
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      failure: { kind: "profile", message: `profile.patch.json: (file): cannot be read: ${reason}`, path: "(file)" },
    };
  }
  try {
    return { ok: true, patch: parseProfilePatch(text) };
  } catch (error) {
    if (!(error instanceof SokamiError) || error.code !== PROFILE_INVALID) throw error;
    const where = error.details?.path;
    return {
      ok: false,
      failure: { kind: "profile", message: error.message, ...(typeof where === "string" ? { path: where } : {}) },
    };
  }
}
