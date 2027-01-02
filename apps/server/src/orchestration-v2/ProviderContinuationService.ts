import * as DateTime from "effect/DateTime";
import * as Ref from "effect/Ref";
import * as Deferred from "effect/Deferred";
import {
  CommandId,
  type MessageId,
  type ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as EffectOutbox from "./EffectOutbox.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { delegatedCompletionText, isUndeliveredMailboxSteer } from "./NotificationMailbox.ts";
import { forkParked } from "../serverActivation.ts";

const CONTINUATION_MESSAGE_TEXT = "Background task completed.";
// Scheduler sweeps usage-limit recovery every 5 seconds; leave enough room for recovery to win at resetAt.
const USAGE_LIMIT_CONTINUATION_GRACE_MS = 15_000;

const affectsUsageLimitDeferral = (event: OrchestrationV2DomainEvent): boolean =>
  event.type === "run.created" || event.type === "run.updated" || event.type.startsWith("thread.");

function activeUsageLimitReset(
  shell: Pick<
    OrchestrationV2ThreadShell,
    | "status"
    | "lastErrorClass"
    | "latestRunId"
    | "providerInstanceId"
    | "usageLimitResetAt"
    | "limitRecovery"
  > | null,
  blockedRunProviderInstanceId: ProviderInstanceId | null,
  nowMs: number,
):
  | { readonly blockedRunId: RunId; readonly resetAt: string; readonly delayMs: number }
  | undefined {
  if (
    shell === null ||
    shell.status !== "failed" ||
    shell.lastErrorClass !== "usage_limit" ||
    shell.latestRunId === null ||
    (blockedRunProviderInstanceId !== null &&
      blockedRunProviderInstanceId !== shell.providerInstanceId)
  ) {
    return undefined;
  }
  const candidates = [
    shell.usageLimitResetAt,
    shell.limitRecovery?.runId === shell.latestRunId ? shell.limitRecovery.resetAt : null,
  ];
  let latestResetAt: string | undefined;
  let latestResetMs = Number.NEGATIVE_INFINITY;
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) continue;
    const parsed = DateTime.make(candidate);
    if (Option.isSome(parsed)) {
      const parsedMs = DateTime.toEpochMillis(parsed.value);
      if (parsedMs > latestResetMs) {
        latestResetMs = parsedMs;
        latestResetAt = candidate;
      }
    }
  }
  if (latestResetAt === undefined || latestResetMs <= nowMs) return undefined;
  return {
    blockedRunId: shell.latestRunId,
    resetAt: latestResetAt,
    delayMs: latestResetMs - nowMs,
  };
}

// The provider already has a buffered wake's text, so the stored copy can be cut to fit a message.
function bufferedWakeText(text: string): string {
  const expanded = expandAssistantCitationsForProvider(text);
  if (expanded.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS) return text;
  const note = `\n\n[Shortened from ${expanded.length.toLocaleString("en-US")} characters. The agent received the full text.]`;
  return `${graphemePrefix(expanded, PROVIDER_SEND_TURN_MAX_INPUT_CHARS - note.length)}${note}`;
}

function currentDelegatedCompletionDelivery(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "providerTurns">,
  completion: NonNullable<
    ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
  >,
) {
  const sourceRun = projection.runs.find((candidate) => candidate.id === completion.parentRunId);
  const delivery = sourceRun?.delegatedCompletion?.delivery;
  const alreadyDispatched = projection.messages.some(
    (message) => message.id === completion.messageId,
  );
  if (
    sourceRun?.delegatedCompletion?.disposition !== "open" ||
    delivery === null ||
    delivery === undefined ||
    delivery.generation !== completion.generation ||
    delivery.messageId !== completion.messageId ||
    (alreadyDispatched && !isUndeliveredMailboxSteer(projection, completion.messageId))
  ) {
    return undefined;
  }
  return delivery;
}

function delegatedCompletionRetryKey(
  request: ProviderContinuationRequests.ProviderContinuationRequest,
  completion: NonNullable<
    ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
  >,
): string {
  return `${request.threadId}:${completion.parentRunId}:${completion.generation}:${completion.messageId}`;
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    // The attempts of a delivery are shared by every request for it.
    const retryAttempts = new Map<string, number>();
    const delayedRetryKeys = new Set<string>();
    const continuations = yield* KeyedLock.makeRunner<ThreadId>();

    const nextRetryDelay = (key: string) => {
      const attempt = retryAttempts.get(key) ?? 0;
      retryAttempts.set(key, attempt + 1);
      return Math.min(100 * 2 ** Math.min(attempt, 6), 5_000);
    };

    const usageLimitWakeSignals = yield* Ref.make(
      new Map<ThreadId, Set<Deferred.Deferred<void>>>(),
    );

    const registerUsageLimitWakeSignal = Effect.fnUntraced(function* (threadId: ThreadId) {
      const signal = yield* Deferred.make<void>();
      yield* Ref.update(usageLimitWakeSignals, (current) => {
        const updated = new Map(current);
        const waiters = new Set(updated.get(threadId));
        waiters.add(signal);
        updated.set(threadId, waiters);
        return updated;
      });
      const unregister = Ref.update(usageLimitWakeSignals, (current) => {
        const waiters = current.get(threadId);
        if (waiters === undefined || !waiters.has(signal)) return current;
        const updated = new Map(current);
        const remaining = new Set(waiters);
        remaining.delete(signal);
        if (remaining.size === 0) updated.delete(threadId);
        else updated.set(threadId, remaining);
        return updated;
      });
      return { signal, unregister } as const;
    });

    const notifyUsageLimitWakeSignals = (threadId: ThreadId) =>
      Ref.modify(usageLimitWakeSignals, (current) => {
        const waiters = current.get(threadId);
        if (waiters === undefined) {
          return [[] as ReadonlyArray<Deferred.Deferred<void>>, current] as const;
        }
        const updated = new Map(current);
        updated.delete(threadId);
        return [[...waiters], updated] as const;
      }).pipe(
        Effect.flatMap((waiters) =>
          Effect.forEach(waiters, (signal) => Deferred.succeed(signal, undefined), {
            discard: true,
          }),
        ),
      );

    yield* threads.streamDomainEvents.pipe(
      Stream.filter(affectsUsageLimitDeferral),
      Stream.runForEach((event) => notifyUsageLimitWakeSignals(event.threadId)),
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.provider-continuation.limit-watch-failed", { cause }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );

    // Without its own clear, a request releases the adapter's wake latch with an empty dispatch.
    const clearWake = (request: ProviderContinuationRequests.ProviderContinuationRequest) =>
      Effect.asVoid(
        request.clearIfCurrent?.() ?? request.dispatchIfCurrent?.(Effect.void) ?? Effect.void,
      );

    const followRun = Effect.fn("ProviderContinuationService.followRun")(function* (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
      messageId: MessageId,
      dispatched: Orchestrator.OrchestratorV2DispatchResult,
    ) {
      const created = dispatched.storedEvents.flatMap(({ event }) =>
        event.type === "run.created" && event.payload.userMessageId === messageId
          ? [event.payload]
          : [],
      )[0];
      if (created === undefined) return;
      const onRunEndedWithoutStarting = request.onRunEndedWithoutStarting;
      // It queues when the run before it has not closed yet. A held run waits for the user.
      const isOnItsWay = (run: OrchestrationV2Run) =>
        run.status === "queued" && run.queueHeld !== true;
      let latest = created;
      const track = () => (isOnItsWay(latest) ? requests.track?.(request.threadId) : undefined);
      let settle = track();
      if (settle === undefined && onRunEndedWithoutStarting === undefined) return;
      yield* threads
        .streamStoredEventsFrom({
          threadId: request.threadId,
          afterSequence: dispatched.sequence,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filterMap(({ event }) =>
            event.type === "run.updated" ? Result.succeed(event.payload) : Result.failVoid,
          ),
          Stream.map((run) => {
            if (run.id === created.id) latest = run;
            // A run queued before it can start first, and a waiting tool can go on in that one.
            const changed = settle;
            settle = track();
            changed?.();
            return latest;
          }),
          Stream.filter((run) =>
            onRunEndedWithoutStarting === undefined
              ? !isOnItsWay(run)
              : ThreadManagementService.isTerminalRunStatus(run.status),
          ),
          Stream.runHead,
          // Cancelling or stopping a queued continuation ends it unstarted; only the request can release the adapter's wake latch.
          Effect.flatMap((ended) =>
            onRunEndedWithoutStarting !== undefined &&
            Option.isSome(ended) &&
            ended.value.startedAt === null
              ? onRunEndedWithoutStarting()
              : Effect.void,
          ),
          Effect.ensuring(Effect.sync(() => settle?.())),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.provider-continuation.run-watch-failed", {
              threadId: request.threadId,
              providerThreadId: request.providerThreadId,
              cause,
            }),
          ),
          Effect.forkScoped,
        );
    });

    const readContinuation = Effect.fn("ProviderContinuationService.readContinuation")(function* (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) {
      const completion = request.delegatedCompletion;
      return yield* threads.getThreadRecords(
        request.threadId,
        ["messages", "runs", "providerTurns"],
        completion === undefined
          ? { messageIds: [], runIds: [], providerTurnIds: [] }
          : {
              messageIds: [completion.messageId],
              mailboxDelivery: completion,
            },
      );
    });

    const dispatchContinuation = Effect.fn("ProviderContinuationService.dispatchContinuation")(
      function* (request: ProviderContinuationRequests.ProviderContinuationRequest) {
        // The interrupted turn is already cancelled, so a result sent now would start in its place.
        if (request.delegatedCompletion !== undefined) {
          yield* outbox.awaitRestartContinuations(request.threadId);
        }
        const projection = yield* readContinuation(request);
        // Nothing runs here again after a move; ThreadHandoff sends its delegated results on.
        if (projection.thread.handoff?.state === "departed") return yield* clearWake(request);
        if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
          yield* Effect.logInfo("orchestration-v2.provider-continuation.thread-archived", {
            threadId: request.threadId,
            providerThreadId: request.providerThreadId,
          });
          if (request.delegatedCompletion !== undefined) {
            retryAttempts.delete(delegatedCompletionRetryKey(request, request.delegatedCompletion));
          }
          return yield* clearWake(request);
        }
        // A linked result goes straight to the orchestrator's durable queue. It knows whether
        // recovery is armed and releases held results on a resume or the user's next message.
        // Buffer notifications and detached completions here only when that queue cannot hold them.
        const completionRun =
          request.delegatedCompletion === undefined
            ? undefined
            : projection.runs.find((run) => run.id === request.delegatedCompletion?.parentRunId);
        const canDeferForUsageLimit =
          request.delegatedCompletion === undefined
            ? request.delivery !== "message_text"
            : completionRun?.providerThreadId !== request.providerThreadId;
        if (canDeferForUsageLimit) {
          const initialShell = yield* threads.getThreadShell(request.threadId);
          if (
            initialShell !== null &&
            initialShell.status === "failed" &&
            initialShell.lastErrorClass === "usage_limit" &&
            initialShell.latestRunId !== null
          ) {
            const { signal, unregister } = yield* registerUsageLimitWakeSignal(request.threadId);
            const shell = yield* threads.getThreadShell(request.threadId);
            const blockedRunProviderInstanceId =
              shell?.latestRunId == null
                ? null
                : ((yield* threads
                    .getThreadRecords(request.threadId, ["runs"], {
                      runIds: [shell.latestRunId],
                    })
                    .pipe(Effect.onError(() => unregister))).runs[0]?.providerInstanceId ?? null);
            const activeLimit = activeUsageLimitReset(
              shell,
              blockedRunProviderInstanceId,
              DateTime.toEpochMillis(yield* DateTime.now),
            );
            if (activeLimit === undefined) {
              yield* unregister;
            } else if (request.delegatedCompletion !== undefined) {
              const completion = request.delegatedCompletion;
              const retryKey = delegatedCompletionRetryKey(request, completion);
              const delivery = currentDelegatedCompletionDelivery(projection, completion);
              if (delivery === undefined) {
                yield* unregister;
                retryAttempts.delete(retryKey);
                return;
              }
              const waitMs = Math.max(
                request.delayMs ?? 0,
                activeLimit.delayMs + USAGE_LIMIT_CONTINUATION_GRACE_MS,
              );
              const scheduled = !delayedRetryKeys.has(retryKey);
              if (scheduled) delayedRetryKeys.add(retryKey);
              if (!scheduled) {
                yield* unregister;
                return;
              }
              const { delayMs: _delay, ...readyRequest } = request;
              const clearDelayedRetry = Effect.sync(() => delayedRetryKeys.delete(retryKey));
              yield* Effect.logInfo("orchestration-v2.provider-continuation.usage-limit-deferred", {
                threadId: request.threadId,
                providerThreadId: request.providerThreadId,
                resetAt: activeLimit.resetAt,
                delayMs: waitMs,
              });
              yield* Deferred.await(signal).pipe(
                Effect.timeoutOption(`${waitMs} millis`),
                Effect.andThen(unregister),
                Effect.andThen(clearDelayedRetry),
                Effect.andThen(requests.offer(readyRequest)),
                Effect.ensuring(unregister.pipe(Effect.andThen(clearDelayedRetry))),
                Effect.forkScoped,
              );
              return;
            } else {
              const retryKey = `usage-limit:${request.threadId}:${activeLimit.blockedRunId}:${request.messageId ?? request.providerThreadId}`;
              const waitMs = activeLimit.delayMs + USAGE_LIMIT_CONTINUATION_GRACE_MS;
              const scheduled = !delayedRetryKeys.has(retryKey);
              if (scheduled) delayedRetryKeys.add(retryKey);
              if (!scheduled) {
                yield* unregister;
                return;
              }
              const clearDelayedRetry = Effect.sync(() => delayedRetryKeys.delete(retryKey));
              yield* Effect.logInfo("orchestration-v2.provider-continuation.usage-limit-deferred", {
                threadId: request.threadId,
                providerThreadId: request.providerThreadId,
                resetAt: activeLimit.resetAt,
                delayMs: waitMs,
              });
              yield* Deferred.await(signal).pipe(
                Effect.timeoutOption(`${waitMs} millis`),
                Effect.andThen(unregister),
                Effect.andThen(clearDelayedRetry),
                Effect.andThen(
                  Effect.gen(function* () {
                    const afterShell = yield* threads.getThreadShell(request.threadId);
                    if (
                      afterShell === null ||
                      afterShell.archivedAt !== null ||
                      afterShell.deletedAt !== null
                    ) {
                      if (request.clearIfCurrent !== undefined) {
                        yield* request.clearIfCurrent();
                      } else if (request.dispatchIfCurrent !== undefined) {
                        yield* request.dispatchIfCurrent(Effect.void);
                      }
                      return;
                    }
                    yield* requests.offer(request);
                  }),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning(
                    "orchestration-v2.provider-continuation.usage-limit-wake-failed",
                    {
                      threadId: request.threadId,
                      providerThreadId: request.providerThreadId,
                      cause,
                    },
                  ).pipe(
                    Effect.andThen(
                      request.clearIfCurrent !== undefined ? request.clearIfCurrent() : Effect.void,
                    ),
                  ),
                ),
                Effect.ensuring(unregister.pipe(Effect.andThen(clearDelayedRetry))),
                Effect.forkScoped,
              );
              return;
            }
          }
        }
        if (request.delegatedCompletion !== undefined) {
          const completion = request.delegatedCompletion;
          const retryKey = delegatedCompletionRetryKey(request, completion);
          const delivery = currentDelegatedCompletionDelivery(projection, completion);
          if (delivery === undefined) {
            retryAttempts.delete(retryKey);
            return;
          }
          if (delayedRetryKeys.has(retryKey)) return;
          const delayMs = request.delayMs;
          if (delayMs !== undefined && delayMs > 0) {
            delayedRetryKeys.add(retryKey);
            const { delayMs: _delay, ...readyRequest } = request;
            // dispatchContinuation re-checks the delivery when the request comes back.
            yield* Effect.sleep(`${delayMs} millis`).pipe(
              Effect.ensuring(Effect.sync(() => delayedRetryKeys.delete(retryKey))),
              Effect.andThen(requests.offer(readyRequest)),
              Effect.forkScoped,
            );
            return;
          }
          const commandId = yield* ids.allocate.command({
            fixtureName: "delegated-completion",
            commandName: "dispatch",
          });
          yield* threads
            .dispatch({
              type: "message.dispatch",
              commandId,
              threadId: request.threadId,
              messageId: delivery.messageId,
              text: delegatedCompletionText(delivery.taskIds),
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
              delegatedCompletion: {
                parentRunId: request.delegatedCompletion.parentRunId,
                generation: delivery.generation,
                taskIds: delivery.taskIds,
              },
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementProviderInstanceDisabledError: (error) =>
                  Effect.logInfo(
                    "orchestration-v2.provider-continuation.delegated-completion-disabled",
                    {
                      threadId: request.threadId,
                      projectId: error.projectId,
                      instanceId: error.instanceId,
                    },
                  ).pipe(
                    Effect.andThen(
                      Effect.forEach(
                        delivery.taskIds,
                        (taskId) =>
                          ids.allocate
                            .command({
                              fixtureName: "delegated-completion",
                              commandName: "dispose-disabled",
                            })
                            .pipe(
                              Effect.flatMap((disposeCommandId) =>
                                threads.dispatch({
                                  type: "delegated_task.completion-delivery.dispose",
                                  commandId: disposeCommandId,
                                  parentThreadId: request.threadId,
                                  taskId,
                                }),
                              ),
                            ),
                        { discard: true },
                      ),
                    ),
                    Effect.andThen(clearWake(request)),
                  ),
              }),
            );
          retryAttempts.delete(retryKey);
          return;
        }
        const messageId =
          request.messageId ??
          (yield* ids.allocate.message({
            threadId: request.threadId,
            ordinal: projection.messages.length + 1,
          }));
        const commandId = CommandId.make(`provider-continuation:${messageId}`);
        const detail = request.detail ?? CONTINUATION_MESSAGE_TEXT;
        const dispatch = threads
          .dispatch({
            type: "message.dispatch",
            commandId,
            threadId: request.threadId,
            messageId,
            text: request.delivery === "message_text" ? detail : bufferedWakeText(detail),
            notification: request.notification ?? {
              source: { kind: "background_task" },
              outcome: "updated",
              summary: "Background activity updated",
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            // Only buffered wakes use creationSource "provider"; Claude would drain an empty buffer instead of prompting message_text.
            creationSource: request.delivery === "message_text" ? "server" : "provider",
          })
          .pipe(Effect.tap((dispatched) => followRun(request, messageId, dispatched)));
        yield* (request.dispatchIfCurrent ?? Effect.asSome)(dispatch).pipe(
          // Catch after dispatchIfCurrent so adapters see raw failures first; clearIfCurrent is idempotent and covers others.
          Effect.catchTags({
            ThreadManagementProviderInstanceDisabledError: (error) =>
              Effect.logInfo("orchestration-v2.provider-continuation.instance-disabled", {
                threadId: request.threadId,
                providerThreadId: request.providerThreadId,
                projectId: error.projectId,
                instanceId: error.instanceId,
              }).pipe(Effect.andThen(request.clearIfCurrent?.() ?? Effect.void)),
          }),
        );
      },
    );

    yield* requests.take.pipe(
      Effect.flatMap(({ request, release, settle }) =>
        dispatchContinuation(request).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              yield* Effect.logWarning("orchestration-v2.provider-continuation.dispatch-failed", {
                threadId: request.threadId,
                providerThreadId: request.providerThreadId,
                cause,
              });
              if (request.delegatedCompletion !== undefined) {
                const completion = request.delegatedCompletion;
                const retryKey = delegatedCompletionRetryKey(request, completion);
                const retryDelay = nextRetryDelay(retryKey);
                yield* Effect.gen(function* () {
                  yield* Effect.sleep(`${retryDelay} millis`);
                  const projection = yield* readContinuation(request);
                  if (currentDelegatedCompletionDelivery(projection, completion) !== undefined) {
                    yield* requests.offer(request);
                  } else {
                    retryAttempts.delete(retryKey);
                  }
                }).pipe(
                  Effect.catchCause((retryCause) =>
                    Effect.logWarning("orchestration-v2.provider-continuation.retry-check-failed", {
                      threadId: request.threadId,
                      providerThreadId: request.providerThreadId,
                      cause: retryCause,
                    }).pipe(Effect.andThen(requests.offer(request))),
                  ),
                  Effect.forkScoped,
                );
              } else if (request.clearIfCurrent !== undefined) {
                yield* request.clearIfCurrent();
              }
            }),
          ),
          // A dispatch can wait on its parent's lock, so only its own thread's later requests queue behind it.
          (handled) =>
            continuations
              // It only starts here; the run exists once this effect ends.
              .run(request.threadId, handled.pipe(Effect.ensuring(Effect.sync(settle))))
              .pipe(Effect.ensuring(Effect.sync(release))),
        ),
      ),
      Effect.forever,
      // Startup recovery ends by cancelling every unsettled provider start, including a wake's.
      forkParked,
    );
  }),
);
