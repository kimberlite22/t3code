import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runForkMigrations } from "../ForkMigrations.ts";
import { runMigrations } from "../Migrations.ts";
import migration from "./005_SwarmPeerLineage.ts";

const at = "2026-12-01T00:00:00.000Z";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("005_SwarmPeerLineage", (it) => {
  it.effect("moves existing peers and their children under the coordinator, out of search", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 172 });
      yield* runForkMigrations({ toMigrationInclusive: 4 });
      const thread = (id: string, payload: string) => sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES (${id}, 'project', ${id}, 'codex', 'full-access', 'default', ${at}, ${at}, ${payload})
      `;
      const listed = (id: string, root = id, parent: string | null = null) =>
        JSON.stringify({
          lineage: {
            parentThreadId: parent,
            relationshipToParent: parent === null ? null : "subagent",
            rootThreadId: root,
          },
        });
      yield* thread("root", listed("root"));
      yield* thread("coordinator", listed("coordinator", "root", "root"));
      yield* thread("peer", listed("peer"));
      yield* thread("peer-child", listed("peer-child", "peer", "peer"));
      yield* thread("nested-peer", listed("nested-peer"));
      yield* thread("orphan-peer", listed("orphan-peer"));
      yield* thread("deleted-coordinator", listed("deleted-coordinator"));
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${at}
        WHERE thread_id = 'deleted-coordinator'`;
      yield* thread("abandoned-peer", listed("abandoned-peer"));
      yield* thread("malformed-peer", "{");
      const swarm = (id: string, coordinator: string) => sql`
        INSERT INTO message_swarms(id, project_id, coordinator, status, payload, activity)
        VALUES (${id}, 'project', ${coordinator}, 'active', '{}', 0)
      `;
      yield* swarm("swarm", "coordinator");
      yield* swarm("nested", "peer");
      yield* swarm("orphaned", "gone");
      yield* swarm("abandoned", "deleted-coordinator");
      const peer = (id: string, swarmId: string, payload = '{"environmentId":"here"}') => sql`
        INSERT INTO swarm_peers(swarm_id, name, thread_id, payload, activity)
        VALUES (${swarmId}, ${id}, ${id}, ${payload}, 0)
      `;
      yield* peer("peer", "swarm");
      yield* peer("nested-peer", "nested");
      yield* peer("orphan-peer", "orphaned");
      yield* peer("abandoned-peer", "abandoned");
      yield* peer("malformed-peer", "swarm", "{");
      for (const id of ["coordinator", "root", "peer", "orphan-peer"]) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (${id}, ${id}, 'assistant', 0, ${at}, ${at}, ${JSON.stringify({ text: "pelican" })})
        `;
      }

      const searched = sql<{ readonly message_id: string }>`
        SELECT messages.message_id FROM orchestration_v2_message_search AS search
        JOIN orchestration_v2_projection_messages AS messages ON messages.rowid = search.rowid
        WHERE orchestration_v2_message_search MATCH 'pelican' ORDER BY messages.message_id
      `.pipe(Effect.map((rows) => rows.map((row) => row.message_id)));
      assert.deepEqual(yield* searched, ["orphan-peer", "peer", "root"]);

      yield* runForkMigrations({ toMigrationInclusive: 5 });
      const state = sql<{ readonly id: string; readonly payload: string }>`
        SELECT thread_id AS id, payload_json AS payload
        FROM orchestration_v2_projection_threads ORDER BY thread_id
      `;
      const migrated = yield* state;
      const byId = new Map(migrated.map((row) => [row.id, row.payload]));
      const payload = (id: string) => JSON.parse(byId.get(id)!);
      assert.deepEqual(payload("peer"), {
        lineage: {
          parentThreadId: "coordinator",
          relationshipToParent: null,
          rootThreadId: "root",
          swarmPeer: true,
        },
        swarm: {
          environmentId: "here",
          swarmId: "swarm",
          name: "peer",
          coordinatorThreadId: "coordinator",
        },
      });
      assert.equal(payload("peer-child").lineage.rootThreadId, "root");
      assert.equal(payload("peer-child").lineage.parentThreadId, "peer");
      assert.deepInclude(payload("nested-peer").lineage, {
        parentThreadId: "peer",
        rootThreadId: "root",
        swarmPeer: true,
      });
      // Without a live coordinator to show them under, these keep their own row.
      assert.equal(byId.get("orphan-peer"), listed("orphan-peer"));
      assert.equal(byId.get("abandoned-peer"), listed("abandoned-peer"));
      assert.equal(byId.get("malformed-peer"), "{");
      assert.equal(byId.get("coordinator"), listed("coordinator", "root", "root"));
      assert.deepEqual(yield* searched, ["orphan-peer", "root"]);

      yield* migration;
      assert.deepEqual(yield* state, migrated);
    }),
  );
});
