// oxlint-disable effecttsgo/node-builtin-import -- Uses nanosecond stat timestamps and worker threads for non-blocking SQLite usage scans.
import * as NodeFSP from "node:fs/promises";
import * as NodeWorkerThreads from "node:worker_threads";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  totalTokens,
  type ProviderUsageReader,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import type { OpenCodeSettings } from "../settings.ts";

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function tokens(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// OpenCode provider IDs whose bare model IDs LiteLLM prices under its own prefix.
const LITELLM_PREFIXES = new Map([["opencode-go", "opencode_go"]]);
const OPENCODE_GATEWAYS = new Set(["opencode", "opencode-go"]);
// Free gateway models whose IDs lack the usual `-free` suffix.
const FREE_GATEWAY_MODELS = new Set(["opencode/big-pickle", "opencode-go/beam-contributor"]);
// LiteLLM lists NVIDIA's vendor-namespaced IDs (z-ai/glm-5.3-flash) unpriced, so they take the
// model maker's own rate; bare names are ambiguous across resellers.
const NVIDIA_MAKER_PREFIXES = new Map([
  ["minimaxai", "minimax"],
  ["moonshotai", "moonshot"],
  ["z-ai", "zai"],
]);

function nvidiaRateModel(model: string): string | undefined {
  const slash = model.indexOf("/");
  const maker = NVIDIA_MAKER_PREFIXES.get(model.slice(0, slash));
  return slash === -1 || maker === undefined ? undefined : `${maker}${model.slice(slash)}`;
}

function parseOpenCodeMessage(
  source: string,
  fallback: {
    readonly id?: string;
    readonly sessionId?: string;
    readonly timestampMs?: number;
  } = {},
): UsageRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return null;
  }
  const message = object(parsed);
  if (message.role !== undefined && message.role !== "assistant") return null;
  const usage = object(message.tokens);
  const cache = object(usage.cache);
  const modelReference = object(message.model);
  const model = text(modelReference.id) || text(modelReference.modelID) || text(message.modelID);
  const providerId = text(modelReference.providerID) || text(message.providerID);
  const timestampMs = object(message.time).created ?? fallback.timestampMs;
  if (!model || typeof timestampMs !== "number" || !Number.isFinite(timestampMs)) return null;
  const reasoningTokens = tokens(usage.reasoning);
  const totals = {
    uncachedInputTokens: tokens(usage.input),
    cachedInputTokens: tokens(cache.read),
    cacheCreationTokens: tokens(cache.write),
    outputTokens: tokens(usage.output) + reasoningTokens,
    reasoningTokens,
  };
  const id = fallback.id || text(message.id);
  const cost = message.cost;
  const paid = typeof cost === "number" && Number.isFinite(cost) && cost > 0;
  if (totalTokens(totals) === 0 && !paid) return null;
  const prefix = LITELLM_PREFIXES.get(providerId);
  const rateModel =
    prefix !== undefined && !model.includes("/")
      ? `${prefix}/${model}`
      : providerId === "nvidia"
        ? nvidiaRateModel(model)
        : undefined;
  const free =
    OPENCODE_GATEWAYS.has(providerId) &&
    (model.endsWith("-free") || FREE_GATEWAY_MODELS.has(`${providerId}/${model}`));
  return {
    provider: "opencode",
    timestampMs,
    model,
    ...(rateModel ? { rateModel } : {}),
    sessionId: fallback.sessionId || text(message.sessionID),
    totals,
    // OpenCode records zero for unknown rates and paid subscriptions alike, so only its own
    // gateways' free models report zero; shared pricing estimates every other zero.
    reportedCostUsd: paid || (free && cost === 0) ? cost : null,
    speed: "standard",
    dedupeKey: id ? `opencode:${id}` : null,
  };
}

export interface OpenCodeUsageReadResult {
  readonly files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[];
  readonly missing: boolean;
  readonly error: boolean;
}

interface CachedRow {
  readonly id: unknown;
  readonly updated: unknown;
  readonly size: unknown;
  readonly created: unknown;
  readonly record: UsageRecord | null;
}

// What an OpenCode 1 fork keeps of a reply it copies under a new id.
const copiedUsageKey = (record: UsageRecord) =>
  [
    record.timestampMs,
    record.model,
    record.totals.uncachedInputTokens,
    record.totals.cachedInputTokens,
    record.totals.cacheCreationTokens,
    record.totals.outputTokens,
    record.totals.reasoningTokens,
    record.reportedCostUsd,
  ].join("\0");

// OpenCode 1 copies replies under new IDs without recording the parent. A copy predates
// its own session. Count the original, or one remaining copy if the original was deleted.
function omitCopiedReplies(records: UsageRecord[], sessions: ReadonlyMap<string, number>) {
  if (sessions.size === 0) return records;
  const copied = (record: UsageRecord) =>
    record.dedupeKey !== null && record.timestampMs < (sessions.get(record.sessionId) ?? 0);
  const copies = new Set<string>();
  for (const record of records) if (copied(record)) copies.add(copiedUsageKey(record));
  if (copies.size === 0) return records;
  const counted = new Set<string>();
  for (const record of records) {
    if (copied(record)) continue;
    const key = copiedUsageKey(record);
    if (copies.has(key)) counted.add(key);
  }
  return records.filter((record) => {
    if (!copied(record)) return true;
    const key = copiedUsageKey(record);
    if (counted.has(key)) return false;
    counted.add(key);
    return true;
  });
}

interface CachedDatabaseSnapshot {
  readonly fullStamp: string;
  readonly coveredSinceMs: number;
  readonly missingTables: boolean;
  readonly records: readonly UsageRecord[];
}

interface CachedRootScan {
  readonly scannedAtMs: number;
  readonly coveredSinceMs: number;
  readonly dbStamps: ReadonlyMap<string, string>;
  readonly files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[];
  readonly missing: boolean;
  readonly error: boolean;
}

const OPENCODE_CACHE_FILE_NAME = "usage-opencode-cache-v1.json";
const OPENCODE_CACHE_VERSION = 5 as const;
const OPENCODE_DB_NAME_PATTERN = /^opencode(?:-[a-zA-Z0-9_-]+)?\.db$/;
const PERSIST_DEBOUNCE_MS = 2_000;

const decodeCacheFile = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

// Parsed rows by `${databasePath}\0${table}`, then rowid, so unchanged rows are not read again.
const rowCache = new Map<string, { version: string; rows: Map<number, CachedRow> }>();
// Whole-DB snapshot cache keyed by database path; avoids spawning a worker when main+WAL are untouched.
const dbSnapshotCache = new Map<string, CachedDatabaseSnapshot>();
// Recent root scans keyed by canonical root dir, reused within `maxStaleMs` or `fromMemory`.
const rootScanCache = new Map<string, CachedRootScan>();
// Monotonic sequence per root so older concurrent scans cannot overwrite newer publications or failures.
let nextRootScanSeq = 0;
const latestRootScanSeq = new Map<string, number>();
const loadedStateDirs = new Map<string, Effect.Effect<void>>();
const persistStateByDir = new Map<
  string,
  {
    dirty: boolean;
    lock: Semaphore.Semaphore;
    debounceFiber: Fiber.Fiber<void> | undefined;
    pendingPersists: Set<Fiber.Fiber<void>>;
    write: Effect.Effect<void> | undefined;
  }
>();
// Serialize concurrent scans of the same database while letting distinct databases scan in parallel.
const dbLocks = new Map<string, Semaphore.Semaphore>();
const activeDbScans = new Map<string, number>();
const getDbLock = (dbPath: string): Semaphore.Semaphore => {
  let lock = dbLocks.get(dbPath);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    dbLocks.set(dbPath, lock);
  }
  return lock;
};
const DB_SCAN_CONCURRENCY = 6;
const dbScanPool = Semaphore.makeUnsafe(DB_SCAN_CONCURRENCY);
const OPENCODE_TABLES = ["message", "session_message"] as const;

const RECORD_STRIDE = 11;
const ROW_META_STRIDE = 6;
const OPENCODE_DEDUPE_PREFIX = "opencode:";

interface SerializedOpenCodeTableCache {
  readonly v: string;
  readonly d?: true;
  // Flat stride-6 array: [rowId, idIndex (null => derive from record dedupeKey), updated, size, created, recordIndex].
  readonly m: readonly (number | null)[];
}

interface SerializedOpenCodeSnapshot {
  readonly s: string;
  readonly c: number;
  readonly mt?: true;
  // Flat stride-11 array replacing nested per-record arrays to avoid hundreds of thousands of array allocations.
  readonly rf?: readonly (number | string | null)[];
  readonly rc?: Readonly<Record<string, SerializedOpenCodeTableCache>>;
}

function encodeOpenCodeDedupeKey(dedupeKey: string | null): string | null {
  if (dedupeKey === null) return null;
  if (dedupeKey.startsWith(OPENCODE_DEDUPE_PREFIX)) {
    const rest = dedupeKey.slice(OPENCODE_DEDUPE_PREFIX.length);
    if (!rest.startsWith("\0")) return rest;
  }
  return `\0${dedupeKey}`;
}

function decodeOpenCodeDedupeKey(raw: string | null): string | null {
  if (raw === null) return null;
  if (raw.startsWith("\0")) return raw.slice(1);
  return `${OPENCODE_DEDUPE_PREFIX}${raw}`;
}

function encodeOpenCodeCache(snapshots: ReadonlyMap<string, CachedDatabaseSnapshot>): string {
  const strings: string[] = [];
  const indexes = new Map<string, number>();
  const intern = (value: string) => {
    let index = indexes.get(value);
    if (index === undefined) {
      index = strings.length;
      strings.push(value);
      indexes.set(value, index);
    }
    return index;
  };
  const databases: Record<string, SerializedOpenCodeSnapshot> = {};
  for (const [dbPath, snapshot] of snapshots) {
    const recordIndexes = new Map<UsageRecord, number>();
    const flatRecords: (number | string | null)[] = new Array(
      snapshot.records.length * RECORD_STRIDE,
    );
    for (let index = 0; index < snapshot.records.length; index += 1) {
      const record = snapshot.records[index]!;
      recordIndexes.set(record, index);
      const base = index * RECORD_STRIDE;
      flatRecords[base] = record.timestampMs;
      flatRecords[base + 1] = intern(record.model);
      flatRecords[base + 2] = record.rateModel === undefined ? null : intern(record.rateModel);
      flatRecords[base + 3] = intern(record.sessionId);
      flatRecords[base + 4] = record.totals.uncachedInputTokens;
      flatRecords[base + 5] = record.totals.cachedInputTokens;
      flatRecords[base + 6] = record.totals.cacheCreationTokens;
      flatRecords[base + 7] = record.totals.outputTokens;
      flatRecords[base + 8] = record.totals.reasoningTokens;
      flatRecords[base + 9] = record.reportedCostUsd;
      flatRecords[base + 10] = encodeOpenCodeDedupeKey(record.dedupeKey);
    }
    const tableCaches: Record<string, SerializedOpenCodeTableCache> = {};
    for (const table of OPENCODE_TABLES) {
      const tableState = rowCache.get(`${dbPath}\0${table}`);
      // Without time_updated, version equals fullStamp, so any DB write invalidates both the
      // snapshot and rowCache together; persisting rowCache for those tables can never hit.
      if (
        tableState === undefined ||
        tableState.rows.size === 0 ||
        tableState.version === snapshot.fullStamp
      ) {
        continue;
      }
      const flatRows: (number | null)[] = [];
      for (const [rowId, row] of tableState.rows) {
        if (typeof row.id !== "string") continue;
        const updated = typeof row.updated === "number" ? row.updated : null;
        const size = typeof row.size === "number" ? row.size : null;
        const created = typeof row.created === "number" ? row.created : null;
        if (
          (row.updated !== null && updated === null) ||
          (row.size !== null && size === null) ||
          (row.created !== null && created === null)
        ) {
          continue;
        }
        let recordIndex = -1;
        if (row.record !== null) {
          const foundIndex = recordIndexes.get(row.record);
          if (foundIndex === undefined) continue;
          recordIndex = foundIndex;
        }
        const canDeriveId =
          recordIndex >= 0 &&
          snapshot.records[recordIndex]?.dedupeKey === `${OPENCODE_DEDUPE_PREFIX}${row.id}`;
        const recTs = recordIndex >= 0 ? snapshot.records[recordIndex]!.timestampMs : null;
        // Delta-encode timestamps relative to the saved record to shrink cache size and parse time.
        const encodedCreated = created === null ? null : recTs !== null ? created - recTs : created;
        const encodedUpdated =
          updated === null ? null : created !== null ? updated - created : updated;
        flatRows.push(
          rowId,
          canDeriveId ? null : intern(row.id),
          encodedUpdated,
          size,
          encodedCreated,
          recordIndex,
        );
      }
      if (flatRows.length > 0) {
        tableCaches[table] = { v: tableState.version, d: true, m: flatRows };
      }
    }
    databases[dbPath] = {
      s: snapshot.fullStamp,
      c: snapshot.coveredSinceMs,
      ...(snapshot.missingTables ? { mt: true as const } : {}),
      rf: flatRecords,
      ...(Object.keys(tableCaches).length > 0 ? { rc: tableCaches } : {}),
    };
  }
  return JSON.stringify({ version: OPENCODE_CACHE_VERSION, strings, databases });
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

interface DecodedOpenCodeCache {
  readonly snapshots: Map<string, CachedDatabaseSnapshot>;
  readonly rowCaches: Map<string, { version: string; rows: Map<number, CachedRow> }>;
}

function decodeOpenCodeCache(document: unknown): DecodedOpenCodeCache {
  const snapshots = new Map<string, CachedDatabaseSnapshot>();
  const rowCaches = new Map<string, { version: string; rows: Map<number, CachedRow> }>();
  if (typeof document !== "object" || document === null) return { snapshots, rowCaches };
  const root = document as {
    readonly version?: unknown;
    readonly strings?: unknown;
    readonly databases?: unknown;
  };
  const strings = root.strings;
  if (
    root.version !== OPENCODE_CACHE_VERSION ||
    !Array.isArray(strings) ||
    !strings.every((value): value is string => typeof value === "string") ||
    typeof root.databases !== "object" ||
    root.databases === null
  ) {
    return { snapshots, rowCaches };
  }
  const stringAt = (index: unknown): string | undefined =>
    typeof index === "number" ? strings[index] : undefined;
  const decodeRecordFields = (
    timestampMs: unknown,
    modelIndex: unknown,
    rateModelIndex: unknown,
    sessionIndex: unknown,
    uncachedInputTokens: unknown,
    cachedInputTokens: unknown,
    cacheCreationTokens: unknown,
    outputTokens: unknown,
    reasoningTokens: unknown,
    reportedCostUsd: unknown,
    rawDedupeKey: unknown,
    compactDedupeKey: boolean,
  ): UsageRecord | null => {
    const model = stringAt(modelIndex);
    const rateModel = rateModelIndex === null ? undefined : stringAt(rateModelIndex);
    const sessionId = stringAt(sessionIndex);
    if (
      !isFiniteNumber(timestampMs) ||
      model === undefined ||
      (rateModelIndex !== null && rateModel === undefined) ||
      sessionId === undefined ||
      !isFiniteNumber(uncachedInputTokens) ||
      !isFiniteNumber(cachedInputTokens) ||
      !isFiniteNumber(cacheCreationTokens) ||
      !isFiniteNumber(outputTokens) ||
      !isFiniteNumber(reasoningTokens) ||
      (reportedCostUsd !== null && !isFiniteNumber(reportedCostUsd)) ||
      (rawDedupeKey !== null && typeof rawDedupeKey !== "string")
    ) {
      return null;
    }
    return {
      provider: "opencode",
      timestampMs,
      model,
      ...(rateModel === undefined ? {} : { rateModel }),
      sessionId,
      totals: {
        uncachedInputTokens,
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens,
        reasoningTokens,
      },
      reportedCostUsd,
      speed: "standard",
      dedupeKey: compactDedupeKey ? decodeOpenCodeDedupeKey(rawDedupeKey) : rawDedupeKey,
    };
  };
  for (const [dbPath, raw] of Object.entries(root.databases as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Partial<SerializedOpenCodeSnapshot>;
    if (typeof entry.s !== "string" || !isFiniteNumber(entry.c)) continue;
    const records: UsageRecord[] = [];
    let valid = true;
    if (Array.isArray(entry.rf)) {
      if (entry.rf.length % RECORD_STRIDE !== 0) continue;
      for (let i = 0; i < entry.rf.length; i += RECORD_STRIDE) {
        const record = decodeRecordFields(
          entry.rf[i],
          entry.rf[i + 1],
          entry.rf[i + 2],
          entry.rf[i + 3],
          entry.rf[i + 4],
          entry.rf[i + 5],
          entry.rf[i + 6],
          entry.rf[i + 7],
          entry.rf[i + 8],
          entry.rf[i + 9],
          entry.rf[i + 10],
          true,
        );
        if (record === null) {
          valid = false;
          break;
        }
        records.push(record);
      }
    } else {
      continue;
    }
    if (!valid) continue;
    snapshots.set(dbPath, {
      fullStamp: entry.s,
      coveredSinceMs: entry.c,
      missingTables: entry.mt === true,
      records,
    });
    if (typeof entry.rc === "object" && entry.rc !== null) {
      for (const table of OPENCODE_TABLES) {
        const rawTable = (entry.rc as Record<string, unknown>)[table];
        if (typeof rawTable !== "object" || rawTable === null) continue;
        const tableEntry = rawTable as Partial<SerializedOpenCodeTableCache> & {
          readonly d?: true;
        };
        if (
          typeof tableEntry.v !== "string" ||
          !Array.isArray(tableEntry.m) ||
          tableEntry.m.length % ROW_META_STRIDE !== 0
        ) {
          continue;
        }
        const deltaEncoded = tableEntry.d === true;
        const rows = new Map<number, CachedRow>();
        let tableValid = true;
        for (let i = 0; i < tableEntry.m.length; i += ROW_META_STRIDE) {
          const rowId = tableEntry.m[i];
          const idIndex = tableEntry.m[i + 1];
          const rawUpdated = tableEntry.m[i + 2];
          const size = tableEntry.m[i + 3];
          const rawCreated = tableEntry.m[i + 4];
          const recordIndex = tableEntry.m[i + 5];
          if (
            !isFiniteNumber(rowId) ||
            (rawUpdated !== null && !isFiniteNumber(rawUpdated)) ||
            (size !== null && !isFiniteNumber(size)) ||
            (rawCreated !== null && !isFiniteNumber(rawCreated)) ||
            typeof recordIndex !== "number" ||
            !Number.isInteger(recordIndex) ||
            recordIndex < -1 ||
            recordIndex >= records.length
          ) {
            tableValid = false;
            break;
          }
          const record = recordIndex === -1 ? null : (records[recordIndex] ?? null);
          const created =
            rawCreated === null
              ? null
              : deltaEncoded && record !== null
                ? record.timestampMs + rawCreated
                : rawCreated;
          const updated =
            rawUpdated === null
              ? null
              : deltaEncoded && created !== null
                ? created + rawUpdated
                : rawUpdated;
          let id: string | undefined;
          if (idIndex === null) {
            if (record?.dedupeKey?.startsWith(OPENCODE_DEDUPE_PREFIX)) {
              id = record.dedupeKey.slice(OPENCODE_DEDUPE_PREFIX.length);
            }
          } else {
            id = stringAt(idIndex);
          }
          if (id === undefined) {
            tableValid = false;
            break;
          }
          rows.set(rowId, { id, updated, size, created, record });
        }
        if (tableValid && rows.size > 0) {
          rowCaches.set(`${dbPath}\0${table}`, { version: tableEntry.v, rows });
        }
      }
    }
  }
  return { snapshots, rowCaches };
}

const loadDiskCacheForStateDir = Effect.fn("openCodeUsageReader.loadDiskCache")(function* (
  stateDir: string,
) {
  let cachedLoad = loadedStateDirs.get(stateDir);
  if (cachedLoad === undefined) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cachePath = path.join(stateDir, OPENCODE_CACHE_FILE_NAME);
    cachedLoad = yield* Effect.cached(
      fileSystem.readFileString(cachePath).pipe(
        Effect.flatMap((raw) => decodeCacheFile(raw)),
        Effect.catchCause(() => Effect.succeed(null)),
        Effect.map((document) => {
          const decoded = decodeOpenCodeCache(document);
          for (const [dbPath, snapshot] of decoded.snapshots) {
            if (!dbSnapshotCache.has(dbPath)) dbSnapshotCache.set(dbPath, snapshot);
          }
          for (const [key, tableCache] of decoded.rowCaches) {
            if (!rowCache.has(key)) rowCache.set(key, tableCache);
          }
        }),
      ),
    );
    loadedStateDirs.set(stateDir, cachedLoad);
  }
  yield* cachedLoad;
});

const schedulePersistForStateDir = Effect.fnUntraced(function* (stateDir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let state = persistStateByDir.get(stateDir);
  if (state === undefined) {
    state = {
      dirty: false,
      lock: Semaphore.makeUnsafe(1),
      debounceFiber: undefined,
      pendingPersists: new Set(),
      write: undefined,
    };
    persistStateByDir.set(stateDir, state);
  }
  state.dirty = true;
  if (state.debounceFiber !== undefined) return;
  const cachePath = path.join(stateDir, OPENCODE_CACHE_FILE_NAME);
  const persistState = state;
  const write = Effect.gen(function* () {
    if (!persistState.dirty) return;
    persistState.dirty = false;
    yield* Effect.sync(() => encodeOpenCodeCache(dbSnapshotCache)).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: cachePath, contents })),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.catchCause(() =>
        Effect.sync(() => {
          persistState.dirty = true;
        }),
      ),
    );
  }).pipe(persistState.lock.withPermit);
  const trackWrite = Effect.forkDetach(write).pipe(
    Effect.map((fiber) => {
      persistState.pendingPersists.add(fiber);
      fiber.addObserver(() => persistState.pendingPersists.delete(fiber));
      return fiber;
    }),
  );
  persistState.write = trackWrite.pipe(Effect.flatMap(Fiber.await), Effect.asVoid);
  persistState.debounceFiber = yield* Effect.forkDetach(
    Effect.sleep(Duration.millis(PERSIST_DEBOUNCE_MS)).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          persistState.debounceFiber = undefined;
        }),
      ),
      Effect.andThen(trackWrite),
      Effect.asVoid,
    ),
  );
});

export const awaitOpenCodeUsageCachePersisted = (stateDir: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    const state = persistStateByDir.get(stateDir);
    if (state === undefined) return Effect.void;
    const waiting = state.debounceFiber;
    state.debounceFiber = undefined;
    return (waiting !== undefined ? Fiber.interrupt(waiting) : Effect.void).pipe(
      Effect.andThen(Fiber.awaitAll([...state.pendingPersists])),
      Effect.andThen(
        Effect.suspend(() =>
          state.dirty && state.write !== undefined ? state.write : Effect.void,
        ),
      ),
      Effect.asVoid,
    );
  });

const preciseStat = (target: string) =>
  Effect.tryPromise({
    try: () => NodeFSP.stat(target, { bigint: true }),
    catch: () => undefined,
  }).pipe(Effect.option);

const isNotFound = (cause: PlatformError.PlatformError) => cause.reason._tag === "NotFound";
const MESSAGE_PAGE_SIZE = 512;
const COLD_SCAN_PAGE_SIZE = 2048;
// Switch from index lookup to sequential table scan when at least 1/8 of rows match the window.
const SEQ_SCAN_SELECTIVITY_DENOMINATOR = 8;

const LEGACY_STAT_CONCURRENCY = 4;

// Batch stats so huge directories do not stay in memory.
const LEGACY_STAT_BATCH = 256;

interface OpenCodeWorkerReusableTable {
  readonly version: string;
  readonly rowIds: Float64Array;
  readonly ids: readonly unknown[];
  readonly updated: readonly unknown[];
  readonly sizes: readonly unknown[];
}

interface OpenCodeWorkerColdTableResult {
  readonly mode: "cold";
  readonly table: (typeof OPENCODE_TABLES)[number];
  readonly version: string;
  readonly scannedRows: number;
  readonly scannedPages: number;
  readonly strings: readonly string[];
  readonly nums: Float64Array;
  readonly idxs: Int32Array;
  readonly dedupeIds: readonly (string | null)[];
  readonly extraRecords: readonly UsageRecord[];
  readonly rowMeta: {
    readonly rowIds: Float64Array;
    readonly ids: readonly unknown[];
    readonly updated: readonly unknown[];
    readonly sizes: readonly unknown[];
    readonly created: readonly unknown[];
    readonly recordIndexes: Int32Array;
  } | null;
}

interface OpenCodeWorkerDiffTableResult {
  readonly mode: "diff";
  readonly table: (typeof OPENCODE_TABLES)[number];
  readonly version: string;
  readonly scannedRows: number;
  readonly scannedPages: number;
  readonly listedRowIds: Float64Array;
  readonly listedSeqs: Float64Array | null;
  readonly misses: ReadonlyArray<{
    readonly rowId: number;
    readonly id: unknown;
    readonly updated: unknown;
    readonly size: unknown;
    readonly created: unknown;
    readonly record: UsageRecord | null;
  }>;
}

type OpenCodeWorkerMessage =
  | {
      readonly ok: true;
      readonly missingTables: boolean;
      readonly sessionStarts: ReadonlyArray<readonly [string, number]>;
      readonly forks: ReadonlyArray<
        readonly [
          string,
          { readonly parent: string; readonly lastCopiedSeq: number; readonly created: number },
        ]
      >;
      readonly tables: ReadonlyArray<OpenCodeWorkerColdTableResult | OpenCodeWorkerDiffTableResult>;
    }
  | {
      readonly ok: false;
      readonly sqlError: true;
    };

// Inline worker source so bundled/single-executable builds can run OpenCode SQLite scans and
// JSON parsing off the main thread for both WAL and non-WAL databases.
const openCodeWorkerSource = `
const { DatabaseSync } = require("node:sqlite");
const { parentPort, workerData } = require("node:worker_threads");

const OPENCODE_TABLES = ["message", "session_message"];
const MESSAGE_PAGE_SIZE = ${MESSAGE_PAGE_SIZE};
const COLD_SCAN_PAGE_SIZE = ${COLD_SCAN_PAGE_SIZE};
const SEQ_SCAN_SELECTIVITY_DENOMINATOR = ${SEQ_SCAN_SELECTIVITY_DENOMINATOR};
const OPENCODE_DEDUPE_PREFIX = "opencode:";
const LITELLM_PREFIXES = new Map(${JSON.stringify([...LITELLM_PREFIXES])});
const OPENCODE_GATEWAYS = new Set(${JSON.stringify([...OPENCODE_GATEWAYS])});
const FREE_GATEWAY_MODELS = new Set(${JSON.stringify([...FREE_GATEWAY_MODELS])});
const NVIDIA_MAKER_PREFIXES = new Map(${JSON.stringify([...NVIDIA_MAKER_PREFIXES])});

function nvidiaRateModel(model) {
  const slash = model.indexOf("/");
  const maker = NVIDIA_MAKER_PREFIXES.get(model.slice(0, slash));
  return slash === -1 || maker === undefined ? undefined : maker + model.slice(slash);
}
function object(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}
function tokens(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}
function text(value) {
  return typeof value === "string" ? value : "";
}
function parseOpenCodeObject(parsed, fallback) {
  const message = object(parsed);
  if (message.role !== undefined && message.role !== "assistant") return null;
  const usage = object(message.tokens);
  const cache = object(usage.cache);
  const modelReference = object(message.model);
  const model = text(modelReference.id) || text(modelReference.modelID) || text(message.modelID);
  const providerId = text(modelReference.providerID) || text(message.providerID);
  const timestampMs = object(message.time).created ?? fallback.timestampMs;
  if (!model || typeof timestampMs !== "number" || !Number.isFinite(timestampMs)) return null;
  const reasoningTokens = tokens(usage.reasoning);
  const uncachedInputTokens = tokens(usage.input);
  const cachedInputTokens = tokens(cache.read);
  const cacheCreationTokens = tokens(cache.write);
  const outputTokens = tokens(usage.output) + reasoningTokens;
  const id = fallback.id || text(message.id);
  const cost = message.cost;
  const paid = typeof cost === "number" && Number.isFinite(cost) && cost > 0;
  if (uncachedInputTokens + cachedInputTokens + cacheCreationTokens + outputTokens === 0 && !paid) {
    return null;
  }
  const prefix = LITELLM_PREFIXES.get(providerId);
  const rateModel =
    prefix !== undefined && !model.includes("/")
      ? prefix + "/" + model
      : providerId === "nvidia"
        ? nvidiaRateModel(model)
        : undefined;
  const free =
    OPENCODE_GATEWAYS.has(providerId) &&
    (model.endsWith("-free") || FREE_GATEWAY_MODELS.has(providerId + "/" + model));
  return {
    timestampMs,
    model,
    rateModel,
    sessionId: fallback.sessionId || text(message.sessionID),
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
    reportedCostUsd: paid || (free && cost === 0) ? cost : null,
    dedupeId: id || null,
  };
}
function parseOpenCodeMessage(source, fallback) {
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch {
    return null;
  }
  const item = parseOpenCodeObject(parsed, fallback);
  if (item === null) return null;
  return {
    provider: "opencode",
    timestampMs: item.timestampMs,
    model: item.model,
    ...(item.rateModel === undefined ? {} : { rateModel: item.rateModel }),
    sessionId: item.sessionId,
    totals: {
      uncachedInputTokens: item.uncachedInputTokens,
      cachedInputTokens: item.cachedInputTokens,
      cacheCreationTokens: item.cacheCreationTokens,
      outputTokens: item.outputTokens,
      reasoningTokens: item.reasoningTokens,
    },
    reportedCostUsd: item.reportedCostUsd,
    speed: "standard",
    dedupeKey: item.dedupeId ? OPENCODE_DEDUPE_PREFIX + item.dedupeId : null,
  };
}

const { dbPath, fullStamp, identity, sinceMs, reusableByTable } = workerData;
let db;
let payload = null;
let transferList = [];
try {
  db = new DatabaseSync(dbPath, { readOnly: true, allowExtension: false });
  db.exec("PRAGMA busy_timeout = 100");
  try { db.exec("PRAGMA cache_size = -32768"); } catch {}
  try { db.exec("PRAGMA mmap_size = 1073741824"); } catch {}
  db.exec("BEGIN");

  const tables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
  );
  const missingTables = !tables.has("message") && !tables.has("session_message");
  const columnsOf = (table) =>
    new Set(db.prepare("PRAGMA table_info(" + table + ")").all().map((row) => row.name));

  // A fork copies its parent's messages through the boundary under new ids, keeping seq,
  // creation time and data. Resolve each fork to its last copied seq so copies deduplicate.
  const forks = new Map();
  if (
    tables.has("session_v2") &&
    tables.has("session_message") &&
    columnsOf("session_message").has("seq") &&
    columnsOf("session_v2").has("fork_boundary")
  ) {
    const resolved = db
      .prepare(
        "SELECT fork.id, fork.fork_session_id AS parent, fork.time_created AS created, " +
          "(SELECT MAX(copied.seq) FROM session_message AS copied " +
          " WHERE copied.session_id = fork.fork_session_id " +
          "   AND CASE json_extract(fork.fork_boundary, '$.type') " +
          "     WHEN 'through' THEN copied.seq <= boundary.seq " +
          "     WHEN 'before' THEN copied.seq < boundary.seq " +
          "   END) AS last_copied_seq " +
          "FROM session_v2 AS fork " +
          "JOIN session_message AS boundary " +
          "  ON boundary.session_id = fork.fork_session_id " +
          " AND boundary.id = json_extract(fork.fork_boundary, '$.messageID') " +
          "WHERE fork.fork_session_id IS NOT NULL AND json_valid(fork.fork_boundary)",
      )
      .all();
    for (const row of resolved) {
      if (typeof row.last_copied_seq !== "number" || typeof row.created !== "number") continue;
      forks.set(text(row.id), {
        parent: text(row.parent),
        lastCopiedSeq: row.last_copied_seq,
        created: row.created,
      });
    }
  }
  const original = (sessionId, seq, created) => {
    const visited = new Set();
    let session = sessionId;
    for (
      let fork = forks.get(session);
      fork !== undefined && seq <= fork.lastCopiedSeq && created < fork.created && !visited.has(session);
      fork = forks.get(session)
    ) {
      visited.add(session);
      session = fork.parent;
    }
    return session + ":" + seq;
  };

  const validAssistant =
    "CASE WHEN typeof(data) = 'text' AND json_valid(data) " +
    "THEN json_type(data, '$.role') IS NULL OR data ->> '$.role' = 'assistant' END";
  const projectedJson =
    "json_object(" +
    "'tokens', data -> '$.tokens', 'cost', data -> '$.cost', " +
    "'model', data -> '$.model', 'modelID', data -> '$.modelID', " +
    "'providerID', data -> '$.providerID', " +
    "'time', data -> '$.time', 'id', data -> '$.id', 'sessionID', data -> '$.sessionID'" +
    ")";

  const tableResults = [];

  for (const table of OPENCODE_TABLES) {
    if (!tables.has(table)) continue;
    const columns = columnsOf(table);
    const timestamp = columns.has("time_created") ? "time_created" : "NULL";
    const updated = columns.has("time_updated") ? "time_updated" : "NULL";
    const lineage = table === "session_message" && forks.size > 0 && columns.has("seq") ? "seq" : "NULL";
    // Without time_updated an in-place edit can keep the byte length, so any DB write invalidates rows.
    const version = updated === "NULL" ? fullStamp : identity;
    const rawReusable = reusableByTable[table];
    const reusable = rawReusable && rawReusable.version === version ? rawReusable : undefined;

    let useSeqScan = timestamp === "NULL";
    if (timestamp !== "NULL") {
      const plan = db
        .prepare("EXPLAIN QUERY PLAN SELECT 1 FROM " + table + " WHERE time_created >= ?")
        .all(sinceMs);
      const usesTimeIndex = plan.some(
        (step) => typeof step.detail === "string" && step.detail.includes("USING COVERING INDEX"),
      );
      if (!usesTimeIndex) {
        useSeqScan = true;
      } else {
        const maxRow = db.prepare("SELECT MAX(rowid) AS max_rid FROM " + table).get();
        const countRow = db
          .prepare("SELECT COUNT(*) AS cnt FROM " + table + " WHERE time_created >= ?")
          .get(sinceMs);
        const maxRid = typeof maxRow?.max_rid === "number" ? maxRow.max_rid : 0;
        const inWindow = typeof countRow?.cnt === "number" ? countRow.cnt : 0;
        useSeqScan = maxRid === 0 || inWindow * SEQ_SCAN_SELECTIVITY_DENOMINATOR >= maxRid;
      }
    }

    // OpenCode 2 records a compaction request's spend on its compaction message.
    const predicates = table === "session_message" ? ["type IN ('assistant', 'compaction')"] : [];
    if (timestamp !== "NULL") {
      predicates.push(useSeqScan ? "+time_created >= ?" : "time_created >= ?");
    }
    const whereClause = predicates.length ? "WHERE " + predicates.join(" AND ") : "";

    if (reusable === undefined && useSeqScan) {
      const keepRowMeta = version !== fullStamp;
      const selectCols =
        (keepRowMeta
          ? "rowid AS row_id, " + updated + " AS updated, octet_length(data) AS size, "
          : "") +
        "id, session_id, " + timestamp + " AS created, " + lineage + " AS seq, " +
        "CASE " +
          "WHEN typeof(data) = 'text' AND octet_length(data) <= 8192 THEN data " +
          "WHEN " + validAssistant + " THEN " + projectedJson + " " +
        "END AS data";
      const stmt = db.prepare(
        "SELECT " + selectCols + " FROM " + table + " " + whereClause + " ORDER BY rowid",
      );
      const iter = timestamp === "NULL" ? stmt.iterate() : stmt.iterate(sinceMs);
      const originals = new Set();
      const strings = [];
      const stringMap = new Map();
      const intern = (value) => {
        let index = stringMap.get(value);
        if (index === undefined) {
          index = strings.length;
          strings.push(value);
          stringMap.set(value, index);
        }
        return index;
      };
      let cap = 1024;
      let nums = new Float64Array(cap * 7);
      let idxs = new Int32Array(cap * 3);
      const dedupeIds = [];
      let count = 0;
      const extraRecords = [];
      const rowIdsList = keepRowMeta ? [] : null;
      const ids = keepRowMeta ? [] : null;
      const updatedList = keepRowMeta ? [] : null;
      const sizes = keepRowMeta ? [] : null;
      const createdList = keepRowMeta ? [] : null;
      const recordIndexesList = keepRowMeta ? [] : null;
      let scannedRows = 0;

      for (const row of iter) {
        scannedRows++;
        let recIdx = -1;
        let dedupeId = null;
        if (typeof row.data === "string") {
          let parsed;
          try {
            parsed = JSON.parse(row.data);
          } catch {
            parsed = null;
          }
          const item =
            parsed !== null
              ? parseOpenCodeObject(parsed, {
                  id: text(row.id),
                  sessionId: text(row.session_id),
                  ...(typeof row.created === "number" ? { timestampMs: row.created } : {}),
                })
              : null;
          if (item !== null) {
            dedupeId = item.dedupeId;
            let dupFork = false;
            if (typeof row.seq === "number") {
              const copyOf = original(item.sessionId, row.seq, item.timestampMs);
              if (originals.has(copyOf)) dupFork = true;
              else originals.add(copyOf);
            }
            if (!dupFork && item.timestampMs >= sinceMs) {
              if (count === cap) {
                cap *= 2;
                const nextNums = new Float64Array(cap * 7);
                nextNums.set(nums);
                nums = nextNums;
                const nextIdxs = new Int32Array(cap * 3);
                nextIdxs.set(idxs);
                idxs = nextIdxs;
              }
              const nb = count * 7;
              nums[nb] = item.timestampMs;
              nums[nb + 1] = item.uncachedInputTokens;
              nums[nb + 2] = item.cachedInputTokens;
              nums[nb + 3] = item.cacheCreationTokens;
              nums[nb + 4] = item.outputTokens;
              nums[nb + 5] = item.reasoningTokens;
              nums[nb + 6] = item.reportedCostUsd === null ? Number.NaN : item.reportedCostUsd;
              const ib = count * 3;
              idxs[ib] = intern(item.model);
              idxs[ib + 1] = item.rateModel === undefined ? -1 : intern(item.rateModel);
              idxs[ib + 2] = intern(item.sessionId);
              dedupeIds.push(dedupeId);
              recIdx = count;
              count++;
            } else if (keepRowMeta) {
              recIdx = -(extraRecords.length + 2);
              extraRecords.push({
                provider: "opencode",
                timestampMs: item.timestampMs,
                model: item.model,
                ...(item.rateModel === undefined ? {} : { rateModel: item.rateModel }),
                sessionId: item.sessionId,
                totals: {
                  uncachedInputTokens: item.uncachedInputTokens,
                  cachedInputTokens: item.cachedInputTokens,
                  cacheCreationTokens: item.cacheCreationTokens,
                  outputTokens: item.outputTokens,
                  reasoningTokens: item.reasoningTokens,
                },
                reportedCostUsd: item.reportedCostUsd,
                speed: "standard",
                dedupeKey: dedupeId ? OPENCODE_DEDUPE_PREFIX + dedupeId : null,
              });
            }
          }
        }
        if (keepRowMeta) {
          rowIdsList.push(row.row_id);
          // undefined (distinct from SQL NULL) signals that row.id matches record.dedupeKey.
          ids.push(
            recIdx >= 0 && typeof row.id === "string" && dedupeId === row.id ? undefined : row.id,
          );
          updatedList.push(row.updated);
          sizes.push(row.size);
          createdList.push(row.created);
          recordIndexesList.push(recIdx);
        }
      }

      const outNums = nums.slice(0, count * 7);
      const outIdxs = idxs.slice(0, count * 3);
      transferList.push(outNums.buffer, outIdxs.buffer);
      let rowMeta = null;
      if (keepRowMeta) {
        const rowIds = Float64Array.from(rowIdsList);
        const recordIndexes = Int32Array.from(recordIndexesList);
        transferList.push(rowIds.buffer, recordIndexes.buffer);
        rowMeta = {
          rowIds,
          ids,
          updated: updatedList,
          sizes,
          created: createdList,
          recordIndexes,
        };
      }
      tableResults.push({
        mode: "cold",
        table,
        version,
        scannedRows,
        scannedPages: scannedRows === 0 ? 0 : Math.ceil(scannedRows / COLD_SCAN_PAGE_SIZE),
        strings,
        nums: outNums,
        idxs: outIdxs,
        dedupeIds,
        extraRecords,
        rowMeta,
      });
      continue;
    }

    const listStmt = db.prepare(
      "SELECT rowid AS row_id, id, " + updated + " AS updated, octet_length(data) AS size, " +
        timestamp + " AS created, " + lineage + " AS seq " +
        "FROM " + table + " " + whereClause,
    );
    const listed = (timestamp === "NULL" ? listStmt.all() : listStmt.all(sinceMs)).sort(
      (a, b) => a.row_id - b.row_id,
    );
    const reusableIndex = new Map();
    if (reusable !== undefined) {
      for (let i = 0; i < reusable.rowIds.length; i++) {
        reusableIndex.set(reusable.rowIds[i], i);
      }
    }
    const misses = [];
    const listedRowIds = new Float64Array(listed.length);
    const listedSeqs = lineage === "seq" ? new Float64Array(listed.length) : null;
    for (let i = 0; i < listed.length; i++) {
      const row = listed[i];
      listedRowIds[i] = row.row_id;
      if (listedSeqs !== null) {
        listedSeqs[i] = typeof row.seq === "number" ? row.seq : Number.NaN;
      }
      const hitIdx = reusableIndex.get(row.row_id);
      if (
        hitIdx === undefined ||
        reusable.updated[hitIdx] !== row.updated ||
        reusable.sizes[hitIdx] !== row.size ||
        reusable.ids[hitIdx] !== row.id
      ) {
        misses.push(row);
      }
    }
    const parsedMisses = [];
    let scannedPages = 0;
    for (let start = 0; start < misses.length; start += MESSAGE_PAGE_SIZE) {
      const page = misses.slice(start, start + MESSAGE_PAGE_SIZE);
      scannedPages++;
      const placeholders = page.map(() => "?").join(", ");
      const rows = db
        .prepare(
          "SELECT rowid AS row_id, id, session_id, " + timestamp + " AS created, " +
            projectedJson + " AS data " +
            "FROM " + table + " " +
            "WHERE rowid IN (" + placeholders + ") AND " + validAssistant + " " +
            "ORDER BY rowid",
        )
        .all(...page.map((row) => row.row_id));
      const parsed = new Map();
      for (const row of rows) {
        parsed.set(
          row.row_id,
          parseOpenCodeMessage(text(row.data), {
            id: text(row.id),
            sessionId: text(row.session_id),
            ...(typeof row.created === "number" ? { timestampMs: row.created } : {}),
          }),
        );
      }
      for (const row of page) {
        parsedMisses.push({
          rowId: row.row_id,
          id: row.id,
          updated: row.updated,
          size: row.size,
          created: row.created,
          record: parsed.get(row.row_id) ?? null,
        });
      }
    }
    transferList.push(listedRowIds.buffer);
    if (listedSeqs !== null) transferList.push(listedSeqs.buffer);
    tableResults.push({
      mode: "diff",
      table,
      version,
      scannedRows: listed.length,
      scannedPages,
      listedRowIds,
      listedSeqs,
      misses: parsedMisses,
    });
  }

  const sessionStarts = tables.has("message") && tables.has("session") && columnsOf("session").has("time_created")
    ? db.prepare("SELECT id, time_created FROM session").all().map(row => [row.id, row.time_created])
    : [];
  payload = { ok: true, missingTables, sessionStarts, forks: [...forks], tables: tableResults };
} catch {
  payload = { ok: false, sqlError: true };
  transferList = [];
} finally {
  if (db !== undefined) {
    try { db.exec("ROLLBACK"); } catch {}
    try { db.close(); } catch {}
  }
}
parentPort.postMessage(payload, transferList);
`;

const scanDatabaseInWorker = (
  dbPath: string,
  fullStamp: string,
  identity: string,
  sinceMs: number,
  sentReusable: ReadonlyMap<
    string,
    { readonly version: string; readonly rows: ReadonlyMap<number, CachedRow> }
  >,
): Effect.Effect<OpenCodeWorkerMessage | null> =>
  Effect.callback<OpenCodeWorkerMessage | null>((resume) => {
    const reusableByTable: Record<string, OpenCodeWorkerReusableTable> = {};
    for (const table of OPENCODE_TABLES) {
      const previous = sentReusable.get(table);
      if (
        previous === undefined ||
        previous.rows.size === 0 ||
        (previous.version !== identity && previous.version !== fullStamp)
      ) {
        continue;
      }
      const size = previous.rows.size;
      const rowIds = new Float64Array(size);
      const ids: unknown[] = new Array(size);
      const updated: unknown[] = new Array(size);
      const sizes: unknown[] = new Array(size);
      let i = 0;
      for (const [rowId, entry] of previous.rows) {
        rowIds[i] = rowId;
        ids[i] = entry.id;
        updated[i] = entry.updated;
        sizes[i] = entry.size;
        i++;
      }
      reusableByTable[table] = {
        version: previous.version,
        rowIds,
        ids,
        updated,
        sizes,
      };
    }

    let settled = false;
    const finish = (value: OpenCodeWorkerMessage | null) => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(value));
    };

    let worker: NodeWorkerThreads.Worker;
    try {
      worker = new NodeWorkerThreads.Worker(openCodeWorkerSource, {
        eval: true,
        workerData: { dbPath, fullStamp, identity, sinceMs, reusableByTable },
      });
    } catch {
      finish(null);
      return;
    }

    worker.once("message", (message: OpenCodeWorkerMessage) => {
      finish(message);
    });
    worker.once("error", () => {
      finish(null);
    });
    worker.once("exit", () => {
      finish(null);
    });

    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        void worker.terminate();
      }
    });
  });

export const readOpenCodeUsage = Effect.fn("readOpenCodeUsage")(function* (
  root: string,
  sinceMs: number,
  retentionCutoffMs = sinceMs,
  options?: { readonly stateDir?: string },
): Effect.fn.Return<OpenCodeUsageReadResult, never, FileSystem.FileSystem | Path.Path> {
  const scanSeq = ++nextRootScanSeq;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (options?.stateDir !== undefined) {
    yield* loadDiskCacheForStateDir(options.stateDir);
  }
  const files: { path: string; records: UsageRecord[] }[] = [];
  const seen = new Set<string>();
  let found = false;
  let error = false;
  let databaseRows = 0;
  let databasePages = 0;
  let snapshotChanged = false;
  const append = (records: UsageRecord[], record: UsageRecord | null) => {
    if (record === null || record.timestampMs < sinceMs) return;
    if (record.dedupeKey !== null) {
      if (seen.has(record.dedupeKey)) return;
      seen.add(record.dedupeKey);
    }
    records.push(record);
  };

  const databases = yield* fileSystem.readDirectory(root).pipe(
    Effect.flatMap((names) =>
      Effect.filter(
        names.filter((name) => OPENCODE_DB_NAME_PATTERN.test(name)),
        (name) =>
          fileSystem.lstat(path.join(root, name)).pipe(
            Effect.map((info) => info.type === "File"),
            Effect.catchTags({
              PlatformError: (cause) =>
                isNotFound(cause) ? Effect.succeed(false) : Effect.fail(cause),
            }),
          ),
      ),
    ),
    Effect.map((names) =>
      names.sort((a, b) =>
        a === "opencode.db" ? -1 : b === "opencode.db" ? 1 : a.localeCompare(b),
      ),
    ),
    Effect.catchTags({
      PlatformError: (cause) => {
        if (!isNotFound(cause)) error = true;
        return Effect.succeed([]);
      },
    }),
  );
  const dbScanResults = yield* Effect.forEach(
    databases,
    (name) =>
      Effect.gen(function* () {
        const dbPath = path.join(root, name);
        activeDbScans.set(dbPath, (activeDbScans.get(dbPath) ?? 0) + 1);
        return yield* getDbLock(dbPath)
          .withPermit(
            Effect.gen(function* () {
              // Taken before the snapshot opens, so a write that races the scan invalidates its rows.
              const [main, wal] = yield* Effect.forEach([dbPath, `${dbPath}-wal`], preciseStat);
              const stamp = (info: Option.Option<import("node:fs").BigIntStats>) =>
                Option.match(info, {
                  onNone: () => "none",
                  onSome: (stat) => `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
                });
              // Size and times of the main file change at every WAL checkpoint, so only the snapshot keys on
              // them; rows key on the file's identity and match their message id, as VACUUM renumbers rowids.
              const identity = Option.match(main!, {
                onNone: () => "none",
                onSome: (stat) => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`,
              });
              const fullStamp = `${identity}/${stamp(main!)}/${stamp(wal!)}`;
              const cachedSnapshot = dbSnapshotCache.get(dbPath);
              if (
                cachedSnapshot !== undefined &&
                cachedSnapshot.fullStamp === fullStamp &&
                cachedSnapshot.coveredSinceMs <= sinceMs
              ) {
                return {
                  path: dbPath,
                  fullStamp,
                  records: cachedSnapshot.records,
                  missingTables: cachedSnapshot.missingTables,
                  failed: false,
                  changed: false,
                  rows: 0,
                  pages: 0,
                };
              }
              return yield* dbScanPool.withPermit(
                Effect.gen(function* () {
                  let dbRecords: UsageRecord[] = [];
                  let sessionStarts = new Map<string, number>();
                  let missingTables = false;
                  let sqlFailed = false;
                  let scannedRows = 0;
                  let scannedPages = 0;
                  // Retain the exact rowCache generation sent to the worker so concurrent cleanup
                  // cannot discard unchanged rows before diff reconstruction completes.
                  const sentReusable = new Map<
                    string,
                    { readonly version: string; readonly rows: ReadonlyMap<number, CachedRow> }
                  >();
                  for (const table of OPENCODE_TABLES) {
                    const entry = rowCache.get(`${dbPath}\0${table}`);
                    if (entry !== undefined) sentReusable.set(table, entry);
                  }
                  const workerResult = yield* scanDatabaseInWorker(
                    dbPath,
                    fullStamp,
                    identity,
                    sinceMs,
                    sentReusable,
                  );
                  if (workerResult !== null) {
                    if (!workerResult.ok) {
                      sqlFailed = true;
                    } else {
                      missingTables = workerResult.missingTables;
                      sessionStarts = new Map(workerResult.sessionStarts);
                      const forks = new Map(workerResult.forks);
                      const original = (sessionId: string, seq: number, created: number) => {
                        const visited = new Set<string>();
                        let session = sessionId;
                        for (
                          let fork = forks.get(session);
                          fork !== undefined &&
                          seq <= fork.lastCopiedSeq &&
                          created < fork.created &&
                          !visited.has(session);
                          fork = forks.get(session)
                        ) {
                          visited.add(session);
                          session = fork.parent;
                        }
                        return `${session}:${seq}`;
                      };
                      const originals = new Set<string>();
                      for (const tableResult of workerResult.tables) {
                        scannedRows += tableResult.scannedRows;
                        scannedPages += tableResult.scannedPages;
                        const key = `${dbPath}\0${tableResult.table}`;
                        if (tableResult.mode === "cold") {
                          const { nums, idxs, strings, dedupeIds } = tableResult;
                          const count = dedupeIds.length;
                          const tableRecords: UsageRecord[] = new Array(count);
                          for (let i = 0; i < count; i++) {
                            const nb = i * 7;
                            const ib = i * 3;
                            const rateModelIdx = idxs[ib + 1]!;
                            const cost = nums[nb + 6]!;
                            const dedupeId = dedupeIds[i]!;
                            const record: UsageRecord = {
                              provider: "opencode",
                              timestampMs: nums[nb]!,
                              model: strings[idxs[ib]!]!,
                              ...(rateModelIdx >= 0 ? { rateModel: strings[rateModelIdx]! } : {}),
                              sessionId: strings[idxs[ib + 2]!]!,
                              totals: {
                                uncachedInputTokens: nums[nb + 1]!,
                                cachedInputTokens: nums[nb + 2]!,
                                cacheCreationTokens: nums[nb + 3]!,
                                outputTokens: nums[nb + 4]!,
                                reasoningTokens: nums[nb + 5]!,
                              },
                              reportedCostUsd: Number.isNaN(cost) ? null : cost,
                              speed: "standard",
                              dedupeKey:
                                dedupeId !== null ? `${OPENCODE_DEDUPE_PREFIX}${dedupeId}` : null,
                            };
                            tableRecords[i] = record;
                            dbRecords.push(record);
                          }
                          if (tableResult.rowMeta !== null) {
                            const { rowIds, ids, updated, sizes, created, recordIndexes } =
                              tableResult.rowMeta;
                            const cached = new Map<number, CachedRow>();
                            const rowCount = rowIds.length;
                            for (let i = 0; i < rowCount; i++) {
                              const recIdx = recordIndexes[i]!;
                              const record =
                                recIdx >= 0
                                  ? (tableRecords[recIdx] ?? null)
                                  : recIdx <= -2
                                    ? (tableResult.extraRecords[-recIdx - 2] ?? null)
                                    : null;
                              const rawId = ids[i];
                              const id =
                                rawId === undefined &&
                                record?.dedupeKey?.startsWith(OPENCODE_DEDUPE_PREFIX)
                                  ? record.dedupeKey.slice(OPENCODE_DEDUPE_PREFIX.length)
                                  : rawId;
                              cached.set(rowIds[i]!, {
                                id,
                                updated: updated[i],
                                size: sizes[i],
                                created: created[i],
                                record,
                              });
                            }
                            rowCache.set(key, { version: tableResult.version, rows: cached });
                          } else {
                            rowCache.delete(key);
                          }
                        } else {
                          const previous = sentReusable.get(tableResult.table);
                          const reusable =
                            previous?.version === tableResult.version ? previous.rows : undefined;
                          const cached = new Map<number, CachedRow>();
                          for (const miss of tableResult.misses) {
                            cached.set(miss.rowId, {
                              id: miss.id,
                              updated: miss.updated,
                              size: miss.size,
                              created: miss.created,
                              record: miss.record,
                            });
                          }
                          for (let i = 0; i < tableResult.listedRowIds.length; i++) {
                            const rowId = tableResult.listedRowIds[i]!;
                            let entry = cached.get(rowId);
                            if (entry === undefined) {
                              entry = reusable?.get(rowId);
                              if (entry !== undefined) cached.set(rowId, entry);
                            }
                            const record = entry?.record ?? null;
                            const seq =
                              tableResult.listedSeqs === null
                                ? Number.NaN
                                : tableResult.listedSeqs[i]!;
                            if (record !== null && !Number.isNaN(seq)) {
                              const copyOf = original(record.sessionId, seq, record.timestampMs);
                              if (originals.has(copyOf)) continue;
                              originals.add(copyOf);
                            }
                            if (record !== null && record.timestampMs >= sinceMs) {
                              dbRecords.push(record);
                            }
                          }
                          for (const [rowId, entry] of reusable ?? []) {
                            const created = entry.created;
                            if (
                              typeof created === "number" &&
                              created < sinceMs &&
                              created >= retentionCutoffMs
                            ) {
                              cached.set(rowId, entry);
                            }
                          }
                          rowCache.set(key, { version: tableResult.version, rows: cached });
                        }
                      }
                    }
                  } else {
                    yield* Effect.gen(function* () {
                      const sql = yield* SqlClient.SqlClient;
                      // Fail promptly on live-writer locks instead of stalling the server.
                      yield* sql.unsafe("PRAGMA busy_timeout = 100");
                      yield* sql.unsafe("PRAGMA cache_size = -32768").pipe(Effect.ignore);
                      yield* sql.unsafe("PRAGMA mmap_size = 1073741824").pipe(Effect.ignore);
                      const tables = new Set(
                        (yield* sql.unsafe<{ readonly name: unknown }>(
                          "SELECT name FROM sqlite_master WHERE type = 'table'",
                        )).map((row) => row.name),
                      );
                      if (!tables.has("message") && !tables.has("session_message")) {
                        missingTables = true;
                      }
                      const columnsOf = (table: string) =>
                        sql
                          .unsafe<{ readonly name: unknown }>(`PRAGMA table_info(${table})`)
                          .pipe(Effect.map((rows) => new Set(rows.map((row) => row.name))));
                      if (
                        tables.has("message") &&
                        tables.has("session") &&
                        (yield* columnsOf("session")).has("time_created")
                      ) {
                        const rows = yield* sql.unsafe<{
                          readonly id: string;
                          readonly time_created: number;
                        }>("SELECT id, time_created FROM session");
                        sessionStarts = new Map(rows.map((row) => [row.id, row.time_created]));
                      }
                      const forks = new Map<
                        string,
                        {
                          readonly parent: string;
                          readonly lastCopiedSeq: number;
                          readonly created: number;
                        }
                      >();
                      if (
                        tables.has("session_v2") &&
                        tables.has("session_message") &&
                        (yield* columnsOf("session_message")).has("seq") &&
                        (yield* columnsOf("session_v2")).has("fork_boundary")
                      ) {
                        const resolved = yield* sql.unsafe<{
                          readonly id: unknown;
                          readonly parent: unknown;
                          readonly created: unknown;
                          readonly last_copied_seq: unknown;
                        }>(
                          `SELECT fork.id, fork.fork_session_id AS parent, fork.time_created AS created,
                         (SELECT MAX(copied.seq) FROM session_message AS copied
                          WHERE copied.session_id = fork.fork_session_id
                            AND CASE json_extract(fork.fork_boundary, '$.type')
                              WHEN 'through' THEN copied.seq <= boundary.seq
                              WHEN 'before' THEN copied.seq < boundary.seq
                            END) AS last_copied_seq
                       FROM session_v2 AS fork
                       JOIN session_message AS boundary
                         ON boundary.session_id = fork.fork_session_id
                        AND boundary.id = json_extract(fork.fork_boundary, '$.messageID')
                       WHERE fork.fork_session_id IS NOT NULL AND json_valid(fork.fork_boundary)`,
                        );
                        for (const row of resolved) {
                          if (
                            typeof row.last_copied_seq !== "number" ||
                            typeof row.created !== "number"
                          )
                            continue;
                          forks.set(text(row.id), {
                            parent: text(row.parent),
                            lastCopiedSeq: row.last_copied_seq,
                            created: row.created,
                          });
                        }
                      }
                      const original = (sessionId: string, seq: number, created: number) => {
                        const visited = new Set<string>();
                        let session = sessionId;
                        for (
                          let fork = forks.get(session);
                          fork !== undefined &&
                          seq <= fork.lastCopiedSeq &&
                          created < fork.created &&
                          !visited.has(session);
                          fork = forks.get(session)
                        ) {
                          visited.add(session);
                          session = fork.parent;
                        }
                        return `${session}:${seq}`;
                      };
                      const originals = new Set<string>();
                      const validAssistant = `CASE WHEN typeof(data) = 'text' AND json_valid(data)
                    THEN json_type(data, '$.role') IS NULL OR data ->> '$.role' = 'assistant' END`;
                      const projectedJson = `json_object(
                    'tokens', data -> '$.tokens', 'cost', data -> '$.cost',
                    'model', data -> '$.model', 'modelID', data -> '$.modelID',
                    'providerID', data -> '$.providerID',
                    'time', data -> '$.time', 'id', data -> '$.id', 'sessionID', data -> '$.sessionID'
                  )`;

                      for (const table of OPENCODE_TABLES) {
                        if (!tables.has(table)) continue;
                        const columns = yield* columnsOf(table);
                        const timestamp = columns.has("time_created") ? "time_created" : "NULL";
                        const updated = columns.has("time_updated") ? "time_updated" : "NULL";
                        const lineage =
                          table === "session_message" && forks.size > 0 && columns.has("seq")
                            ? "seq"
                            : "NULL";
                        const version = updated === "NULL" ? fullStamp : identity;
                        const key = `${dbPath}\0${table}`;
                        const previous = rowCache.get(key);
                        const reusable = previous?.version === version ? previous.rows : undefined;

                        let useSeqScan = timestamp === "NULL";
                        if (timestamp !== "NULL") {
                          const plan = yield* sql
                            .unsafe<{ readonly detail: unknown }>(
                              `EXPLAIN QUERY PLAN SELECT 1 FROM ${table} WHERE time_created >= ?`,
                              [sinceMs],
                            )
                            .pipe(Effect.withTracerEnabled(false));
                          const usesTimeIndex = plan.some(
                            (step) =>
                              typeof step.detail === "string" &&
                              step.detail.includes("USING COVERING INDEX"),
                          );
                          if (!usesTimeIndex) {
                            useSeqScan = true;
                          } else {
                            const maxRow = yield* sql
                              .unsafe<{ readonly max_rid: unknown }>(
                                `SELECT MAX(rowid) AS max_rid FROM ${table}`,
                              )
                              .pipe(Effect.withTracerEnabled(false));
                            const countRow = yield* sql
                              .unsafe<{ readonly cnt: unknown }>(
                                `SELECT COUNT(*) AS cnt FROM ${table} WHERE time_created >= ?`,
                                [sinceMs],
                              )
                              .pipe(Effect.withTracerEnabled(false));
                            const maxRid =
                              typeof maxRow[0]?.max_rid === "number" ? maxRow[0].max_rid : 0;
                            const inWindow =
                              typeof countRow[0]?.cnt === "number" ? countRow[0].cnt : 0;
                            useSeqScan =
                              maxRid === 0 || inWindow * SEQ_SCAN_SELECTIVITY_DENOMINATOR >= maxRid;
                          }
                        }

                        const predicates =
                          table === "session_message"
                            ? ["type IN ('assistant', 'compaction')"]
                            : [];
                        if (timestamp !== "NULL") {
                          predicates.push(useSeqScan ? "+time_created >= ?" : "time_created >= ?");
                        }
                        const cached = new Map<number, CachedRow>();

                        if (reusable === undefined && useSeqScan) {
                          let afterRowId: number | null = null;
                          while (true) {
                            const pagePredicates: string[] =
                              afterRowId === null ? predicates : ["rowid > ?", ...predicates];
                            const pageParams: unknown[] = [
                              ...(afterRowId === null ? [] : [afterRowId]),
                              ...(timestamp === "NULL" ? [] : [sinceMs]),
                              COLD_SCAN_PAGE_SIZE,
                            ];
                            scannedPages++;
                            const page: ReadonlyArray<{
                              readonly row_id: number;
                              readonly id: unknown;
                              readonly session_id: unknown;
                              readonly updated: unknown;
                              readonly size: unknown;
                              readonly created: unknown;
                              readonly seq: unknown;
                              readonly data: unknown;
                            }> = yield* sql
                              .unsafe<{
                                readonly row_id: number;
                                readonly id: unknown;
                                readonly session_id: unknown;
                                readonly updated: unknown;
                                readonly size: unknown;
                                readonly created: unknown;
                                readonly seq: unknown;
                                readonly data: unknown;
                              }>(
                                `SELECT rowid AS row_id, id, session_id, ${updated} AS updated,
                               octet_length(data) AS size, ${timestamp} AS created, ${lineage} AS seq,
                               CASE WHEN ${validAssistant} THEN ${projectedJson} END AS data
                             FROM ${table}
                             ${pagePredicates.length ? `WHERE ${pagePredicates.join(" AND ")}` : ""}
                             ORDER BY rowid
                             LIMIT ?`,
                                pageParams,
                              )
                              .pipe(Effect.withTracerEnabled(false));
                            scannedRows += page.length;
                            for (const row of page) {
                              const record =
                                typeof row.data === "string"
                                  ? parseOpenCodeMessage(row.data, {
                                      id: text(row.id),
                                      sessionId: text(row.session_id),
                                      ...(typeof row.created === "number"
                                        ? { timestampMs: row.created }
                                        : {}),
                                    })
                                  : null;
                              cached.set(row.row_id, {
                                id: row.id,
                                updated: row.updated,
                                size: row.size,
                                created: row.created,
                                record,
                              });
                              if (record !== null && typeof row.seq === "number") {
                                const copyOf = original(
                                  record.sessionId,
                                  row.seq,
                                  record.timestampMs,
                                );
                                if (originals.has(copyOf)) continue;
                                originals.add(copyOf);
                              }
                              if (record !== null && record.timestampMs >= sinceMs) {
                                dbRecords.push(record);
                              }
                            }
                            if (page.length < COLD_SCAN_PAGE_SIZE) break;
                            afterRowId = page.at(-1)!.row_id;
                            yield* Effect.yieldNow;
                          }
                          rowCache.set(key, { version, rows: cached });
                          continue;
                        }

                        const listed = (yield* sql.unsafe<{
                          readonly row_id: number;
                          readonly id: unknown;
                          readonly updated: unknown;
                          readonly size: unknown;
                          readonly created: unknown;
                          readonly seq: unknown;
                        }>(
                          `SELECT rowid AS row_id, id, ${updated} AS updated, octet_length(data) AS size,
                         ${timestamp} AS created, ${lineage} AS seq
                       FROM ${table}
                       ${predicates.length ? `WHERE ${predicates.join(" AND ")}` : ""}`,
                          timestamp === "NULL" ? [] : [sinceMs],
                        )).toSorted((a, b) => a.row_id - b.row_id);
                        scannedRows += listed.length;
                        const misses: typeof listed = [];
                        for (const row of listed) {
                          const hit = reusable?.get(row.row_id);
                          if (
                            hit &&
                            hit.updated === row.updated &&
                            hit.size === row.size &&
                            hit.id === row.id
                          ) {
                            cached.set(row.row_id, hit);
                          } else {
                            misses.push(row);
                          }
                        }
                        for (let start = 0; start < misses.length; start += MESSAGE_PAGE_SIZE) {
                          const page = misses.slice(start, start + MESSAGE_PAGE_SIZE);
                          scannedPages++;
                          const rows = yield* sql
                            .unsafe<{
                              readonly row_id: number;
                              readonly id: unknown;
                              readonly session_id: unknown;
                              readonly data: unknown;
                              readonly created: unknown;
                            }>(
                              `SELECT rowid AS row_id, id, session_id, ${timestamp} AS created,
                             ${projectedJson} AS data
                           FROM ${table}
                           WHERE rowid IN (${page.map(() => "?").join(", ")}) AND ${validAssistant}
                           ORDER BY rowid`,
                              page.map((row) => row.row_id),
                            )
                            .pipe(Effect.withTracerEnabled(false));
                          const parsed = new Map<number, UsageRecord | null>();
                          for (const row of rows) {
                            parsed.set(
                              row.row_id,
                              parseOpenCodeMessage(text(row.data), {
                                id: text(row.id),
                                sessionId: text(row.session_id),
                                ...(typeof row.created === "number"
                                  ? { timestampMs: row.created }
                                  : {}),
                              }),
                            );
                          }
                          for (const row of page) {
                            cached.set(row.row_id, {
                              id: row.id,
                              updated: row.updated,
                              size: row.size,
                              created: row.created,
                              record: parsed.get(row.row_id) ?? null,
                            });
                          }
                          yield* Effect.yieldNow;
                        }
                        for (const row of listed) {
                          const record = cached.get(row.row_id)!.record;
                          if (record !== null && typeof row.seq === "number") {
                            const copyOf = original(record.sessionId, row.seq, record.timestampMs);
                            if (originals.has(copyOf)) continue;
                            originals.add(copyOf);
                          }
                          if (record !== null && record.timestampMs >= sinceMs)
                            dbRecords.push(record);
                        }
                        for (const [rowId, entry] of reusable ?? []) {
                          const created = entry.created;
                          if (
                            typeof created === "number" &&
                            created < sinceMs &&
                            created >= retentionCutoffMs
                          ) {
                            cached.set(rowId, entry);
                          }
                        }
                        rowCache.set(key, { version, rows: cached });
                      }
                    }).pipe(
                      (read) =>
                        Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(read)),
                      NodeSqliteClient.readOnly,
                      Effect.provide(
                        NodeSqliteClient.layer({
                          filename: dbPath,
                          readonly: true,
                          writerWorker: true,
                        }).pipe(
                          Layer.catch(() =>
                            NodeSqliteClient.layer({ filename: dbPath, readonly: true }),
                          ),
                        ),
                      ),
                      Effect.catchTags({
                        SqlError: () => {
                          sqlFailed = true;
                          return Effect.void;
                        },
                      }),
                    );
                  }
                  dbRecords = omitCopiedReplies(dbRecords, sessionStarts);
                  if (!sqlFailed) {
                    dbSnapshotCache.set(dbPath, {
                      fullStamp,
                      coveredSinceMs: sinceMs,
                      missingTables,
                      records: dbRecords,
                    });
                  }
                  return {
                    path: dbPath,
                    fullStamp,
                    records: dbRecords,
                    missingTables,
                    failed: sqlFailed,
                    changed: !sqlFailed,
                    rows: scannedRows,
                    pages: scannedPages,
                  };
                }),
              );
            }),
          )
          .pipe(
            Effect.ensuring(
              Effect.sync(() => {
                const next = (activeDbScans.get(dbPath) ?? 1) - 1;
                if (next <= 0) activeDbScans.delete(dbPath);
                else activeDbScans.set(dbPath, next);
              }),
            ),
          );
      }),
    { concurrency: DB_SCAN_CONCURRENCY },
  );
  const dbStamps = new Map<string, string>();
  for (const scanned of dbScanResults) {
    found = true;
    databaseRows += scanned.rows;
    databasePages += scanned.pages;
    dbStamps.set(scanned.path, scanned.fullStamp);
    if (scanned.missingTables || scanned.failed) error = true;
    if (scanned.changed) snapshotChanged = true;
    let filtered: UsageRecord[] | null = null;
    for (let i = 0; i < scanned.records.length; i++) {
      const record = scanned.records[i]!;
      const drop =
        record.timestampMs < sinceMs || (record.dedupeKey !== null && seen.has(record.dedupeKey));
      if (drop) {
        if (filtered === null) {
          filtered = scanned.records.slice(0, i);
        }
        continue;
      }
      if (record.dedupeKey !== null) seen.add(record.dedupeKey);
      if (filtered !== null) filtered.push(record);
    }
    files.push({ path: scanned.path, records: filtered ?? (scanned.records as UsageRecord[]) });
  }

  const directories = [path.join(root, "storage", "message")];
  while (directories.length > 0) {
    const directory = directories.pop()!;
    yield* Effect.gen(function* () {
      const entries = yield* fileSystem.readDirectoryEntries(directory);
      for (let start = 0; start < entries.length; start += LEGACY_STAT_BATCH) {
        const batch = entries.slice(start, start + LEGACY_STAT_BATCH).filter(({ name, type }) => {
          if (type === "Directory") {
            directories.push(path.join(directory, name));
            return false;
          }
          if (type === "Unknown") return true;
          if (type !== "File" || !name.endsWith(".json")) return false;
          return !found || !seen.has(`opencode:${name.slice(0, -5)}`);
        });
        // Only message files need a modification time. Never follow links in the legacy tree.
        const infos = yield* Effect.forEach(
          batch,
          ({ name }) =>
            fileSystem.lstat(path.join(directory, name)).pipe(
              Effect.catchTags({
                PlatformError: (cause) =>
                  isNotFound(cause) ? Effect.succeed(null) : Effect.fail(cause),
              }),
              Effect.exit,
            ),
          { concurrency: LEGACY_STAT_CONCURRENCY },
        );
        for (const [index, { name }] of batch.entries()) {
          const entry = path.join(directory, name);
          const info = yield* infos[index]!;
          if (info?.type === "Directory") {
            directories.push(entry);
          } else if (info?.type === "File" && name.endsWith(".json")) {
            const id = name.slice(0, -5);
            // Messages cannot postdate file mtime; older files hold no in-window usage.
            const skip =
              seen.has(`opencode:${id}`) ||
              Option.exists(info.mtime, (mtime) => mtime.getTime() < sinceMs);
            if (found && skip) continue;
            found = true;
            if (skip) continue;
            const file = { path: entry, records: [] as UsageRecord[] };
            files.push(file);
            yield* fileSystem.readFileString(entry).pipe(
              Effect.map((source) => append(file.records, parseOpenCodeMessage(source, { id }))),
              Effect.catchTags({
                PlatformError: (cause) => {
                  if (!isNotFound(cause)) error = true;
                  return Effect.void;
                },
              }),
            );
          }
        }
      }
    }).pipe(
      Effect.catchTags({
        PlatformError: (cause) => {
          if (!isNotFound(cause)) error = true;
          return Effect.void;
        },
      }),
    );
  }
  if (!error) {
    const liveDbPaths = new Set(databases.map((name) => path.join(root, name)));
    const prefix = `${root}${path.sep}`;
    for (const dbPath of dbSnapshotCache.keys()) {
      if (!dbPath.startsWith(prefix)) continue;
      const name = dbPath.slice(prefix.length);
      if (name.includes(path.sep) || !OPENCODE_DB_NAME_PATTERN.test(name)) continue;
      if (!liveDbPaths.has(dbPath) && (activeDbScans.get(dbPath) ?? 0) === 0) {
        dbSnapshotCache.delete(dbPath);
        for (const table of OPENCODE_TABLES) rowCache.delete(`${dbPath}\0${table}`);
        snapshotChanged = true;
      }
    }
  }
  // A kept root would answer the next cached read as ok, hiding this failure.
  if (error && scanSeq > (latestRootScanSeq.get(root) ?? 0)) {
    latestRootScanSeq.set(root, scanSeq);
    rootScanCache.delete(root);
  }
  if (snapshotChanged && options?.stateDir !== undefined) {
    yield* schedulePersistForStateDir(options.stateDir);
  }
  const result = { files, missing: !found && !error, error };
  if (!error) {
    const scannedAtMs = yield* Clock.currentTimeMillis;
    // Check latestRootScanSeq after all yields so the sequence check and cache update are atomic.
    if (scanSeq > (latestRootScanSeq.get(root) ?? 0)) {
      const previousRoot = rootScanCache.get(root);
      const sameDbStamps =
        previousRoot !== undefined &&
        previousRoot.dbStamps.size === dbStamps.size &&
        [...dbStamps.entries()].every(
          ([dbPath, stamp]) => previousRoot.dbStamps.get(dbPath) === stamp,
        );
      const keepWider =
        !snapshotChanged &&
        sameDbStamps &&
        databases.length > 0 &&
        files.length === databases.length &&
        previousRoot !== undefined &&
        previousRoot.coveredSinceMs < sinceMs &&
        files.length === previousRoot.files.length &&
        files.every((file, index) => previousRoot.files[index]?.path === file.path);
      const coveredSinceMs = keepWider ? previousRoot.coveredSinceMs : sinceMs;
      const cachedFiles = keepWider ? previousRoot.files : files;
      latestRootScanSeq.set(root, scanSeq);
      rootScanCache.set(root, {
        scannedAtMs,
        coveredSinceMs,
        dbStamps: keepWider ? previousRoot.dbStamps : dbStamps,
        files: cachedFiles,
        missing: result.missing,
        error: false,
      });
    }
  }
  yield* Effect.annotateCurrentSpan({
    "usage.database_rows": databaseRows,
    "usage.database_pages": databasePages,
  });
  return result;
});

const resolveOpenCodeDataDirs = Effect.fn("resolveOpenCodeDataDirs")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const roots = environment["OPENCODE_DATA_DIR"]
    ?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const dataHome = environment["XDG_DATA_HOME"]?.trim();
  const defaults = [
    path.join(
      dataHome && path.isAbsolute(dataHome)
        ? dataHome
        : path.join(homeDirectory, ".local", "share"),
      "opencode",
    ),
  ];
  const canonical = new Set<string>();
  for (const root of roots?.length ? roots : defaults) {
    const resolved = path.resolve(expandHomePath(root, homeDirectory));
    canonical.add(yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved)));
  }
  return [...canonical];
});

export type OpenCodeUsageReaderEnv = FileSystem.FileSystem | Path.Path;

export const openCodeUsageReader: ProviderUsageReader<OpenCodeSettings, OpenCodeUsageReaderEnv> = {
  kind: "scan",
  provider: "opencode",
  savesSessions: true,
  dedupeScope: "dir",
  awaitPersisted: awaitOpenCodeUsageCachePersisted,
  warmCache: loadDiskCacheForStateDir,
  scan: Effect.fn("openCodeUsageReader.scan")(function* ({
    instances,
    windowStartMs,
    retentionCutoffMs,
    fromMemory,
    maxStaleMs,
    stateDir,
  }) {
    if (stateDir !== undefined) yield* loadDiskCacheForStateDir(stateDir);
    const path = yield* Path.Path;
    const roots = new Set<string>();
    for (const instance of instances) {
      for (const root of yield* resolveOpenCodeDataDirs(instance.environment)) roots.add(root);
    }
    const filterFiles = (
      files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[],
    ) =>
      files.map((file) => {
        for (const record of file.records) {
          if (record.timestampMs < windowStartMs) {
            return {
              path: file.path,
              records: file.records.filter((entry) => entry.timestampMs >= windowStartMs),
            };
          }
        }
        return file;
      });
    const nowMs = yield* Clock.currentTimeMillis;
    return yield* Effect.forEach(
      roots,
      (dir) =>
        Effect.gen(function* () {
          const cachedRoot = rootScanCache.get(dir);
          if (
            maxStaleMs !== undefined &&
            maxStaleMs > 0 &&
            cachedRoot !== undefined &&
            cachedRoot.coveredSinceMs <= windowStartMs &&
            nowMs - cachedRoot.scannedAtMs <= maxStaleMs
          ) {
            return {
              dir,
              files: cachedRoot.missing && !cachedRoot.error ? null : filterFiles(cachedRoot.files),
              status: cachedRoot.error ? ("partial" as const) : ("ok" as const),
              ...(cachedRoot.error ? { message: "Some OpenCode history could not be read." } : {}),
            };
          }
          if (fromMemory === true) {
            if (cachedRoot !== undefined && cachedRoot.coveredSinceMs <= windowStartMs) {
              const filtered =
                cachedRoot.missing && !cachedRoot.error ? null : filterFiles(cachedRoot.files);
              return {
                dir,
                files: filtered,
                status: cachedRoot.error ? ("partial" as const) : ("ok" as const),
                ...(cachedRoot.error
                  ? { message: "Some OpenCode history could not be read." }
                  : {}),
                refreshing: true as const,
              };
            }
            const prefix = `${dir}${path.sep}`;
            const diskFiles: Array<{
              path: string;
              name: string;
              missingTables: boolean;
              records: readonly UsageRecord[];
            }> = [];
            let allCoverWindow = true;
            for (const [dbPath, snapshot] of dbSnapshotCache) {
              if (!dbPath.startsWith(prefix)) continue;
              const name = dbPath.slice(prefix.length);
              if (name.includes(path.sep) || !OPENCODE_DB_NAME_PATTERN.test(name)) continue;
              if (snapshot.coveredSinceMs > windowStartMs) {
                allCoverWindow = false;
                break;
              }
              diskFiles.push({
                path: dbPath,
                name,
                missingTables: snapshot.missingTables,
                records: snapshot.records.filter((record) => record.timestampMs >= windowStartMs),
              });
            }
            if (allCoverWindow && diskFiles.length > 0) {
              diskFiles.sort((a, b) =>
                a.name === "opencode.db"
                  ? -1
                  : b.name === "opencode.db"
                    ? 1
                    : a.name.localeCompare(b.name),
              );
              const seen = new Set<string>();
              const dedupedFiles = diskFiles.map(({ path: filePath, records }) => ({
                path: filePath,
                records: records.filter((record) => {
                  if (record.dedupeKey === null) return true;
                  if (seen.has(record.dedupeKey)) return false;
                  seen.add(record.dedupeKey);
                  return true;
                }),
              }));
              const hasMissingTables = diskFiles.some((file) => file.missingTables);
              if (dedupedFiles.some((file) => file.records.length > 0)) {
                return {
                  dir,
                  files: dedupedFiles,
                  status: hasMissingTables ? ("partial" as const) : ("ok" as const),
                  ...(hasMissingTables
                    ? { message: "Some OpenCode history could not be read." }
                    : {}),
                  refreshing: true as const,
                };
              }
            }
          }
          const result = yield* readOpenCodeUsage(
            dir,
            windowStartMs,
            retentionCutoffMs,
            stateDir === undefined ? undefined : { stateDir },
          );
          return {
            dir,
            files: result.missing && !result.error ? null : result.files,
            status: result.error ? ("partial" as const) : ("ok" as const),
            ...(result.error ? { message: "Some OpenCode history could not be read." } : {}),
          };
        }),
      { concurrency: "unbounded" },
    );
  }),
};
