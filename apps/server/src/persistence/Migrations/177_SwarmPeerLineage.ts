import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { recreateMessageSearchTriggers } from "../../orchestration-v2/messageSearchIndex.ts";

const encodeOrigin = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      environmentId: Schema.String,
      swarmId: Schema.String,
      name: Schema.String,
      coordinatorThreadId: Schema.String,
    }),
  ),
);

// Swarm peers' threads become children of their coordinator's thread. One whose coordinator is gone
// stays listed on its own, because nothing would be left to show it under.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const reported = yield* sql`
    SELECT 1 FROM pragma_table_info('swarm_peers') WHERE name = 'last_reported_run'
  `;
  if (reported.length === 0) {
    yield* sql`ALTER TABLE swarm_peers ADD COLUMN last_reported_run TEXT`;
  }

  // The triggers now exclude swarm peers, so the backfill below also clears their search rows.
  yield* recreateMessageSearchTriggers(sql);

  // Oldest first, so a peer that coordinates a swarm of its own has its root before its peers do.
  const peers = yield* sql<{
    readonly threadId: string;
    readonly swarmId: string;
    readonly name: string;
    readonly coordinatorThreadId: string;
    readonly environmentId: string | null;
  }>`
    SELECT
      p.thread_id AS "threadId", p.swarm_id AS "swarmId", p.name,
      s.coordinator AS "coordinatorThreadId",
      CASE WHEN json_valid(p.payload) THEN json_extract(p.payload, '$.environmentId') END
        AS "environmentId"
    FROM swarm_peers p
    JOIN message_swarms s ON s.id = p.swarm_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
    WHERE CASE WHEN json_valid(t.payload_json)
      THEN json_type(t.payload_json, '$.lineage') END = 'object'
    ORDER BY p.rowid
  `;
  for (const { threadId, environmentId, swarmId, name, coordinatorThreadId } of peers) {
    if (typeof environmentId !== "string" || !environmentId || !name || !coordinatorThreadId) {
      continue;
    }
    const [coordinator] = yield* sql<{ readonly root: string }>`
      SELECT COALESCE(
        CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
        thread_id
      ) AS root
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${coordinatorThreadId} AND deleted_at IS NULL
    `;
    if (coordinator === undefined || coordinator.root === threadId) continue;
    const origin = encodeOrigin({ environmentId, swarmId, name, coordinatorThreadId });
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(
        payload_json,
        '$.lineage.swarmPeer', json('true'),
        '$.lineage.parentThreadId', ${coordinatorThreadId},
        '$.swarm', json(${origin})
      )
      WHERE thread_id = ${threadId}
    `;
    // The peer's own subagents and forks share its root, so family reads need them moved too.
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.lineage.rootThreadId', ${coordinator.root})
      WHERE CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.lineage.rootThreadId') END = ${threadId}
    `;
  }

  // Rebuild 138's and 160's indexes with $.lineage.swarmPeer, so the shell reads that hide swarm
  // peers still take every field from the index instead of parsing each payload.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_active_shell_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_active_shell_idx
    ON orchestration_v2_projection_threads(
      updated_at,
      thread_id,
      project_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.swarmPeer') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.environmentId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.threadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.title') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinnedAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinOrderKey') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END,
      CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL
  `;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_project_settled_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_project_settled_idx
    ON orchestration_v2_projection_threads(
      project_id,
      deleted_at,
      archived_at,
      thread_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.swarmPeer') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.environmentId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.threadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END
    )
  `;
});
