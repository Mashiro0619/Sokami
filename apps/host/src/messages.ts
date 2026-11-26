// The two process messages the main process sends to the Host: their types and the schema of `start`.

import { isAbsolute } from "node:path";
import { type ProfilePatchSection, profilePatchSectionSchema } from "@sokami/profile-desktop";
import { z } from "zod";

/** The first message, sent once, together with the port of the platform connection. */
export interface StartMessage {
  type: "start";
  appVersion: string;
  /** Absolute paths of the application data root and its three directories. */
  paths: { root: string; data: string; credentials: string; logs: string };
  /** The `host` section of the user patch; `{}` when there is none. */
  patch: ProfilePatchSection;
  /** Whether Host log records are also written to standard output. */
  consoleLog: boolean;
}

/** Sent once per GUI connection the page asks for, together with that connection's port. */
export interface ClientMessage {
  type: "client";
}

export type HostProcessMessage = StartMessage | ClientMessage;

const absolutePath = z.string().refine((value) => isAbsolute(value), "must be an absolute path");

/** Validates `start`. A failure is a defect of the main process: both ends come from the same build. */
export const startMessageSchema: z.ZodType<StartMessage> = z.strictObject({
  type: z.literal("start"),
  appVersion: z.string().min(1),
  paths: z.strictObject({ root: absolutePath, data: absolutePath, credentials: absolutePath, logs: absolutePath }),
  patch: profilePatchSectionSchema,
  consoleLog: z.boolean(),
});
