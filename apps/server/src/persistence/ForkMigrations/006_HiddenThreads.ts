import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Every agent thread read asks which threads are hidden, so the few that are get their own index.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_hidden_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_extract(payload_json, '$.hiddenFromAgents') END = 1
  `;
});
