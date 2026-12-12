import type { Migration } from "@sokami/host-storage";

// Also used by the reader. A different expression needs a new index.
export const outlineKinds = `type IN (
  'session.created','session.renamed','session.forked','session.rewound','session.model_changed','session.auxiliary_usage',
  'turn.started','turn.completed','user.message','step.started','assistant.message','tool.call','tool.result',
  'permission.mode_changed','plan.proposed','plan.adopted','compaction.requested','compaction.completed',
  'executor.message_started','executor.activity_started'
)`;
export const outlineBody = `CASE
 WHEN NOT json_valid(body_json) THEN NULL
 WHEN type IN ('user.message','tool.call','plan.proposed','executor.message_started','executor.activity_started')
   THEN body_json ->> '$.itemId'
 WHEN type='step.started' THEN json_array(body_json ->> '$.itemId',body_json ->> '$.model.id',body_json ->> '$.model.name')
 WHEN type='assistant.message' THEN json_array(body_json ->> '$.itemId',body_json -> '$.output.usage',body_json -> '$.output.timing')
 WHEN type='tool.result' AND body_json ->> '$.toolName'='todo_write' THEN NULL
 WHEN type='tool.result' THEN json_array(body_json ->> '$.itemId',body_json ->> '$.durationMs',body_json -> '$.details.guardian.usage')
 WHEN type IN ('compaction.requested','compaction.completed') THEN NULL
 ELSE body_json END`;

export const eventOutline: Migration = {
  version: 16,
  sql: `CREATE INDEX sessions_event_outline ON sessions_event(session_id,seq,type,turn_id,created_at,${outlineBody}) WHERE ${outlineKinds};`,
};
