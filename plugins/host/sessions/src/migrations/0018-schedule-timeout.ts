import type { Migration } from "@sokami/host-storage";

// Replace only the constrained column. The three cleanup triggers and all summary indexes stay attached.
export const scheduleTimeout: Migration = {
  version: 18,
  sql: `
ALTER TABLE sessions_summary RENAME COLUMN last_turn_interrupt_reason TO legacy_interrupt_reason;
ALTER TABLE sessions_summary ADD COLUMN last_turn_interrupt_reason TEXT
  CHECK (last_turn_interrupt_reason IN ('user', 'host_shutdown', 'host_restarted', 'schedule_timeout'));
UPDATE sessions_summary SET last_turn_interrupt_reason = legacy_interrupt_reason
  WHERE legacy_interrupt_reason IS NOT NULL;
ALTER TABLE sessions_summary DROP COLUMN legacy_interrupt_reason;
`,
};
