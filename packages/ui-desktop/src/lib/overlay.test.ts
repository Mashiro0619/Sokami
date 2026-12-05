// Tests for overlay modal-close focus-restore guard helpers.

import assert from "node:assert/strict";
import { test } from "node:test";
import { clearModalCloseGuard, FOCUS_RESTORE_SUPPRESS_MS, isRecentModalClose, markModalClosed } from "./overlay.ts";

test("markModalClosed suppresses focus tooltips inside window and expires cleanly", () => {
  clearModalCloseGuard();
  assert.equal(isRecentModalClose(1000), false);

  markModalClosed(1000);
  assert.equal(isRecentModalClose(1000), true);
  assert.equal(isRecentModalClose(1000 + FOCUS_RESTORE_SUPPRESS_MS), true);
  assert.equal(isRecentModalClose(1000 + FOCUS_RESTORE_SUPPRESS_MS + 1), false);
  // Negative clock skew does not stay stuck open.
  assert.equal(isRecentModalClose(999), false);

  clearModalCloseGuard();
  assert.equal(isRecentModalClose(1050), false);
});
