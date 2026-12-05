// Schema 7 of `sessions`: persist optional external TurnExecutor ref (`executor_json`) on `sessions_summary`.

import type { Migration } from "@sokami/host-storage";

export const sessionExecutor: Migration = {
  version: 7,
  sql: `
ALTER TABLE sessions_summary ADD COLUMN executor_json TEXT;
`,
};
