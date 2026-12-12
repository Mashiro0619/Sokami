import type { Migration } from "@sokami/host-storage";

export const queueBlocked: Migration = {
  version: 13,
  sql: "ALTER TABLE sessions_queued_message ADD COLUMN blocked_reason TEXT;",
};
