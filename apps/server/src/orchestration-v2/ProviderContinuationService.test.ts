import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Notification,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const projectId = ProjectId.make("project:provider-continuation");
const threadId = ThreadId.make("thread:provider-continuation");
const providerThreadId = ProviderThreadId.make("provider-thread:continuation");

const idleAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("ProviderContinuationService tests do not run provider sessions."),
};

const harnessLayer = (
  name: string,
  options: ProviderReplayHarness.ProviderReplayLayerOptions = {},
) =>
  ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerSingle(idleAdapter),
    {
      runEffectWorker: false,
      ...options,
    },
  );

const createThread = (tid: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${tid}`),
      threadId: tid,
      projectId,
      title: tid,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

const awaitEvent = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(predicate),
      Stream.take(1),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
  });

const makeGuard = Effect.fnUntraced(function* () {
  const generation = yield* Ref.make(0);
  const permit = yield* Semaphore.make(1);
  const capture = Effect.gen(function* () {
    const captured = yield* Ref.updateAndGet(generation, (value) => value + 1);
    return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      permit.withPermit(
        Effect.gen(function* () {
          if ((yield* Ref.get(generation)) !== captured) return Option.none();
          return Option.some(yield* effect);
        }),
      );
  });
  return { capture };
});

describe("ProviderContinuationService", () => {
  it.effect("delivers a message_text wake as a real prompt, not a buffered wake", () =>
    Effect.gen(function* () {
      yield* createThread(threadId);
      const notification: OrchestrationV2Notification = {
        source: { kind: "monitor" },
        outcome: "updated",
        summary: "Monitor updated",
      };
      const messageCommitted = yield* awaitEvent(
        (event) => event.type === "message.updated" && event.threadId === threadId,
      );
      const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      yield* requests.offer({
        threadId,
        providerThreadId,
        driver,
        detail: "Delegated task completed.",
        notification,
        delivery: "message_text",
      });
      yield* Fiber.join(messageCommitted);

      const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
      const message = projection.messages[0];
      assert.isDefined(message);
      assert.equal(message.creationSource, "server");
      assert.equal(message.text, "Delegated task completed.");
      assert.deepEqual(message.notification, notification);
    }).pipe(Effect.provide(harnessLayer("continuation-message-text")), Effect.scoped),
  );

  it.effect("shortens an over-limit buffered wake and still refuses an over-limit prompt", () =>
    Effect.gen(function* () {
      yield* createThread(threadId);
      const detail = "report ".repeat(20_000);
      const promptRefused = yield* Deferred.make<void>();
      const wakeRefused = yield* Deferred.make<void>();
      const runCreated = yield* awaitEvent(
        (event) => event.type === "run.created" && event.threadId === threadId,
      );
      const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      yield* requests.offer({
        threadId,
        providerThreadId,
        driver,
        detail,
        delivery: "message_text",
        clearIfCurrent: () => Deferred.succeed(promptRefused, undefined),
      });
      yield* Deferred.await(promptRefused);
      yield* requests.offer({
        threadId,
        providerThreadId,
        driver,
        detail,
        clearIfCurrent: () => Deferred.succeed(wakeRefused, undefined),
      });
      yield* Effect.raceFirst(Fiber.join(runCreated), Deferred.await(wakeRefused));

      const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
      assert.lengthOf(projection.messages, 1);
      const message = projection.messages[0]!;
      assert.equal(message.creationSource, "provider");
      assert.equal(projection.runs[0]?.userMessageId, message.id);
      assert.isAtMost(message.text.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
      assert.isTrue(message.text.startsWith("report report "));
      assert.include(message.text, "Shortened from 140,000 characters");
    }).pipe(Effect.provide(harnessLayer("continuation-over-limit")), Effect.scoped),
  );

  it.effect(
    "a project-disabled instance refuses a delegated-completion wake exactly once, disposes it, and never retries",
    () =>
      Effect.gen(function* () {
        yield* createThread(threadId);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentRunId = RunId.make("run:disabled-parent");
        const rootNodeId = NodeId.make("node:disabled-root");
        const firstTaskId = NodeId.make("node:disabled-child-1");
        const secondTaskId = NodeId.make("node:disabled-child-2");
        const delegatedMessageId = MessageId.make("message:disabled-delegated");
        const userMessageId = MessageId.make("message:disabled-user");

        yield* sink.write({
          events: [
            {
              id: EventId.make("evt:disabled-run"),
              type: "run.created",
              threadId,
              runId: parentRunId,
              occurredAt: now,
              payload: {
                id: parentRunId,
                threadId,
                ordinal: 1,
                providerInstanceId: instanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId,
                rootNodeId,
                activeAttemptId: null,
                status: "completed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: {
                    generation: 1,
                    messageId: delegatedMessageId,
                    taskIds: [firstTaskId, secondTaskId],
                  },
                },
              },
            },
            ...[firstTaskId, secondTaskId].map((taskId, index) => ({
              id: EventId.make(`evt:disabled-task-${index}`),
              type: "subagent.updated" as const,
              threadId,
              runId: parentRunId,
              nodeId: taskId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId,
                runId: parentRunId,
                parentNodeId: rootNodeId,
                origin: "app_owned" as const,
                createdBy: "agent" as const,
                driver,
                providerInstanceId: instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: `Task ${index}`,
                title: `Task ${index}`,
                model: null,
                completionWake: "always" as const,
                completionDelivery: { state: "claimed" as const, observedByRunId: null },
                status: "completed" as const,
                result: "done",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            })),
          ],
        });

        const cleared = yield* Deferred.make<void>();
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          clearIfCurrent: () => Deferred.succeed(cleared, undefined),
          delegatedCompletion: {
            parentRunId,
            generation: 1,
            messageId: delegatedMessageId,
          },
        });
        yield* Deferred.await(cleared);

        // Adjusting time must never retry the disposed delegated completion.
        yield* TestClock.adjust("1 hour");
        yield* Effect.yieldNow;

        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(after.runs, 1);
        assert.deepEqual(
          after.subagents.map((task) => task.completionDelivery?.state),
          ["disposed", "disposed"],
        );
      }).pipe(
        Effect.provide(
          harnessLayer("continuation-project-disabled", {
            settings: {
              projectSettingsOverrides: {
                [projectId]: {
                  providerInstances: {
                    [instanceId]: { enabled: false },
                  },
                },
              },
            },
          }),
        ),
        Effect.scoped,
      ),
  );

  it.effect("recovers an unaccepted persisted steer using the same delivery identity", () =>
    Effect.gen(function* () {
      yield* createThread(threadId);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const parentRunId = RunId.make("run:steer-recovery-parent");
      const interruptedRunId = RunId.make("run:steer-recovery-interrupted");
      const delegatedMessageId = MessageId.make("message:steer-recovery-delegated");

      yield* sink.write({
        events: [
          {
            id: EventId.make("evt:steer-parent-run"),
            type: "run.created",
            threadId,
            runId: parentRunId,
            occurredAt: now,
            payload: {
              id: parentRunId,
              threadId,
              ordinal: 2,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("message:steer-parent-user"),
              rootNodeId: NodeId.make("node:steer-parent-root"),
              activeAttemptId: null,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 2,
                delivery: {
                  generation: 1,
                  messageId: delegatedMessageId,
                  taskIds: [
                    NodeId.make("node:steer-recovery-first"),
                    NodeId.make("node:steer-recovery-second"),
                  ],
                },
              },
            },
          },
          {
            id: EventId.make("evt:steer-interrupted-run"),
            type: "run.created",
            threadId,
            runId: interruptedRunId,
            occurredAt: now,
            payload: {
              id: interruptedRunId,
              threadId,
              ordinal: 3,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("message:steer-original-user"),
              rootNodeId: NodeId.make("node:steer-interrupted-root"),
              activeAttemptId: null,
              status: "interrupted",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make("evt:steer-persisted-msg"),
            type: "message.updated",
            threadId,
            runId: interruptedRunId,
            occurredAt: now,
            payload: {
              id: delegatedMessageId,
              threadId,
              runId: interruptedRunId,
              nodeId: null,
              role: "user",
              text: "old steer",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              delegatedCompletion: { parentRunId, generation: 1, taskIds: [] },
              createdAt: now,
              updatedAt: now,
            },
          },
        ],
      });

      const { delegatedCompletion: _delivery, ...parent } =
        (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const laterId = RunId.make("run:steer-recovery-newer");
      yield* sink.write({
        events: [
          {
            id: EventId.make("evt:steer-later-run"),
            type: "run.created",
            threadId,
            runId: laterId,
            occurredAt: now,
            payload: {
              ...parent,
              id: laterId,
              ordinal: 4,
              userMessageId: MessageId.make("message:newer"),
              workStartedAt: DateTime.subtract(now, { minutes: 5 }),
            },
          },
        ],
      });
      const redelivered = yield* awaitEvent(
        (event) =>
          event.type === "run.created" &&
          event.threadId === threadId &&
          event.payload.userMessageId === delegatedMessageId,
      );
      const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      yield* requests.offer({
        threadId,
        providerThreadId,
        driver,
        detail: null,
        delivery: "message_text",
        delegatedCompletion: { parentRunId, generation: 1, messageId: delegatedMessageId },
      });
      yield* Fiber.join(redelivered);

      const after = yield* orchestrator.getThreadProjection(threadId);
      const message = after.messages.find((candidate) => candidate.id === delegatedMessageId);
      assert.equal(message?.delegatedCompletion?.generation, 1);
      assert.lengthOf(message?.delegatedCompletion?.taskIds ?? [], 2);
      assert.deepEqual(after.runs.at(-1)?.workStartedAt, DateTime.subtract(now, { minutes: 5 }));
    }).pipe(Effect.provide(harnessLayer("continuation-unaccepted-steer")), Effect.scoped),
  );

  it.effect(
    "clears a sticky continuation offer when a non-delegated wake dispatch fails generically",
    () =>
      Effect.gen(function* () {
        const cleared = yield* Deferred.make<void>();
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId: ThreadId.make("thread:missing-for-continuation"),
          providerThreadId,
          driver,
          detail: null,
          clearIfCurrent: () => Deferred.succeed(cleared, undefined),
        });
        yield* Deferred.await(cleared);
      }).pipe(Effect.provide(harnessLayer("continuation-generic-failure")), Effect.scoped),
  );

  it.effect("does not revive an old request when a later generation is current", () =>
    Effect.gen(function* () {
      const firstProjectionEntered = yield* Deferred.make<void>();
      const releaseFirstProjection = yield* Deferred.make<void>();
      let reads = 0;

      yield* Effect.gen(function* () {
        yield* createThread(threadId);
        const committedB = yield* awaitEvent(
          (event) =>
            event.type === "message.updated" &&
            event.threadId === threadId &&
            event.payload.text === "B",
        );
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const guard = yield* makeGuard();
        const first = yield* guard.capture;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: "A",
          delivery: "message_text",
          dispatchIfCurrent: first,
        });
        yield* Deferred.await(firstProjectionEntered);
        const second = yield* guard.capture;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: "B",
          delivery: "message_text",
          dispatchIfCurrent: second,
        });
        yield* Deferred.succeed(releaseFirstProjection, undefined);
        yield* Fiber.join(committedB);
        yield* Effect.yieldNow;

        const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
          threadId,
        );
        assert.deepEqual(
          projection.messages.map((message) => message.text),
          ["B"],
        );
      }).pipe(
        Effect.provide(
          harnessLayer("continuation-generation-guard", {
            wrapProjectionStore: (store) => ({
              ...store,
              getThreadRecords: (tid, sections, filter) =>
                tid === threadId &&
                sections.some((section) => section === "messages") &&
                ++reads === 1
                  ? Deferred.succeed(firstProjectionEntered, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseFirstProjection)),
                      Effect.andThen(store.getThreadRecords(tid, sections, filter)),
                    )
                  : store.getThreadRecords(tid, sections, filter),
            }),
          }),
        ),
        Effect.scoped,
      );
    }),
  );

  const seedUsageLimitFailedRun = (input: {
    readonly runId: RunId;
    readonly now: DateTime.Utc;
    readonly resetAt: string;
    readonly delegated?: {
      readonly messageId: MessageId;
      readonly taskId: NodeId;
    };
  }) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const rootNodeId = NodeId.make(`node:${input.runId}:root`);
      const events: Array<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make(`evt:${input.runId}:run`),
          type: "run.created",
          threadId,
          runId: input.runId,
          occurredAt: input.now,
          payload: {
            id: input.runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`message:${input.runId}:user`),
            rootNodeId,
            activeAttemptId: null,
            status: "failed",
            requestedAt: input.now,
            startedAt: input.now,
            completedAt: input.now,
            checkpointId: null,
            contextHandoffId: null,
            ...(input.delegated === undefined
              ? {}
              : {
                  delegatedCompletion: {
                    disposition: "open" as const,
                    nextGeneration: 2,
                    delivery: {
                      generation: 1,
                      messageId: input.delegated.messageId,
                      taskIds: [input.delegated.taskId],
                    },
                  },
                }),
          },
        },
        {
          id: EventId.make(`evt:${input.runId}:error`),
          type: "turn-item.updated",
          threadId,
          runId: input.runId,
          nodeId: rootNodeId,
          occurredAt: input.now,
          payload: {
            id: TurnItemId.make(`item:${input.runId}:error`),
            threadId,
            runId: input.runId,
            nodeId: rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "failed",
            title: "Usage limit reached",
            startedAt: input.now,
            completedAt: input.now,
            updatedAt: input.now,
            type: "error",
            failure: {
              class: "usage_limit",
              message: "Usage limit reached.",
              code: null,
              retryable: true,
              resetAt: input.resetAt,
            },
          },
        },
      ];
      if (input.delegated !== undefined) {
        events.push({
          id: EventId.make(`evt:${input.runId}:subagent`),
          type: "subagent.updated",
          threadId,
          runId: input.runId,
          nodeId: input.delegated.taskId,
          occurredAt: input.now,
          payload: {
            id: input.delegated.taskId,
            threadId,
            runId: input.runId,
            parentNodeId: rootNodeId,
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: instanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Delegated work",
            title: "Delegated work",
            model: null,
            completionWake: "always",
            completionDelivery: { state: "claimed", observedByRunId: null },
            status: "completed",
            result: "done",
            startedAt: input.now,
            completedAt: input.now,
            updatedAt: input.now,
          },
        });
      }
      yield* sink.write({ events });
    });

  it.effect("defers buffered wakes past resetAt and the recovery grace, then dispatches", () =>
    Effect.gen(function* () {
      yield* createThread(threadId);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 30 }));
      yield* seedUsageLimitFailedRun({
        runId: RunId.make("run:usage-limit-buffered"),
        now,
        resetAt,
      });

      let clearedCount = 0;
      const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      yield* requests.offer({
        threadId,
        providerThreadId,
        driver,
        detail: "Buffered task finished.",
        clearIfCurrent: () =>
          Effect.sync(() => {
            clearedCount += 1;
          }),
      });
      yield* Effect.yieldNow;

      // Before resetAt and during the 15s recovery grace window, no continuation run may start.
      yield* TestClock.adjust("30 minutes");
      yield* TestClock.adjust("10 seconds");
      yield* Effect.yieldNow;
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);

      const messageCommitted = yield* awaitEvent(
        (event) => event.type === "message.updated" && event.threadId === threadId,
      );
      yield* TestClock.adjust("6 seconds");
      yield* Fiber.join(messageCommitted);

      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(after.runs, 2);
      assert.equal(after.messages[0]?.text, "Buffered task finished.");
      assert.equal(clearedCount, 0);
    }).pipe(Effect.provide(harnessLayer("continuation-usage-limit-buffered")), Effect.scoped),
  );

  it.effect(
    "defers delegated completions past resetAt and the recovery grace, then dispatches",
    () =>
      Effect.gen(function* () {
        yield* createThread(threadId);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = yield* DateTime.now;
        const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 30 }));
        const limitedRunId = RunId.make("run:usage-limit-delegated");
        const delegatedMessageId = MessageId.make("message:usage-limit-delegated");
        const childTaskId = NodeId.make("node:usage-limit-delegated-child");
        yield* seedUsageLimitFailedRun({
          runId: limitedRunId,
          now,
          resetAt,
          delegated: { messageId: delegatedMessageId, taskId: childTaskId },
        });

        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: {
            parentRunId: limitedRunId,
            generation: 1,
            messageId: delegatedMessageId,
          },
        });
        yield* Effect.yieldNow;

        yield* TestClock.adjust("30 minutes");
        yield* TestClock.adjust("10 seconds");
        yield* Effect.yieldNow;
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);

        const messageCommitted = yield* awaitEvent(
          (event) =>
            event.type === "message.updated" &&
            event.threadId === threadId &&
            event.payload.id === delegatedMessageId,
        );
        yield* TestClock.adjust("6 seconds");
        yield* Fiber.join(messageCommitted);

        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(after.runs, 2);
        assert.isTrue(after.messages.some((message) => message.id === delegatedMessageId));
      }).pipe(Effect.provide(harnessLayer("continuation-usage-limit-delegated")), Effect.scoped),
  );

  it.effect(
    "preserves multiple Codex message_text wakes without messageId during a usage limit",
    () =>
      Effect.gen(function* () {
        yield* createThread(threadId);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = yield* DateTime.now;
        const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 30 }));
        yield* seedUsageLimitFailedRun({
          runId: RunId.make("run:usage-limit-codex-pair"),
          now,
          resetAt,
        });

        const secondCommitted = yield* awaitEvent(
          (event) =>
            event.type === "message.updated" &&
            event.threadId === threadId &&
            event.payload.text === "Second Codex result.",
        );
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: "First Codex result.",
          delivery: "message_text",
        });
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: "Second Codex result.",
          delivery: "message_text",
        });
        yield* Fiber.join(secondCommitted);

        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.sameMembers(
          after.messages.map((message) => message.text),
          ["First Codex result.", "Second Codex result."],
        );
      }).pipe(Effect.provide(harnessLayer("continuation-usage-limit-codex-pair")), Effect.scoped),
  );

  it.effect(
    "releases waiting delegated and buffered wakes promptly on early resume without discarding buffered output",
    () =>
      Effect.gen(function* () {
        yield* createThread(threadId);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = yield* DateTime.now;
        const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 30 }));
        const limitedRunId = RunId.make("run:usage-limit-early-resume");
        const delegatedMessageId = MessageId.make("message:early-resume-delegated");
        const childTaskId = NodeId.make("node:early-resume-child");
        yield* seedUsageLimitFailedRun({
          runId: limitedRunId,
          now,
          resetAt,
          delegated: { messageId: delegatedMessageId, taskId: childTaskId },
        });

        let clearedCount = 0;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: {
            parentRunId: limitedRunId,
            generation: 1,
            messageId: delegatedMessageId,
          },
        });
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: "Buffered Claude output.",
          clearIfCurrent: () =>
            Effect.sync(() => {
              clearedCount += 1;
            }),
        });
        yield* Effect.yieldNow;

        yield* TestClock.adjust("5 minutes");
        yield* Effect.yieldNow;
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);

        const delegatedCommitted = yield* awaitEvent(
          (event) =>
            event.type === "message.updated" &&
            event.threadId === threadId &&
            event.payload.id === delegatedMessageId,
        );
        const bufferedCommitted = yield* awaitEvent(
          (event) =>
            event.type === "message.updated" &&
            event.threadId === threadId &&
            event.payload.text === "Buffered Claude output.",
        );

        // User starts a new run 25 minutes before resetAt.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:early-resume-user"),
          threadId,
          messageId: MessageId.make("message:early-resume-user"),
          text: "Continue now",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        yield* Fiber.join(delegatedCommitted);
        yield* Fiber.join(bufferedCommitted);

        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(clearedCount, 0);
        assert.isTrue(after.messages.some((message) => message.id === delegatedMessageId));
        assert.isTrue(after.messages.some((message) => message.text === "Buffered Claude output."));
      }).pipe(Effect.provide(harnessLayer("continuation-usage-limit-early-resume")), Effect.scoped),
  );

  it.effect(
    "releases a waiting delegated wake promptly when the thread switches provider before resetAt",
    () => {
      const altInstanceId = ProviderInstanceId.make("codex-alt");
      const altAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
        ...idleAdapter,
        instanceId: altInstanceId,
      };
      const twoProviderLayer = ProviderReplayHarness.layerWithRegistry(
        { name: "continuation-usage-limit-provider-switch" },
        ProviderAdapterRegistry.layerFromAdapters([idleAdapter, altAdapter]),
        {
          runEffectWorker: false,
          settings: {
            providerInstances: {
              [instanceId]: { driver, enabled: true },
              [altInstanceId]: { driver, enabled: true },
            },
          },
        },
      );
      return Effect.gen(function* () {
        yield* createThread(threadId);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = yield* DateTime.now;
        const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 30 }));
        const limitedRunId = RunId.make("run:usage-limit-switch");
        const delegatedMessageId = MessageId.make("message:switch-delegated");
        const childTaskId = NodeId.make("node:switch-child");
        yield* seedUsageLimitFailedRun({
          runId: limitedRunId,
          now,
          resetAt,
          delegated: { messageId: delegatedMessageId, taskId: childTaskId },
        });

        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: {
            parentRunId: limitedRunId,
            generation: 1,
            messageId: delegatedMessageId,
          },
        });
        yield* Effect.yieldNow;

        yield* TestClock.adjust("5 minutes");
        yield* Effect.yieldNow;
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);

        const delegatedCommitted = yield* awaitEvent(
          (event) =>
            event.type === "message.updated" &&
            event.threadId === threadId &&
            event.payload.id === delegatedMessageId,
        );
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("cmd:switch-provider"),
          threadId,
          modelSelection: { instanceId: altInstanceId, model: "gpt-5.4" },
        });
        yield* Fiber.join(delegatedCommitted);

        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(after.runs, 2);
        assert.isTrue(after.messages.some((message) => message.id === delegatedMessageId));
      }).pipe(Effect.provide(twoProviderLayer), Effect.scoped);
    },
  );

  it.effect(
    "retires a deferred buffered wake via clearIfCurrent when the limited thread is archived",
    () =>
      Effect.gen(function* () {
        yield* createThread(threadId);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = yield* DateTime.now;
        const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 30 }));
        yield* seedUsageLimitFailedRun({
          runId: RunId.make("run:usage-limit-archive"),
          now,
          resetAt,
        });

        const cleared = yield* Deferred.make<void>();
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: "Background task done",
          clearIfCurrent: () => Deferred.succeed(cleared, undefined),
        });
        yield* Effect.yieldNow;

        yield* TestClock.adjust("5 minutes");
        yield* Effect.yieldNow;
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);

        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd:archive-limited-thread"),
          threadId,
        });
        yield* Deferred.await(cleared);

        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(after.runs, 1);
      }).pipe(Effect.provide(harnessLayer("continuation-usage-limit-archive")), Effect.scoped),
  );

  it.effect("a wake held by another thread's lock does not delay other threads' wakes", () =>
    Effect.gen(function* () {
      const blockedThreadId = ThreadId.make("thread:continuation-blocked");
      const blockedEntered = yield* Deferred.make<void>();
      const dispatchedAt = new Map<ThreadId, number>();
      let blockedOnce = false;

      yield* Effect.gen(function* () {
        yield* createThread(blockedThreadId);
        yield* createThread(threadId);

        const fastCommitted = yield* awaitEvent(
          (event) => event.type === "message.updated" && event.threadId === threadId,
        );
        const blockedCommitted = yield* awaitEvent(
          (event) => event.type === "message.updated" && event.threadId === blockedThreadId,
        );
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId: blockedThreadId,
          providerThreadId,
          driver,
          detail: "blocked",
          delivery: "message_text",
        });
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: "fast",
          delivery: "message_text",
        });
        yield* Deferred.await(blockedEntered);
        yield* Fiber.join(fastCommitted);
        dispatchedAt.set(threadId, yield* Clock.currentTimeMillis);
        // A tool that waits for this wake's run must not be let go before the run is stored.
        assert.isDefined(requests.settled!(blockedThreadId));

        yield* TestClock.adjust("10 minutes");
        yield* Fiber.join(blockedCommitted);
        dispatchedAt.set(blockedThreadId, yield* Clock.currentTimeMillis);

        assert.equal(dispatchedAt.get(threadId), 0);
        assert.equal(dispatchedAt.get(blockedThreadId), 10 * 60 * 1000);
      }).pipe(
        Effect.provide(
          harnessLayer("continuation-per-thread-isolation", {
            wrapProjectionStore: (store) => ({
              ...store,
              getThreadRecords: (tid, sections, filter) =>
                tid === blockedThreadId &&
                sections.some((section) => section === "messages") &&
                !blockedOnce
                  ? Effect.sync(() => {
                      blockedOnce = true;
                    }).pipe(
                      Effect.andThen(Deferred.succeed(blockedEntered, undefined)),
                      Effect.andThen(Effect.sleep("10 minutes")),
                      Effect.andThen(store.getThreadRecords(tid, sections, filter)),
                    )
                  : store.getThreadRecords(tid, sections, filter),
            }),
          }),
        ),
        Effect.scoped,
      );
    }),
  );

  it.effect(
    "holds a waking agent's tools until a run starts, also one queued before its wake",
    () =>
      Effect.gen(function* () {
        yield* createThread(threadId);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const send = (name: string, type: "start_immediately" | "queue_after_active") =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`dispatch:${name}`),
            threadId,
            messageId: MessageId.make(`message:${name}`),
            text: name,
            attachments: [],
            dispatchMode: { type },
            createdBy: "user",
            creationSource: "web",
          });
        yield* send("closing", "start_immediately");
        yield* send("queued", "queue_after_active");
        yield* TestClock.adjust("1 second");
        const closing = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const wakeQueued = yield* awaitEvent(
          (event) => event.type === "run.created" && event.payload.ordinal === 3,
        );
        yield* requests.offer({ threadId, providerThreadId, driver, detail: null });
        yield* Fiber.join(wakeQueued);

        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("evt:closing-run"),
              type: "run.updated",
              threadId,
              runId: closing.id,
              occurredAt: now,
              payload: { ...closing, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });
        const statuses = orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map(({ runs }) => runs.map((run) => run.status)));
        while (true) {
          const nextRun = requests.settled!(threadId)!;
          if ((yield* statuses)[1] !== "queued") break;
          yield* nextRun;
        }
        assert.deepEqual(yield* statuses, ["completed", "starting", "queued"]);
      }).pipe(Effect.provide(harnessLayer("continuation-queued-wake")), Effect.scoped),
  );
});
