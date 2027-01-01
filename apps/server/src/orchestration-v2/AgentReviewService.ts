import {
  type AgentReviewer,
  type AgentReviewSettings,
  AgentReviewStartError,
  type AgentReviewSetup,
  type AgentReviewStartInput,
  type AgentReviewStartResult,
  type AgentReviewThread,
} from "@t3tools/contracts/agentReview";
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  findingsMessage,
  latestRound,
  nextReviewSpan,
  reportMessage,
  REVIEW_OUTPUT_SCHEMA,
  type ReviewDiff,
  reviewerTask,
  type ReviewerTask,
  reviewFindingsMessageId,
  type ReviewOutcome,
  reviewOutcome,
  reviewRoundLabel,
  type ReviewSpan,
} from "./agentReview.ts";
import { modelName, pickedForChecker } from "./checkerModel.ts";
import { checkpointRefForScopeOrdinal } from "./CheckpointService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { cancelledBeforeStart, restartContinuationBlockReason } from "./RestartBackgroundNote.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

/** Turns read per check, and so the most a single review covers. */
const RUN_WINDOW = 200;

const WORKING_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/** The thread whose review may have a next step after this event, or null. */
function threadToAdvance(
  event: OrchestrationV2DomainEvent,
  held: ReadonlySet<ThreadId>,
): ThreadId | null {
  switch (event.type) {
    case "run.updated": {
      const { status, checkpointId } = event.payload;
      if (WORKING_STATUSES.has(status) || status === "queued") return null;
      // The turn's files are known once its checkpoint is taken.
      return status === "completed" && checkpointId === null ? null : event.threadId;
    }
    case "subagent.updated":
      return event.payload.completedAt !== null &&
        (event.payload.review !== undefined || held.has(event.payload.threadId))
        ? event.payload.threadId
        : null;
    case "provider-thread.updated":
    case "run.background-work-cancelled":
      return held.has(event.threadId) ? event.threadId : null;
    default:
      return null;
  }
}

export class AgentReviewService extends Context.Service<
  AgentReviewService,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Reviews a thread's finished work now, or as soon as the thread is idle. */
    readonly request: (
      input: AgentReviewStartInput,
    ) => Effect.Effect<AgentReviewStartResult, AgentReviewStartError>;
  }
>()("t3/orchestration-v2/AgentReviewService") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const checkpoints = yield* CheckpointStore.CheckpointStore;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const locks = yield* KeyedLock.make<ThreadId>();
  /** Threads whose next step waits for background work to end. */
  const held = new Set<ThreadId>();

  const setPendingRequest = (
    threadId: ThreadId,
    requestId: string | null,
    clearedId?: string,
    once?: AgentReviewSetup,
  ) =>
    threads.dispatch({
      type: "thread.agent-review.request.set",
      commandId: CommandId.make(
        requestId === null
          ? `server:agent-review:request:clear:${threadId}:${clearedId ?? "none"}`
          : `server:agent-review:request:set:${threadId}:${requestId}`,
      ),
      threadId,
      requestId,
      ...(once === undefined ? {} : { once }),
    });

  const pendingRequestId = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    previous: ReadonlyArray<ReviewerTask>,
  ) {
    const requestId = thread.agentReviewRequestId;
    if (requestId === undefined) return undefined;
    if (previous.some((task) => task.review.roundId === requestId)) {
      yield* setPendingRequest(thread.id, null, requestId);
      return undefined;
    }
    return requestId;
  });

  const configuration = Effect.fn("AgentReviewService.configuration")(function* (
    thread: OrchestrationV2AppThread,
    /** What one review was asked for with, on top of the thread's setup. */
    once?: AgentReviewSetup,
  ) {
    const current = yield* settings.getSettings;
    const configured = resolveProjectSettings(current, thread.projectId).settings.agentReview;
    const own: AgentReviewSetup = { ...thread.agentReview, ...once };
    const review: AgentReviewSettings = {
      ...configured,
      // A number of rounds only means something when the agent gets the findings.
      ...(own.maxRounds === undefined
        ? {}
        : { maxRounds: own.maxRounds, followUp: "fix" as const }),
      // Custom checks can be about how the agent stops, which a turn without changes shows.
      ...(own.checks === undefined ? {} : { trigger: "every-turn", everyTurns: 1 }),
      ...(own.reviewer === undefined
        ? {}
        : {
            reviewers: [{ id: "thread", modelSelection: own.reviewer, focus: "" }],
            skipOwnModel: false,
          }),
    };
    return {
      review,
      customChecks: own.checks ?? "",
      once,
      // A swarm agent reports to its coordinator, whose own turns are reviewed.
      automatic:
        thread.agentReview === undefined
          ? review.automatic && thread.swarm === undefined
          : thread.agentReview.mode === "on",
      usable: review.reviewers.filter((reviewer) =>
        resolveProjectProviderInstanceEnabled(
          current,
          thread.projectId,
          reviewer.modelSelection.instanceId,
        ),
      ),
    };
  });

  // A subagent's work is its parent's, and a workflow reads its threads' results itself.
  const reviewable = (thread: OrchestrationV2AppThread) =>
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.lineage.sideChat !== true &&
    thread.workflowRun === undefined;

  const reviewers = (threadId: ThreadId) =>
    projections
      .getThreadRecords(threadId, ["subagents"], { reviewersOnly: true })
      .pipe(Effect.map(({ subagents }) => latestRound(subagents)));

  const startedRuns = Effect.fn("AgentReviewService.startedRuns")(function* (threadId: ThreadId) {
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      latestRunLimit: RUN_WINDOW,
    });
    return {
      busy: runs.some(
        (run) =>
          WORKING_STATUSES.has(run.status) || (run.status === "queued" && run.queueHeld !== true),
      ),
      runs: runs
        .filter(
          (run) =>
            run.status !== "queued" && run.status !== "rolled_back" && !cancelledBeforeStart(run),
        )
        .toSorted((left, right) => left.ordinal - right.ordinal),
    };
  });

  const awaitsBackgroundWork = (threadId: ThreadId) =>
    threads
      .getThreadShell(threadId)
      .pipe(
        Effect.map((shell) =>
          backgroundWorkHoldsCompletion(
            (shell?.pendingBackgroundTasks ?? []).filter((task) => !isPullRequestWatchTask(task)),
          ),
        ),
      );

  const changedRunIds = Effect.fn("AgentReviewService.changedRunIds")(function* (
    threadId: ThreadId,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    const runIds = runs.map((run) => run.id);
    const { checkpoints: taken } = yield* projections.getThreadRecords(threadId, ["checkpoints"], {
      checkpointRunIds: runIds,
    });
    const changed = new Set(
      taken.flatMap(({ runId, files }) => (runId !== null && files.length > 0 ? [runId] : [])),
    );
    const captured = new Set(
      taken.flatMap(({ runId, status }) => (runId !== null && status === "ready" ? [runId] : [])),
    );
    // Without Git there is no snapshot, but the agent's own edits are still listed.
    const uncaptured = runIds.filter((runId) => !captured.has(runId));
    if (uncaptured.length > 0) {
      const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["file_change"],
        turnItemStatuses: ["completed"],
        turnItemRunIds: uncaptured,
      });
      for (const { runId } of turnItems) if (runId !== null) changed.add(runId);
    }
    return changed;
  });

  const diffs = Effect.fn("AgentReviewService.diffs")(function* (
    threadId: ThreadId,
    span: ReviewSpan,
    previous: ReadonlyArray<ReviewerTask>,
  ) {
    const records = yield* projections.getThreadRecords(
      threadId,
      ["checkpoints", "checkpointScopes"],
      { checkpointRunIds: span.runs.map((run) => run.id) },
    );
    const byScope = Map.groupBy(
      records.checkpoints.filter(({ runId, status }) => runId !== null && status === "ready"),
      ({ scopeId }) => scopeId,
    );
    const result: Array<ReviewDiff> = [];
    for (const [scopeId, taken] of byScope) {
      const cwd = records.checkpointScopes.find((scope) => scope.id === scopeId)?.cwd;
      const ordered = taken.toSorted((a, b) => a.ordinalWithinScope - b.ordinalWithinScope);
      const [first] = ordered;
      const last = ordered.at(-1);
      const files = new Map<string, ReviewDiff["files"][number]>();
      for (const { path, additions, deletions } of ordered.flatMap((entry) => entry.files)) {
        const known = files.get(path);
        files.set(path, {
          path,
          additions: additions + (known?.additions ?? 0),
          deletions: deletions + (known?.deletions ?? 0),
        });
      }
      if (cwd === undefined || first === undefined || last === undefined || files.size === 0) {
        continue;
      }
      const exists = (checkpointRef: typeof first.ref) =>
        checkpoints
          .hasCheckpointRef({ cwd, checkpointRef })
          .pipe(Effect.orElseSucceed(() => false));
      const baseline = yield* checkpointRefForScopeOrdinal({
        scopeId,
        ordinalWithinScope: Math.max(0, first.ordinalWithinScope - 1),
      }).pipe(Effect.provideService(Digest.Digest, digest));
      const from = (yield* exists(baseline)) ? baseline : null;
      const since =
        span.round > 1
          ? ordered.findLast(({ runId }) => runId === previous[0]?.review.runId)?.ref
          : undefined;
      result.push({
        cwd,
        from,
        to: last.ref,
        files: [...files.values()],
        ...(since === undefined ? {} : { since }),
      });
    }
    return result;
  });

  type Configuration = Effect.Success<ReturnType<typeof configuration>>;

  const chosenReviewers = (
    usable: ReadonlyArray<AgentReviewer>,
    review: AgentReviewSettings,
    run: OrchestrationV2Run,
  ) => {
    const others = usable.filter(
      (reviewer) => reviewer.modelSelection.model !== run.modelSelection.model,
    );
    return review.skipOwnModel && others.length > 0 ? others : usable;
  };

  const startRound = Effect.fn("AgentReviewService.startRound")(function* (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly span: ReviewSpan;
    readonly previous: ReadonlyArray<ReviewerTask>;
    readonly configured: Configuration;
    readonly roundId?: string;
  }) {
    const { thread, span, previous } = input;
    const { review, customChecks, once } = input.configured;
    const from = span.runs[0];
    const last = span.runs.at(-1);
    if (from === undefined || last === undefined || last.rootNodeId === null) return [];
    const parentNodeId = last.rootNodeId;
    const { messages } = yield* projections.getThreadRecords(thread.id, ["messages"], {
      messageRunIds: span.runs.map((run) => run.id),
      messageRoles: ["user", "assistant"],
    });
    const catalog = yield* providers.getProviders;
    const changes = yield* diffs(thread.id, span, previous);
    // An automatic round has one id per turn and round, so a repeated check starts it only once.
    const repeats = span.requested || previous[0]?.review.runId === last.id;
    const roundId =
      input.roundId ?? (repeats ? yield* random.uuidV4() : `${thread.id}:${last.id}:${span.round}`);
    const reviewedThrough =
      span.runs.find((run) => run.id === previous[0]?.review.runId)?.ordinal ?? 0;
    const laterRunIds = new Set(
      span.runs.filter((run) => run.ordinal > reviewedThrough).map((run) => run.id),
    );
    const planned = chosenReviewers(input.configured.usable, review, last);
    return yield* Effect.forEach(
      planned,
      Effect.fnUntraced(function* (reviewer) {
        const { modelSelection } = reviewer;
        // A reviewer on another model, or whose thread is gone, cannot pick up where it left off.
        const own =
          span.round > 1 && review.laterRounds === "continue"
            ? previous.find(
                (task) =>
                  task.review.reviewerId === reviewer.id &&
                  task.providerInstanceId === modelSelection.instanceId &&
                  task.model === modelSelection.model,
              )
            : undefined;
        const model = modelName(catalog, modelSelection);
        const ask = (continued: boolean) => ({
          createdBy: "agent" as const,
          creationSource: "server" as const,
          title: `Review ${span.round === 1 ? "" : `${span.round} `}by ${model}`,
          task: reviewerTask({
            continued,
            threadId: thread.hiddenFromAgents === true ? null : thread.id,
            requests: messages.flatMap(({ role, runId, notification, text, attachments }) =>
              role === "user" &&
              notification === undefined &&
              (!continued || (runId !== null && laterRunIds.has(runId)))
                ? [{ text, attachments: attachments.length }]
                : [],
            ),
            reply:
              messages.findLast(({ role, text }) => role === "assistant" && text.trim() !== "")
                ?.text ?? "",
            diffs: changes,
            earlier:
              span.round === 1
                ? []
                : previous.flatMap((task) =>
                    task.review.verdict === "changes_requested" &&
                    task.result !== null &&
                    !(continued && task.id === own?.id)
                      ? [{ reviewer: task.title ?? model, text: task.result }]
                      : [],
                  ),
            checks: review.checks,
            customChecks,
            focus: reviewer.focus,
          }),
          modelSelection,
          review: {
            roundId,
            reviewerId: reviewer.id,
            ...(planned.length > 1 ? { plannedReviewers: planned.length } : {}),
            fromRunId: from.id,
            runId: last.id,
            round: span.round,
            maxRounds: review.maxRounds,
            ...(span.requested ? { requested: true as const } : {}),
            ...(once === undefined ? {} : { once }),
            ...(thread.agentReview?.checks === undefined
              ? {}
              : { checks: thread.agentReview.checks }),
          },
          outputSchema: REVIEW_OUTPUT_SCHEMA,
        });
        const roundKey = roundId.startsWith(`${thread.id}:`) ? roundId : `${thread.id}:${roundId}`;
        const commandId = `server:agent-review:${roundKey}:${reviewer.id}`;
        const continued =
          own?.childThreadId == null
            ? false
            : yield* threads
                .dispatch({
                  type: "agent-review.continue",
                  commandId: CommandId.make(`${commandId}:continue`),
                  threadId: own.childThreadId,
                  ...(thread.hiddenFromAgents === true ? {} : { senderThreadId: thread.id }),
                  ...ask(true),
                })
                .pipe(
                  Effect.as(true),
                  Effect.catch((cause) =>
                    Effect.logWarning("continuing a reviewer failed, so a new one starts", {
                      threadId: thread.id,
                      reviewerThreadId: own.childThreadId,
                      cause,
                    }).pipe(Effect.as(false)),
                  ),
                );
        if (continued) return { started: true as const };
        return yield* threads
          .dispatch({
            type: "agent-review.request",
            commandId: CommandId.make(commandId),
            parentThreadId: thread.id,
            parentRunId: last.id,
            parentNodeId,
            ...ask(false),
          })
          .pipe(
            Effect.as({ started: true as const }),
            Effect.catch((cause) =>
              Effect.logWarning("starting a reviewer failed", {
                threadId: thread.id,
                providerInstanceId: modelSelection.instanceId,
                cause,
              }).pipe(Effect.as({ started: false as const, cause })),
            ),
          );
      }),
      { concurrency: 1 },
    );
  });

  /** Hands a finished round's findings on once. True when the agent now has a turn to run. */
  const handOn = Effect.fn("AgentReviewService.handOn")(function* (
    threadId: ThreadId,
    round: ReadonlyArray<ReviewerTask>,
    outcome: ReviewOutcome,
    { review, customChecks }: Configuration,
  ) {
    const [first] = round;
    if (first === undefined || (outcome !== "changes-requested" && outcome !== "failed")) {
      return false;
    }
    const { roundId } = first.review;
    const commandId = CommandId.make(`server:agent-review:hand-on:${roundId}`);
    if (yield* threads.hasReceipt(commandId)) return false;
    if (outcome === "failed" || review.followUp === "report") {
      yield* threads.notifyUser({ threadId, commandId, message: reportMessage(round, outcome) });
      return false;
    }
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId,
      threadId,
      messageId: reviewFindingsMessageId(roundId),
      text: findingsMessage(round, review, customChecks),
      // Not `delegated_task`: that joins a running turn, and a fix needs a turn of its own.
      notification: {
        source: { kind: "subagent" },
        outcome: "completed",
        summary: `Review ${reviewRoundLabel(first.review)} asked for changes`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
    return true;
  });

  /** Runs under the thread's lock. The reviewers it asked, or null when no round was due. */
  const advance = Effect.fn("AgentReviewService.advance")(function* (threadId: ThreadId) {
    const thread = yield* projections.getThread(threadId);
    if (!reviewable(thread)) {
      if (thread.agentReviewRequestId !== undefined) {
        yield* setPendingRequest(threadId, null, thread.agentReviewRequestId);
      }
      held.delete(threadId);
      return null;
    }
    const configured = yield* configuration(thread);
    const { review, automatic } = configured;
    const previous = yield* reviewers(threadId);
    const requestedId = yield* pendingRequestId(thread, previous);
    if (!automatic && previous.length === 0 && requestedId === undefined) return null;
    const outcome = reviewOutcome(previous, review.approval);
    const continuing = yield* configuration(thread, previous[0]?.review.once);
    if (previous.length > 0 && outcome === "running") return null;
    const { busy, runs } = yield* startedRuns(threadId);
    if (busy) return null;
    const latest = runs.at(-1);
    if (latest !== undefined && (yield* threads.restartContinuationPending(latest))) {
      return null;
    }
    if (yield* awaitsBackgroundWork(threadId)) {
      held.add(threadId);
      return null;
    }
    held.delete(threadId);
    if (
      previous.length > 0 &&
      (automatic || previous[0]?.review.requested === true) &&
      (yield* handOn(threadId, previous, outcome, continuing))
    ) {
      return null;
    }
    const reviewedThrough = runs.find((run) => run.id === previous[0]?.review.runId)?.ordinal ?? 0;
    const unreviewed = runs.filter((run) => run.ordinal > reviewedThrough);
    const { checks, reviewer } = thread.agentReview ?? {};
    const span = nextReviewSpan({
      runs,
      messages: yield* projections.getMessagesById(
        threadId,
        unreviewed.map((run) => run.userMessageId),
      ),
      changedRunIds: yield* changedRunIds(threadId, unreviewed),
      previous,
      automatic,
      requested: requestedId !== undefined,
      newSetup:
        automatic &&
        previous.length > 0 &&
        ((checks !== undefined && checks !== previous[0]?.review.checks) ||
          (reviewer !== undefined &&
            previous[0]?.review.once?.reviewer === undefined &&
            !previous.some(
              (task) =>
                task.providerInstanceId === reviewer.instanceId && task.model === reviewer.model,
            ))),
      settings: review,
      continuing: continuing.review,
    });
    if (span === null) {
      if (requestedId !== undefined) yield* setPendingRequest(threadId, null, requestedId);
      return null;
    }
    const next =
      requestedId !== undefined
        ? yield* configuration(thread, thread.agentReviewRequestOnce)
        : span.round > 1
          ? continuing
          : configured;
    if (next.usable.length === 0) return null;
    const results = yield* startRound({
      thread,
      span,
      previous,
      configured: next,
      ...(requestedId === undefined ? {} : { roundId: requestedId }),
    });
    if (requestedId !== undefined) yield* setPendingRequest(threadId, null, requestedId);
    return results;
  });

  const recoverReviewCoordination = Effect.fn("AgentReviewService.recoverReviewCoordination")(
    function* (threadIds: ReadonlyArray<ThreadId>) {
      const now = yield* DateTime.now;
      yield* Effect.forEach(
        threadIds,
        (threadId) =>
          locks
            .withLock(
              threadId,
              Effect.gen(function* () {
                const thread = yield* projections.getThread(threadId);
                if (!reviewable(thread)) return;
                const current = yield* settings.getSettings;
                if (
                  !resolveProjectSettings(current, thread.projectId).settings
                    .continueThreadsAfterServerUpdate
                ) {
                  return;
                }
                const { runs } = yield* startedRuns(threadId);
                const latest = runs.at(-1);
                if (latest !== undefined) {
                  const records = yield* projections.getThreadRecords(
                    threadId,
                    ["runtimeRequests", "turnItems", "providerTurns"],
                    { turnItemTypes: ["secret_request"] },
                  );
                  if (
                    restartContinuationBlockReason(
                      {
                        thread,
                        runtimeRequests: records.runtimeRequests,
                        providerTurns: records.providerTurns,
                        turnItems: records.turnItems,
                      },
                      latest,
                      now,
                      true,
                    ) !== undefined
                  ) {
                    return;
                  }
                } else if (
                  thread.settledOverride === "settled" ||
                  (thread.snoozedUntil != null && DateTime.isGreaterThan(thread.snoozedUntil, now))
                ) {
                  return;
                }
                yield* advance(threadId);
              }),
            )
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("resuming agent review coordination failed", {
                  threadId,
                  cause,
                }),
              ),
            ),
        { concurrency: 1 },
      );
    },
  );

  const start: AgentReviewService["Service"]["start"] = Effect.fn("AgentReviewService.start")(
    function* () {
      const reactions = yield* KeyedLock.makeRunner<ThreadId>();
      yield* forkParked(
        Effect.gen(function* () {
          const { threadIds, snapshotSequence } =
            yield* projections.listPendingReviewCoordinationThreadIds(yield* DateTime.now);
          yield* recoverReviewCoordination(threadIds).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("recovering agent review coordination failed", { cause }),
            ),
            Effect.forkChild,
          );
          yield* Stream.runForEach(
            threads.streamReactorEvents("lifecycle", snapshotSequence),
            (event) => {
              const threadId = threadToAdvance(event, held);
              return threadId === null
                ? Effect.void
                : reactions.run(
                    threadId,
                    locks.withLock(threadId, advance(threadId)).pipe(
                      Effect.catchCause((cause) =>
                        Effect.logWarning("advancing a thread's review failed", {
                          threadId,
                          cause,
                        }),
                      ),
                    ),
                  );
            },
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("agent review event stream failed", { cause }),
            ),
          );
        }).pipe(
          Effect.catchCause((cause) => Effect.logWarning("agent review startup failed", { cause })),
        ),
      );
    },
  );

  const reviewStarted = Effect.fnUntraced(function* (
    threadId: ThreadId,
    results: Effect.Success<ReturnType<typeof startRound>>,
  ) {
    const started = results.filter((result) => result.started).length;
    if (started === 0) {
      const cause = results.flatMap((result) => (result.started ? [] : [result.cause]))[0];
      return yield* new AgentReviewStartError({ threadId, reason: "failed", cause });
    }
    return { reviewers: started, startsWhenIdle: false };
  });

  const request: AgentReviewService["Service"]["request"] = Effect.fn("AgentReviewService.request")(
    function* ({ threadId, keepOn, once, picked }) {
      const refuse = (reason: AgentReviewStartError["reason"]) =>
        new AgentReviewStartError({ threadId, reason });
      const thread = yield* projections.getThread(threadId);
      if (!reviewable(thread)) return yield* refuse("unsupported");
      const asked = keepOn ?? once;
      const agent =
        asked === undefined
          ? undefined
          : (yield* startedRuns(threadId)).runs.at(-1)?.modelSelection;
      // A pick on the agent's own provider is saved on the thread at once.
      const reviewer = pickedForChecker(agent, picked ?? thread.modelSelection);
      const setup = asked && { ...asked, ...(reviewer === undefined ? {} : { reviewer }) };
      /** Puts the agent back on its model when the composer's pick reviews instead. */
      const returnModel = Effect.gen(function* () {
        if (reviewer === undefined || agent === undefined) return {};
        yield* threads.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`server:agent-review:model:${yield* random.uuidV4()}`),
          threadId,
          modelSelection: agent,
        });
        return { picked: { name: modelName(yield* providers.getProviders, reviewer), agent } };
      });
      if (keepOn !== undefined) {
        const kept: AgentReviewThread = { mode: "on", ...setup };
        const { usable } = yield* configuration({ ...thread, agentReview: kept });
        if (usable.length === 0) return yield* refuse("no-reviewers");
        const returned = yield* returnModel;
        yield* threads.dispatch({
          type: "thread.agent-review.set",
          commandId: CommandId.make(`server:agent-review:keep-on:${yield* random.uuidV4()}`),
          threadId,
          review: kept,
        });
        const results = yield* advance(threadId);
        return {
          ...(results === null
            ? { reviewers: usable.length, startsWhenIdle: true }
            : yield* reviewStarted(threadId, results)),
          ...returned,
        };
      }
      const previous = yield* reviewers(threadId);
      const pendingId = yield* pendingRequestId(thread, previous);
      const configured = yield* configuration(
        thread,
        setup ?? (pendingId === undefined ? undefined : thread.agentReviewRequestOnce),
      );
      const { review, usable } = configured;
      if (usable.length === 0) return yield* refuse("no-reviewers");
      if (previous.length > 0 && reviewOutcome(previous, review.approval) === "running") {
        return yield* refuse("already-running");
      }
      const { busy, runs } = yield* startedRuns(threadId);
      if (busy || (yield* awaitsBackgroundWork(threadId))) {
        if (pendingId === undefined || setup !== undefined) {
          yield* setPendingRequest(threadId, yield* random.uuidV4(), undefined, setup);
        }
        if (!busy) held.add(threadId);
        return { reviewers: usable.length, startsWhenIdle: true, ...(yield* returnModel) };
      }
      const span = nextReviewSpan({
        runs,
        messages: new Map(),
        changedRunIds: new Set(),
        previous,
        automatic: false,
        requested: true,
        newSetup: false,
        settings: review,
        continuing: review,
      });
      if (span === null) return yield* refuse("nothing-to-review");
      const results = yield* startRound({
        thread,
        span,
        previous,
        configured,
        ...(pendingId === undefined ? {} : { roundId: pendingId }),
      });
      if (pendingId !== undefined) yield* setPendingRequest(threadId, null, pendingId);
      return { ...(yield* reviewStarted(threadId, results)), ...(yield* returnModel) };
    },
    (effect, { threadId }) =>
      locks
        .withLock(threadId, effect)
        .pipe(
          Effect.mapError((cause) =>
            cause._tag === "AgentReviewStartError"
              ? cause
              : new AgentReviewStartError({ threadId, reason: "failed", cause }),
          ),
        ),
  );

  return AgentReviewService.of({ start, request });
});

export const layer = Layer.effect(AgentReviewService, make);
