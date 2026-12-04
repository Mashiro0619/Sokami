// Repairs legacy in-workspace rows whose old prefix-based `displayRelative` turned `..*` filenames into absolute
// display paths, then marks remaining legacy Git/dual-track snapshots whose `display` equals their absolute `path`
// (outside the turn workspace root, e.g. historical symlink targets) as unstored so upgrading cannot write outside.

import type { Migration } from "@sokami/host-storage";

export const invalidateLegacyAbsoluteGitSnapshots: Migration = {
  version: 2,
  sql: `
UPDATE changes_file
SET display = SUBSTR(
  REPLACE(path, '\\', '/'),
  LENGTH(RTRIM(REPLACE((
    SELECT t.cwd FROM changes_turn t
    WHERE t.session_id = changes_file.session_id AND t.turn_id = changes_file.turn_id
  ), '\\', '/'), '/')) + 2
)
WHERE stored = 1
  AND display = path
  AND EXISTS (
    SELECT 1 FROM changes_turn t
    WHERE t.session_id = changes_file.session_id
      AND t.turn_id = changes_file.turn_id
      AND LOWER(SUBSTR(
            REPLACE(changes_file.path, '\\', '/'),
            1,
            LENGTH(RTRIM(REPLACE(t.cwd, '\\', '/'), '/')) + 1
          ))
          = LOWER(RTRIM(REPLACE(t.cwd, '\\', '/'), '/') || '/')
      AND LENGTH(REPLACE(changes_file.path, '\\', '/')) > LENGTH(RTRIM(REPLACE(t.cwd, '\\', '/'), '/')) + 1
      AND SUBSTR(REPLACE(changes_file.path, '\\', '/'), LENGTH(RTRIM(REPLACE(t.cwd, '\\', '/'), '/')) + 2) <> '.'
      AND SUBSTR(REPLACE(changes_file.path, '\\', '/'), LENGTH(RTRIM(REPLACE(t.cwd, '\\', '/'), '/')) + 2) <> '..'
      AND SUBSTR(REPLACE(changes_file.path, '\\', '/'), LENGTH(RTRIM(REPLACE(t.cwd, '\\', '/'), '/')) + 2) NOT LIKE '/%'
      AND SUBSTR(REPLACE(changes_file.path, '\\', '/'), LENGTH(RTRIM(REPLACE(t.cwd, '\\', '/'), '/')) + 2) NOT LIKE '%//%'
      AND SUBSTR(REPLACE(changes_file.path, '\\', '/'), LENGTH(RTRIM(REPLACE(t.cwd, '\\', '/'), '/')) + 2) NOT LIKE './%'
      AND SUBSTR(REPLACE(changes_file.path, '\\', '/'), LENGTH(RTRIM(REPLACE(t.cwd, '\\', '/'), '/')) + 2) NOT LIKE '%/./%'
      AND SUBSTR(REPLACE(changes_file.path, '\\', '/'), LENGTH(RTRIM(REPLACE(t.cwd, '\\', '/'), '/')) + 2) NOT LIKE '%/.'
      AND SUBSTR(REPLACE(changes_file.path, '\\', '/'), LENGTH(RTRIM(REPLACE(t.cwd, '\\', '/'), '/')) + 2) NOT LIKE '../%'
      AND SUBSTR(REPLACE(changes_file.path, '\\', '/'), LENGTH(RTRIM(REPLACE(t.cwd, '\\', '/'), '/')) + 2) NOT LIKE '%/../%'
      AND SUBSTR(REPLACE(changes_file.path, '\\', '/'), LENGTH(RTRIM(REPLACE(t.cwd, '\\', '/'), '/')) + 2) NOT LIKE '%/..'
      AND (
        NOT (REPLACE(t.cwd, '\\', '/') GLOB '[A-Za-z]:*' OR REPLACE(t.cwd, '\\', '/') LIKE '//%')
        OR SUBSTR(REPLACE(changes_file.path, '\\', '/'), LENGTH(RTRIM(REPLACE(t.cwd, '\\', '/'), '/')) + 2) NOT LIKE '%:%'
      )
  );

UPDATE changes_file
SET stored = 0,
    unstored_reason = COALESCE(unstored_reason, 'incomplete'),
    before_hash = NULL,
    after_hash = NULL,
    override_hash = NULL
WHERE stored = 1
  AND source IN ('git', 'both')
  AND display = path;
`,
};
