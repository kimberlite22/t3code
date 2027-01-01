import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { type AccountRun, estimateLimitShares, make } from "./ThreadLimitShares.ts";
import { parseRateTable } from "./usagePricing.ts";
import { UsageService } from "./UsageService.ts";

const minute = (value: number) => Date.UTC(2026, 11, 21, 12, value);
const iso = (value: number) => DateTime.formatIso(DateTime.makeUnsafe(minute(value)));
const reading = (at: number, usedPercent: number, resetAt = iso(300)) => ({
  checkedAt: iso(at),
  windows: [
    {
      id: "five_hour",
      label: "Session",
      kind: "session" as const,
      status: "available" as const,
      usedPercent,
      resetAt,
    },
  ],
});
const run = (
  id: string,
  threadId: string,
  [from, to]: readonly [number, number | null],
  output: number,
  limits: AccountRun["limits"] = [],
): AccountRun => ({
  id,
  threadId,
  instanceId: "claude",
  ordinal: 1,
  messageId: `message-${id}`,
  startedAt: minute(from),
  completedAt: to === null ? null : minute(to),
  model: "model",
  tokens:
    to === null
      ? null
      : {
          status: "complete",
          inputTokens: 1_000_000,
          cachedInputTokens: 900_000,
          cacheCreationTokens: 0,
          outputTokens: output,
          reasoningTokens: 0,
          totalTokens: 1_000_000 + output,
        },
  limits,
});
const rate = {
  input_cost_per_token: 1,
  output_cost_per_token: 5,
  cache_read_input_token_cost: 0.1,
};
const rates = parseRateTable({ model: rate, "claude-model": rate, "gemini-model": rate });
const estimate = (runs: readonly AccountRun[]) =>
  estimateLimitShares({
    threadId: "mine",
    since: minute(0),
    runs,
    accounts: [
      {
        instanceIds: [ProviderInstanceId.make("claude")],
        plan: "Plan",
        limits: undefined,
        taskReadings: [],
      },
    ],
    rates,
  });

// Each turn costs 190,000 plus five times its output, so 10,000 output tokens make 240,000.
it("splits the account's movement between threads by what their tokens cost", () => {
  const shares = estimate([
    run("a", "mine", [0, 20], 10_000, [reading(0, 10)]),
    run("b", "mine", [20, 40], 10_000),
    run("c", "other", [0, 40], 58_000, [reading(40, 22)]),
  ]);
  const [window] = shares.accounts[0]!.windows;
  assert.equal(window!.observedPercentagePoints, 12);
  assert.closeTo(window!.share!.threadPercent, 6, 1e-6);
  assert.closeTo(window!.share!.averageTurnPercent, 3, 1e-6);
  assert.closeTo(window!.share!.tokensPerPercent!.output, 16_000, 1e-6);
  assert.closeTo(window!.share!.tokensPerPercent!.cached, 800_000, 1e-6);
  assert.closeTo(window!.share!.tokensPerPercent!.mixed, 1_010_000 / 3, 1e-6);
  // All 3,078,000 tokens cost 960,000 over 12 points.
  assert.closeTo(window!.perPercent!.usd, 80_000, 1e-6);
  assert.closeTo(window!.perPercent!.tokens, 256_500, 1e-6);
  assert.deepEqual(
    shares.accounts[0]!.turns.map((turn) => [turn.runId, turn.shares.length]),
    [
      ["b", 1],
      ["a", 1],
    ],
  );
});

it("prices a kind of token the thread has not used by its list price", () => {
  const turn = run("a", "mine", [0, 20], 0, [reading(0, 10), reading(20, 20)]);
  const [window] = estimate([{ ...turn, tokens: { ...turn.tokens!, cachedInputTokens: 0 } }])
    .accounts[0]!.windows;
  assert.deepEqual(window!.share!.tokensPerPercent, {
    mixed: 100_000,
    cached: 1_000_000,
    newInput: 100_000,
    output: 20_000,
  });
});

it("learns only while every running turn has a token count and the window stays the same", () => {
  const measured = [
    run("a", "mine", [0, 20], 10_000, [reading(0, 10), reading(20, 14)]),
    run("b", "mine", [40, 60], 10_000, [reading(40, 30), reading(60, 2, iso(600))]),
  ];
  const [window] = estimate([...measured, run("c", "other", [25, null], 0)]).accounts[0]!.windows;
  // 14% to 30% passed while another turn was still uncounted, and 30% to 2% was a reset.
  assert.equal(window!.observedPercentagePoints, 4);
  assert.closeTo(window!.share!.threadPercent, 8, 1e-6);

  const [early] = estimate([run("a", "mine", [0, 20], 10_000, [reading(0, 10), reading(20, 12)])])
    .accounts[0]!.windows;
  assert.equal(early!.observedPercentagePoints, 2);
  assert.isNull(early!.share);

  // Antigravity's readings waver, so 14% to 13% takes back what 10% to 14% had too much.
  const [wavering] = estimate([
    run("a", "mine", [0, 30], 10_000, [reading(0, 10), reading(10, 14), reading(20, 13)]),
    run("b", "mine", [30, 40], 10_000, [reading(40, 16)]),
  ]).accounts[0]!.windows;
  assert.equal(wavering!.observedPercentagePoints, 6);
});

it("counts a turn only towards the limit of its own model family", () => {
  const limits = (at: number, gemini: number, others: number) => ({
    checkedAt: iso(at),
    windows: [
      { ...reading(at, gemini).windows[0]!, id: "gemini-weekly" },
      { ...reading(at, others).windows[0]!, id: "3p-weekly" },
    ],
  });
  const shares = estimate([
    { ...run("a", "mine", [0, 20], 10_000, [limits(0, 10, 10)]), model: "claude-model" },
    { ...run("b", "other", [0, 20], 10_000, [limits(20, 16, 14)]), model: "gemini-model" },
  ]);
  assert.deepEqual(
    shares.accounts[0]!.windows.map(({ id, share }) => [id, share?.threadPercent]),
    [["3p-weekly", 4]],
  );
});

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

it.effect("counts cut-off turns from the session, and reads limits kept with delegated tasks", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(minute(120));
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
      VALUES ('provider-thread', 'mine', 'claudeAgent', 'idle', ${iso(0)},
        ${encodeJson({ nativeThreadRef: { driver: "claudeAgent", nativeId: "session" } })})
    `;
    const turn = Effect.fn(function* (ordinal: number, usedAtStart: number | null) {
      const [from, to] = [(ordinal - 1) * 20, ordinal * 20];
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id, status,
            requested_at, completed_at, payload_json)
        VALUES (${`run-${ordinal}`}, 'mine', ${ordinal}, 'claudeAgent', 'claude', 'provider-thread',
          'cancelled', ${iso(from)}, ${iso(to)}, ${encodeJson({
            userMessageId: `message-${ordinal}`,
            startedAt: iso(from),
            modelSelection: { model: "model" },
            usageLimitsAtStart: usedAtStart === null ? null : reading(from, usedAtStart),
          })})
      `;
    });
    yield* turn(1, 10);
    yield* turn(2, null);
    yield* turn(3, null);
    yield* sql`
      INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status,
          updated_at, payload_json)
      VALUES ('task', 'parent', 'node', 'claudeAgent', 'mine', 'app_owned', 'completed', ${iso(40)},
        ${encodeJson({
          providerInstanceId: "claude",
          usage: {
            tokens: {
              status: "unavailable",
              inputTokens: 0,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 0,
              reasoningTokens: 0,
              totalTokens: 0,
            },
            subscription: {
              scope: "account",
              providerInstanceId: "claude",
              windows: [
                {
                  ...reading(20, 14).windows[0],
                  status: "available",
                  beforeUsedPercent: 14,
                  afterUsedPercent: 22,
                  observedDeltaPercentagePoints: 8,
                  beforeCheckedAt: iso(20),
                  afterCheckedAt: iso(40),
                },
              ],
            },
          },
        })})
    `;
    const said = (at: number): UsageRecord => ({
      provider: "claude",
      timestampMs: minute(at),
      model: "model",
      sessionId: "session",
      totals: {
        uncachedInputTokens: 100_000,
        cachedInputTokens: 900_000,
        cacheCreationTokens: 0,
        outputTokens: 10_000,
        reasoningTokens: 0,
      },
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: null,
    });
    const read = yield* make.pipe(
      Effect.provideService(ProviderRegistry, {
        getProviders: Effect.succeed([]),
      } as unknown as ProviderRegistry["Service"]),
      Effect.provideService(UsageService, {
        readRates: Effect.succeed(rates),
        readSessions: () => Effect.succeed([said(5), said(25), said(35), said(90)]),
      } as unknown as UsageService["Service"]),
    );
    const [account] = (yield* read({ threadId: ThreadId.make("mine") })).accounts;

    // Newest first. The last turn has no message, and the one at minute 90 came after it.
    assert.deepEqual(
      account!.turns.map(({ tokens }) => tokens?.totalTokens),
      [undefined, 2_020_000, 1_010_000],
    );
    assert.equal(account!.windows[0]!.observedPercentagePoints, 12);
    assert.closeTo(account!.windows[0]!.share!.threadPercent, 12, 1e-6);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);
