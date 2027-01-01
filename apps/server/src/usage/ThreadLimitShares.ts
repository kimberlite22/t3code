import { MessageId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2DelegatedTaskUsage,
  OrchestrationV2UsageLimits,
  type ThreadLimitShares,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageReadError } from "@t3tools/contracts/usage";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import { sumTurnTokens } from "@t3tools/shared/turnTokens";
import { antigravityWindowLimitsModel } from "@t3tools/shared/usageLimits";
import * as Cache from "effect/Cache";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { accountUsageLimits } from "../orchestration-v2/DelegatedTaskUsage.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { lookupRate, type RateTable } from "./usagePricing.ts";
import { UsageService } from "./UsageService.ts";

type Tokens = OrchestrationV2DelegatedTaskUsage["tokens"];
type Window = OrchestrationV2UsageLimits["windows"][number];
type Account = ThreadLimitShares["accounts"][number];

interface AccountDetails {
  readonly plan: string | null;
  readonly limits: OrchestrationV2UsageLimits | undefined;
  /** Kept with delegated tasks, whose turns have no readings of their own. */
  readonly taskReadings: readonly OrchestrationV2UsageLimits[];
}

const LOOKBACK_DAYS = 14;
// Claude reports whole percents, so a smaller movement can be off by more than a third.
const NEEDED_PERCENTAGE_POINTS = 3;
// Providers recompute a window's reset on each read, which moves it by seconds.
const RESET_TOLERANCE_MS = 10 * 60_000;
// Antigravity's readings waver by over a point both ways. Counting only the way up would make every
// point look cheaper than it is; a larger drop is a reset.
const WAVERING_PERCENTAGE_POINTS = 2;
// Clients read the answer again after every turn, and a few threads have thousands of them.
const LISTED_TURNS = 500;
const PROMPT_LENGTH = 300;
// A provider can still be saving its last messages when a turn is stopped.
const SAVED_AFTER_MS = 60_000;

export interface AccountRun {
  readonly id: string;
  readonly threadId: string;
  readonly instanceId: string;
  readonly ordinal: number;
  readonly messageId: string;
  readonly startedAt: number;
  readonly completedAt: number | null;
  readonly model: string;
  readonly tokens: Tokens | null;
  readonly limits: readonly OrchestrationV2UsageLimits[];
}

interface StoredRun extends AccountRun {
  readonly providerThreadId: string | null;
}

interface Cost {
  readonly cached: number;
  readonly newInput: number;
  readonly output: number;
  readonly total: number;
}

/**
 * Providers publish no weights for their limits. Real readings track API prices closely and raw
 * token counts poorly, because a cached token costs a fraction of a new one.
 */
function runCost(run: AccountRun, rates: RateTable): Cost | null {
  const { tokens } = run;
  if (tokens === null || tokens.status === "unavailable") return null;
  const rate = lookupRate(rates, tokens.models?.[0] ?? run.model) ?? lookupRate(rates, run.model);
  if (rate === null) return null;
  const cachedTokens = Math.min(tokens.cachedInputTokens, tokens.inputTokens);
  const written = Math.min(tokens.cacheCreationTokens, tokens.inputTokens - cachedTokens);
  const cached = cachedTokens * (rate.cacheReadCostPerToken ?? rate.inputCostPerToken);
  // Subscription sessions keep their cache for an hour.
  const newInput =
    written * rate.cacheCreation1hCostPerToken +
    (tokens.inputTokens - cachedTokens - written) * rate.inputCostPerToken;
  const output = tokens.outputTokens * rate.outputCostPerToken;
  // Subagents and compaction come without a cached split, so they take the turn's own.
  const other = tokens.otherUsage;
  const otherCost =
    other === undefined
      ? 0
      : other.outputTokens * rate.outputCostPerToken +
        other.inputTokens *
          (tokens.inputTokens > 0
            ? (cached + newInput) / tokens.inputTokens
            : rate.inputCostPerToken);
  return { cached, newInput, output, total: cached + newInput + output + otherCost };
}

const counts = (window: Pick<Window, "id" | "modelIds">, run: AccountRun) =>
  (window.modelIds === undefined || window.modelIds.includes(run.model)) &&
  antigravityWindowLimitsModel(window, run.model);

/** Limit movement on one account, and what the turns running meanwhile cost. */
function observeWindow(
  window: Window,
  runs: readonly AccountRun[],
  costs: ReadonlyMap<string, Cost | null>,
  readings: readonly OrchestrationV2UsageLimits[],
) {
  // Turns that ran side by side keep the same reading.
  const byTime = new Map<number, { at: number; resetAt: number; used: number }>();
  for (const reading of readings) {
    const found = reading.windows.find((candidate) => candidate.id === window.id);
    if (!found || found.usedPercent === null || found.resetAt === null) continue;
    const at = Date.parse(reading.checkedAt);
    byTime.set(at, { at, resetAt: Date.parse(found.resetAt), used: found.usedPercent });
  }
  const series = [...byTime.values()].sort((a, b) => a.at - b.at);
  let points = 0;
  let cost = 0;
  const measured = new Set<AccountRun>();
  for (const [index, to] of series.entries()) {
    const from = series[index - 1];
    if (
      from === undefined ||
      to.used < from.used - WAVERING_PERCENTAGE_POINTS ||
      Math.abs(to.resetAt - from.resetAt) > RESET_TOLERANCE_MS
    )
      continue;
    const active = runs.filter(
      (run) =>
        counts(window, run) &&
        run.startedAt < to.at &&
        (run.completedAt === null || run.completedAt > from.at),
    );
    let spent = 0;
    const known = active.every((run) => {
      const runTotal = costs.get(run.id);
      if (run.completedAt === null || run.tokens?.status !== "complete" || !runTotal) return false;
      // Tokens arrive as one count per turn, so spread them evenly over its time.
      spent +=
        (runTotal.total * (Math.min(to.at, run.completedAt) - Math.max(from.at, run.startedAt))) /
        Math.max(1, run.completedAt - run.startedAt);
      return true;
    });
    // One turn without a count would make every other turn look more expensive.
    if (!known) continue;
    points += to.used - from.used;
    cost += spent;
    for (const run of active) measured.add(run);
  }
  return { points, cost, measured: [...measured] };
}

export function estimateLimitShares(input: {
  readonly threadId: string;
  /** From here on, `runs` holds everything that ran on the accounts. */
  readonly since: number;
  readonly runs: readonly AccountRun[];
  readonly accounts: readonly (AccountDetails & {
    readonly instanceIds: readonly ProviderInstanceId[];
  })[];
  readonly rates: RateTable;
}): ThreadLimitShares {
  const costs = new Map(input.runs.map((run) => [run.id, runCost(run, input.rates)]));
  const accounts = input.accounts.flatMap((account): Account[] => {
    const { instanceIds, plan, limits, taskReadings } = account;
    const runs = input.runs.filter((run) => instanceIds.some((id) => id === run.instanceId));
    const own = runs
      .filter((run) => run.threadId === input.threadId && run.completedAt !== null)
      .sort((a, b) => b.completedAt! - a.completedAt!);
    const latest = own[0];
    if (latest === undefined) return [];
    const readings = [
      ...runs.flatMap((run) => run.limits),
      ...taskReadings,
      ...(limits ? [limits] : []),
    ].filter(({ checkedAt }) => Date.parse(checkedAt) >= input.since);
    // The account's current windows, or the last ones seen when the provider is gone.
    const windows = new Map(
      (limits ? [limits] : readings).flatMap((reading) =>
        reading.windows.map((window) => [window.id, window] as const),
      ),
    );
    const counted = own.filter((run) => costs.get(run.id));
    const model = (counted[0] ?? latest).model;
    const shares = new Map<string, Account["turns"][number]["shares"]>();
    // A window without a reset, such as a spend cap, has no share to work out.
    // Another model's own limit is not this thread's business.
    const estimated = [...windows.values()]
      .filter((window) => window.resetAt !== null && own.some((run) => counts(window, run)))
      .map((window) => {
        const { points, cost, measured } = observeWindow(window, runs, costs, readings);
        const observed = {
          id: window.id,
          label: window.label,
          kind: window.kind,
          observedPercentagePoints: points,
        };
        if (points < NEEDED_PERCENTAGE_POINTS || cost <= 0) return { ...observed, share: null };
        const costPerPercent = cost / points;
        const base = {
          ...observed,
          perPercent: {
            usd: costPerPercent,
            tokens: costPerPercent * tokensPerDollar(measured, costs),
          },
        };
        const priced = counted.filter((run) => counts(window, run));
        if (priced.length === 0) return { ...base, share: null };
        let threadPercent = 0;
        for (const run of priced) {
          const percent = costs.get(run.id)!.total / costPerPercent;
          threadPercent += percent;
          shares.set(run.id, [...(shares.get(run.id) ?? []), { windowId: window.id, percent }]);
        }
        return {
          ...base,
          share: {
            threadPercent,
            averageTurnPercent: threadPercent / priced.length,
            tokensPerPercent: tokensPerPercent(
              priced.filter((run) => run.model === model),
              costs,
              costPerPercent,
              lookupRate(input.rates, model),
            ),
          },
        };
      });
    const measured = (run: AccountRun) =>
      run.tokens === null || run.tokens.status === "unavailable" ? null : run.tokens;
    const isCounted = (run: AccountRun) =>
      shares.size > 0 ? shares.has(run.id) : measured(run) !== null;
    const listed = Math.max(1, Math.min(LISTED_TURNS, own.findLastIndex(isCounted) + 1));
    const older = own.slice(listed);
    return [
      {
        providerInstanceId: instanceIds.find((id) => id === latest.instanceId) ?? instanceIds[0]!,
        plan,
        model,
        windows: estimated,
        turns: own.slice(0, listed).map((run) => ({
          runId: RunId.make(run.id),
          ordinal: run.ordinal,
          messageId: MessageId.make(run.messageId),
          prompt: null,
          models: run.tokens?.models ?? [run.model],
          startedAt: DateTime.formatIso(DateTime.makeUnsafe(run.startedAt)),
          completedAt: DateTime.formatIso(DateTime.makeUnsafe(run.completedAt!)),
          tokens: measured(run),
          shares: shares.get(run.id) ?? [],
        })),
        older: {
          finishedTurns: older.length,
          countedTurns: older.filter(isCounted).length,
          tokens: sumTurnTokens(older.flatMap((run) => (isCounted(run) && measured(run)) || [])),
        },
      },
    ];
  });
  return {
    neededPercentagePoints: NEEDED_PERCENTAGE_POINTS,
    lookbackDays: LOOKBACK_DAYS,
    accounts: accounts.sort((a, b) =>
      b.turns[0]!.completedAt.localeCompare(a.turns[0]!.completedAt),
    ),
  };
}

function tokensPerDollar(
  runs: readonly AccountRun[],
  costs: ReadonlyMap<string, Cost | null>,
): number {
  let tokens = 0;
  let cost = 0;
  for (const run of runs) {
    const other = run.tokens?.otherUsage;
    tokens +=
      (run.tokens?.inputTokens ?? 0) +
      (run.tokens?.outputTokens ?? 0) +
      (other ? other.inputTokens + other.outputTokens : 0);
    cost += costs.get(run.id)?.total ?? 0;
  }
  return tokens / cost;
}

function tokensPerPercent(
  runs: readonly AccountRun[],
  costs: ReadonlyMap<string, Cost | null>,
  costPerPercent: number,
  rate: ReturnType<typeof lookupRate>,
) {
  const tokens = { cached: 0, newInput: 0, output: 0 };
  const cost = { cached: 0, newInput: 0, output: 0 };
  for (const run of runs) {
    const spent = costs.get(run.id);
    if (!spent || run.tokens === null) continue;
    const cached = Math.min(run.tokens.cachedInputTokens, run.tokens.inputTokens);
    tokens.cached += cached;
    tokens.newInput += run.tokens.inputTokens - cached;
    tokens.output += run.tokens.outputTokens;
    cost.cached += spent.cached;
    cost.newInput += spent.newInput;
    cost.output += spent.output;
  }
  const mixedCost = cost.cached + cost.newInput + cost.output;
  const input = rate?.inputCostPerToken ?? 0;
  // A kind of token the thread has not used yet goes by its list price.
  const each = (kind: keyof typeof cost, price: number) =>
    costPerPercent / (cost[kind] > 0 ? cost[kind] / tokens[kind] : price);
  const perPercent = {
    mixed: ((tokens.cached + tokens.newInput + tokens.output) / mixedCost) * costPerPercent,
    cached: each("cached", rate?.cacheReadCostPerToken ?? input),
    newInput: each("newInput", input),
    output: each("output", rate?.outputCostPerToken ?? 0),
  };
  // No number of free tokens makes up 1%.
  return Object.values(perPercent).every(Number.isFinite) ? perPercent : null;
}

function recordedTokens(records: readonly UsageRecord[]): Tokens | null {
  if (records.length === 0) return null;
  const sum = (count: (totals: UsageRecord["totals"]) => number) =>
    records.reduce((total, { totals }) => total + count(totals), 0);
  const cachedInputTokens = sum((totals) => totals.cachedInputTokens);
  const cacheCreationTokens = sum((totals) => totals.cacheCreationTokens);
  const inputTokens =
    sum((totals) => totals.uncachedInputTokens) + cachedInputTokens + cacheCreationTokens;
  const outputTokens = sum((totals) => totals.outputTokens);
  return {
    status: "complete",
    inputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens: sum((totals) => totals.reasoningTokens),
    totalTokens: inputTokens + outputTokens,
    models: [...new Set(records.map(({ model }) => model))],
  };
}

const decodeUsage = Schema.decodeUnknownEffect(
  Schema.NullOr(Schema.fromJsonString(OrchestrationV2DelegatedTaskUsage)),
);
const decodeLimits = Schema.decodeUnknownEffect(
  Schema.NullOr(Schema.fromJsonString(OrchestrationV2UsageLimits)),
);

/** The reading from the start of a turn or task, and those kept with its result. */
function recordedLimits(
  start: OrchestrationV2UsageLimits | null,
  usage: OrchestrationV2DelegatedTaskUsage | null,
): OrchestrationV2UsageLimits[] {
  const kept = (usage?.subscription.windows ?? []).flatMap((window) =>
    [
      // Only the later reset time is kept, which does not fit a reading from before the reset.
      window.status === "reset"
        ? { at: null, used: null }
        : { at: window.beforeCheckedAt, used: window.beforeUsedPercent },
      { at: window.afterCheckedAt, used: window.afterUsedPercent },
    ].flatMap(({ at, used }) =>
      at === null
        ? []
        : [
            {
              checkedAt: at,
              windows: [
                {
                  id: window.id,
                  label: window.label,
                  kind: window.kind,
                  ...(window.modelIds === undefined ? {} : { modelIds: window.modelIds }),
                  resetAt: window.resetAt,
                  status: used === null ? ("unavailable" as const) : ("available" as const),
                  usedPercent: used,
                },
              ],
            },
          ],
    ),
  );
  return start === null ? kept : [start, ...kept];
}

/** Providers signed in to one account share its limits. */
function accountOf(provider: ServerProvider): string {
  return provider.auth.email === undefined
    ? provider.instanceId
    : JSON.stringify([provider.driver, provider.auth.email, provider.auth.workspaceId ?? null]);
}

const ACCOUNT_CACHE_TTL = Duration.seconds(30);
const ACCOUNT_CACHE_CAPACITY = 32;

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const registry = yield* ProviderRegistry;
  const usage = yield* UsageService;

  const readTasks = Effect.fn("ThreadLimitShares.readTasks")(function* (
    instanceIds: readonly ProviderInstanceId[],
    since: DateTime.Utc,
  ) {
    // Tasks have no index by account, but their threads do through the turns that ran on it.
    const rows = yield* sql<{
      readonly instanceId: string;
      readonly usage: string | null;
      readonly start: string | null;
    }>`
      SELECT json_extract(payload_json, '$.providerInstanceId') AS instanceId,
        json_extract(payload_json, '$.usage') AS usage,
        json_extract(payload_json, '$.usageLimitsAtStart') AS start
      FROM orchestration_v2_projection_subagents
      WHERE child_thread_id IN (
          SELECT thread_id FROM orchestration_v2_projection_runs
          WHERE provider_instance_id IN ${sql.in(instanceIds)}
            AND COALESCE(completed_at, 'infinity') >= ${DateTime.formatIso(since)}
        )
        AND origin = 'app_owned' AND json_valid(payload_json)
    `;
    return yield* Effect.forEach(rows, (row) =>
      Effect.all([decodeLimits(row.start), decodeUsage(row.usage)]).pipe(
        Effect.map(([start, recorded]) => ({
          instanceId: row.instanceId,
          readings: recordedLimits(start, recorded),
        })),
      ),
    );
  });

  const readRuns = Effect.fn("ThreadLimitShares.readRuns")(function* (
    threadId: ThreadId,
    instanceIds: readonly ProviderInstanceId[],
    since: DateTime.Utc,
  ) {
    const rows = yield* sql<{
      readonly id: string;
      readonly threadId: string;
      readonly instanceId: string;
      readonly ordinal: number;
      readonly messageId: string;
      readonly providerThreadId: string | null;
      readonly startedAt: string;
      readonly completedAt: string | null;
      readonly model: string;
      readonly usage: string | null;
      readonly start: string | null;
    }>`
      SELECT run.run_id AS id, run.thread_id AS threadId, run.provider_instance_id AS instanceId,
        run.ordinal AS ordinal,
        json_extract(run.payload_json, '$.userMessageId') AS messageId,
        run.provider_thread_id AS providerThreadId,
        json_extract(run.payload_json, '$.startedAt') AS startedAt, run.completed_at AS completedAt,
        json_extract(run.payload_json, '$.modelSelection.model') AS model,
        json_extract(run.payload_json, '$.usage') AS usage,
        json_extract(run.payload_json, '$.usageLimitsAtStart') AS start
      FROM orchestration_v2_projection_runs AS run
      WHERE json_valid(run.payload_json)
        AND json_extract(run.payload_json, '$.startedAt') IS NOT NULL
        AND ((run.provider_instance_id IN ${sql.in(instanceIds)}
            AND COALESCE(run.completed_at, 'infinity') >= ${DateTime.formatIso(since)})
          OR run.thread_id = ${threadId})
    `;
    return yield* Effect.forEach(rows, (row) =>
      Effect.gen(function* () {
        const recorded = yield* decodeUsage(row.usage);
        return {
          id: row.id,
          threadId: row.threadId,
          instanceId: row.instanceId,
          ordinal: row.ordinal,
          messageId: row.messageId,
          providerThreadId: row.providerThreadId,
          startedAt: Date.parse(row.startedAt),
          completedAt: row.completedAt === null ? null : Date.parse(row.completedAt),
          model: row.model,
          tokens: recorded?.tokens ?? null,
          limits: recordedLimits(yield* decodeLimits(row.start), recorded),
        } satisfies StoredRun;
      }),
    );
  });

  // What a finished turn used does not change, so each one is looked up once.
  const recovered = new Map<string, Tokens | null>();

  /**
   * A turn that was cut off, or ran before T3 Code kept counts, has no count of its own. The
   * provider's session file still holds its messages, and without them everything that happened
   * on the account meanwhile would be unusable too.
   */
  const recoverTokens = Effect.fn("ThreadLimitShares.recoverTokens")(function* (
    threadId: ThreadId,
    runs: readonly StoredRun[],
    taskReadings: readonly OrchestrationV2UsageLimits[],
  ) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const firstReading = [...runs.flatMap((run) => run.limits), ...taskReadings].reduce(
      (first, { checkedAt }) => Math.min(first, Date.parse(checkedAt)),
      Infinity,
    );
    const unread = runs
      .filter(
        (run) =>
          run.completedAt !== null &&
          run.tokens?.status !== "complete" &&
          (run.threadId === threadId || run.completedAt > firstReading) &&
          !recovered.has(run.id),
      )
      .sort((a, b) => a.startedAt - b.startedAt);
    if (unread.length === 0) return recovered;
    const sessions = new Map(
      (yield* sql<{
        readonly id: string;
        readonly driver: string | null;
        readonly sessionId: string | null;
      }>`
        SELECT provider_thread_id AS id,
          json_extract(payload_json, '$.nativeThreadRef.driver') AS driver,
          json_extract(payload_json, '$.nativeThreadRef.nativeId') AS sessionId
        FROM orchestration_v2_projection_provider_threads
        WHERE provider_thread_id IN ${sql.in([
          ...new Set(unread.flatMap((run) => run.providerThreadId ?? [])),
        ])}
      `).map((row) => [row.id, row]),
    );
    const waiting = Map.groupBy(
      unread,
      (run) => sessions.get(run.providerThreadId ?? "")?.sessionId ?? "",
    );
    waiting.delete("");
    const records =
      waiting.size === 0
        ? []
        : yield* usage.readSessions(
            new Map(
              [...sessions.values()].flatMap(({ sessionId, driver }) =>
                sessionId === null || driver === null ? [] : [[sessionId, driver] as const],
              ),
            ),
            unread[0]!.startedAt,
          );
    const found = new Map(unread.map((run) => [run.id, [] as UsageRecord[]]));
    for (const record of records) {
      const queue = waiting.get(record.sessionId)!;
      while (queue.length > 0 && queue[0]!.completedAt! < record.timestampMs) queue.shift();
      const run = queue[0];
      if (run !== undefined && run.startedAt <= record.timestampMs) found.get(run.id)!.push(record);
    }
    const read = new Map(unread.map((run) => [run.id, recordedTokens(found.get(run.id)!)]));
    for (const run of unread)
      if (run.completedAt! < now - SAVED_AFTER_MS) recovered.set(run.id, read.get(run.id)!);
    return new Map([...recovered, ...read]);
  });

  const withPrompts = Effect.fn("ThreadLimitShares.withPrompts")(function* (
    shares: ThreadLimitShares,
  ) {
    const messageIds = shares.accounts.flatMap(({ turns }) =>
      turns.map(({ messageId }) => messageId),
    );
    const rows = yield* sql<{ readonly messageId: string; readonly prompt: string | null }>`
      SELECT message_id AS messageId,
        substr(json_extract(payload_json, '$.text'), 1, ${PROMPT_LENGTH}) AS prompt
      FROM orchestration_v2_projection_messages
      WHERE message_id IN ${sql.in(messageIds)}
        AND json_extract(payload_json, '$.notification') IS NULL
        AND json_extract(payload_json, '$.delegatedCompletion') IS NULL
        AND json_extract(payload_json, '$.workflowScript') IS NULL
    `;
    const prompts = new Map(rows.map((row) => [row.messageId, row.prompt]));
    return {
      ...shares,
      accounts: shares.accounts.map((account) => ({
        ...account,
        turns: account.turns.map((turn) => ({
          ...turn,
          prompt: prompts.get(turn.messageId) ?? null,
        })),
      })),
    };
  });

  const tasksCache = yield* Cache.makeWith(
    (key: string) =>
      Effect.gen(function* () {
        const instanceIds =
          key.length === 0 ? [] : key.split("\u0000").map((id) => ProviderInstanceId.make(id));
        const since = DateTime.subtract(yield* DateTime.now, { days: LOOKBACK_DAYS });
        return yield* readTasks(instanceIds, since);
      }),
    {
      capacity: ACCOUNT_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? ACCOUNT_CACHE_TTL : Duration.zero),
    },
  );
  const ratesCache = yield* Cache.makeWith(() => usage.readRates, {
    capacity: 1,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? ACCOUNT_CACHE_TTL : Duration.zero),
  });

  return Effect.fn("ThreadLimitShares.read")(
    function* ({ threadId }: { readonly threadId: ThreadId }) {
      const used = (yield* sql<{ readonly instanceId: ProviderInstanceId }>`
        SELECT DISTINCT provider_instance_id AS instanceId
        FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId}
      `).map((row) => row.instanceId);
      const providers = yield* registry.getProviders;
      const accounts = new Map<
        string,
        { instanceIds: ProviderInstanceId[] } & Omit<AccountDetails, "taskReadings">
      >();
      for (const instanceId of used) {
        const provider = providers.find((candidate) => candidate.instanceId === instanceId);
        const key = provider ? accountOf(provider) : instanceId;
        if (accounts.has(key)) continue;
        const shared = providers.filter((candidate) => accountOf(candidate) === key);
        const limits = shared.find((candidate) => candidate.usageLimits)?.usageLimits;
        accounts.set(key, {
          instanceIds: provider ? shared.map((candidate) => candidate.instanceId) : [instanceId],
          plan: provider?.auth.label ?? null,
          limits: limits && accountUsageLimits(limits),
        });
      }
      if (accounts.size === 0)
        return estimateLimitShares({
          threadId,
          since: 0,
          runs: [],
          accounts: [],
          rates: new Map(),
        });
      const since = DateTime.subtract(yield* DateTime.now, { days: LOOKBACK_DAYS });
      const instanceIds = [...accounts.values()].flatMap((account) => account.instanceIds);
      const tasksKey = [...instanceIds].sort().join("\u0000");
      const [runs, tasks, rates] = yield* Effect.all(
        [
          readRuns(threadId, instanceIds, since),
          Cache.get(tasksCache, tasksKey),
          Cache.get(ratesCache, "rates"),
        ],
        { concurrency: 3 },
      );
      const saved = yield* recoverTokens(
        threadId,
        runs,
        tasks.flatMap((task) => task.readings),
      );
      return yield* withPrompts(
        estimateLimitShares({
          threadId,
          since: DateTime.toEpochMillis(since),
          runs: runs.map((run) => ({ ...run, tokens: saved.get(run.id) ?? run.tokens })),
          accounts: [...accounts.values()].map((account) => ({
            ...account,
            taskReadings: tasks.flatMap(({ instanceId, readings }) =>
              account.instanceIds.some((id) => id === instanceId) ? readings : [],
            ),
          })),
          rates: rates ?? new Map(),
        }),
      );
    },
    Effect.mapError(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Could not estimate this thread's share of the account limits.",
          cause,
        }),
    ),
  );
});
