// SQLite migrations for `@sokami/host-swarm`.

import type { Migration } from "@sokami/host-storage";

export const SWARM_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE swarm_team (
        id TEXT PRIMARY KEY,
        root_session_id TEXT NOT NULL,
        project_id TEXT,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
        stall_threshold_ms INTEGER NOT NULL DEFAULT 180000 CHECK (stall_threshold_ms >= 0),
        last_nudge_at INTEGER,
        last_nudge_seq INTEGER NOT NULL DEFAULT 0,
        consecutive_nudges INTEGER NOT NULL DEFAULT 0,
        consecutive_auto_wakeups INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE UNIQUE INDEX idx_swarm_team_active_root
        ON swarm_team (root_session_id) WHERE status = 'active';
      CREATE INDEX idx_swarm_team_root ON swarm_team (root_session_id, created_at DESC);
      CREATE INDEX idx_swarm_team_project ON swarm_team (project_id, status, updated_at DESC);

      CREATE TABLE swarm_member (
        swarm_id TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('coordinator', 'worker')),
        session_id TEXT NOT NULL,
        added_by TEXT NOT NULL,
        workspace_mode TEXT NOT NULL DEFAULT 'inherit' CHECK (workspace_mode IN ('inherit', 'worktree')),
        worktree_path TEXT,
        worktree_branch TEXT,
        worktree_base_branch TEXT,
        brief TEXT NOT NULL DEFAULT '',
        slice_target TEXT,
        state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'working', 'stopped', 'killed')),
        last_activity_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        killed_at INTEGER,
        PRIMARY KEY (swarm_id, name),
        FOREIGN KEY (swarm_id) REFERENCES swarm_team(id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX idx_swarm_member_session ON swarm_member (session_id);
      CREATE INDEX idx_swarm_member_swarm ON swarm_member (swarm_id, state);

      CREATE TABLE swarm_message (
        id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL,
        seq INTEGER NOT NULL CHECK (seq >= 1),
        sender_name TEXT NOT NULL,
        sender_kind TEXT NOT NULL CHECK (sender_kind IN ('user', 'agent', 'system')),
        body TEXT NOT NULL,
        mentions_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (swarm_id, seq),
        FOREIGN KEY (swarm_id) REFERENCES swarm_team(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE swarm_task (
        id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        slice_target TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'blocked', 'done', 'failed')),
        assignee TEXT,
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        note TEXT,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (swarm_id) REFERENCES swarm_team(id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX idx_swarm_task_swarm_status ON swarm_task (swarm_id, status);
    `,
  },
  {
    version: 2,
    sql: `
      CREATE INDEX IF NOT EXISTS idx_swarm_team_status_updated ON swarm_team (status, updated_at DESC);
    `,
  },
  {
    version: 3,
    sql: `
      ALTER TABLE swarm_message ADD COLUMN channel TEXT NOT NULL DEFAULT 'general';
      ALTER TABLE swarm_message ADD COLUMN thread_id TEXT;
      ALTER TABLE swarm_message ADD COLUMN request_id TEXT;
      ALTER TABLE swarm_message ADD COLUMN deleted_at INTEGER;

      CREATE UNIQUE INDEX idx_swarm_message_request_id
        ON swarm_message (swarm_id, request_id) WHERE request_id IS NOT NULL;

      CREATE TABLE swarm_delivery_outbox (
        session_id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL,
        member_name TEXT NOT NULL,
        last_delivered_seq INTEGER NOT NULL DEFAULT 0,
        pending_from_seq INTEGER NOT NULL,
        pending_to_seq INTEGER NOT NULL,
        intro_header TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (swarm_id) REFERENCES swarm_team(id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX idx_swarm_delivery_outbox_swarm ON swarm_delivery_outbox (swarm_id);
    `,
  },
];
