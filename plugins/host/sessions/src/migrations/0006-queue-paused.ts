// Schema 6 of `sessions`: persist per-item `paused` state on pending Steer/Queue messages so
// interrupted/failed/restarted turns retain queued items without auto-firing out of order after a fresh send.

import type { Migration } from "@sokami/host-storage";

export const queuePaused: Migration = {
  version: 6,
  sql: `
ALTER TABLE sessions_queued_message ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
`,
};
