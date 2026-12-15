import type { Migration } from "@sokami/host-storage";

export const queueActor: Migration = {
  version: 19,
  sql: "ALTER TABLE sessions_queued_message ADD COLUMN actor TEXT;",
};
