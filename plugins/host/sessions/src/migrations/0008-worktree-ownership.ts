import type { Migration } from "@sokami/host-storage";

/** An unverified binding is a borrower. It must never authorize automatic removal. */
export const worktreeOwnership: Migration = {
  version: 8,
  sql: `
ALTER TABLE sessions_summary ADD COLUMN worktree_inherited INTEGER NOT NULL DEFAULT 1
  CHECK (worktree_inherited IN (0,1));

UPDATE sessions_summary AS s
SET worktree_inherited = COALESCE((
  SELECT CASE
    WHEN json_extract(e.body_json,'$.worktree.id') = s.worktree_id
      AND json_extract(e.body_json,'$.worktree.path') = s.worktree_path
      AND json_extract(e.body_json,'$.worktree.branch') = s.worktree_branch
      AND json_extract(e.body_json,'$.worktree.baseBranch') = s.worktree_base_branch
      AND COALESCE(json_extract(e.body_json,'$.worktree.inherited'),0) = 0
      THEN 0 ELSE 1 END
  FROM sessions_event AS e
  WHERE e.session_id=s.session_id
    AND (e.type IN ('session.created','session.forked') OR
      (e.type='session.meta_updated' AND json_type(e.body_json,'$.worktree') IS NOT NULL))
  ORDER BY e.seq DESC LIMIT 1
),1)
WHERE s.worktree_id IS NOT NULL;

CREATE INDEX idx_sessions_worktree ON sessions_summary(worktree_id) WHERE worktree_id IS NOT NULL;
UPDATE sessions_summary SET worktree_inherited=1
WHERE worktree_id IN (SELECT worktree_id FROM sessions_summary
  WHERE worktree_id IS NOT NULL AND worktree_inherited=0 GROUP BY worktree_id HAVING COUNT(*) > 1);
`,
};
