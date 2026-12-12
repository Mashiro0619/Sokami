import type { Migration } from "@sokami/host-storage";

// A staged credential stays here until its provider takes ownership. Released IDs return here.
export const credentialCleanup: Migration = {
  version: 6,
  sql: "CREATE TABLE models_credential_cleanup (credential_id TEXT PRIMARY KEY) STRICT",
};
