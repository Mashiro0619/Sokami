import type { Migration } from "@sokami/host-storage";

/** A failed Git snapshot is different from an empty comparison or a non-Git workspace. */
export const gitTracking: Migration = {
  version: 4,
  sql: `ALTER TABLE changes_turn ADD COLUMN tracking_failure TEXT CHECK(tracking_failure IN ('baseline','comparison'));`,
};
