// The two process messages the main process sends to the Host: their types and the schema of `start`.

import { isAbsolute } from "node:path";
import type { SafeModeReason } from "@sokami/host-platform/protocol";
import { type ProfilePatchSection, profilePatchSectionSchema } from "@sokami/profile-desktop";
import { z } from "zod";

/** The first message, sent once, together with the port of the platform connection. */
export interface StartMessage {
  type: "start";
  appVersion: string;
  /** Absolute paths of the application data root and its directories. */
  paths: {
    root: string;
    data: string;
    credentials: string;
    logs: string;
    plugins: string;
    bundledExtensions?: string;
    webRoot?: string;
  };
  /** The `host` section of the user patch; `{}` when there is none. */
  patch: ProfilePatchSection;
  /** Whether Host log records are also written to standard output. */
  consoleLog: boolean;
  /** When true, external plugins stay unloaded for this run (safe mode). */
  disablePlugins?: boolean;
  /** Reason safe mode was activated for this run. */
  safeModeReason?: SafeModeReason;
  /** Whether the hosting platform provides the isolated built-in Electron browser (`false` in headless daemon). */
  supportsBrowser?: boolean;
}

/** Sent once per GUI connection the page asks for, together with that connection's port. */
export interface ClientMessage {
  type: "client";
}

export type HostProcessMessage = StartMessage | ClientMessage;

const absolutePath = z.string().refine((value) => isAbsolute(value), "must be an absolute path");
const safeModeReasonSchema = z.enum(["cli", "manual", "crash_guard"]);

/** Validates `start`. A failure is a defect of the main process: both ends come from the same build. */
export const startMessageSchema: z.ZodType<StartMessage> = z.strictObject({
  type: z.literal("start"),
  appVersion: z.string().min(1),
  paths: z.strictObject({
    root: absolutePath,
    data: absolutePath,
    credentials: absolutePath,
    logs: absolutePath,
    plugins: absolutePath,
    bundledExtensions: absolutePath.exactOptional(),
    webRoot: absolutePath.exactOptional(),
  }),
  patch: profilePatchSectionSchema,
  consoleLog: z.boolean(),
  disablePlugins: z.boolean().exactOptional(),
  safeModeReason: safeModeReasonSchema.exactOptional(),
  supportsBrowser: z.boolean().exactOptional(),
});
