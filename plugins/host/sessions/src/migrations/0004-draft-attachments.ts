// Schema 4 of `sessions`: persist lightweight attachment metadata (`ResourceId` refs) alongside draft text.

import type { Migration } from "@sokami/host-storage";

export const draftAttachments: Migration = {
  version: 4,
  sql: `
ALTER TABLE sessions_draft
  ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]';
`,
};
