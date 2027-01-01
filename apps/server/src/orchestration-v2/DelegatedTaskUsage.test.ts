import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderThreadId, ProviderTurnId, RunAttemptId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import {
  accountUsageLimits,
  cachedUsageLimits,
  delegatedTokens,
  subscriptionUsage,
  terminalUsageLimits,
  threadTokens,
  usageSummary,
} from "./DelegatedTaskUsage.ts";

const instanceId = ProviderInstanceId.make("codex");
const providerThreadId = ProviderThreadId.make("thread:root");
const first = {
  id: RunAttemptId.make("attempt:first"),
  providerThreadId,
  providerTurnId: ProviderTurnId.make("turn:first"),
};
const retry = {
  id: RunAttemptId.make("attempt:retry"),
  providerThreadId,
  providerTurnId: ProviderTurnId.make("turn:retry"),
};
const complete = {
  usageScope: "main_agent",
  usageStatus: "complete",
  hasSubagents: true,
  inputTokens: 10,
  cachedInputTokens: 4,
  cacheCreationTokens: 2,
  outputTokens: 5,
  reasoningTokens: 3,
  models: ["one"],
} satisfies TurnTokenUsage;
const turn = (attempt: typeof first, turnTokenUsage?: TurnTokenUsage) => ({
  id: attempt.providerTurnId,
  providerThreadId,
  runAttemptId: attempt.id,
  status: "completed" as const,
  tokenUsage: { usedTokens: 9999 },
  turnTokenUsage,
});

const window = {
  id: "primary",
  label: "Session",
  kind: "session",
  usedPercent: 12.5,
  resetsAt: "2026-09-10T12:00:00Z",
  modelIds: ["one"],
} as const;
const start = { checkedAt: "2026-09-10T09:00:00Z", windows: [window] };
const end = { checkedAt: "2026-09-10T09:05:00Z", windows: [{ ...window, usedPercent: 13.25 }] };
const before = accountUsageLimits(start);
const after = accountUsageLimits(end);

describe("delegated usage", () => {
  it("counts failed attempts, retries and continuations once, excluding native and unrelated turns", () => {
    const tokens = delegatedTokens(
      [first, retry],
      [
        { ...turn(first, complete), status: "failed" },
        turn(retry, { ...complete, inputTokens: 999 }),
        turn(retry, { ...complete, otherUsage: { inputTokens: 16, outputTokens: 4 } }),
        {
          ...turn(retry, { ...complete, models: ["two"] }),
          id: ProviderTurnId.make("turn:continue"),
        },
        {
          ...turn(retry, complete),
          id: ProviderTurnId.make("turn:child"),
          providerThreadId: ProviderThreadId.make("thread:native"),
        },
        turn(
          {
            ...first,
            id: RunAttemptId.make("attempt:other"),
            providerTurnId: ProviderTurnId.make("turn:other"),
          },
          complete,
        ),
      ],
    );
    assert.deepEqual(tokens, {
      status: "complete",
      inputTokens: 30,
      outputTokens: 15,
      totalTokens: 45,
      cachedInputTokens: 12,
      cacheCreationTokens: 6,
      reasoningTokens: 9,
      otherUsage: { inputTokens: 16, outputTokens: 4 },
      models: ["one", "two"],
    });
  });

  it("counts a steered turn once across attempts and ignores an in-flight turn", () => {
    const steer = { ...retry, providerTurnId: first.providerTurnId };
    const tokens = delegatedTokens(
      [first, steer],
      [
        turn(first, complete),
        { ...turn(retry, complete), status: "running" },
        {
          ...turn(first, complete),
          id: ProviderTurnId.make("native"),
          providerThreadId: ProviderThreadId.make("child"),
        },
      ],
    );
    assert.deepEqual(tokens, delegatedTokens([first], [turn(first, complete)]));
  });

  it("includes finished turns of a still-running multi-turn attempt without downgrading the total", () => {
    const active = { ...first, status: "running" as const, providerTurnId: retry.providerTurnId };
    const tokens = threadTokens(
      [active],
      [
        turn(first, complete),
        { ...turn(retry, complete), runAttemptId: first.id, status: "running" },
      ],
    );
    assert.deepEqual(tokens, delegatedTokens([first], [turn(first, complete)]));
  });

  it("distinguishes partial counts from context-window usage and a measured zero", () => {
    assert.equal(delegatedTokens([first], [turn(first)]).status, "unavailable");
    assert.equal(delegatedTokens([], []).status, "unavailable");
    assert.equal(
      delegatedTokens([first, retry], [turn(first), turn(retry, complete)]).status,
      "partial",
    );
    const partial = delegatedTokens(
      [first],
      [
        turn(first, {
          usageScope: "main_agent",
          usageStatus: "partial",
          hasSubagents: false,
          inputTokens: 6,
        }),
      ],
    );
    assert.equal(partial.status, "partial");
    assert.equal(partial.totalTokens, 6);
    assert.equal(
      delegatedTokens(
        [first],
        [
          turn(first, {
            ...complete,
            inputTokens: 0,
            outputTokens: 0,
          }),
        ],
      ).status,
      "complete",
    );
  });

  it("reports account movement only across two observations of the same window", () => {
    const subscription = subscriptionUsage(instanceId, before, after);
    assert.deepEqual(subscription.windows[0], {
      id: "primary",
      label: "Session",
      kind: "session",
      modelIds: ["one"],
      resetAt: window.resetsAt,
      status: "available",
      beforeCheckedAt: start.checkedAt,
      afterCheckedAt: end.checkedAt,
      beforeUsedPercent: 12.5,
      afterUsedPercent: 13.25,
      observedDeltaPercentagePoints: 0.75,
    });
    const tokens = delegatedTokens([first], [turn(first, complete)]);
    assert.equal(
      usageSummary({ tokens, subscription }),
      "Tokens 15 (10 in, 5 out). Account usage: Session 13% (+1 pp)",
    );
    const reset = accountUsageLimits({
      ...end,
      windows: [{ ...window, usedPercent: 1, resetsAt: "2026-09-10T17:00:00Z" }],
    });
    const unavailable = accountUsageLimits({ ...end, unavailable: { reason: "probeFailed" } });
    for (const observation of [reset, unavailable, undefined, before]) {
      assert.isNull(
        subscriptionUsage(instanceId, before, observation).windows[0]
          ?.observedDeltaPercentagePoints,
      );
    }
    assert.isNull(
      subscriptionUsage(instanceId, undefined, after).windows[0]?.observedDeltaPercentagePoints,
    );
    const missingResetBefore = accountUsageLimits({
      ...start,
      windows: [{ ...window, usedPercent: 95, resetsAt: undefined }],
    });
    const missingResetAfter = accountUsageLimits({
      ...end,
      windows: [{ ...window, usedPercent: 5, resetsAt: undefined }],
    });
    const missingReset = subscriptionUsage(instanceId, missingResetBefore, missingResetAfter)
      .windows[0];
    assert.equal(missingReset?.status, "unavailable");
    assert.isNull(missingReset?.observedDeltaPercentagePoints);
  });

  it("formats resetsIn from the current time when requested and omits it otherwise", () => {
    const now = Date.parse("2026-09-10T09:30:00Z");
    const limits = {
      checkedAt: "2026-09-10T09:00:00Z",
      windows: [
        { ...window, id: "session", resetsAt: "2026-09-10T12:00:00Z" },
        { ...window, id: "weekly", kind: "weekly" as const, resetsAt: "2026-09-15T17:30:00Z" },
        { ...window, id: "soon", resetsAt: "2026-09-10T09:30:30Z" },
        { ...window, id: "past", resetsAt: "2026-09-10T09:29:00Z" },
        { ...window, id: "none", resetsAt: undefined },
      ],
    };

    const withoutNow = accountUsageLimits(limits);
    assert.isTrue(withoutNow.windows.every((entry) => entry.resetsIn === undefined));

    const withNow = accountUsageLimits(limits, now);
    assert.deepEqual(
      withNow.windows.map((entry) => [entry.id, entry.resetsIn]),
      [
        ["session", "2h 30m"],
        ["weekly", "5d 8h"],
        ["soon", "<1m"],
        ["past", "now"],
        ["none", undefined],
      ],
    );
  });

  // Vitest setup initializes gt-i18n globally, while the server process does not.
  it.live("formats future resetsIn windows in a fresh Node process without gt-i18n", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const execPath = yield* HostProcess.ExecutablePath;
      const serverDir = path.resolve(import.meta.dirname, "../..");
      const script = [
        'import { accountUsageLimits } from "./src/orchestration-v2/DelegatedTaskUsage.ts";',
        'const now = Date.parse("2026-09-10T09:30:00Z");',
        "const limits = accountUsageLimits(",
        "  {",
        '    checkedAt: "2026-09-10T09:00:00Z",',
        "    windows: [",
        '      { id: "session", label: "Session", kind: "session", usedPercent: 12.5, resetsAt: "2026-09-10T12:00:00Z" },',
        '      { id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 10, resetsAt: "2026-09-15T17:30:00Z" },',
        '      { id: "minute", label: "Minute", kind: "session", usedPercent: 5, resetsAt: "2026-09-10T09:31:00Z" },',
        '      { id: "soon", label: "Soon", kind: "session", usedPercent: 5, resetsAt: "2026-09-10T09:30:30Z" },',
        '      { id: "past", label: "Past", kind: "session", usedPercent: 5, resetsAt: "2026-09-10T09:29:00Z" },',
        '      { id: "none", label: "None", kind: "session", usedPercent: 5 },',
        "    ],",
        "  },",
        "  now,",
        ");",
        'process.stdout.write("\\nRESULT:" + JSON.stringify(limits.windows.map((entry) => [entry.id, entry.resetsIn ?? null])) + "\\n");',
      ].join("\n");

      const stdout = yield* spawner.string(
        ChildProcess.make(execPath, ["--input-type=module", "-e", script], {
          cwd: serverDir,
        }),
      );
      const resultLine = stdout.split(/\r?\n/).findLast((line) => line.startsWith("RESULT:"));
      assert.isDefined(resultLine, `Expected probe result in stdout:\n${stdout}`);
      const rows = JSON.parse(resultLine.slice("RESULT:".length)) as ReadonlyArray<
        readonly [string, string | null]
      >;
      assert.deepEqual(rows, [
        ["session", "2h 30m"],
        ["weekly", "5d 8h"],
        ["minute", "1m"],
        ["soon", "<1m"],
        ["past", "now"],
        ["none", null],
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the cache when a probe fails or never answers", () =>
    Effect.gen(function* () {
      const provider: ServerProvider = {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: "test",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: start.checkedAt,
        models: [],
        skills: [],
        slashCommands: [],
        usageLimits: start,
      };
      const getProviders = Effect.succeed([provider]);
      const startedAt = DateTime.makeUnsafe(start.checkedAt);
      assert.deepEqual(
        yield* terminalUsageLimits(
          {
            getProviders,
            refreshUsageLimits: () => Effect.die("probe failed"),
          },
          instanceId,
          startedAt,
        ),
        before,
      );
      const probing = yield* Deferred.make<void>();
      const fiber = yield* terminalUsageLimits(
        {
          getProviders,
          refreshUsageLimits: () =>
            Deferred.succeed(probing, undefined).pipe(Effect.andThen(Effect.never)),
        },
        instanceId,
        startedAt,
      ).pipe(Effect.forkChild);
      yield* Deferred.await(probing);
      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* Fiber.join(fiber), before);
    }),
  );

  it.effect("lets a slow usage probe finish in the background after the wait timeout", () =>
    Effect.gen(function* () {
      let current: NonNullable<ServerProvider["usageLimits"]> = start;
      const provider = (): ServerProvider => ({
        instanceId,
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        installed: true,
        version: "test",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: current.checkedAt,
        models: [],
        skills: [],
        slashCommands: [],
        usageLimits: current,
      });
      const release = yield* Deferred.make<void>();
      const finished = yield* Deferred.make<void>();
      const registry = {
        getProviders: Effect.sync(() => [provider()]),
        refreshUsageLimits: () =>
          Deferred.await(release).pipe(
            Effect.andThen(
              Effect.sync(() => {
                current = end;
              }),
            ),
            Effect.andThen(Deferred.succeed(finished, undefined)),
            Effect.asVoid,
          ),
      };
      const startedAt = DateTime.makeUnsafe(start.checkedAt);
      const fiber = yield* terminalUsageLimits(registry, instanceId, startedAt).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* Fiber.join(fiber), before);

      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(finished);
      assert.deepEqual(yield* cachedUsageLimits(registry, instanceId), after);
    }),
  );

  it.effect("applies a 60s per-instance cooldown on rapid terminalUsageLimits calls", () =>
    Effect.gen(function* () {
      let refreshes = 0;
      const provider: ServerProvider = {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: "test",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: start.checkedAt,
        models: [],
        skills: [],
        slashCommands: [],
        usageLimits: start,
      };
      const registry = {
        getProviders: Effect.succeed([provider]),
        refreshUsageLimits: () =>
          Effect.sync(() => {
            refreshes += 1;
          }),
      };
      const completedAt = DateTime.makeUnsafe(end.checkedAt);
      yield* terminalUsageLimits(registry, instanceId, completedAt);
      yield* terminalUsageLimits(registry, instanceId, completedAt);
      yield* TestClock.adjust("30 seconds");
      yield* terminalUsageLimits(registry, instanceId, completedAt);
      assert.equal(refreshes, 1);

      yield* TestClock.adjust("31 seconds");
      yield* terminalUsageLimits(registry, instanceId, completedAt);
      assert.equal(refreshes, 2);
    }),
  );
});
