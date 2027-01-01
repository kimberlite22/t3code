import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Migrator from "effect/sql/Migrator";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { runServicePreflight } from "../cloud/servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import { databaseMigrationHead } from "./databaseMigrationHead.ts";
import {
  FIRST_LEGACY_FORK_MIGRATION_ID,
  FORK_BUILD_MIGRATION_HEAD,
  LEGACY_FORK_MIGRATIONS,
  forkMigrationManifest,
  reconciledForkHistory,
} from "./ForkMigrations.ts";
import RunUsageIndexes from "./ForkMigrations/001_RunUsageIndexes.ts";
import MessageSwarms from "./ForkMigrations/002_MessageSwarms.ts";
import SwarmDelivery from "./ForkMigrations/003_SwarmDelivery.ts";
import SwarmSteering from "./ForkMigrations/004_SwarmSteering.ts";
import SwarmPeerLineage from "./ForkMigrations/005_SwarmPeerLineage.ts";
import {
  BUILD_MIGRATION_HEAD,
  checkMigrationHistory,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const beforeFork = FIRST_LEGACY_FORK_MIGRATION_ID - 1;
const upstreamUpgrades = migrationManifest.filter(([id]) => id > beforeFork);

const legacyModules = {
  "173_RunUsageIndexes": RunUsageIndexes,
  "174_MessageSwarms": MessageSwarms,
  "175_SwarmDelivery": SwarmDelivery,
  "176_SwarmSteering": SwarmSteering,
  "177_SwarmPeerLineage": SwarmPeerLineage,
};

const readTable = (table: "effect_sql_migrations" | "fork_sql_migrations") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows =
      table === "effect_sql_migrations"
        ? yield* sql<{ readonly migration_id: number; readonly name: string }>`
            SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
          `
        : yield* sql<{ readonly migration_id: number; readonly name: string }>`
            SELECT migration_id, name FROM fork_sql_migrations ORDER BY migration_id
          `;
    return rows.map((row) => [row.migration_id, row.name] as const);
  });

describe("ForkMigrations", () => {
  it.effect(
    "moves legacy fork rows and applies intervening upstream migrations without losing data",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: beforeFork });
        yield* Migrator.make({})({ loader: Migrator.fromRecord(legacyModules) });
        yield* sql`
          UPDATE effect_sql_migrations
          SET created_at = '2026-12-21 12:00:00'
          WHERE migration_id = 174
        `;
        yield* sql`
          INSERT INTO message_swarms (id, project_id, coordinator, status, payload, activity)
          VALUES ('swarm-live', 'proj-1', 'thread-1', 'active', '{}', 123)
        `;
        yield* sql`
          INSERT INTO swarm_inbox (swarm_id, name, steer_seq)
          VALUES ('swarm-live', 'coordinator', 7)
        `;

        assert.deepStrictEqual(yield* runMigrations(), upstreamUpgrades);
        assert.deepStrictEqual(yield* readTable("effect_sql_migrations"), migrationManifest);
        assert.deepStrictEqual(yield* readTable("fork_sql_migrations"), forkMigrationManifest);
        assert.deepStrictEqual(
          yield* sql`SELECT created_at FROM fork_sql_migrations WHERE migration_id = 2`,
          [{ created_at: "2026-12-21 12:00:00" }],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT swarm_id, steer_seq FROM swarm_inbox WHERE swarm_id = 'swarm-live'`,
          [{ swarm_id: "swarm-live", steer_seq: 7 }],
        );

        // A second pass on the reconciled database must not acquire a write lock.
        yield* sql`PRAGMA query_only = ON`;
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "moves a partial legacy fork history (173..174) and runs only the remaining fork migrations",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: beforeFork });
        yield* Migrator.make({})({
          loader: Migrator.fromRecord({
            "173_RunUsageIndexes": RunUsageIndexes,
            "174_MessageSwarms": MessageSwarms,
          }),
        });

        assert.deepStrictEqual(yield* runMigrations(), upstreamUpgrades);
        assert.deepStrictEqual(yield* readTable("effect_sql_migrations"), migrationManifest);
        assert.deepStrictEqual(yield* readTable("fork_sql_migrations"), forkMigrationManifest);
        const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(swarm_inbox)`;
        assert.isTrue(columns.some((column) => column.name === "steer_seq"));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "runs fork migrations via SqlitePersistence when an existing database is already at upstream head",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-migrations-" });
        const dbPath = path.join(dir, "statev2.sqlite");

        yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD }).pipe(
          Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
        );

        yield* Effect.gen(function* () {
          assert.deepStrictEqual(yield* readTable("effect_sql_migrations"), migrationManifest);
          assert.deepStrictEqual(yield* readTable("fork_sql_migrations"), forkMigrationManifest);
        }).pipe(
          Effect.provide(
            SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects unknown future fork migrations in both startup and service preflight", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-preflight-" });
      const dbPath = path.join(dir, "statev2.sqlite");

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        yield* sql`
          INSERT INTO fork_sql_migrations (migration_id, name)
          VALUES (${FORK_BUILD_MIGRATION_HEAD + 1}, 'FutureForkFeature')
        `;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      const exit = yield* Effect.exit(
        runMigrations().pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath }))),
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), `${FORK_BUILD_MIGRATION_HEAD + 1}_FutureForkFeature`);

      const preflight = runServicePreflight({
        databasePath: dbPath,
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      });
      assert.strictEqual(preflight.status, "blocked");
      assert.include(
        preflight.status === "blocked" ? preflight.reason : "",
        `${FORK_BUILD_MIGRATION_HEAD + 1}_FutureForkFeature`,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("accepts a legacy fork database in preflight and reports upstream head", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-legacy-preflight-" });
      const dbPath = path.join(dir, "statev2.sqlite");

      yield* Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: beforeFork });
        yield* Migrator.make({})({ loader: Migrator.fromRecord(legacyModules) });
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      assert.strictEqual(databaseMigrationHead(dbPath), BUILD_MIGRATION_HEAD);
      const preflight = runServicePreflight({
        databasePath: dbPath,
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      });
      assert.strictEqual(preflight.status, "ready");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("distinguishes upstream and legacy fork migrations sharing an ID and keeps unknown rows", () => {
    const upstream = migrationManifest.map(([id, name]) => ({ id, name }));
    assert.deepStrictEqual(reconciledForkHistory(upstream), { history: upstream, legacyFork: [] });
    assert.isUndefined(checkMigrationHistory(upstream).reason);

    const other = { id: FIRST_LEGACY_FORK_MIGRATION_ID, name: "UnrelatedMigration" };
    const base = upstream.filter(({ id }) => id <= beforeFork);
    const unrelated = [...base, other];
    assert.deepStrictEqual(reconciledForkHistory(unrelated), {
      history: unrelated,
      legacyFork: [],
    });
    assert.include(checkMigrationHistory(unrelated).reason ?? "", other.name);

    const unknown = {
      id:
        Math.max(BUILD_MIGRATION_HEAD, ...LEGACY_FORK_MIGRATIONS.map(({ legacyId }) => legacyId)) +
        1,
      name: "UnknownFuture",
    };
    const legacyPlusUnknown = [
      ...base,
      ...LEGACY_FORK_MIGRATIONS.map((entry) => ({ id: entry.legacyId, name: entry.name })),
      unknown,
    ];
    assert.deepStrictEqual(reconciledForkHistory(legacyPlusUnknown).history, [...base, unknown]);
    assert.include(
      checkMigrationHistory(legacyPlusUnknown).reason ?? "",
      `${unknown.id}_${unknown.name}`,
    );
  });

  it.effect("registers every fork migration file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = path.join(import.meta.dirname, "ForkMigrations");
      const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
        const match = /^(\d+)_(\w+)\.ts$/.exec(name);
        return match ? [[Number(match[1]), match[2]] as const] : [];
      });
      assert.deepStrictEqual(
        files.toSorted(([a], [b]) => a - b),
        forkMigrationManifest,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
