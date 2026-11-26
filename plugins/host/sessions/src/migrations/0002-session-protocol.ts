// Migration 2 of `sessions`: per-session wire protocol selection (`protocol`).

import type { Migration } from "@sokami/host-storage";

/** Adds nullable `protocol` to `sessions_summary`; `NULL` means the model's default protocol. */
export const sessionProtocol: Migration = {
  version: 2,
  sql: `
ALTER TABLE sessions_summary ADD COLUMN protocol TEXT;
`,
};
