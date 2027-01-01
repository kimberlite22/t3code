import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

type MigrationRow = { readonly id: number; readonly name: string };

export const FORK_MIGRATIONS_TABLE = "fork_sql_migrations";

const forkMigrationEntries = [
  [1, "RunUsageIndexes", () => import("./ForkMigrations/001_RunUsageIndexes.ts")],
  [2, "MessageSwarms", () => import("./ForkMigrations/002_MessageSwarms.ts")],
  [3, "SwarmDelivery", () => import("./ForkMigrations/003_SwarmDelivery.ts")],
  [4, "SwarmSteering", () => import("./ForkMigrations/004_SwarmSteering.ts")],
  [5, "SwarmPeerLineage", () => import("./ForkMigrations/005_SwarmPeerLineage.ts")],
  [6, "HiddenThreads", () => import("./ForkMigrations/006_HiddenThreads.ts")],
  [
    7,
    "SwarmWorkflowThreadIndexes",
    () => import("./ForkMigrations/007_SwarmWorkflowThreadIndexes.ts"),
  ],
] as const;

export const forkMigrationManifest = forkMigrationEntries.map(([id, name]) => [id, name] as const);

const forkManifestNames = new Map<number, string>(forkMigrationManifest);

export const FORK_BUILD_MIGRATION_HEAD = Math.max(0, ...forkMigrationManifest.map(([id]) => id));

// Fork builds before this separation recorded fork migrations in upstream's sequential table.
export const LEGACY_FORK_MIGRATIONS = [
  { legacyId: 173, forkId: 1, name: "RunUsageIndexes" },
  { legacyId: 174, forkId: 2, name: "MessageSwarms" },
  { legacyId: 175, forkId: 3, name: "SwarmDelivery" },
  { legacyId: 176, forkId: 4, name: "SwarmSteering" },
  { legacyId: 177, forkId: 5, name: "SwarmPeerLineage" },
] as const;

export const FIRST_LEGACY_FORK_MIGRATION_ID = LEGACY_FORK_MIGRATIONS[0].legacyId;

/**
 * Strips the contiguous legacy fork prefix (173_RunUsageIndexes..176_SwarmSteering) from an
 * upstream `effect_sql_migrations` history without touching upstream or unknown rows.
 */
export function reconciledForkHistory(recorded: ReadonlyArray<MigrationRow>) {
  const byId = new Map(recorded.map((row) => [row.id, row.name]));
  const legacyFork: Array<(typeof LEGACY_FORK_MIGRATIONS)[number]> = [];
  for (const entry of LEGACY_FORK_MIGRATIONS) {
    if (byId.get(entry.legacyId) !== entry.name) break;
    legacyFork.push(entry);
  }
  if (legacyFork.length === 0) {
    return { history: recorded, legacyFork };
  }
  const legacyIds = new Set<number>(legacyFork.map((entry) => entry.legacyId));
  return {
    history: recorded.filter((row) => !legacyIds.has(row.id)),
    legacyFork,
  };
}

export function checkForkMigrationHistory(recorded: ReadonlyArray<MigrationRow>) {
  const unknown = recorded.findLast(({ id }) => !forkManifestNames.has(id));
  if (unknown) {
    return {
      reason: `This T3 Code build does not support fork database migration ${unknown.id}_${unknown.name}. Its latest fork migration is ${FORK_BUILD_MIGRATION_HEAD}. Start the build that wrote the database or update to a fork build that includes this migration.`,
    };
  }
  const latest = recorded.at(-1)?.id ?? 0;
  const names = new Map(recorded.map(({ id, name }) => [id, name]));
  for (const [id, name] of forkMigrationManifest) {
    if (id > latest) continue;
    const actual = names.get(id);
    if (actual !== name) {
      return {
        reason: `This database's fork migration history would skip ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      };
    }
  }
  return { latest };
}

export const checkForkMigrations = Effect.fn("checkForkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE}
  `;
  if (tables.length === 0) return { latest: 0 };
  const recorded = yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM fork_sql_migrations ORDER BY migration_id
  `;
  const result = checkForkMigrationHistory(recorded);
  if (result.reason !== undefined) {
    return yield* new Migrator.MigrationError({ kind: "BadState", message: result.reason });
  }
  return { latest: result.latest };
});

/**
 * Moves already-applied legacy fork rows from `effect_sql_migrations` into `fork_sql_migrations`
 * without re-running them or altering any tables, indexes, or data.
 */
export const reconcileLegacyForkMigrations = Effect.fn("reconcileLegacyForkMigrations")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const tables = yield* sql`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
        `;
        if (tables.length === 0) return [];
        const rows = yield* sql<{
          readonly id: number;
          readonly name: string;
          readonly created_at: string | null;
        }>`
          SELECT migration_id AS id, name, created_at
          FROM effect_sql_migrations
          WHERE migration_id >= ${FIRST_LEGACY_FORK_MIGRATION_ID}
          ORDER BY migration_id
        `;
        const { legacyFork } = reconciledForkHistory(rows);
        if (legacyFork.length === 0) return [];
        yield* sql`
          CREATE TABLE IF NOT EXISTS fork_sql_migrations (
            migration_id INTEGER PRIMARY KEY NOT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            name TEXT NOT NULL
          )
        `;
        const createdAtById = new Map(rows.map((row) => [row.id, row.created_at]));
        const moved: Array<readonly [id: number, name: string]> = [];
        for (const entry of legacyFork) {
          const createdAt = createdAtById.get(entry.legacyId);
          if (createdAt !== null && createdAt !== undefined) {
            yield* sql`
              INSERT OR IGNORE INTO fork_sql_migrations (migration_id, created_at, name)
              VALUES (${entry.forkId}, ${createdAt}, ${entry.name})
            `;
          } else {
            yield* sql`
              INSERT OR IGNORE INTO fork_sql_migrations (migration_id, name)
              VALUES (${entry.forkId}, ${entry.name})
            `;
          }
          yield* sql`
            DELETE FROM effect_sql_migrations
            WHERE migration_id = ${entry.legacyId} AND name = ${entry.name}
          `;
          moved.push([entry.forkId, entry.name]);
        }
        return moved;
      }),
    );
  },
);

export interface RunForkMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const runForkMigrations = Effect.fn("runForkMigrations")(function* ({
  toMigrationInclusive,
}: RunForkMigrationsOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const { latest } = yield* checkForkMigrations();
  const pending = forkMigrationEntries.filter(
    ([id]) => id > latest && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );
  if (pending.length === 0) return [];
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_sql_migrations (
      migration_id INTEGER PRIMARY KEY NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      name TEXT NOT NULL
    )
  `;
  const executed: Array<readonly [id: number, name: string]> = [];
  for (const [id, name, load] of pending) {
    const mod = yield* Effect.promise(load);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* mod.default;
        yield* sql`INSERT INTO fork_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
      }),
    );
    executed.push([id, name]);
  }
  return executed;
});
